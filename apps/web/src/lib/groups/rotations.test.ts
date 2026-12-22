import { expect, test } from 'vitest';
import { createRotationSource, type RotationDeps } from './rotations';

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
