import { beforeAll, describe, expect, it } from 'vitest';
import {
    createIdentity,
    openIdentityEncryptionKey,
    openIdentityKemKey,
    publicIdentity,
} from '../account/identity';
import { openIdentityV3, publicIdentityV3, upgradeToV3 } from '../account/identity-v3';
import { decode } from '../primitives/keys';
import { openReportWithAny, sealToOperators } from './reports';

const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const item = { workspaceId: 'ws', nodeId: 'node', keyEpoch: 2, reportId: 'report' };
const page = { workspaceId: 'ws', linkId: 'link', reportId: 'report' };
let key: Uint8Array;
let op: Awaited<ReturnType<typeof operator>>;

async function operator() {
    const root = random(32);
    const old = await createIdentity(root, 'op');
    if (old.version !== 2) throw new Error('A version 2 identity.');
    const { identity } = await upgradeToV3(root, 'op', old);
    const three = await openIdentityV3(root, 'op', identity);
    const halves = (served: { keyVersion: number; encryptionPublicKey: string }) => ({
        keyVersion: served.keyVersion,
        publicKey: decode(served.encryptionPublicKey, 32),
    });
    return {
        two: { userId: 'op', ...publicIdentity(old) },
        three: { userId: 'op', ...publicIdentityV3(identity) },
        // The present identity first, as the worker holds them.
        own: [
            {
                ...halves(identity),
                privateKey: three.encryptionPrivateKey,
                kemSecretKey: three.kemSecretKey,
            },
            {
                ...halves(old),
                privateKey: await openIdentityEncryptionKey(root, 'op', old),
                kemSecretKey: (await openIdentityKemKey(root, 'op', old))!.secretKey,
            },
        ],
    };
}

beforeAll(async () => {
    op = await operator();
    key = random(32);
});

describe.each([
    ['an item', item, page],
    ['the page of a link', page, item],
] as const)('a report of %s', (_, about, otherKind) => {
    /* The lengths are the server's: suite 3 to version 3 keys, and suite 2 to version 2 keys. */
    it.each([
        ['two', 1224],
        ['three', 1704],
    ] as const)(
        'to version %s keys has the one form taken, and opens after an upgrade too',
        async (version, length) => {
            const [sealed] = await sealToOperators(key, [op[version]], about);
            const envelope = decode(sealed!.keyEnvelope);
            expect(envelope).toHaveLength(length);
            const to = { ...about, operatorUserId: 'op' };
            expect(await openReportWithAny(envelope, op.own, to)).toEqual(key);
            await expect(
                openReportWithAny(envelope, op.own, { ...otherKind, operatorUserId: 'op' }),
            ).rejects.toThrow();
            const other = await operator();
            await expect(openReportWithAny(envelope, other.own, to)).rejects.toThrow();
        },
    );

    it.each(['two', 'three'] as const)(
        'seals nothing to version %s keys the operator didn’t state together',
        async (version) => {
            const other = await operator();
            for (const field of ['kemPublicKey', 'encryptionPublicKey', 'keysSignature'] as const)
                await expect(
                    sealToOperators(
                        key,
                        [{ ...op[version], [field]: other[version][field] }],
                        about,
                    ),
                    field,
                ).rejects.toThrow();
        },
    );
});
