import { beforeAll, describe, expect, test } from 'vitest';
import { createDeviceKey, rememberAccountKey } from './account/device';
import { createIdentity, publicIdentity, type IdentityEnvelopeV2 } from './account/identity';
import { openIdentityV3, publicIdentityV3, upgradeToV3 } from './account/identity-v3';
import {
    CONTENT_SUITE,
    metadataContext,
    originOpeningKey,
    rekeyEnvelope,
    sealMetadata,
    sealVersion,
    wrapNodeKey,
    wrapOriginKey,
} from './drive/drive';
import { historyKeyId, sealHistoryEntry, signHistoryList } from './drive/history';
import { packRecordSignature } from './drive/record-signature';
import { digestOf, lineOn } from './drive/ring';
import { edHalf } from './drive/row-verdict';
import { recordStatement, type KeptOrigin } from './drive/signed-records';
import { createWorkspaceGrant, openWorkspaceKey } from './drive/workspace';
import { encode } from './primitives/keys';
import { signBatch } from './primitives/signature-batch';
import { metadataStatement, signStatement } from './primitives/signatures';
import {
    createCryptoSession,
    type CryptoRequests,
    type CryptoResults,
    type DriveSigners,
} from './session';
import { pinKeysOfServed } from './trust/pins';
import type { ServedWriter } from './trust/writer-keys';

/*
 * What a key change leaves behind in a drive of somebody's own once they are on version 3 keys, as a device of theirs
 * reads it: a name it kept with its writer's word, and the list an earlier version has to be on. Contacts' names are
 * held to the cases in drive/version-two-my-files-cases.test.ts.
 */
const OWNER = 'a1a1a1a1-0000-4000-8000-000000000001';
const FRIEND = 'b2b2b2b2-0000-4000-8000-000000000002';
const workspaceId = 'c3c3c3c3-0000-4000-8000-000000000003';
const nodeId = 'd4d4d4d4-0000-4000-8000-000000000004';
const at = { workspaceId, nodeId };
const KEY_EPOCH = 2;
const [oldKey, nodeKey] = [3, 4].map((byte) => new Uint8Array(32).fill(byte)) as [
    Uint8Array,
    Uint8Array,
];

async function account(userId: string) {
    const root = crypto.getRandomValues(new Uint8Array(32));
    const old = (await createIdentity(root, userId)) as IdentityEnvelopeV2;
    const { identity, link } = await upgradeToV3(root, userId, old);
    return {
        userId,
        root,
        old,
        identity,
        link,
        keys: await openIdentityV3(root, userId, identity),
    };
}
type Account = Awaited<ReturnType<typeof account>>;
let owner: Account;
let friend: Account;
beforeAll(async () => {
    [owner, friend] = await Promise.all([account(OWNER), account(FRIEND)]);
});

/* A device of the owner's, on their present keys, with the file's key open. */
async function device() {
    const { userId, root, identity, old } = owner;
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(root, deviceKey, {
        userId,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId: 'device',
    });
    const session = createCryptoSession();
    let id = 0;
    const call = <K extends keyof CryptoRequests>(operation: K, input: CryptoRequests[K]) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0]) as Promise<CryptoResults[K]>;
    await call('restore', { deviceKey, bundle });
    await call('identityOpen', { userId, identity, history: [old] });
    const grant = await createWorkspaceGrant(root, userId, workspaceId, 1);
    await call('driveOpenWorkspace', { userId, workspaceId, grant });
    const parent = { parentId: workspaceId, parentKeyEpoch: 1, keyEpoch: KEY_EPOCH };
    const above = await openWorkspaceKey(root, userId, grant);
    await call('driveOpenNodes', {
        workspaceId,
        nodes: [
            {
                id: nodeId,
                ...parent,
                keyEnvelope: encode(await wrapNodeKey(nodeKey, above, { ...at, ...parent })),
                metadataVersion: 1,
                metadataEnvelope: encode(await named(nodeKey)),
            },
        ],
    });
    return call;
}
const named = (key: Uint8Array) =>
    sealMetadata({ name: 'plans.txt', mime: null, size: 5, modified: null }, key, {
        ...at,
        metadataVersion: 1,
    });

const writerOf = (by: Account) => ({
    kind: 'account' as const,
    userId: by.userId,
    keyVersion: by.identity.keyVersion,
});
/* `message` signed in version 2, as a row has it, with its half as the server hands it out. */
async function signed(by: Account, message: Uint8Array, origin: KeptOrigin | null = null) {
    const batch = await signBatch([message], writerOf(by), by.keys.mlDsaSecretKey);
    const signature = await signStatement(message, by.keys.signingKey);
    const row = packRecordSignature({
        form: origin ? 'rekeyed' : 'written',
        writer: 'account',
        version: by.identity.keyVersion,
        linkId: null,
        originVersion: origin?.writer.kind === 'account' ? origin.writer.keyVersion : null,
        held: origin?.held ?? false,
        signature,
    });
    const id = encode(new Uint8Array(await crypto.subtle.digest('SHA-256', edHalf(row).slice())));
    const { index, path } = batch.places[0]!;
    return { row, half: { id, index, path: encode(path), signature: encode(batch.signature) } };
}
type Signed = Awaited<ReturnType<typeof signed>>;
const halvesOf = (...of: Signed[]) => ({
    batches: of.map(({ half }) => ({ count: 1, signature: half.signature })),
    records: of.map(({ half: { id, index, path } }, batch) => ({ id, batch, index, path })),
});

describe('a name that the owner’s own key change kept', () => {
    /*
     * Written in version `by` and locked again by the present keys. `lost`: with a key that doesn't open what was
     * written, which whoever changed the keys signed for. `forged`: what was written is signed by somebody else.
     */
    async function kept(by: 1 | 2, { lost = false, forged = false } = {}) {
        const statement = { ...at, kind: 'file' as const, metadataVersion: 1 };
        const before = await named(oldKey);
        const now = await rekeyEnvelope(before, oldKey, nodeKey, metadataContext(statement));
        const message = await recordStatement(
            { record: 'metadata', statement, envelope: before },
            { form: 'written', writer: writerOf(owner) },
        );
        const keys = forged ? friend.keys : owner.keys;
        const wrote = by === 2 ? await signed({ ...owner, keys }, message) : null;
        // An upgrade keeps the Ed25519 key, so this is the one they had before it.
        const signature =
            wrote?.row ??
            (await signStatement(
                await metadataStatement(statement, before),
                owner.keys.signingKey,
            ));
        const opening = originOpeningKey(before, lost ? nodeKey : oldKey);
        const keyEnvelope = await wrapOriginKey(opening, nodeKey, {
            ...at,
            keyEpoch: KEY_EPOCH,
            record: { kind: 'metadata', metadataVersion: 1 },
            originEnvelope: before,
        });
        const origin: KeptOrigin = {
            writer: { ...writerOf(owner), keyVersion: by },
            envelope: before,
            signature: edHalf(signature),
            keyEpoch: KEY_EPOCH,
            keyEnvelope,
            held: true,
        };
        const change = await signed(
            owner,
            await recordStatement(
                { record: 'metadata', statement, envelope: now },
                { form: 'rekeyed', writer: writerOf(owner), origin },
            ),
            origin,
        );
        const row = {
            id: nodeId,
            kind: 'file' as const,
            metadataVersion: 1,
            metadataEnvelope: encode(now),
            metadataSigner: OWNER,
            metadataSignature: null,
            keyEpoch: KEY_EPOCH,
            metadataRekey: {
                origin: {
                    envelope: encode(before),
                    signerId: OWNER,
                    signature: encode(signature),
                    keyEnvelope: encode(keyEnvelope),
                },
                signature: encode(change.row),
            },
        };
        return { row, wrote, change };
    }
    type Row = Awaited<ReturnType<typeof kept>>['row'];
    const readAll = async (rows: Row[], ...of: Signed[]) => {
        const call = await device();
        const halves = halvesOf(...of);
        const { nodes } = await call('driveVerify', {
            workspaceId,
            signers: {},
            halves,
            nodes: rows,
        });
        return nodes.map(({ metadata, waits, metadataRekey }) => {
            const { rekeyer, bound, waits: too } = metadataRekey!;
            return [metadata, waits === true, rekeyer, too === true, bound];
        });
    };
    const read = async (row: Row, ...of: Signed[]) => (await readAll([row], ...of))[0];

    test('is theirs, and each of the two signatures waits for its own half', async () => {
        const { row, wrote, change } = await kept(2);
        expect(await read(row, wrote!, change)).toEqual([
            'verified',
            false,
            'verified',
            false,
            true,
        ]);
        expect(await read(row, change)).toEqual(['unchecked', true, 'verified', false, true]);
        expect(await read(row, wrote!)).toEqual(['verified', false, 'unchecked', true, true]);
    });

    test('that doesn’t open isn’t called wrong before the half of whoever kept it so is here', async () => {
        const { row, wrote, change } = await kept(2, { lost: true });
        expect(await read(row, wrote!)).toEqual(['unchecked', true, 'unchecked', true, null]);
        expect(await read(row, wrote!, change)).toEqual([
            'bad-signature',
            false,
            'verified',
            false,
            false,
        ]);
        // One that somebody else signed is wrong whatever comes.
        const other = await kept(2, { forged: true });
        expect(await read(other.row)).toEqual(['bad-signature', false, 'unchecked', true, true]);
    });

    test('that can’t be read takes nothing from the one beside it', async () => {
        const { row, wrote, change } = await kept(2);
        const { metadataRekey: rekey } = row;
        for (const broken of [{ envelope: '!' }, { keyEnvelope: 'A' }]) {
            const origin = { ...rekey.origin, ...broken };
            const other = { ...row, metadataRekey: { ...rekey, origin } };
            expect(await readAll([other, row], wrote!, change)).toEqual([
                ['unchecked', false, 'unchecked', false, null],
                ['verified', false, 'verified', false, true],
            ]);
        }
    });

    test('is theirs also where it was written before they upgraded', async () => {
        const { row, change } = await kept(1);
        expect(await read(row, change)).toEqual(['verified', false, 'verified', false, true]);
    });
});

describe('an earlier version under a past key that was closed with a list of version 2', () => {
    /* A version somebody wrote in version 1, and the key it is under, closed by `by`. */
    async function closed(by: Account, signer = by) {
        const ids = {
            id: 'e5e5e5e5-0000-4000-8000-000000000005',
            objectId: 'f6f6f6f6-0000-4000-8000-000000000006',
        };
        const content = { contentKey: oldKey, plaintextSize: 5, thumbnailBytes: 0 };
        const of = { ...at, versionId: ids.id, objectId: ids.objectId, suite: CONTENT_SUITE };
        const version = {
            ...ids,
            contentSuite: CONTENT_SUITE,
            contentKeyEnvelope: encode(await sealVersion(content, oldKey, of)),
            plaintextSize: null,
            signer: OWNER,
            signature: encode(new Uint8Array(64).fill(1)),
        };
        const keyId = await historyKeyId(oldKey);
        const listed = (await lineOn(version, 2))!;
        const { statement, statementDigest } = await signHistoryList(
            {
                version: 2,
                ...at,
                closes: { key: keyId },
                signer: { userId: by.userId, keyVersion: by.identity.keyVersion },
            },
            1,
            await digestOf(listed),
            by.keys.signingKey,
        );
        const list = await signed({ ...signer, userId: by.userId }, statement);
        const entry = { key: oldKey, list: statementDigest, upgrade: null, reserved: null };
        const pastKey = {
            keyId: encode(keyId),
            keyEnvelope: encode(
                await sealHistoryEntry({ ...at, keyId, keyEpoch: KEY_EPOCH }, nodeKey, entry),
            ),
            keyEpoch: KEY_EPOCH,
            ofEpoch: 1,
            listed: encode(listed),
            signerId: by.userId,
            signerKeyVersion: by.identity.keyVersion,
            signature: encode(list.row),
        };
        return { version: { ...version, pastKey }, list };
    }
    type Closed = Awaited<ReturnType<typeof closed>>;
    async function read(
        { version }: Closed,
        by: { owner?: string; signers?: DriveSigners; writers?: ServedWriter[] },
        ...of: Signed[]
    ) {
        const call = await device();
        const { nodes } = await call('driveVerify', {
            workspaceId,
            signers: {},
            ...by,
            halves: halvesOf(...of),
            nodes: [
                {
                    id: nodeId,
                    kind: 'file',
                    metadataVersion: 1,
                    metadataEnvelope: encode(await named(nodeKey)),
                    metadataSigner: null,
                    metadataSignature: null,
                    keyEpoch: KEY_EPOCH,
                    versions: [version],
                },
            ],
        });
        const { listed, waits } = nodes[0]!.versions[0]!;
        return [listed, waits === true];
    }

    test('is on the owner’s list with its half, and waits for that without', async () => {
        const mine = await closed(owner);
        expect(await read(mine, {}, mine.list)).toEqual(['listed', false]);
        // Its own signature is wrong, which no half changes; what waits is whether it was there.
        expect(await read(mine, {})).toEqual(['unchecked', true]);
        // Somebody else closes no key in a drive that isn't theirs.
        const other = await closed(friend);
        expect(await read(other, {}, other.list)).toEqual(['unlisted', false]);
    });

    test('in a friend’s drive is on theirs, by the keys they are known by', async () => {
        const theirs = await closed(friend);
        const pinned = async (
            keys: ReturnType<typeof publicIdentityV3>,
        ): Promise<DriveSigners> => ({
            [FRIEND]: {
                current: keys.signingPublicKey,
                retired: [],
                pin: await pinKeysOfServed(keys as never, 'verified'),
            },
        });
        const now = publicIdentityV3(friend.identity);
        const signers = await pinned(now);
        const brought = (links: ServedWriter['links']): ServedWriter[] => [
            { id: FRIEND, mlDsaPublicKey: now.mlDsaPublicKey, links },
        ];
        const by = { owner: FRIEND, signers };
        expect(await read(theirs, { ...by, writers: brought([]) }, theirs.list)).toEqual([
            'listed',
            false,
        ]);
        // As a listing has it, which asks for neither half nor key.
        expect(await read(theirs, by)).toEqual(['unchecked', true]);
        // A pin from before they upgraded: a link may lead to the keys it hasn't heard of, and does.
        const before = { ...by, signers: await pinned(publicIdentity(friend.old) as never) };
        expect(await read(theirs, before, theirs.list)).toEqual(['unchecked', true]);
        const writers = brought([{ kind: 'upgrade', ...friend.link }]);
        expect(await read(theirs, { ...before, writers }, theirs.list)).toEqual(['listed', false]);
        // Signed by another's keys in their name.
        const forged = await closed(friend, owner);
        expect(await read(forged, { ...by, writers: brought([]) }, forged.list)).toEqual([
            'unlisted',
            false,
        ]);
    });
});
