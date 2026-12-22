import { describe, expect, it } from 'vitest';
import { mlDsa87Keypair, mlDsa87Sign } from './pq-v3';
import {
    batchRoot,
    batchStatement,
    batchTree,
    readWriter,
    signBatch,
    verifyBatch,
    type Writer,
} from './signature-batch';

const sam: Writer = {
    kind: 'account',
    userId: '11111111-1111-4111-8111-111111111111',
    keyVersion: 3,
};
const link: Writer = { kind: 'link', linkId: sam.userId, generation: 3 };
const records = (count: number) =>
    Array.from({ length: count }, (_, index) => new TextEncoder().encode(`record ${index}`));
const sha256 = async (...parts: Uint8Array[]) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', Buffer.concat(parts)));
const keys = mlDsa87Keypair(new Uint8Array(32).fill(7));

describe('the tree', () => {
    it('is the one the design writes down, with the odd one out going up as it is', async () => {
        const [a, b, c] = records(3);
        const leaf = async (index: number, message: Uint8Array) =>
            sha256(Uint8Array.of(0, 0, index), await sha256(message));
        const [la, lb, lc] = [await leaf(0, a!), await leaf(1, b!), await leaf(2, c!)];
        const pair = await sha256(Uint8Array.of(1), la, lb);
        const { root, places } = await batchTree([a!, b!, c!]);
        expect(root).toEqual(await sha256(Uint8Array.of(1), pair, lc));
        expect(places[0]!.path).toEqual(new Uint8Array(Buffer.concat([lb, lc])));
        expect(places[2]!.path).toEqual(pair);
    });

    it.each([1, 2, 3, 5, 255, 256])('leads every record of %i to its root', async (count) => {
        const messages = records(count);
        const { root, places } = await batchTree(messages);
        for (const [index, place] of places.entries()) {
            expect(await batchRoot(messages[index]!, place)).toEqual(root);
            expect(place.path.length).toBeLessThanOrEqual(256);
        }
    });

    it('takes no empty batch and none over 256', async () => {
        await expect(batchTree([])).rejects.toThrow('Invalid batch.');
        await expect(batchTree(records(257))).rejects.toThrow('Invalid batch.');
        const place = { count: 257, index: 256, path: new Uint8Array(32) };
        expect(await batchRoot(records(1)[0]!, place)).toBeNull();
    });

    it('takes a record at its own place only, with exactly its path', async () => {
        const messages = records(5);
        const { root, places } = await batchTree(messages);
        const place = places[1]!;
        const at = (changed: object) => batchRoot(messages[1]!, { ...place, ...changed });
        expect(await at({ index: 0 })).not.toEqual(root);
        expect(await at({ index: 5 })).toBeNull();
        expect(await at({ index: -1 })).toBeNull();
        // Past the end it would have nobody beside it, and need no path.
        expect(await at({ count: 2, index: 2, path: new Uint8Array() })).toBeNull();
        expect(await at({ path: place.path.subarray(0, 64) })).toBeNull();
        expect(
            await at({ path: new Uint8Array([...place.path, ...new Uint8Array(32)]) }),
        ).toBeNull();
        expect(await at({ path: place.path.subarray(0, 90) })).toBeNull();
    });

    it('never takes a node for a record', async () => {
        const messages = records(4);
        const { root, places } = await batchTree(messages);
        // What the left node is made of, offered as a record of a batch of two.
        const left = new Uint8Array([
            ...places[1]!.path.subarray(0, 32),
            ...places[0]!.path.subarray(0, 32),
        ]);
        const right = places[0]!.path.subarray(32);
        expect(await batchRoot(left, { count: 2, index: 0, path: right })).not.toEqual(root);
    });
});

describe('the signature over a batch', () => {
    it('covers each record at its place, for that writer and that many records', async () => {
        const messages = records(3);
        const { signature, places } = await signBatch(messages, sam, keys.secretKey);
        const holds = (message: Uint8Array, changed: object = {}, writer = sam) =>
            verifyBatch(message, { ...places[2]!, signature, ...changed }, writer, keys.publicKey);
        expect(await holds(messages[2]!)).toBe(true);
        expect(await holds(messages[1]!)).toBe(false);
        // In a batch of two, the last record's path has the same length and reaches the same root.
        expect(await holds(messages[2]!, { count: 2, index: 1 })).toBe(false);
        expect(await holds(messages[2]!, {}, { ...sam, keyVersion: 4 })).toBe(false);
        expect(await holds(messages[2]!, { signature: signature.subarray(1) })).toBe(false);
    });

    it('says how many records it covers, also where another count gives the same root', async () => {
        const [message] = records(1);
        const { root, places } = await batchTree([message!]);
        const signature = mlDsa87Sign(
            batchStatement(sam, 2, root),
            keys.secretKey,
            'hushos/identity/v3',
        );
        expect(await verifyBatch(message!, { ...places[0]!, signature }, sam, keys.publicKey)).toBe(
            false,
        );
    });

    it('is a link’s under a context of its own, so it never holds as a person’s with the same keys', async () => {
        const messages = records(1);
        const { signature, places } = await signBatch(messages, link, keys.secretKey);
        const proof = { ...places[0]!, signature };
        expect(await verifyBatch(messages[0]!, proof, link, keys.publicKey)).toBe(true);
        const { root } = await batchTree(messages);
        const asPerson = mlDsa87Sign(
            batchStatement(link, 1, root),
            keys.secretKey,
            'hushos/identity/v3',
        );
        expect(
            await verifyBatch(
                messages[0]!,
                { ...proof, signature: asPerson },
                link,
                keys.publicKey,
            ),
        ).toBe(false);
    });
});

describe('a writer as it is served', () => {
    it('is an account or a link, or a kind this app doesn’t know', () => {
        expect(readWriter(['account', sam.userId, 3])).toEqual(sam);
        expect(readWriter(['link', sam.userId, 3])).toEqual(link);
        expect(readWriter(['device', sam.userId, 3, 'more'])).toBeNull();
        expect(readWriter(['toString', sam.userId, 3])).toBeNull();
    });

    it.each([
        [['account', sam.userId, 0]],
        [['account', '', 1]],
        [['account', sam.userId]],
        [['account', sam.userId, 3, 'more']],
        [['link', sam.userId, 1.5]],
        [{ kind: 'account' }],
        [null],
    ])('is refused when it is %j', (served) => {
        expect(() => readWriter(served)).toThrow('Invalid');
    });
});
