import { expect, test } from 'vitest';
import { createRotationSource, rootInput, type RotationDeps } from './rotations';

const AREA = '11111111-1111-4111-8111-111111111111';

/* What a member list change seals again, with the folder's documents answered as `answer` says. */
const read = (answer: unknown) =>
    createRotationSource({
        areaRoot: async () => ({ id: 'root', versions: [], shares: [], links: [], changeSeq: 1 }),
        allocateEpochs: async () => ({ from: 5 }),
        document: async () => answer,
        writers: async () => [],
        walk: async () => {},
    } as unknown as RotationDeps).read('g1', [
        { workspaceId: AREA, kinds: ['family-shares'] },
    ] as never);

test('a document the server’s answer leaves out stops the change, never goes missing from it', async () => {
    await expect(read({})).rejects.toThrow('incomplete');
    // Said to be none, there is none to seal again.
    expect((await read({ document: null }))[0]!.documents).toEqual([]);
});

test('a share of the top folder goes to the worker with the version its recipient’s keys have now', () => {
    // Without it the new key would be sealed naming keys nobody has, and the server refuse the change.
    const share = {
        id: 'share',
        granteeUserId: 'maya',
        grantee: { keyVersion: 2, encryptionPublicKey: 'x', kemPublicKey: 'k' },
    };
    const served = { id: 'root', versions: [], links: [], shares: [share] };
    const { shares } = rootInput(AREA, served as unknown as Parameters<typeof rootInput>[1]);
    expect(shares[0]).toMatchObject({ granteeKeyVersion: 2, granteeKemPublicKey: 'k' });
});

test('a folder’s list of links goes with the highest version this device has read', async () => {
    const source = createRotationSource({
        areaRoot: async () => ({ id: 'root', versions: [], shares: [], links: [], changeSeq: 1 }),
        allocateEpochs: async () => ({ from: 5 }),
        document: async () => ({ document: null }),
        linksSeen: { read: (workspaceId: string) => (workspaceId === AREA ? 7 : 0), raise() {} },
    } as unknown as RotationDeps);
    const [rotation] = await source.read('g1', [{ workspaceId: AREA, kinds: [] }]);
    expect(rotation!.linksSeen).toBe(7);
});
