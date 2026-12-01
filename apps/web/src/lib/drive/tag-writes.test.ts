import { KEY_CHANGE_PENDING } from '@hushos/crypto/protocol';
import { emptyRegistry, type TagRegistry } from '@hushos/drive/client';
import { describe, expect, test } from 'vitest';
import { createTagPlaces, TAGS_FOLDER_NOT_OPEN, type TagClient } from './tag-writes';

const FAMILY = 'ws-family';
const READ_ONLY =
    'HushOS couldn’t check this folder’s keys on this device, so nothing can be added to it.';

/* A client that records every call that would reach the worker or the server. */
function recordingClient(name: string, calls: string[], fail: unknown[] = []): TagClient {
    return {
        tags: async () => {
            calls.push(`${name}:tags`);
            return emptyRegistry();
        },
        saveTags: async (next) => {
            calls.push(`${name}:save`);
            const error = fail.shift();
            if (error) throw error;
            return next;
        },
    };
}

function places(options: { registered?: boolean; refusals?: (string | null)[]; fail?: unknown[] }) {
    const calls: string[] = [];
    const personal = recordingClient('personal', calls);
    const family = recordingClient('family', calls, options.fail);
    const refusals = [...(options.refusals ?? [null])];
    const registered = options.registered ?? true;
    const tagPlaces = createTagPlaces({
        clientFor: (workspaceId) => (workspaceId === FAMILY && registered ? family : personal),
        groupOf: (workspaceId) => (workspaceId === FAMILY && registered ? 'group-1' : null),
        refuseChange: (workspaceId) => {
            if (workspaceId !== FAMILY || !registered) return undefined;
            return refusals.length > 1 ? refusals.shift()! : refusals[0]!;
        },
        refresh: async (workspaceId) => {
            calls.push(`refresh:${workspaceId}`);
        },
    });
    return { calls, tagPlaces };
}

const next: TagRegistry = {
    ...emptyRegistry(),
    tags: [{ id: 't1', name: 'Receipts', colour: '#70adfb' }],
};

describe('a family folder’s tag list', () => {
    test('is refused before any request where this device may not write there', async () => {
        const { calls, tagPlaces } = places({ refusals: [READ_ONLY] });
        await expect(tagPlaces.save(FAMILY, next)).rejects.toThrow(READ_ONLY);
        expect(calls).toEqual([]);
    });

    test('of a folder not opened here is neither read nor written through My files’ client', async () => {
        const { calls, tagPlaces } = places({ registered: false });
        await expect(tagPlaces.save(FAMILY, next)).rejects.toThrow(TAGS_FOLDER_NOT_OPEN);
        await expect(tagPlaces.read(FAMILY)).rejects.toThrow(TAGS_FOLDER_NOT_OPEN);
        expect(calls).toEqual([]);
    });

    test('waits out a key change once: the family syncs, then the same list is written', async () => {
        const { calls, tagPlaces } = places({ fail: [new Error(KEY_CHANGE_PENDING)] });
        await expect(tagPlaces.save(FAMILY, next)).resolves.toBe(next);
        expect(calls).toEqual(['family:save', `refresh:${FAMILY}`, 'family:save']);
    });

    test('the server’s refusal of a list sealed under a replaced key is waited out the same way', async () => {
        const refusal = Object.assign(new Error('This folder’s keys changed.'), {
            code: 'key-changed',
            status: 409,
        });
        const { calls, tagPlaces } = places({ fail: [refusal] });
        await expect(tagPlaces.save(FAMILY, next)).resolves.toBe(next);
        expect(calls).toEqual(['family:save', `refresh:${FAMILY}`, 'family:save']);
    });

    test('a key change that left the folder read-only stops the retry before its request', async () => {
        const { calls, tagPlaces } = places({
            refusals: [null, READ_ONLY],
            fail: [new Error(KEY_CHANGE_PENDING)],
        });
        await expect(tagPlaces.save(FAMILY, next)).rejects.toThrow(READ_ONLY);
        expect(calls).toEqual(['family:save', `refresh:${FAMILY}`]);
    });

    test('any other failure is not retried', async () => {
        const { calls, tagPlaces } = places({ fail: [new Error('Access ended.')] });
        await expect(tagPlaces.save(FAMILY, next)).rejects.toThrow('Access ended.');
        expect(calls).toEqual(['family:save']);
    });
});

describe('My files’ tag list', () => {
    test('is read and written through the personal client, whatever a family folder says', async () => {
        const { calls, tagPlaces } = places({ refusals: [READ_ONLY] });
        await tagPlaces.read(null);
        await tagPlaces.save(null, next);
        expect(calls).toEqual(['personal:tags', 'personal:save']);
    });
});
