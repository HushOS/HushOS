import { describe, expect, test } from 'vitest';
import { createDeviceKey, rememberAccountKey } from './account/device';
import {
    createIdentity,
    publicIdentity,
    type IdentityEnvelope,
    type IdentityEnvelopeV2,
} from './account/identity';
import {
    createIdentityV3,
    openIdentityV3,
    publicIdentityV3,
    upgradeToV3,
    verifyReplacementLink,
    type AnyIdentityEnvelope,
    type IdentityEnvelopeV3,
} from './account/identity-v3';
import { CONTENT_SUITE } from './drive/drive';
import { packRecordSignature, readRecordSignature } from './drive/record-signature';
import type { ServedHalves } from './drive/row-verdict';
import { recordStatement, type RecordForm, type SignedRecord } from './drive/signed-records';
import { createWorkspaceGrant } from './drive/workspace';
import type { ServedRekey } from './groups/rotation-records';
import { decode, encode } from './primitives/keys';
import { signBatch } from './primitives/signature-batch';
import { metadataStatement, signStatement } from './primitives/signatures';
import { createCryptoSession, type CryptoRequests, type CryptoResults } from './session';
import { pinKeysOfServed } from './trust/pins';
import { signedFile as storedFile } from './testing';

/*
 * An account whose own identity is on version 3, on a device that did not make
 * the upgrade: it reads the identity as the server keeps it, with the version 2
 * one in its history. What it must still do is everything it did before.
 */

const OWNER = 'a1a1a1a1-0000-4000-8000-000000000001';
const GUEST = 'b2b2b2b2-0000-4000-8000-000000000002';
const WS = 'c3c3c3c3-0000-4000-8000-000000000003';
const FOLDER = 'd4d4d4d4-0000-4000-8000-000000000004';
const at = { workspaceId: WS, nodeId: FOLDER, keyEpoch: 1 };

type Call = <K extends keyof CryptoRequests>(
    operation: K,
    input: CryptoRequests[K],
) => Promise<CryptoResults[K]>;

async function unlocked(userId: string, root: Uint8Array<ArrayBuffer>) {
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(root, deviceKey, {
        userId,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId: 'device',
    });
    const session = createCryptoSession();
    let id = 0;
    const call: Call = (operation, input) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0]) as Promise<never>;
    await call('restore', { deviceKey, bundle });
    /* Locked, and unlocked again by the same account. */
    const relock = async () => {
        session.reset();
        await call('restore', { deviceKey, bundle });
    };
    return Object.assign(call, { relock });
}

async function account(userId: string) {
    const root = crypto.getRandomValues(new Uint8Array(32));
    const old = (await createIdentity(root, userId)) as IdentityEnvelopeV2;
    const { identity: now, link } = await upgradeToV3(root, userId, old);
    const open = async (identity: AnyIdentityEnvelope, history: AnyIdentityEnvelope[] = []) => {
        const call = await unlocked(userId, root);
        const opened = await call('identityOpen', { userId, identity, history });
        return Object.assign(call, { opened });
    };
    return { userId, root, old, now, link, open };
}

/* `who`'s device with a folder of theirs open. */
async function withFolder(who: Awaited<ReturnType<typeof account>>, call: Call) {
    const grant = await createWorkspaceGrant(who.root, who.userId, WS, 1);
    await call('driveOpenWorkspace', { userId: who.userId, workspaceId: WS, grant });
    await call('driveCreateNodes', {
        workspaceId: WS,
        nodes: [
            {
                id: FOLDER,
                kind: 'folder',
                parentId: WS,
                parentKeyEpoch: 1,
                keyEpoch: 1,
                metadata: { name: 'Project', mime: null, size: null, modified: null },
            },
        ],
    });
}

describe('an account from before version 2', () => {
    test.each([true, false])(
        'comes to the same keys on every device, with ML-KEM: %s',
        async (kem) => {
            const { root, old } = await account(OWNER);
            const { mlDsa: _m, keysSignature: _k, ...rest } = old;
            const first = { ...rest, version: 1 as const, kem: kem ? rest.kem : null };
            const device = async () => {
                const call = await unlocked(OWNER, root);
                const { identity } = await call('identityUpgrade', {
                    userId: OWNER,
                    identity: first,
                });
                return (await call('identityUpgradeV3', { userId: OWNER, identity })).identity;
            };
            const [laptop, phone] = [await device(), await device()];
            expect(publicIdentityV3(phone)).toMatchObject({
                encryptionPublicKey: laptop.encryptionPublicKey,
                kemPublicKey: laptop.kem.publicKey,
                mlDsaPublicKey: laptop.mlDsa.publicKey,
            });
        },
    );
});

const share = (
    call: Call,
    to: { encryptionPublicKey: string; kemPublicKey: string; keyVersion: number },
) =>
    call('driveSealShare', {
        ...at,
        granterUserId: OWNER,
        granteeUserId: GUEST,
        granteePublicKey: to.encryptionPublicKey,
        granteeKemPublicKey: to.kemPublicKey,
        granteeKeyVersion: to.keyVersion,
    });

const take = (
    call: Call,
    shareEnvelope: string,
    from: { signingPublicKey: string; mlDsaPublicKey: string; keyVersion: number },
) =>
    call('driveOpenShare', {
        ...at,
        granterUserId: OWNER,
        granteeUserId: GUEST,
        granterKeyVersion: from.keyVersion,
        granterSigningPublicKey: from.signingPublicKey,
        granterMlDsaPublicKey: from.mlDsaPublicKey,
        shareEnvelope,
    });

const flipped = (value: string) => (value[0] === 'A' ? 'B' : 'A') + value.slice(1);

describe('an account’s own version 3 identity', () => {
    test('opens as served, with the keys it replaced still opening what was sealed to them', async () => {
        const [owner, guest] = await Promise.all([account(OWNER), account(GUEST)]);
        const theirs = await owner.open(owner.now, [owner.old]);
        expect(theirs.opened).toEqual({
            keyVersion: 2,
            identityVersion: 3,
            encryptionPublicKey: owner.now.encryptionPublicKey,
            signingPublicKey: owner.old.signingPublicKey,
            mlDsaPublicKey: owner.now.mlDsa.publicKey,
            kemPublicKey: owner.now.kem.publicKey,
            history: [
                {
                    keyVersion: 1,
                    encryptionPublicKey: owner.old.encryptionPublicKey,
                    signingPublicKey: owner.old.signingPublicKey,
                },
            ],
        });
        await withFolder(owner, theirs);
        const from = publicIdentityV3(owner.now);
        // What the owner's new keys sign opens for somebody on either version.
        const toOld = await share(theirs, publicIdentity(guest.old));
        const toNow = await share(theirs, publicIdentityV3(guest.now));
        await take(await guest.open(guest.old), toOld.shareEnvelope, from);
        await take(await guest.open(guest.now, [guest.old]), toNow.shareEnvelope, from);
        // Sealed to the guest's keys from before their upgrade: their history opens it.
        await take(await guest.open(guest.now, [guest.old]), toOld.shareEnvelope, from);
        await expect(
            take(await guest.open(guest.now), toOld.shareEnvelope, from),
        ).rejects.toThrow();
        // And so do version 3 keys the guest has replaced since.
        const later = await (
            await guest.open(guest.now)
        )('identitySucceed', { userId: GUEST, identity: guest.now });
        await take(await guest.open(later.identity, [guest.now]), toNow.shareEnvelope, from);
    });

    test('is not used once a public key or its statement is another', async () => {
        const { open, now, old } = await account(OWNER);
        const other = await account(OWNER);
        const changed: Partial<IdentityEnvelopeV3>[] = [
            { keysSignature: flipped(now.keysSignature) },
            { encryptionPublicKey: other.now.encryptionPublicKey },
            { signingPublicKey: other.now.signingPublicKey },
            { kem: { ...now.kem, publicKey: other.now.kem.publicKey } },
            { mlDsa: { ...now.mlDsa, publicKey: other.now.mlDsa.publicKey } },
        ];
        for (const change of changed)
            await expect(open({ ...now, ...change }, [old])).rejects.toThrow();
        // A version 2 one neither.
        await open(old);
        await expect(open({ ...old, keysSignature: flipped(old.keysSignature) })).rejects.toThrow(
            'Your identity keys do not match.',
        );
        // Nor as one of the earlier ones.
        const next = await (
            await open(now, [old])
        )('identitySucceed', { userId: OWNER, identity: now });
        await open(next.identity, [old, now]);
        for (const change of changed)
            await expect(open(next.identity, [old, { ...now, ...change }])).rejects.toThrow();
    });

    test('never goes back to the version 2 one on a device that opened it', async () => {
        const { open, now, old } = await account(OWNER);
        const call = await open(now, [old]);
        await expect(
            call('identityOpen', { userId: OWNER, identity: old, refresh: true }),
        ).rejects.toThrow('The server sent older sharing keys');
        // Nor to version 2 keys at the same or a later key version.
        const root = crypto.getRandomValues(new Uint8Array(32));
        const later = await createIdentity(root, OWNER, 5);
        await expect(
            call('identityOpen', { userId: OWNER, identity: later, refresh: true }),
        ).rejects.toThrow('The server sent older sharing keys');
    });

    test('is replaced by a version 3 one, under a link contacts follow', async () => {
        const { open, root, now, old } = await account(OWNER);
        const call = await open(now, [old]);
        const { identity, signature } = await call('identitySucceed', {
            userId: OWNER,
            identity: now,
        });
        if (identity.version !== 3) throw new Error('Expected a version 3 identity.');
        await openIdentityV3(root, OWNER, identity);
        expect(identity.signingPublicKey).not.toBe(now.signingPublicKey);
        const link = {
            oldKeyVersion: 2,
            newKeyVersion: 3,
            oldEncryptionPublicKey: now.encryptionPublicKey,
            oldSigningPublicKey: now.signingPublicKey,
            oldMlDsaPublicKey: now.mlDsa.publicKey,
            newEncryptionPublicKey: identity.encryptionPublicKey,
            newSigningPublicKey: identity.signingPublicKey,
            newMlDsaPublicKey: identity.mlDsa.publicKey,
            newKemPublicKey: identity.kem.publicKey,
            signature,
        };
        const signer = {
            signingPublicKey: now.signingPublicKey,
            mlDsaPublicKey: now.mlDsa.publicKey,
        };
        expect(await verifyReplacementLink(OWNER, link, signer)).toBe(true);
        // The version 2 one is not the identity this device has open any more.
        await expect(
            call('identitySucceed', { userId: OWNER, identity: old as IdentityEnvelope }),
        ).rejects.toThrow();
    });
});

/* What somebody else wrote, as this person's device reads it: by a pin, and by the keys the server hands out. */
describe('names signed in either version', () => {
    const envelope = encode(crypto.getRandomValues(new Uint8Array(80)));
    const statement = {
        workspaceId: WS,
        nodeId: FOLDER,
        kind: 'folder' as const,
        metadataVersion: 1,
    };
    const row = (metadataSigner: string | null, signature: Uint8Array) => ({
        id: FOLDER,
        kind: 'folder' as const,
        metadataVersion: 1,
        metadataEnvelope: envelope,
        metadataSigner,
        metadataSignature: encode(signature),
        versions: [],
    });
    type Who = Awaited<ReturnType<typeof account>>;
    const signingKey = async (who: Who, identity: IdentityEnvelopeV3) =>
        (await openIdentityV3(who.root, who.userId, identity)).signingKey;
    const inOne = async (who: Who, identity: IdentityEnvelopeV3) =>
        row(
            who.userId,
            await signStatement(
                await metadataStatement(statement, decode(envelope)),
                await signingKey(who, identity),
            ),
        );
    /* `by`: whose key signs it, the writer's own unless it is forged. */
    const inTwo = async (
        who: Who,
        identity: IdentityEnvelopeV3,
        by: { who: Who; identity: IdentityEnvelopeV3 } = { who, identity },
    ) => {
        const writer = {
            kind: 'account' as const,
            userId: who.userId,
            keyVersion: identity.keyVersion,
        };
        const signed = {
            record: 'metadata' as const,
            statement,
            envelope: decode(envelope),
        };
        const message = await recordStatement(signed, { form: 'written', writer });
        return row(
            who.userId,
            packRecordSignature({
                form: 'written',
                writer: 'account',
                version: identity.keyVersion,
                linkId: null,
                originVersion: null,
                held: false,
                signature: await signStatement(message, await signingKey(by.who, by.identity)),
            }),
        );
    };
    /* A pin of these keys, as signersFromPins hands it on. */
    const pinned = async (identity: IdentityEnvelope | IdentityEnvelopeV3) => ({
        current: identity.signingPublicKey,
        retired: [],
        pin: await pinKeysOfServed(
            (identity.version === 3 ? publicIdentityV3 : publicIdentity)(
                identity as never,
            ) as never,
            'verified',
        ),
    });
    /* An account that began on version 3. */
    async function beginner(userId: string) {
        const who = await account(userId);
        const now = await createIdentityV3(who.root, userId);
        return { ...who, now };
    }
    const read = async (
        call: Call,
        node: Awaited<ReturnType<typeof inTwo>>,
        signers: CryptoRequests['driveVerify']['signers'] = {},
        writers?: CryptoRequests['driveVerify']['writers'],
    ) =>
        (await call('driveVerify', { workspaceId: WS, signers, nodes: [node], writers })).nodes[0]!
            .metadata;

    test('version 2 is held to the pair of keys a pin and a checked link give, and never good by one half', async () => {
        const [owner, guest] = await Promise.all([account(OWNER), account(GUEST)]);
        const call = await guest.open(guest.now, [guest.old]);
        const signers = { [OWNER]: await pinned(owner.old) };
        const writers = [
            {
                id: OWNER,
                mlDsaPublicKey: owner.now.mlDsa.publicKey,
                links: [{ kind: 'upgrade' as const, ...owner.link }],
            },
        ];
        const [good, forged] = [
            await inTwo(owner, owner.now),
            await inTwo(owner, owner.now, { who: guest, identity: guest.now }),
        ];
        expect(await read(call, good, signers, writers)).toBe('unchecked');
        expect(await read(call, forged, signers, writers)).toBe('bad-signature');
        // Without the owner's keys neither is told from the other, and nobody is accused.
        expect(await read(call, forged, signers)).toBe('unchecked');
        expect(await read(call, forged, signers, [{ ...writers[0]!, links: [] }])).toBe(
            'unchecked',
        );
        // The server's word for the keys of somebody nobody here knows is no reason to trust them.
        expect(await read(call, good, {}, writers)).toBe('unknown-signer');
        // What an upgraded person signed before goes on as it was.
        expect(await read(call, await inOne(owner, owner.now), signers, writers)).toBe('verified');
    });

    test('one’s own are read by the keys open here, the server’s answer about oneself never', async () => {
        const [me, other] = await Promise.all([account(OWNER), account(GUEST)]);
        const call = await me.open(me.now, [me.old]);
        const { identity } = await call('identitySucceed', { userId: OWNER, identity: me.now });
        const next = identity as IdentityEnvelopeV3;
        await call('identityOpen', {
            userId: OWNER,
            identity: next,
            history: [me.old, me.now],
            refresh: true,
        });
        const signers = { [OWNER]: await pinned(other.now) };
        const lies = [{ id: OWNER, mlDsaPublicKey: other.now.mlDsa.publicKey, links: [] }];
        for (const [keys, forger] of [
            [next, me.now],
            [me.now, next],
        ] as const) {
            expect(await read(call, await inTwo(me, keys), signers, lies)).toBe('unchecked');
            expect(
                await read(
                    call,
                    await inTwo(me, keys, { who: me, identity: forger }),
                    signers,
                    lies,
                ),
            ).toBe('bad-signature');
        }
        // The replacement never signed version 1, and the keys before it did.
        expect(await read(call, await inOne(me, next))).toBe('bad-signature');
        expect(await read(call, await inOne(me, me.now))).toBe('retired-key');
    });

    test('version 1 under the name of somebody who began on version 3 isn’t theirs, once that is known', async () => {
        const [him, guest] = await Promise.all([beginner(OWNER), account(GUEST)]);
        const call = await guest.open(guest.now, [guest.old]);
        const signers = { [OWNER]: await pinned(him.now) };
        const writers = [{ id: OWNER, mlDsaPublicKey: him.now.mlDsa.publicKey, links: [] }];
        const old = await inOne(him, him.now);
        expect(await read(call, old, signers, writers)).toBe('bad-signature');
        // A helper is told whose keys those are, and reads the same.
        const self = await call('driveOwnSigner', { workspaceId: WS, signers, writers });
        const helper = createCryptoSession();
        const asked = (nodes: unknown[]) =>
            helper.handle({
                id: 1,
                operation: 'driveVerifyAs',
                input: { workspaceId: WS, signers, self, nodes: nodes as never },
            }) as Promise<CryptoResults['driveVerifyAs']>;
        expect((await asked([old])).nodes[0]!.metadata).toBe('bad-signature');
        // One cut short is no reason to refuse the rest: it is wrong, as it always was.
        const cut = { ...old, metadataSignature: old.metadataSignature.slice(0, 40) };
        expect((await asked([cut])).nodes[0]!.metadata).toBe('bad-signature');
        // It knows no pairs, so it answers nothing about version 2.
        await expect(asked([await inTwo(him, him.now)])).rejects.toThrow(/version 2/);
        // Until somebody has said so, it reads as it always did.
        expect(await read(call, old, signers)).toBe('verified');
        // The pin says so by itself, and then nobody is asked, here or in a helper.
        const noted = {
            [OWNER]: { ...signers[OWNER]!, onlyVersion2: [him.now.signingPublicKey] },
        };
        expect(await read(call, old, noted)).toBe('bad-signature');
        const alone = await call('driveOwnSigner', { workspaceId: WS, signers: noted });
        const { nodes } = (await helper.handle({
            id: 2,
            operation: 'driveVerifyAs',
            input: { workspaceId: WS, signers: noted, self: alone, nodes: [old] },
        })) as CryptoResults['driveVerifyAs'];
        expect(nodes[0]!.metadata).toBe('bad-signature');
        // What the server's keys show is added to what the pin notes, and takes nothing away.
        const former = await createIdentityV3(him.root, OWNER);
        const keys = { ...signers[OWNER]!, retired: [former.signingPublicKey] };
        const both = { [OWNER]: { ...keys, onlyVersion2: [former.signingPublicKey] } };
        const byFormer = await inOne(him, former);
        expect(await read(call, byFormer, { [OWNER]: keys }, writers)).toBe('retired-key');
        expect(await read(call, byFormer, both, writers)).toBe('bad-signature');
        expect(await read(call, old, both, writers)).toBe('bad-signature');
    });

    test('one a later app signed is said to be that, whoever it names', async () => {
        const [owner, guest] = await Promise.all([account(OWNER), account(GUEST)]);
        const call = await guest.open(guest.now, [guest.old]);
        const one = await inTwo(owner, owner.now);
        const signature = decode(one.metadataSignature);
        signature[0] = 3;
        const later = { ...one, metadataSignature: encode(signature) };
        expect(await read(call, later, { [OWNER]: await pinned(owner.now) })).toBe('newer-app');
        expect(await read(call, later)).toBe('newer-app');
    });
});

/* A file whose name and version its owner signed in version 2, written again by their device. */
describe('a file signed in version 2, copied or given new keys', () => {
    type Signed = { name: string; version: string; halves: ServedHalves };
    const [FILE, VERSION, OBJECT] = [
        'e5e5e5e5-0000-4000-8000-000000000005',
        'f6f6f6f6-0000-4000-8000-000000000006',
        'a7a7a7a7-0000-4000-8000-000000000007',
    ];
    const [COPY, COPY_VERSION] = [
        'b8b8b8b8-0000-4000-8000-000000000008',
        'c9c9c9c9-0000-4000-8000-000000000009',
    ];
    const metadata = { name: 'notes.txt', mime: null, size: 100, modified: null };

    /* `theirs`: of somebody who may edit there, and the file's owner is on version 2 keys. `contentSuite`: how it is stored. */
    async function signedFile(theirs = false, contentSuite = CONTENT_SUITE) {
        const owner = await account(OWNER);
        const call = theirs
            ? await owner.open(owner.old)
            : await owner.open(owner.now, [owner.old]);
        const writer = theirs ? await account(GUEST) : owner;
        const signers: CryptoRequests['driveVerify']['signers'] = theirs
            ? {
                  [GUEST]: {
                      current: writer.now.signingPublicKey,
                      retired: [],
                      pin: await pinKeysOfServed(publicIdentityV3(writer.now) as never, 'verified'),
                  },
              }
            : {};
        const writers = theirs
            ? [
                  {
                      id: GUEST,
                      mlDsaPublicKey: publicIdentityV3(writer.now).mlDsaPublicKey,
                      links: [],
                  },
              ]
            : [];
        await withFolder(owner, call);
        const { nodes } = await call('driveCreateNodes', {
            workspaceId: WS,
            nodes: [
                {
                    id: FILE,
                    kind: 'file',
                    parentId: FOLDER,
                    parentKeyEpoch: 1,
                    keyEpoch: 2,
                    metadata,
                },
            ],
        });
        const prepared = await call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: FILE,
            keyEpoch: 2,
            versionId: VERSION,
            objectId: OBJECT,
            plaintextSize: 100,
        });
        const { keyEnvelope, metadataEnvelope } = nodes[0]!;
        // No device stores one in suite 4 yet, so that one is made beside the session, under the file's key.
        const { nodeKey } = await call('driveExportKeys', {
            workspaceId: WS,
            nodeId: FILE,
            version: null,
        });
        const stored =
            contentSuite === CONTENT_SUITE
                ? null
                : await storedFile(
                      { workspaceId: WS, nodeId: FILE, versionId: VERSION, objectId: OBJECT },
                      decode(nodeKey),
                      new Uint8Array(100),
                  );
        const contentKeyEnvelope = stored?.envelope ?? prepared.contentKeyEnvelope;
        const ofRow = stored ? { contentRoot: stored.root } : {};
        const records: SignedRecord[] = [
            {
                record: 'metadata',
                statement: { workspaceId: WS, nodeId: FILE, kind: 'file', metadataVersion: 1 },
                envelope: decode(metadataEnvelope),
            },
            {
                record: 'version',
                statement: {
                    workspaceId: WS,
                    nodeId: FILE,
                    versionId: VERSION,
                    objectId: OBJECT,
                    contentSuite,
                },
                envelope: decode(contentKeyEnvelope),
                bytes: stored ? { root: stored.root } : 'unread',
            },
        ];
        const keys = await openIdentityV3(writer.root, writer.userId, writer.now);
        /* Both records signed in one batch, as rows have them, and the halves as the server hands them out. */
        const sign = async (form: Exclude<RecordForm, 'rekeyed'>) => {
            const { keyVersion } = writer.now;
            const by = { kind: 'account' as const, userId: writer.userId, keyVersion };
            const messages = await Promise.all(
                records.map((record) => recordStatement(record, { form, writer: by })),
            );
            const batch = await signBatch(messages, by, keys.mlDsaSecretKey);
            const eds = await Promise.all(
                messages.map((message) => signStatement(message, keys.signingKey)),
            );
            const [name, version] = eds.map((signature) =>
                encode(
                    packRecordSignature({
                        form,
                        writer: 'account',
                        version: keyVersion,
                        linkId: null,
                        originVersion: null,
                        held: false,
                        signature,
                    }),
                ),
            );
            const halves: ServedHalves = {
                batches: [{ count: 2, signature: encode(batch.signature) }],
                records: await Promise.all(
                    eds.map(async (signature, index) => ({
                        id: encode(
                            new Uint8Array(
                                await crypto.subtle.digest('SHA-256', signature.slice()),
                            ),
                        ),
                        batch: 0,
                        index,
                        path: encode(batch.places[index]!.path),
                    })),
                ),
            };
            return { name: name!, version: version!, halves };
        };
        const read = async (
            id: string,
            versionId: string,
            row: {
                metadataEnvelope: string;
                contentKeyEnvelope: string;
                name: string | null;
                version: string | null;
                /* What a key change kept of both, and signed. */
                rekeys?: { name: ServedRekey | null; version: ServedRekey | null };
            },
            halves?: ServedHalves,
            root: { contentRoot?: string } = ofRow,
        ) => {
            const { nodes: checked } = await call('driveVerify', {
                workspaceId: WS,
                signers,
                writers,
                halves,
                nodes: [
                    {
                        id,
                        kind: 'file',
                        metadataVersion: 1,
                        metadataEnvelope: row.metadataEnvelope,
                        metadataSigner: writer.userId,
                        metadataSignature: row.name,
                        metadataRekey: row.rekeys?.name ?? null,
                        ...(row.rekeys ? { keyEpoch: 9 } : {}),
                        versions: [
                            {
                                id: versionId,
                                objectId: OBJECT,
                                contentSuite,
                                ...root,
                                contentKeyEnvelope: row.contentKeyEnvelope,
                                signer: writer.userId,
                                signature: row.version,
                                rekey: row.rekeys?.version ?? null,
                            },
                        ],
                    },
                ],
            });
            return [checked[0]!.metadata, checked[0]!.versions[0]!.integrity];
        };
        const listed = ({ name, version }: Signed, halves?: ServedHalves) =>
            read(FILE, VERSION, { metadataEnvelope, contentKeyEnvelope, name, version }, halves);
        /* What the copy's own two records read as. */
        const copied = async (of: Signed, halves?: ServedHalves) => {
            const made = await call('driveCopyFile', {
                workspaceId: WS,
                signers,
                writers,
                halves,
                source: {
                    nodeId: FILE,
                    id: VERSION,
                    objectId: OBJECT,
                    contentKeyEnvelope,
                    contentSuite: CONTENT_SUITE,
                    plaintextSize: null,
                    metadataVersion: 1,
                    metadataEnvelope,
                    metadataSigner: writer.userId,
                    metadataSignature: of.name,
                    signer: writer.userId,
                    signature: of.version,
                },
                node: { id: COPY, parentId: FOLDER, parentKeyEpoch: 1, keyEpoch: 3, metadata },
                versionId: COPY_VERSION,
            });
            // As the request that brings the copy leaves: both are this account's own by then.
            const sent = await call('driveSignatures', {
                signatures: [made.metadataSignature, made.versionSignature],
            });
            if (sent.tooOld) throw new Error('These were made just now.');
            const [name, version] = sent.signatures as [string, string];
            return read(COPY, COPY_VERSION, { ...made, name, version }, sent.halves ?? undefined);
        };
        /* And the file's own, after a key change of it, once: with these halves of what was written. */
        let lastKept: boolean | null = null;
        const rekeyed = async (
            { name, version }: { name: string; version: string | null },
            halves?: ServedHalves,
            /* What its row says it is afterwards, where that is another than before. */
            after?: { contentRoot: string },
        ) => {
            const { nodes: walked } = await call('driveRotateNodes', {
                workspaceId: WS,
                targetEpoch: 9,
                granterUserId: OWNER,
                signers,
                writers,
                nodes: [
                    {
                        id: FILE,
                        kind: 'file',
                        parentId: FOLDER,
                        parentKeyEpoch: 1,
                        wrappedParentKeyEpoch: 1,
                        keyEpoch: 2,
                        keyEnvelope,
                        metadataVersion: 1,
                        metadataEnvelope,
                        metadataSigner: writer.userId,
                        metadataSignature: name,
                        versions: [
                            {
                                id: VERSION,
                                objectId: OBJECT,
                                contentKeyEnvelope,
                                contentSuite,
                                ...ofRow,
                                plaintextSize: null,
                                signer: version && writer.userId,
                                signature: version,
                            },
                        ],
                        shares: [],
                        links: [],
                    },
                ],
            });
            const [node] = walked;
            if (!node || node.error !== undefined) return node?.error;
            const [locked] = node.versions;
            const kept = (
                envelope: string,
                signature: string,
                made: { originKeyEnvelope: string; signature: string } | null | undefined,
            ): ServedRekey | null =>
                made
                    ? {
                          origin: {
                              envelope,
                              signerId: writer.userId,
                              signature,
                              keyEnvelope: made.originKeyEnvelope,
                          },
                          signature: made.signature,
                      }
                    : null;
            const rekeys = {
                name: kept(metadataEnvelope, name, node.metadataRekey),
                version: kept(contentKeyEnvelope, version ?? '', locked!.rekey),
            };
            const own = readRecordSignature(decode(rekeys.version?.signature ?? version ?? name));
            lastKept = own.is === 'v2' && own.form === 'rekeyed' ? own.held : null;
            // Signed by version 2 keys there are none.
            const made = theirs
                ? { batches: [], records: [] }
                : (
                      await call('driveRotateHalves', {
                          signatures: [
                              node.metadataSignature ?? rekeys.name!.signature,
                              locked!.signature ?? rekeys.version!.signature,
                          ],
                      })
                  ).halves!;
            const batches = halves?.batches ?? [];
            const row = {
                metadataEnvelope: node.metadataEnvelope,
                contentKeyEnvelope: locked!.contentKeyEnvelope,
                name: node.metadataSignature,
                version: locked!.signature,
                rekeys,
            };
            await call('driveRotateCommit', { workspaceId: WS, nodeIds: [FILE] });
            const both = {
                batches: [...batches, ...made.batches],
                records: [
                    ...(halves?.records ?? []),
                    ...made.records.map((each) => ({
                        ...each,
                        batch: each.batch + batches.length,
                    })),
                ],
            };
            return read(FILE, VERSION, row, both, after);
        };
        /* What the last key change signed of who wrote the file: that it was good there, if in version 2. */
        const heldGood = () => lastKept;
        const relock = async () => {
            await call.relock();
            await call('identityOpen', {
                userId: OWNER,
                identity: owner.now,
                history: [owner.old],
            });
        };
        return { sign, listed, copied, rekeyed, relock, heldGood };
    }

    test('is what its listing says it is, by the same halves', async () => {
        for (const [form, says] of [
            ['written', 'verified'],
            ['saved', 'saved-from-link'],
            ['resealed', 'resealed'],
        ] as const) {
            const { sign, listed, copied, rekeyed } = await signedFile();
            const signed = await sign(form);
            const both = [says, says];
            expect(await listed(signed, signed.halves)).toEqual(both);
            expect(await copied(signed, signed.halves)).toEqual(both);
            expect(await rekeyed(signed, signed.halves)).toEqual(both);
        }
    });

    test('without a half there is no copy, and a key change goes through and says nothing of it', async () => {
        const { sign, listed, copied } = await signedFile();
        const signed = await sign('written');
        const { batches, records } = signed.halves;
        const part = { batches, records: [records[0]!] };
        /* Another such file's, after its key change. */
        const changed = async (as: (signed: Signed) => Signed, given?: 'all' | 'first') => {
            const file = await signedFile();
            const made = await file.sign('written');
            const [first] = made.halves.records;
            const halves = given === 'all' ? made.halves : { ...made.halves, records: [first!] };
            return file.rekeyed(as(made), given && halves);
        };
        expect(await changed((made) => made)).toEqual(['unchecked', 'unchecked']);
        expect(await listed(signed, part)).toEqual(['verified', 'unchecked']);
        for (const halves of [undefined, part])
            await expect(copied(signed, halves)).rejects.toThrow('couldn’t check who wrote this');
        expect(await changed((made) => made, 'first')).toEqual(['verified', 'unchecked']);
        // In a form of a later app the same.
        const ofLater = (made: Signed) => {
            const later = decode(made.name);
            later[0] = 3;
            return { ...made, name: encode(later) };
        };
        await expect(copied(ofLater(signed), signed.halves)).rejects.toThrow(
            'couldn’t check who wrote this',
        );
        expect(await changed(ofLater, 'all')).toEqual(['resealed', 'verified']);
        // One that is wrong can be told, and is nobody's to vouch for.
        const other = await sign('saved');
        const crossed = { ...signed, name: other.version };
        const halves = {
            batches: [...batches, ...other.halves.batches],
            records: [...records, { ...other.halves.records[1]!, batch: 1 }],
        };
        expect(await copied(crossed, halves)).toEqual(['resealed', 'verified']);
    });

    /* Vouched for again in version 1, it would read as their own writing with nothing of it kept. */
    test('by somebody who upgraded stays theirs, also where keys of version 2 change the file’s', async () => {
        const file = await signedFile(true);
        const signed = await file.sign('written');
        expect(await file.listed(signed, signed.halves)).toEqual(['verified', 'verified']);
        expect(await file.rekeyed(signed, signed.halves)).toEqual(['verified', 'verified']);
        const other = await signedFile(true);
        expect(await other.rekeyed(await other.sign('written'))).toEqual([
            'unchecked',
            'unchecked',
        ]);
    });

    /* Left out of what is signed, its root would stop the key change at this file, and with it everybody's in the folder. */
    test.each([
        ['their own device', false],
        ['a device on version 2 keys, of somebody else’s', true],
    ])(
        'whose stored pieces are signed keeps its writer through a key change by %s',
        async (_, theirs) => {
            const made = async () => {
                const file = await signedFile(theirs, 4);
                return { ...file, signed: await file.sign('written') };
            };
            const { signed, listed, rekeyed, heldGood } = await made();
            expect(await listed(signed, signed.halves)).toEqual(['verified', 'verified']);
            expect(await rekeyed(signed, signed.halves)).toEqual(['verified', 'verified']);
            expect(heldGood()).toBe(theirs ? null : true);
            // What was signed is the root its row had: with another one beside it, it holds no more.
            const other = await made();
            const contentRoot = encode(new Uint8Array(32).fill(7));
            const [name, version] = (await other.rekeyed(other.signed, other.signed.halves, {
                contentRoot,
            })) as [string, string];
            expect(name).toBe('verified');
            expect(version).not.toBe('verified');
            // And one that nobody signed is locked again by this device's word for that alone.
            if (theirs) return;
            const unsigned = await made();
            expect(
                await unsigned.rekeyed(
                    { ...unsigned.signed, version: null },
                    unsigned.signed.halves,
                ),
            ).toEqual(['verified', 'resealed']);
        },
    );

    test('once good needs no half any more, until a lock; one that wasn’t is judged by what comes next', async () => {
        const { sign, listed, copied, relock } = await signedFile();
        const signed = await sign('written');
        const both = ['verified', 'verified'];
        const { signature } = signed.halves.batches[0]!;
        // Neither a missing half nor a wrong one is remembered.
        const wrong = {
            batches: [
                {
                    ...signed.halves.batches[0]!,
                    signature: (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1),
                },
            ],
            records: signed.halves.records,
        };
        expect(await listed(signed)).toEqual(['unchecked', 'unchecked']);
        expect(await listed(signed, wrong)).toEqual(['bad-signature', 'bad-signature']);
        expect(await listed(signed)).toEqual(['unchecked', 'unchecked']);
        expect(await listed(signed, signed.halves)).toEqual(both);
        // Nor does a wrong one take back what was good.
        for (const halves of [undefined, wrong]) {
            expect(await listed(signed, halves)).toEqual(both);
            expect(await copied(signed, halves)).toEqual(both);
        }
        // It is remembered of what was signed, and not of the file or its writer.
        const later = await sign('saved');
        expect(await listed(later)).toEqual(['unchecked', 'unchecked']);
        await relock();
        expect(await listed(signed)).toEqual(['unchecked', 'unchecked']);
    });
});
