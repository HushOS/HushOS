import { describe, expect, test } from 'vitest';
import { createDeviceKey, rememberAccountKey } from './account/device';
import { createIdentity, openIdentitySigningKey } from './account/identity';
import { createIdentityV3, openIdentityV3, publicIdentityV3 } from './account/identity-v3';
import { openShareWithAny } from './drive/share-form';
import {
    generateKey,
    metadataContext,
    openNodeKey,
    wrapContentKey,
    wrapNodeKey,
} from './drive/drive';
import { openLinkKey } from './drive/links';
import { createCryptoSession } from './session';
import { createWorkspaceGrant, openWorkspaceKey } from './drive/workspace';
import { encryptKey } from './primitives/aead';
import { decode, encode } from './primitives/keys';
import {
    metadataSavedStatement,
    metadataStatement,
    signStatement,
    verifyStatement,
    versionResealedStatement,
    versionStatement,
} from './primitives/signatures';
import sodium from 'libsodium-wrappers';

/*
 * Rotation in the worker: a chain gets fresh keys top-down, the old keys stay
 * beside them so children not yet rotated still open, metadata and content
 * keys come through unchanged under the new keys, a share is re-sealed to the
 * grantee at the new epoch, a link is re-sealed for the same secret and
 * password, and a fresh device reading the previous envelopes reaches an
 * unrotated child while a device without the old parent key does not.
 */

const USER = '11111111-1111-4111-8111-111111111111';
const GUEST = '33333333-3333-4333-8333-333333333333';
const WS = '22222222-2222-4222-8222-222222222222';
const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map(
    (c) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`,
);
const [A, B, C, VERSION, OBJECT, LINK] = ids as [string, string, string, string, string, string];
const meta = (name: string) => ({ name, mime: null, size: null, modified: null });

async function device(userId: string, root: Uint8Array<ArrayBuffer>, deviceKeyId: string) {
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(root, deviceKey, {
        userId,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId,
    });
    const session = createCryptoSession();
    let id = 0;
    const call = <K extends Parameters<typeof session.handle>[0]['operation']>(
        operation: K,
        input: Extract<Parameters<typeof session.handle>[0], { operation: K }>['input'],
    ) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0]) as Promise<Extract<Awaited<ReturnType<typeof session.handle>>, object>>;
    await call('restore', { deviceKey, bundle });
    return call;
}

describe('rotation', () => {
    test('re-keys a chain top-down, keeps the old keys for unrotated children, and re-seals versions, shares and links', async () => {
        const root = crypto.getRandomValues(new Uint8Array(32));
        const grant = await createWorkspaceGrant(root, USER, WS, 1);
        const identity = await createIdentity(root, USER);
        const guestRoot = crypto.getRandomValues(new Uint8Array(32));
        const guestIdentity = await createIdentity(guestRoot, GUEST);
        const owner = await device(USER, root, 'owner');
        await owner('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await owner('identityOpen', { userId: USER, identity });

        const created = (await owner('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'folder',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('shared'),
                },
                {
                    id: C,
                    kind: 'folder',
                    parentId: B,
                    parentKeyEpoch: 2,
                    keyEpoch: 3,
                    metadata: meta('inner'),
                },
            ],
        })) as {
            nodes: {
                id: string;
                keyEnvelope: string;
                metadataEnvelope: string;
                metadataSignature: string;
            }[];
        };
        const [a, b, c] = created.nodes as [
            (typeof created.nodes)[number],
            (typeof created.nodes)[number],
            (typeof created.nodes)[number],
        ];
        // A file version under B, a share of B to the guest, and a password link on B.
        const contentKey = generateKey();
        const bKey = await (async () => {
            // The test needs B's key to wrap a content key; take it the way a device would, from its envelope.
            const wsKey = await openWorkspaceKey(root, USER, grant);
            const aKey = await openNodeKey(decode(a.keyEnvelope, 72), wsKey, {
                workspaceId: WS,
                nodeId: A,
                parentId: WS,
                parentKeyEpoch: 1,
                keyEpoch: 1,
            });
            return openNodeKey(decode(b.keyEnvelope, 72), aKey, {
                workspaceId: WS,
                nodeId: B,
                parentId: A,
                parentKeyEpoch: 1,
                keyEpoch: 2,
            });
        })();
        const contentEnvelope = encode(
            await wrapContentKey(contentKey, bKey, {
                workspaceId: WS,
                nodeId: B,
                versionId: VERSION,
                objectId: OBJECT,
            }),
        );
        const { shareEnvelope } = (await owner('driveSealShare', {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            granterUserId: USER,
            granteeUserId: GUEST,
            granteePublicKey: guestIdentity.encryptionPublicKey,
            granteeKemPublicKey: guestIdentity.kem!.publicKey,
            granteeKeyVersion: guestIdentity.keyVersion,
        })) as { shareEnvelope: string };
        const link = (await owner('driveSealLink', {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            linkId: LINK,
            password: 'open sesame',
        })) as { linkEnvelope: string; secret: string; salt: string; secretEnvelope: string };
        const OLDER_LINK = 'link-older-kdf';
        const olderLink = (await owner('driveSealLink', {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 2,
            linkId: OLDER_LINK,
            password: 'open sesame',
        })) as { secretEnvelope: string };

        // Somebody on version 3 keys, at their third version: B is shared with them as well.
        const moved = await createIdentityV3(guestRoot, 'moved', 3);
        const movedTo = publicIdentityV3(moved);

        // Rotate B (the share root) first, at target epoch 9; C waits for the next batch.
        const first = (await owner('driveRotateNodes', {
            workspaceId: WS,
            targetEpoch: 9,
            granterUserId: USER,
            signers: {},
            nodes: [
                {
                    id: B,
                    kind: 'folder',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    wrappedParentKeyEpoch: 1,
                    keyEnvelope: b.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: b.metadataEnvelope,
                    metadataSigner: USER,
                    metadataSignature: b.metadataSignature,
                    // A first-release version: suite 1, its size on the row, resealed in its own
                    // suite. Written before signatures, so nobody vouched for it.
                    versions: [
                        {
                            id: VERSION,
                            objectId: OBJECT,
                            contentKeyEnvelope: contentEnvelope,
                            contentSuite: 1,
                            plaintextSize: 5,
                            signer: null,
                            signature: null,
                        },
                    ],
                    shares: [
                        {
                            id: 'share-1',
                            granteeUserId: GUEST,
                            granteePublicKey: guestIdentity.encryptionPublicKey,
                            granteeKemPublicKey: guestIdentity.kem!.publicKey,
                        },
                        {
                            id: 'share-2',
                            granteeUserId: 'moved',
                            granteePublicKey: movedTo.encryptionPublicKey,
                            granteeKemPublicKey: movedTo.kemPublicKey,
                            granteeKeyVersion: movedTo.keyVersion,
                        },
                    ],
                    links: [
                        {
                            id: LINK,
                            hasPassword: true,
                            secretEnvelope: link.secretEnvelope,
                            kdfVersion: 2,
                        },
                        // A secret that opens, but the row names an older derivation: ended for the
                        // version alone, since this one is sealed for its own id and would open.
                        {
                            id: OLDER_LINK,
                            hasPassword: true,
                            secretEnvelope: olderLink.secretEnvelope,
                            kdfVersion: 1,
                        },
                        // A row whose secret no longer opens (damaged, or sealed for another link):
                        // ended, not a rotation that fails on every retry.
                        {
                            id: 'link-damaged',
                            hasPassword: true,
                            secretEnvelope: link.secretEnvelope,
                            kdfVersion: 2,
                        },
                    ],
                },
            ],
        })) as {
            nodes: {
                id: string;
                keyEnvelope: string;
                metadataEnvelope: string;
                metadataSignature: string | null;
                versions: { id: string; contentKeyEnvelope: string; signature: string }[];
                shares: { id: string; shareEnvelope: string; prevShareEnvelope?: string }[];
                links: {
                    id: string;
                    linkEnvelope?: string;
                    secretEnvelope?: string;
                    unsealable?: true;
                }[];
                error?: string;
            }[];
        };
        const rotatedB = first.nodes[0]!;
        expect(rotatedB.error).toBeUndefined();
        // Everything re-sealed is signed by the account running the rotation, the old suite's
        // version included; checked with the primitives against the owner's signing key. The
        // metadata verified, so it is signed as the owner's; the unsigned version is only re-sealed.
        const owners = decode(identity.signingPublicKey, 32);
        expect(
            await verifyStatement(
                await metadataStatement(
                    { workspaceId: WS, nodeId: B, kind: 'folder', metadataVersion: 1 },
                    decode(rotatedB.metadataEnvelope),
                ),
                decode(rotatedB.metadataSignature!, 64),
                owners,
            ),
        ).toBe(true);
        const rotatedVersion = {
            workspaceId: WS,
            nodeId: B,
            versionId: VERSION,
            objectId: OBJECT,
            contentSuite: 1,
        };
        const rotatedEnvelope = decode(rotatedB.versions[0]!.contentKeyEnvelope);
        expect(
            await verifyStatement(
                await versionResealedStatement(rotatedVersion, rotatedEnvelope),
                decode(rotatedB.versions[0]!.signature, 64),
                owners,
            ),
        ).toBe(true);
        expect(
            await verifyStatement(
                await versionStatement(rotatedVersion, rotatedEnvelope),
                decode(rotatedB.versions[0]!.signature, 64),
                owners,
            ),
        ).toBe(false);
        expect(rotatedB.keyEnvelope).not.toBe(b.keyEnvelope);
        expect(rotatedB.versions[0]!.contentKeyEnvelope).not.toBe(contentEnvelope);
        expect(decode(rotatedB.versions[0]!.contentKeyEnvelope)).toHaveLength(72);
        expect(rotatedB.shares[0]!.shareEnvelope).not.toBe(shareEnvelope);
        // Re-sealed in suite 3, signed by the owner running the rotation.
        expect(decode(rotatedB.shares[0]!.shareEnvelope)).toHaveLength(4565);
        // To version 3 keys the share is suite 5, for the very key version it was sealed to.
        const larger = decode(rotatedB.shares[1]!.shareEnvelope);
        expect(larger).toHaveLength(5045);
        const held = await openIdentityV3(guestRoot, 'moved', moved);
        const openedAt = (keyVersion: number) =>
            openShareWithAny(
                larger,
                [
                    {
                        keyVersion: identity.keyVersion,
                        signingPublicKey: owners,
                        mlDsaPublicKey: decode(identity.mlDsa!.publicKey),
                    },
                ],
                [
                    {
                        keyVersion,
                        privateKey: held.encryptionPrivateKey,
                        kemSecretKey: held.kemSecretKey,
                    },
                ],
                {
                    workspaceId: WS,
                    nodeId: B,
                    keyEpoch: 9,
                    granteeUserId: 'moved',
                    granterUserId: USER,
                },
            );
        expect(await openedAt(3)).toHaveLength(32);
        await expect(openedAt(1)).rejects.toThrow('not signed');
        // In My files the owner was the granter all along: their previous envelope stays good, and
        // none is sealed again (a family folder's walker seals one, as they become the granter).
        expect(rotatedB.shares[0]!.prevShareEnvelope).toBeUndefined();
        expect(rotatedB.links[0]!.unsealable).toBeUndefined();
        expect(rotatedB.links[1]).toEqual({ id: OLDER_LINK, unsealable: true });
        // Its secret is there and opens with nothing here: said apart, for a kept key to be looked for.
        expect(rotatedB.links[2]).toEqual({
            id: 'link-damaged',
            unsealable: true,
            unopened: true,
        });

        // C, wrapped under B's old key, still opens here: the worker kept B's previous key.
        const openedC = (await owner('driveOpenNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: C,
                    parentId: B,
                    parentKeyEpoch: 2,
                    keyEpoch: 3,
                    keyEnvelope: c.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: c.metadataEnvelope,
                },
            ],
        })) as { nodes: { metadata?: { name: string }; error?: string }[] };
        expect(openedC.nodes[0]!.metadata?.name).toBe('inner');

        // Then C rotates under B's new key.
        const second = (await owner('driveRotateNodes', {
            workspaceId: WS,
            targetEpoch: 9,
            granterUserId: USER,
            signers: {},
            nodes: [
                {
                    id: C,
                    kind: 'folder',
                    parentId: B,
                    parentKeyEpoch: 9,
                    keyEpoch: 3,
                    wrappedParentKeyEpoch: 2,
                    keyEnvelope: c.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: c.metadataEnvelope,
                    metadataSigner: USER,
                    metadataSignature: c.metadataSignature,
                    versions: [],
                    shares: [],
                    links: [],
                },
            ],
        })) as { nodes: { keyEnvelope: string; metadataEnvelope: string; error?: string }[] };
        expect(second.nodes[0]!.error).toBeUndefined();

        // A second device of the owner, fresh: the new envelopes open top-down with no old key anywhere.
        const fresh = await device(USER, root, 'owner-2');
        await fresh('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const reopened = (await fresh('driveOpenNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    keyEnvelope: a.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: a.metadataEnvelope,
                },
                {
                    id: B,
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 9,
                    keyEnvelope: rotatedB.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: rotatedB.metadataEnvelope,
                    // The previous envelope is still served mid-rotation; it opens too.
                    prevKeyEnvelope: b.keyEnvelope,
                    prevKeyEpoch: 2,
                    prevParentKeyEpoch: 1,
                },
                {
                    id: C,
                    parentId: B,
                    parentKeyEpoch: 9,
                    keyEpoch: 9,
                    keyEnvelope: second.nodes[0]!.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: second.nodes[0]!.metadataEnvelope,
                },
            ],
        })) as { nodes: { metadata?: { name: string }; error?: string }[] };
        expect(reopened.nodes.map((n) => n.metadata?.name)).toEqual(['Drive', 'shared', 'inner']);
        // And the unrotated form of C, under B's old key, opens on that device only because B's previous envelope was given.
        const viaPrevious = (await fresh('driveOpenNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: C,
                    parentId: B,
                    parentKeyEpoch: 2,
                    keyEpoch: 3,
                    keyEnvelope: c.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: c.metadataEnvelope,
                },
            ],
        })) as { nodes: { metadata?: { name: string }; error?: string }[] };
        expect(viaPrevious.nodes[0]!.metadata?.name).toBe('inner');
        // The old key cannot open the new envelope: stale epoch, refused.
        const staleB = (await fresh('driveOpenNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: B,
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    keyEnvelope: rotatedB.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: b.metadataEnvelope,
                },
            ],
        })) as { nodes: { error?: string }[] };
        expect(staleB.nodes[0]!.error).toBeTruthy();

        // The guest opens the re-sealed share at the new epoch, and with the previous envelope reaches unrotated children.
        const guest = await device(GUEST, guestRoot, 'guest');
        await guest('identityOpen', { userId: GUEST, identity: guestIdentity });
        const mounted = {
            workspaceId: WS,
            nodeId: B,
            keyEpoch: 9,
            granterUserId: USER,
            granterKeyVersion: identity.keyVersion,
            granterSigningPublicKey: identity.signingPublicKey,
            granterMlDsaPublicKey: identity.mlDsa!.publicKey,
            granteeUserId: GUEST,
            shareEnvelope: rotatedB.shares[0]!.shareEnvelope,
            prevShareEnvelope: shareEnvelope,
            prevKeyEpoch: 2,
        };
        // One whose previous envelope doesn't open is no answer, and isn't taken for one the next time.
        const damaged = { ...mounted, prevShareEnvelope: mounted.shareEnvelope };
        await expect(guest('driveOpenShare', damaged)).rejects.toThrow();
        await expect(guest('driveOpenShare', damaged)).rejects.toThrow();
        await guest('driveOpenShare', mounted);
        const guestSees = (await guest('driveOpenNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: C,
                    parentId: B,
                    parentKeyEpoch: 2,
                    keyEpoch: 3,
                    keyEnvelope: c.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: c.metadataEnvelope,
                },
            ],
        })) as { nodes: { metadata?: { name: string }; error?: string }[] };
        expect(guestSees.nodes[0]!.metadata?.name).toBe('inner');

        // The link re-sealed for the same secret and password opens the new key with the old salt.
        const relinked = rotatedB.links[0] as { linkEnvelope: string; secretEnvelope: string };
        const newKey = await openLinkKey(
            decode(relinked.linkEnvelope, 72),
            decode(link.secret, 32),
            'open sesame',
            decode(link.salt, 16),
            { workspaceId: WS, nodeId: B, keyEpoch: 9, linkId: LINK },
        );
        expect(newKey).toHaveLength(32);
        await expect(
            openLinkKey(
                decode(relinked.linkEnvelope, 72),
                decode(link.secret, 32),
                'wrong',
                decode(link.salt, 16),
                { workspaceId: WS, nodeId: B, keyEpoch: 9, linkId: LINK },
            ),
        ).rejects.toThrow();
        // A password link whose owner's copy predates the password key cannot be re-sealed.
        const legacy = (await owner('driveRotateNodes', {
            workspaceId: WS,
            targetEpoch: 12,
            granterUserId: USER,
            signers: {},
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    wrappedParentKeyEpoch: 1,
                    keyEnvelope: a.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: a.metadataEnvelope,
                    metadataSigner: USER,
                    metadataSignature: a.metadataSignature,
                    versions: [],
                    shares: [],
                    links: [{ id: LINK, hasPassword: true, secretEnvelope: null }],
                },
            ],
        })) as { nodes: { links: { unsealable?: true }[] }[] };
        expect(legacy.nodes[0]!.links[0]!.unsealable).toBe(true);
    }, 60_000);

    test('a planted record stays unverified through a rotation, and nothing rotates without the trust set', async () => {
        const root = crypto.getRandomValues(new Uint8Array(32));
        const grant = await createWorkspaceGrant(root, USER, WS, 1);
        const identity = await createIdentity(root, USER);
        const owner = await device(USER, root, 'owner');
        await owner('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await owner('identityOpen', { userId: USER, identity });
        const created = (await owner('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'folder',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('Invoices'),
                },
            ],
        })) as { nodes: { keyEnvelope: string; metadataEnvelope: string }[] };
        const b = created.nodes[1]!;
        // Someone holding the folder key renamed B and signed it as themselves, a person
        // the owner never checked; the server serves that signature.
        await sodium.ready;
        const intruder = sodium.crypto_sign_keypair();
        const INTRUDER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
        const plantedSignature = encode(
            await signStatement(
                await metadataStatement(
                    { workspaceId: WS, nodeId: B, kind: 'folder', metadataVersion: 1 },
                    decode(b.metadataEnvelope),
                ),
                intruder.privateKey,
            ),
        );
        const node = {
            id: B,
            kind: 'folder' as const,
            parentId: A,
            parentKeyEpoch: 1,
            keyEpoch: 2,
            wrappedParentKeyEpoch: 1,
            keyEnvelope: b.keyEnvelope,
            metadataVersion: 1,
            metadataEnvelope: b.metadataEnvelope,
            metadataSigner: INTRUDER,
            metadataSignature: plantedSignature,
            versions: [],
            shares: [],
            links: [],
        };
        // Without the trust set the batch is refused whole: nothing is re-signed blind.
        await expect(
            owner('driveRotateNodes', {
                workspaceId: WS,
                targetEpoch: 7,
                granterUserId: USER,
                signers: undefined as never,
                nodes: [node],
            }),
        ).rejects.toThrow(/couldn’t load/);
        const rotated = (
            (await owner('driveRotateNodes', {
                workspaceId: WS,
                targetEpoch: 7,
                granterUserId: USER,
                signers: {},
                nodes: [node],
            })) as { nodes: { metadataEnvelope: string; metadataSignature: string }[] }
        ).nodes[0]!;
        // After the rotation the owner's signature stands on it, but only as re-sealed:
        // reading it back never says verified.
        const [after] = (
            (await owner('driveVerify', {
                workspaceId: WS,
                signers: {},
                nodes: [
                    {
                        id: B,
                        kind: 'folder',
                        metadataVersion: 1,
                        metadataEnvelope: rotated.metadataEnvelope,
                        metadataSigner: USER,
                        metadataSignature: rotated.metadataSignature,
                    },
                ],
            })) as { nodes: { metadata: string }[] }
        ).nodes;
        expect(after!.metadata).toBe('resealed');
        expect(
            await verifyStatement(
                await metadataStatement(
                    { workspaceId: WS, nodeId: B, kind: 'folder', metadataVersion: 1 },
                    decode(rotated.metadataEnvelope),
                ),
                decode(rotated.metadataSignature, 64),
                decode(identity.signingPublicKey, 32),
            ),
        ).toBe(false);
    }, 60_000);

    test('a personal rotation writes exactly what it wrote before: the legacy form, no origin kept, carried or read', async () => {
        const root = crypto.getRandomValues(new Uint8Array(32));
        const grant = await createWorkspaceGrant(root, USER, WS, 1);
        const identity = await createIdentity(root, USER);
        const owner = await device(USER, root, 'owner');
        await owner('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await owner('identityOpen', { userId: USER, identity });
        const created = (await owner('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'folder',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('Maya’s'),
                },
                {
                    id: C,
                    kind: 'folder',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 3,
                    metadata: meta('Mine'),
                },
            ],
        })) as {
            nodes: { keyEnvelope: string; metadataEnvelope: string; metadataSignature: string }[];
        };
        const [, b, c] = created.nodes as [
            unknown,
            (typeof created.nodes)[number],
            (typeof created.nodes)[number],
        ];
        // Maya, an editor the owner checked, wrote B.
        await sodium.ready;
        const maya = sodium.crypto_sign_keypair();
        const MAYA = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
        const ctx = (nodeId: string) => ({
            workspaceId: WS,
            nodeId,
            kind: 'folder' as const,
            metadataVersion: 1,
        });
        const mayaSignature = encode(
            await signStatement(
                await metadataStatement(ctx(B), decode(b.metadataEnvelope)),
                maya.privateKey,
            ),
        );
        const signers = { [MAYA]: { current: encode(maya.publicKey), retired: [] } };
        const ownerKey = decode(identity.signingPublicKey, 32);
        const input = (
            id: string,
            node: { keyEnvelope: string; metadataEnvelope: string },
            keyEpoch: number,
            signer: string,
            signature: string | null,
            metadataRekey: unknown = null,
        ) => ({
            id,
            kind: 'folder' as const,
            parentId: A,
            parentKeyEpoch: 1,
            keyEpoch,
            wrappedParentKeyEpoch: 1,
            keyEnvelope: node.keyEnvelope,
            metadataVersion: 1,
            metadataEnvelope: node.metadataEnvelope,
            metadataSigner: signer,
            metadataSignature: signature,
            metadataRekey: metadataRekey as never,
            versions: [],
            shares: [],
            links: [],
        });
        type Rotated = {
            id: string;
            keyEnvelope: string;
            metadataEnvelope: string;
            metadataSignature: string | null;
            metadataRekey: { originKeyEnvelope: string; signature: string } | null;
            metadataDropOrigin?: true;
            error?: string;
        };
        const rotate = async (targetEpoch: number, nodes: ReturnType<typeof input>[]) => {
            const { nodes: out } = (await owner('driveRotateNodes', {
                workspaceId: WS,
                targetEpoch,
                granterUserId: USER,
                signers,
                nodes,
            })) as { nodes: Rotated[] };
            for (const node of out) if (node.error) throw new Error(node.error);
            await owner('driveRotateCommit', { workspaceId: WS, nodeIds: out.map((n) => n.id) });
            return out;
        };
        const verify = async (node: Rotated, keyEpoch: number, metadataRekey: unknown) =>
            (
                (await owner('driveVerify', {
                    workspaceId: WS,
                    signers,
                    nodes: [
                        {
                            id: node.id,
                            kind: 'folder',
                            metadataVersion: 1,
                            metadataEnvelope: node.metadataEnvelope,
                            metadataSigner: USER,
                            metadataSignature: node.metadataSignature,
                            keyEpoch,
                            metadataRekey: metadataRekey as never,
                        },
                    ],
                })) as { nodes: { metadata: string; metadataRekey?: unknown }[] }
            ).nodes[0]!;

        const [first, mine] = await rotate(7, [
            input(B, b, 2, MAYA, mayaSignature),
            input(C, c, 3, USER, c.metadataSignature),
        ]);
        // Shipped apps stall on a row with an origin (rekeyedFor): none is written here yet.
        for (const node of [first!, mine!]) {
            expect(node.metadataRekey ?? null).toBeNull();
            expect(node.metadataDropOrigin).toBeUndefined();
        }
        // The legacy form as before: a verified record re-signed ordinary, Maya's included.
        const legacyOf = async (node: Rotated) =>
            (await verifyStatement(
                await metadataStatement(ctx(node.id), decode(node.metadataEnvelope)),
                decode(node.metadataSignature!),
                ownerKey,
            ))
                ? 'ordinary'
                : 'other';
        expect(await legacyOf(first!)).toBe('ordinary');
        expect(await legacyOf(mine!)).toBe('ordinary');
        // An origin the server serves on a personal row is neither carried nor dropped.
        const served = {
            origin: {
                envelope: b.metadataEnvelope,
                signerId: MAYA,
                signature: mayaSignature,
                keyEnvelope: first!.keyEnvelope,
            },
            signature: mayaSignature,
        };
        const [second] = await rotate(9, [
            input(B, first!, 7, USER, first!.metadataSignature, served),
        ]);
        expect(second!.metadataRekey ?? null).toBeNull();
        expect(second!.metadataDropOrigin).toBeUndefined();
        expect(await legacyOf(second!)).toBe('ordinary');
        // Nor is it read: the row reads by its legacy columns, as a shipped app reads it.
        const read = await verify(second!, 9, served);
        expect(read).toMatchObject({ metadata: 'verified' });
        expect(read).not.toHaveProperty('metadataRekey');
    }, 60_000);

    test('a rotation re-seals a record with every attribute it had, keys it does not know included', async () => {
        const root = crypto.getRandomValues(new Uint8Array(32));
        const grant = await createWorkspaceGrant(root, USER, WS, 1);
        const identity = await createIdentity(root, USER);
        const owner = await device(USER, root, 'owner');
        await owner('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await owner('identityOpen', { userId: USER, identity });
        const attributes = { colour: 'green', 'zz-later': 'from a newer client' };
        const created = (await owner('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'folder',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: { ...meta('Coloured'), attributes },
                },
            ],
        })) as {
            nodes: { keyEnvelope: string; metadataEnvelope: string; metadataSignature: string }[];
        };
        const [a, b] = created.nodes as [
            (typeof created.nodes)[number],
            (typeof created.nodes)[number],
        ];
        const { nodes: rotated } = (await owner('driveRotateNodes', {
            workspaceId: WS,
            targetEpoch: 7,
            granterUserId: USER,
            signers: {},
            nodes: [
                {
                    id: B,
                    kind: 'folder',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    wrappedParentKeyEpoch: 1,
                    keyEnvelope: b.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: b.metadataEnvelope,
                    metadataSigner: USER,
                    metadataSignature: b.metadataSignature,
                    versions: [],
                    shares: [],
                    links: [],
                },
            ],
        })) as {
            nodes: { id: string; keyEnvelope: string; metadataEnvelope: string; error?: string }[];
        };
        expect(rotated[0]!.error).toBeUndefined();
        // Re-sealed under the fresh key, not the old bytes passed through.
        expect(rotated[0]!.metadataEnvelope).not.toBe(b.metadataEnvelope);
        await owner('driveRotateCommit', { workspaceId: WS, nodeIds: [B] });
        // Another device of the account reads the rotated record from its envelopes alone.
        const reader = await device(USER, root, 'reader');
        await reader('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        const { nodes } = (await reader('driveOpenNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    keyEnvelope: a.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: a.metadataEnvelope,
                },
                {
                    id: B,
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 7,
                    keyEnvelope: rotated[0]!.keyEnvelope,
                    metadataVersion: 1,
                    metadataEnvelope: rotated[0]!.metadataEnvelope,
                },
            ],
        })) as { nodes: { id: string; metadata?: unknown; error?: string }[] };
        expect(nodes[1]).toEqual({
            id: B,
            metadata: { ...meta('Coloured'), attributes },
            content: null,
        });
    }, 60_000);

    test('a rotation keeps a copy saved from a link saved only when it verified as saved', async () => {
        const root = crypto.getRandomValues(new Uint8Array(32));
        const grant = await createWorkspaceGrant(root, USER, WS, 1);
        const identity = await createIdentity(root, USER);
        const owner = await device(USER, root, 'owner');
        await owner('driveOpenWorkspace', { userId: USER, workspaceId: grant.workspaceId, grant });
        await owner('identityOpen', { userId: USER, identity });
        const created = (await owner('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: A,
                    kind: 'folder',
                    parentId: WS,
                    parentKeyEpoch: 1,
                    keyEpoch: 1,
                    metadata: meta('Drive'),
                },
                {
                    id: B,
                    kind: 'folder',
                    parentId: A,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata: meta('Saved from a link'),
                },
            ],
        })) as { nodes: { keyEnvelope: string; metadataEnvelope: string }[] };
        const b = created.nodes[1]!;
        const statement = {
            workspaceId: WS,
            nodeId: B,
            kind: 'folder' as const,
            metadataVersion: 1,
        };
        const signingKey = await openIdentitySigningKey(root, USER, identity);
        const savedByOwner = encode(
            await signStatement(
                await metadataSavedStatement(statement, decode(b.metadataEnvelope)),
                signingKey,
            ),
        );
        await sodium.ready;
        const stranger = sodium.crypto_sign_keypair();
        const savedByStranger = encode(
            await signStatement(
                await metadataSavedStatement(statement, decode(b.metadataEnvelope)),
                stranger.privateKey,
            ),
        );
        const node = (signer: string, signature: string) => ({
            id: B,
            kind: 'folder' as const,
            parentId: A,
            parentKeyEpoch: 1,
            keyEpoch: 2,
            wrappedParentKeyEpoch: 1,
            keyEnvelope: b.keyEnvelope,
            metadataVersion: 1,
            metadataEnvelope: b.metadataEnvelope,
            metadataSigner: signer,
            metadataSignature: signature,
            versions: [],
            shares: [],
            links: [],
        });
        const STRANGER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
        const verdictAfter = async (signer: string, signature: string, targetEpoch: number) => {
            const rotated = (
                (await owner('driveRotateNodes', {
                    workspaceId: WS,
                    targetEpoch,
                    granterUserId: USER,
                    signers: {},
                    nodes: [node(signer, signature)],
                })) as { nodes: { metadataEnvelope: string; metadataSignature: string }[] }
            ).nodes[0]!;
            const [after] = (
                (await owner('driveVerify', {
                    workspaceId: WS,
                    signers: {},
                    nodes: [
                        {
                            ...statement,
                            id: B,
                            metadataEnvelope: rotated.metadataEnvelope,
                            metadataSigner: USER,
                            metadataSignature: rotated.metadataSignature,
                        },
                    ],
                })) as { nodes: { metadata: string }[] }
            ).nodes;
            return after!.metadata;
        };
        // Saved by the owner: it reads as saved before, and stays saved through the rotation.
        expect(await verdictAfter(USER, savedByOwner, 7)).toBe('saved-from-link');
        // "Saved" by someone the owner never checked: that is an unknown signer, so re-sealed.
        expect(await verdictAfter(STRANGER, savedByStranger, 8)).toBe('resealed');
    }, 60_000);

    /*
     * A key change passes what doesn't open for good, and tries anything else again. Told apart
     * wrongly, an item someone can still open keeps the keys of the person who was stopped.
     */
    test('says what of a node fails its authentication, and nothing of one it couldn’t try', async () => {
        const root = crypto.getRandomValues(new Uint8Array(32));
        const grant = await createWorkspaceGrant(root, USER, WS, 1);
        const identity = await createIdentity(root, USER);
        const unlocked = async (name: string) => {
            const call = await device(USER, root, name);
            await call('driveOpenWorkspace', { userId: USER, workspaceId: WS, grant });
            await call('identityOpen', { userId: USER, identity });
            return call;
        };
        const { nodes: made } = (await (
            await unlocked('maker')
        )('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                { id: A, parentId: WS, parentKeyEpoch: 1, keyEpoch: 1 },
                { id: B, parentId: A, parentKeyEpoch: 1, keyEpoch: 2 },
            ].map((node) => ({ ...node, kind: 'folder' as const, metadata: meta('a name') })),
        })) as { nodes: { keyEnvelope: string; metadataEnvelope: string }[] };
        const [a, b] = made as [(typeof made)[number], (typeof made)[number]];
        const noise = (length: number) => encode(crypto.getRandomValues(new Uint8Array(length)));
        const version = (contentSuite: number) => ({
            id: VERSION,
            objectId: OBJECT,
            contentKeyEnvelope: noise(84),
            contentSuite,
            plaintextSize: 5,
            signer: null,
            signature: null,
        });
        const rowA = {
            id: A,
            parentId: WS,
            parentKeyEpoch: 1,
            keyEpoch: 1,
            metadataVersion: 1,
            ...a,
        };
        const rowB = {
            id: B,
            parentId: A,
            parentKeyEpoch: 1,
            keyEpoch: 2,
            metadataVersion: 1,
            ...b,
        };
        const aKey = await openNodeKey(
            decode(a.keyEnvelope, 72),
            await openWorkspaceKey(root, USER, grant),
            { workspaceId: WS, nodeId: A, parentId: WS, parentKeyEpoch: 1, keyEpoch: 1 },
        );
        const bKey = await openNodeKey(decode(b.keyEnvelope, 72), aKey, {
            workspaceId: WS,
            nodeId: B,
            parentId: A,
            parentKeyEpoch: 1,
            keyEpoch: 2,
        });
        /* `text`, a byte a character, sealed as B's name under B's own key. */
        const sealedAs = async (text: string) => {
            const nonce = crypto.getRandomValues(new Uint8Array(24));
            const context = metadataContext({ workspaceId: WS, nodeId: B, metadataVersion: 1 });
            const plain = Uint8Array.from(text, (character) => character.charCodeAt(0));
            const sealed = await encryptKey(plain, bKey, nonce, context);
            return encode(Uint8Array.from([...nonce, ...sealed]));
        };
        const told = async (changed: object, parentOpen = true) => {
            // A device of its own each time: a key held from before would hide a bad envelope.
            const call = await unlocked(crypto.randomUUID());
            if (parentOpen) await call('driveOpenNodes', { workspaceId: WS, nodes: [rowA] });
            const { nodes } = (await call('driveRotateNodes', {
                workspaceId: WS,
                targetEpoch: 9,
                granterUserId: USER,
                signers: {},
                nodes: [
                    {
                        ...rowB,
                        kind: 'folder',
                        wrappedParentKeyEpoch: 1,
                        metadataSigner: null,
                        metadataSignature: null,
                        versions: [],
                        shares: [],
                        links: [],
                        ...changed,
                    },
                ],
            })) as { nodes: { error?: string; unopened?: string }[] };
            return nodes[0]!.error === undefined ? 're-keyed' : (nodes[0]!.unopened ?? 'not said');
        };
        expect(await told({})).toBe('re-keyed');
        expect(await told({ keyEnvelope: noise(72) })).toBe('key');
        expect(await told({ metadataEnvelope: noise(24 + 256 + 16) })).toBe('name');
        // Sealed with its own key, by an editor who holds it, and no name to anyone.
        for (const text of ['\xff', 'not JSON', '[]', '{"name":""}', '{"name":"a","name":"b"}'])
            expect(await told({ metadataEnvelope: await sealedAs(text) })).toBe('name');
        // Attributes a later version may write aren't taken for damage: sealed again as they are.
        const later = await sealedAs('{"name":"a","attributes":[]}');
        expect(await told({ metadataEnvelope: later })).toBe('re-keyed');
        // One an earlier key change carried goes along again, and is never tried.
        const marked = { metadataEnvelope: noise(24 + 256 + 16), metadataUnopened: true };
        expect(await told(marked)).toBe('re-keyed');
        expect(await told({ versions: [version(3)] })).toBe('version');
        // The folder above not opened here yet, and a file stored in a later format.
        expect(await told({}, false)).toBe('not said');
        expect(await told({ versions: [version(99)] })).toBe('not said');

        // A listing says it too: what is under a folder whose own key doesn't open isn't tried.
        const reader = await unlocked('reader');
        const listed = async (row: object) => {
            const { nodes } = (await reader('driveOpenNodes', {
                workspaceId: WS,
                nodes: [rowA, { ...rowB, ...row }],
            })) as { nodes: { unopened?: string }[] };
            return nodes[1]!.unopened;
        };
        expect(await listed({ keyEnvelope: noise(72) })).toBe('key');
        expect(await listed({ metadataEnvelope: noise(24 + 256 + 16) })).toBe('name');
        expect(await listed({})).toBeUndefined();
    });

    test('what a look found carries a name nothing opens, or puts the kept one back; junk is no name', async () => {
        const root = crypto.getRandomValues(new Uint8Array(32));
        const grant = await createWorkspaceGrant(root, USER, WS, 1);
        const identity = await createIdentity(root, USER);
        const call = await device(USER, root, 'owner');
        await call('driveOpenWorkspace', { userId: USER, workspaceId: WS, grant });
        await call('identityOpen', { userId: USER, identity });
        const { nodes: made } = (await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                { id: A, parentId: WS, parentKeyEpoch: 1, keyEpoch: 1 },
                { id: B, parentId: A, parentKeyEpoch: 1, keyEpoch: 2 },
            ].map((node) => ({ ...node, kind: 'folder' as const, metadata: meta('Plans') })),
        })) as { nodes: { keyEnvelope: string; metadataEnvelope: string }[] };
        const [a, b] = made as [(typeof made)[number], (typeof made)[number]];
        const aKey = await openNodeKey(
            decode(a.keyEnvelope, 72),
            await openWorkspaceKey(root, USER, grant),
            { workspaceId: WS, nodeId: A, parentId: WS, parentKeyEpoch: 1, keyEpoch: 1 },
        );
        const bAt = { workspaceId: WS, nodeId: B, parentId: A, parentKeyEpoch: 1, keyEpoch: 2 };
        const bKey = await openNodeKey(decode(b.keyEnvelope, 72), aKey, bAt);
        /* Junk sealed under B's own key at version 2, as an editor who has it could seal it. */
        const nonce = crypto.getRandomValues(new Uint8Array(24));
        const junk = encode(
            Uint8Array.from([
                ...nonce,
                ...(await encryptKey(
                    new TextEncoder().encode('no name at all'.padEnd(256)),
                    bKey,
                    nonce,
                    metadataContext({ workspaceId: WS, nodeId: B, metadataVersion: 2 }),
                )),
            ]),
        );
        const node = (
            changeSeq: number,
            names: { metadataVersion: number; metadataEnvelope: string }[],
        ) => ({
            node: {
                id: B,
                parentId: A,
                keyEpoch: 2,
                parentKeyEpoch: 1,
                keyEnvelope: b.keyEnvelope,
                prevKeyEnvelope: null,
                prevKeyEpoch: null,
                prevParentKeyEpoch: null,
                metadataVersion: 2,
                metadataEnvelope: junk,
                trashedAt: null,
                changeSeq,
                envelopeSuite: 1,
            },
            needsNewKeys: false,
            keys: [],
            names: names.map((name) => ({ ...name, keyEpoch: 2 })),
            versions: [],
        });
        const folder = {
            node: {
                id: A,
                parentId: null,
                keyEpoch: 1,
                parentKeyEpoch: 1,
                keyEnvelope: a.keyEnvelope,
                prevKeyEnvelope: null,
                prevKeyEpoch: null,
                prevParentKeyEpoch: null,
                metadataVersion: 1,
                metadataEnvelope: a.metadataEnvelope,
                trashedAt: null,
                changeSeq: 1,
                envelopeSuite: 1,
            },
            needsNewKeys: false,
            keys: [],
            names: [],
        };
        const look = (item: ReturnType<typeof node>, forLinks = false) =>
            call('driveLookNodes', {
                workspaceId: WS,
                fresh: true,
                forLinks,
                page: { items: [item], above: [folder], steps: [], cut: false },
            }) as Promise<{ looks: { do: string; name?: unknown }[] }>;
        const rotate = async (changeSeq: number, served: object = {}) => {
            const { nodes } = (await call('driveRotateNodes', {
                workspaceId: WS,
                targetEpoch: 9,
                granterUserId: USER,
                signers: {},
                nodes: [
                    {
                        id: B,
                        kind: 'folder',
                        parentId: A,
                        parentKeyEpoch: 1,
                        keyEpoch: 2,
                        wrappedParentKeyEpoch: 1,
                        keyEnvelope: b.keyEnvelope,
                        metadataVersion: 2,
                        metadataEnvelope: junk,
                        metadataSigner: USER,
                        metadataSignature: null,
                        changeSeq,
                        versions: [],
                        shares: [],
                        links: [],
                        ...served,
                    },
                ],
            })) as {
                nodes: {
                    error?: string;
                    unopened?: string;
                    versions: { contentKeyEnvelope: string; carried?: true }[];
                    keyEnvelope: string;
                    metadataEnvelope: string;
                    metadataCarried?: true;
                    metadataFromKept?: number;
                    metadataSignature: string | null;
                }[];
            };
            await call('driveRotateDrop', { workspaceId: WS, nodeIds: [B] });
            return nodes[0]!;
        };
        // Bytes that decrypt under its own key and are no name don't count as its name.
        expect((await rotate(5)).unopened).toBe('name');

        // A look for links alone leaves the item the key it opened with, whatever else the page names.
        const row = { parentKeyEpoch: 1, metadataVersion: 1 };
        await call('driveOpenNodes', {
            workspaceId: WS,
            nodes: [
                { id: A, parentId: WS, keyEpoch: 1, ...row, ...a },
                { id: B, parentId: A, keyEpoch: 2, ...row, ...b },
            ],
        });
        const swapped = node(4, []);
        swapped.node.keyEnvelope = encode(await wrapNodeKey(generateKey(), aKey, bAt));
        await look(swapped, true);
        const { keyEnvelope } = swapped.node;
        const healthy = { metadataEnvelope: b.metadataEnvelope, metadataVersion: 1, keyEnvelope };
        expect((await rotate(4, healthy)).unopened).toBeUndefined();

        // With the first name kept, that one goes back, at the version after the junk's.
        expect(
            (await look(node(5, [{ metadataVersion: 1, metadataEnvelope: b.metadataEnvelope }])))
                .looks,
        ).toMatchObject([{ do: 'rekey', name: 1 }]);
        // Only once it is said how: a look nobody finished signs nothing.
        expect((await rotate(5)).unopened).toBe('name');
        const back = await rotate(5, { putBackAs: 'resealed' });
        expect(back.metadataFromKept).toBe(1);
        const fresh = await openNodeKey(decode(back.keyEnvelope, 72), aKey, {
            ...bAt,
            keyEpoch: 9,
        });
        const { openMetadata } = await import('./drive/drive');
        const name = await openMetadata(decode(back.metadataEnvelope), fresh, {
            workspaceId: WS,
            nodeId: B,
            metadataVersion: 3,
        });
        expect(name.name).toBe('Plans');
        // Not for an item that has changed since it was looked at.
        expect((await rotate(6)).unopened).toBe('name');

        // With none kept, it goes along as it is, and nothing is signed over it.
        expect((await look(node(7, []))).looks).toMatchObject([{ do: 'rekey', name: 'carried' }]);
        const carried = await rotate(7);
        expect(carried).toMatchObject({ metadataCarried: true, metadataEnvelope: junk });
        expect(carried.metadataSignature).toBeNull();
        // A look for links alone undoes nothing that was decided, and decides nothing itself.
        const kept = [{ metadataVersion: 1, metadataEnvelope: b.metadataEnvelope }];
        await look(node(7, kept), true);
        expect(await rotate(7)).toMatchObject({ metadataCarried: true, metadataEnvelope: junk });
        await look(node(10, kept), true);
        expect((await rotate(10)).unopened).toBe('name');
        // Once marked, never tried again, though its own key opens it.
        const marked = {
            metadataEnvelope: b.metadataEnvelope,
            metadataVersion: 1,
            metadataUnopened: true,
        };
        expect(await rotate(8, marked)).toMatchObject({
            metadataCarried: true,
            metadataEnvelope: b.metadataEnvelope,
        });

        // A version that decrypts and says what no file can be goes over as it is, never dropped.
        const { contentKeyContext } = await import('./drive/drive');
        const record = new Uint8Array(44);
        record.set(crypto.getRandomValues(new Uint8Array(32)));
        new DataView(record.buffer).setBigUint64(32, 2n ** 63n);
        const at = { workspaceId: WS, nodeId: B, versionId: VERSION, objectId: OBJECT, suite: 3 };
        const vNonce = crypto.getRandomValues(new Uint8Array(24));
        const odd = Uint8Array.from([
            ...vNonce,
            ...(await encryptKey(record, bKey, vNonce, contentKeyContext(at))),
        ]);
        const version = {
            id: VERSION,
            objectId: OBJECT,
            contentKeyEnvelope: encode(odd),
            contentSuite: 3,
            plaintextSize: null,
            signer: USER,
            signature: null,
        };
        const named = { metadataEnvelope: b.metadataEnvelope, metadataVersion: 1 };
        const done = await rotate(9, { ...named, versions: [version] });
        const [sealed] = done.versions;
        expect(sealed!.carried).toBeUndefined();
        const { openEnvelopeBytes } = await import('./drive/drive');
        const now = await openNodeKey(decode(done.keyEnvelope, 72), aKey, { ...bAt, keyEpoch: 9 });
        const opened = await openEnvelopeBytes(
            decode(sealed!.contentKeyEnvelope),
            now,
            contentKeyContext(at),
        );
        expect(encode(opened)).toBe(encode(record));
    });
});
