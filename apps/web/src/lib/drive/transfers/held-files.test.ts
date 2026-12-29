import type { DriveNode } from '@hushos/drive/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    createSpaceRegistry,
    FAMILY_NOT_ACCEPTED,
    FOLDER_GONE,
    type WriteTarget,
} from '@/lib/drive/space-registry';
import type { Dropped } from './dropped-files';
import { addOnceReady, folderNow, NothingUploaded, NotYet, TOOK_TOO_LONG } from './held-files';

vi.mock('@/lib/auth/auth-client', () => ({ authClient: { store: { subscribe: () => () => {} } } }));
vi.mock('@/lib/account/device-data', () => ({ onSignedOutElsewhere: () => {} }));
const { createDeviceSession, holdSession } = await import('@/lib/account/device-session');

/*
 * Files dropped on a folder its page still waits for. The registry of family folders and the
 * session's own hold are the app's; the server's listings and the family's check are stood in for.
 */
const PHOTOS = 'ws-photos';
const OWN = 'ws-own';
const node = (id: string, workspaceId: string) =>
    ({ id, name: id, workspaceId, parentId: 'top', kind: 'folder', keyEpoch: 1 }) as DriveNode;
const failure = (status: number) => Object.assign(new Error('No'), { status });

function drive() {
    const spaces = createSpaceRegistry(() => ({
        close: () => {},
        knows: (_id: string): boolean => false,
    }));
    const world = {
        spaces,
        /* What the family's check answers when it is asked. */
        check: async () => {},
        refused: null as string | null,
        accepted: true,
        waitsForKey: false,
        /* Every folder as the server has it now, and what was asked of it. */
        server: new Map([
            ['receipts', node('receipts', PHOTOS)],
            ['mine', node('mine', OWN)],
            ['theirs', node('theirs', 'ws-maya')],
        ]),
        asked: [] as string[],
        role: 'editor' as 'editor' | 'viewer',
        open: (known: string[] = []) =>
            spaces.register(PHOTOS, {
                groupId: 'g1',
                client: { close: () => {}, knows: (id) => known.includes(id) },
                refuseWrite: () => world.refused ?? (world.waitsForKey ? 'Updating' : null),
                refuseChange: () => world.refused,
                waitsForKeyChange: () => world.waitsForKey,
                searchable: () => world.accepted,
                checkNow: () => world.check(),
            }),
    };
    const look = (place: Parameters<typeof folderNow>[0], wanted?: () => boolean) =>
        folderNow(
            place,
            {
                spaceOf: (id) =>
                    spaces.entries().find(({ client }) => client.knows(id))?.workspaceId ?? null,
                refusedNow: spaces.refusedNow,
                list: async (id, workspaceId) => {
                    world.asked.push(`${workspaceId ?? 'own'}/${id}`);
                    const folder = world.server.get(id);
                    if (!folder) throw failure(404);
                    return { folder, children: [] };
                },
                inShare: (folder) => folder.workspaceId === 'ws-maya',
                sharedNow: async (folder) => {
                    if (world.role === 'viewer') throw new Error('You can’t do that here.');
                    return { folder, children: [] };
                },
                refuseWrite: (folder) => spaces.refuseWrite(folder as WriteTarget),
                waitsForKeyChange: (folder) => spaces.waitsForKeyChange(folder as WriteTarget),
            },
            wanted,
        );
    return { world, look };
}
const inFamily = { folderId: 'receipts', family: true, workspaceId: PHOTOS };

describe('the folder files were dropped on', () => {
    test('of a family is that folder, once the family’s check says it may be added to', async () => {
        const { world, look } = drive();
        // Drawn from this device alone: nothing is asked for it, and nothing goes to one's own Drive.
        expect(await look(inFamily)).toBeNull();
        expect(world.asked).toEqual([]);
        world.open();
        let checked = false;
        // The listing is asked for after it: one asked before may miss what came since.
        world.check = async () => void (checked = world.asked.length === 0);
        expect((await look(inFamily))?.folder.id).toBe('receipts');
        expect(checked).toBe(true);
        expect(world.asked).toEqual([`${PHOTOS}/receipts`]);
    });

    test('is found among the family’s folders when the page did not know yet which holds it', async () => {
        const { world, look } = drive();
        const place = { ...inFamily, workspaceId: null };
        world.open([]);
        expect(await look(place)).toBeNull();
        expect(world.asked).toEqual([]);
        world.open(['receipts']);
        expect((await look(place))?.folder.workspaceId).toBe(PHOTOS);
    });

    test('takes nothing when the check made now refuses what an earlier one allowed', async () => {
        const { world, look } = drive();
        world.open();
        world.check = async () => void (world.refused = 'This folder is read only here.');
        await expect(look(inFamily)).rejects.toThrow('This folder is read only here.');
        world.check = async () => void Object.assign(world, { refused: null, accepted: false });
        await expect(look(inFamily)).rejects.toThrow(FAMILY_NOT_ACCEPTED);
        // The family ended, or this person left it.
        world.check = async () => world.spaces.forget(PHOTOS);
        await expect(look(inFamily)).rejects.toThrow(FOLDER_GONE);
        expect(world.asked).toEqual([]);
    });

    test('is never another one, whatever the server answers', async () => {
        const { world, look } = drive();
        world.open();
        world.server.set('receipts', node('holiday', PHOTOS));
        await expect(look(inFamily)).rejects.toBeInstanceOf(NothingUploaded);
        world.server.set('receipts', node('receipts', OWN));
        await expect(look(inFamily)).rejects.toBeInstanceOf(NothingUploaded);
    });

    test('takes files while a key change is on its way to it, which the queue waits out', async () => {
        const { world, look } = drive();
        world.open();
        world.waitsForKey = true;
        expect((await look(inFamily))?.folder.id).toBe('receipts');
    });

    test('whose key doesn’t open yet has given no answer, rather than a no', async () => {
        const { world, look } = drive();
        world.open();
        const shut = { ...node('receipts', PHOTOS), openError: 'Its key changed.' };
        world.server.set('receipts', shut);
        await expect(look(inFamily)).rejects.toThrow(new NotYet('Its key changed.'));
    });

    test('is asked nothing more once the files are nobody’s, whatever the family’s check says', async () => {
        const { world, look } = drive();
        world.open();
        let signedIn = true;
        world.check = async () => void (signedIn = false);
        expect(await look(inFamily, () => signedIn)).toBeNull();
        expect(world.asked).toEqual([]);
    });

    test('someone shared to view takes nothing, though its listing opens', async () => {
        const { world, look } = drive();
        const place = { folderId: 'theirs', family: false, workspaceId: null };
        expect((await look(place))?.folder.id).toBe('theirs');
        world.role = 'viewer';
        await expect(look(place)).rejects.toThrow('You can’t do that here.');
    });
});

describe('files given to a folder that is not ready', () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    const files = (...names: string[]): Dropped => ({
        files: names.map((name) => ({ file: new File(['x'], name), path: [] })),
        folders: [],
    });
    function waiting(options: { look: () => ReturnType<typeof folderNow>; given?: Dropped }) {
        type State = { unlockedUserId: string | null };
        const listeners = new Set<(state: State, previous: State) => void>();
        let state: State = { unlockedUserId: 'ada' };
        const store = {
            subscribe: (listener: (state: State, previous: State) => void) => {
                listeners.add(listener);
                return () => void listeners.delete(listener);
            },
        };
        const session = createDeviceSession(store);
        const went: string[] = [];
        const said: string[] = [];
        const done = addOnceReady(Promise.resolve(options.given ?? files('a.pdf', 'b.pdf')), {
            look: options.look,
            holds: holdSession(session, () => state.unlockedUserId),
            onSession: store.subscribe,
            say: () => {
                said.push('waiting');
                return () => said.push('done');
            },
            add: async ({ folder }, dropped) => {
                for (const { file } of dropped.files) went.push(`${folder.id}/${file.name}`);
            },
        }).then(
            () => null,
            (error: Error) => error,
        );
        return {
            went,
            said,
            done,
            session,
            account: (unlockedUserId: string | null) => {
                const previous = state;
                state = { unlockedUserId };
                for (const listener of listeners) listener(state, previous);
            },
        };
    }
    const ready = { folder: node('receipts', PHOTOS), children: [] };

    test('go in once it is, and only a wait of a second is spoken of', async () => {
        let open = false;
        const quick = waiting({ look: async () => (open ? ready : null) });
        await vi.advanceTimersByTimeAsync(700);
        expect(quick.went).toEqual([]);
        open = true;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(quick.went).toEqual(['receipts/a.pdf', 'receipts/b.pdf']);
        expect(quick.said).toEqual([]);

        open = false;
        const slow = waiting({ look: async () => (open ? ready : null) });
        await vi.advanceTimersByTimeAsync(1_100);
        expect(slow.said).toEqual(['waiting']);
        open = true;
        await vi.advanceTimersByTimeAsync(1_000);
        expect(slow.went).toHaveLength(2);
        expect(slow.said).toEqual(['waiting', 'done']);
    });

    test('are let go of without a word at a lock, and a new unlock does not bring them back', async () => {
        let open = false;
        const held = waiting({ look: async () => (open ? ready : null) });
        await vi.advanceTimersByTimeAsync(2_000);
        held.account(null);
        // Taken back at once, not when the folder answers.
        await vi.advanceTimersByTimeAsync(0);
        expect(held.said).toEqual(['waiting', 'done']);
        held.account('ada');
        open = true;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(held.went).toEqual([]);
        expect(await held.done).toBeNull();
    });

    test('never go into another account’s hands while the folder’s answer is on its way', async () => {
        let answer!: (found: typeof ready) => void;
        const held = waiting({ look: () => new Promise((resolve) => (answer = resolve)) });
        // Both within one turn: the answer lands as the other account unlocks.
        answer(ready);
        held.account('ben');
        await vi.advanceTimersByTimeAsync(120_000);
        expect(held.went).toEqual([]);
        expect(await held.done).toBeNull();
    });

    test('are let go of by a sign-out that has only begun, or a refusal that comes after one', async () => {
        let answer!: (error?: Error) => void;
        const look = () =>
            new Promise<typeof ready>((resolve, reject) => {
                answer = (error) => (error ? reject(error) : resolve(ready));
            });
        for (const error of [undefined, new NothingUploaded('No')]) {
            const held = waiting({ look });
            held.session.signedOut();
            answer(error);
            await vi.advanceTimersByTimeAsync(0);
            expect(await held.done).toBeNull();
            expect(held.went).toEqual([]);
        }
    });

    test('stop asking as a sign-out begins, before anyone is told of it', async () => {
        let asked = 0;
        const held = waiting({ look: async () => (asked++, null) });
        await vi.advanceTimersByTimeAsync(1_000);
        asked = 0;
        held.session.signedOut();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(asked).toBe(0);
    });

    test('wait for what is only not there yet, and are told its words if it never comes', async () => {
        let yet = 'Its key changed.';
        const look = async () => {
            if (yet) throw new NotYet(yet);
            return ready;
        };
        const late = waiting({ look });
        await vi.advanceTimersByTimeAsync(20_000);
        yet = '';
        await vi.advanceTimersByTimeAsync(5_000);
        expect(late.went).toHaveLength(2);
        yet = 'Its key changed.';
        const never = waiting({ look });
        await vi.advanceTimersByTimeAsync(60_000);
        const error = await never.done;
        expect(error).toBeInstanceOf(NothingUploaded);
        expect(error?.message).toBe('Its key changed.');
    });

    test('are refused at once by a folder that takes none, which says that nothing was uploaded', async () => {
        const held = waiting({
            look: async () => {
                throw failure(404);
            },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(await held.done).toBeInstanceOf(NothingUploaded);
        expect(held.went).toEqual([]);
        expect(held.said).toEqual([]);
    });

    test('wait out a server that did not answer, without asking it again and again', async () => {
        let asked = 0;
        const held = waiting({
            look: async () => {
                // Nobody there, then a server in trouble.
                if (++asked < 3) throw failure(asked === 1 ? 0 : 503);
                return ready;
            },
        });
        await vi.advanceTimersByTimeAsync(4_000);
        expect(asked).toBe(1);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(held.went).toHaveLength(2);
        expect(await held.done).toBeNull();
    });

    test('are given up after a minute, and stay out of a folder that opens later', async () => {
        let open = false;
        let asked = 0;
        const held = waiting({
            look: async () => {
                asked++;
                return open ? ready : null;
            },
        });
        await vi.advanceTimersByTimeAsync(59_000);
        expect(held.said).toEqual(['waiting']);
        await vi.advanceTimersByTimeAsync(1_000);
        const error = await held.done;
        expect(error).toBeInstanceOf(NothingUploaded);
        expect(error?.message).toBe(TOOK_TOO_LONG);
        expect(held.said).toEqual(['waiting', 'done']);
        // Nor does it go on asking for one nobody waits for.
        asked = 0;
        open = true;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(held.went).toEqual([]);
        expect(asked).toBe(0);
    });

    test('say nothing when only hidden files were dropped', async () => {
        const held = waiting({
            given: files(),
            look: async () => {
                throw new NothingUploaded('No');
            },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(await held.done).toBeNull();
    });
});
