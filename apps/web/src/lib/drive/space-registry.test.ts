import { describe, expect, test, vi } from 'vitest';
import {
    createSpaceRegistry,
    FAMILY_BEING_CHECKED,
    FAMILY_NOT_ACCEPTED,
    FOLDER_GONE,
} from './space-registry';

/*
 * Routing a family folder's work to its own client. The personal client
 * judges records by personal pins alone, so falling back to it for a folder
 * that was a family's would re-sign a former member's record as one's own: a
 * forgotten folder must throw, never fall back.
 */
type Fake = {
    name: string;
    closed: number;
    seen: Set<string>;
    close(): void;
    knows(id: string): boolean;
};
const fake = (name: string, seen: string[] = []): Fake => ({
    name,
    closed: 0,
    seen: new Set(seen),
    close() {
        this.closed++;
    },
    knows(id: string) {
        return this.seen.has(id);
    },
});
const GROUP = 'g1';

describe('space registry', () => {
    test('whoever keeps what was read of a folder hears it go while its client can still say what was its', () => {
        const spaces = createSpaceRegistry<Fake>(() => fake('personal'));
        const family = fake('family', ['photo']);
        // As the real one: closing forgets what it listed.
        family.close = () => family.seen.clear();
        spaces.register('ws-a', { groupId: GROUP, client: family, refuseWrite: () => null });
        const heard: unknown[] = [];
        const stop = spaces.onForget((workspaceId, knows) =>
            heard.push([workspaceId, knows('photo'), knows('mine')]),
        );
        spaces.prune(GROUP, []);
        expect(heard).toEqual([['ws-a', true, false]]);
        // Already gone: nothing more to hear.
        spaces.forget('ws-a');
        stop();
        expect(heard).toHaveLength(1);
    });

    test('a folder let go of closes its client, and so does every other of its family, whatever one that listens does', () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const spaces = createSpaceRegistry<Fake>(() => fake('personal'));
        const clients = [fake('photos'), fake('papers')];
        for (const [at, client] of clients.entries())
            spaces.register(`ws-${at}`, { groupId: GROUP, client, refuseWrite: () => null });
        const heard: string[] = [];
        spaces.onForget(() => {
            throw new Error('a query that would not go');
        });
        spaces.onForget((workspaceId) => void heard.push(workspaceId));
        const began = spaces.turnOf(GROUP);
        spaces.prune(GROUP, []);
        expect(clients.map((client) => client.closed)).toEqual([1, 1]);
        expect(heard).toEqual(['ws-0', 'ws-1']);
        // A Trash run begun before sends nothing more.
        expect(spaces.turnOf(GROUP)).toBeGreaterThan(began);
    });

    test('whether a family folder may be changed: its own answer, a forgotten one never, and unknown for the rest', () => {
        const spaces = createSpaceRegistry<Fake>(() => fake('personal'));
        let refusal: string | null = null;
        spaces.register('ws-a', {
            groupId: GROUP,
            client: fake('family'),
            refuseWrite: () => null,
            refuseChange: () => refusal,
        });
        expect(spaces.refuseChange('ws-a')).toBeNull();
        expect(spaces.refuseUnlessTold('ws-a')).toBeNull();
        refusal = 'keys changed';
        expect(spaces.refuseChange('ws-a')).toBe('keys changed');
        expect(spaces.refuseUnlessTold('ws-a')).toBe('keys changed');
        spaces.forget('ws-a');
        expect(spaces.refuseChange('ws-a')).toBe(FOLDER_GONE);
        // Never registered: the caller decides (one's own Drive, a share, or a family not open yet).
        expect(spaces.refuseChange('ws-own')).toBeUndefined();
        expect(spaces.refuseUnlessTold('ws-own')).toBe(FAMILY_BEING_CHECKED);
    });

    test('a family whose latest sync was not accepted here changes nothing, whatever its folder’s last write state', () => {
        const spaces = createSpaceRegistry<Fake>(() => fake('personal'));
        let accepted = true;
        // Its last accepted sync left it writable: its own checks still say so.
        spaces.register('ws-a', {
            groupId: GROUP,
            client: fake('family'),
            refuseWrite: () => null,
            refuseChange: () => null,
            searchable: () => accepted,
        });
        const folder = { id: 'f', keyEpoch: 1, workspaceId: 'ws-a' };
        expect(spaces.refuseChange('ws-a')).toBeNull();
        expect(spaces.familyAccess({ workspaceId: 'ws-a' }, folder)?.writable).toBe(true);
        accepted = false;
        expect(spaces.refuseChange('ws-a')).toBe(FAMILY_NOT_ACCEPTED);
        expect(spaces.refuseWrite(folder)).toBe(FAMILY_NOT_ACCEPTED);
        expect(spaces.familyAccess({ workspaceId: 'ws-a' }, folder)).toEqual({
            writable: false,
            waiting: false,
        });
    });

    test('a family folder forgotten or pruned fails closed, never falling back to the personal client', () => {
        const personal = fake('personal');
        const spaces = createSpaceRegistry<Fake>(() => personal);
        const family = fake('family', ['photo']);
        const other = fake('other');
        spaces.register('ws-a', { groupId: GROUP, client: family, refuseWrite: () => null });
        spaces.register('ws-b', { groupId: 'g2', client: other, refuseWrite: () => null });
        expect(spaces.clientFor('ws-a')).toBe(family);
        expect(spaces.clientOfNode('photo')).toBe(family);
        // Never registered: one's own Drive (or a share), as before families.
        expect(spaces.clientFor('ws-personal')).toBe(personal);
        expect(spaces.clientFor(null)).toBe(personal);

        spaces.prune(GROUP, []);
        expect(family.closed).toBe(1);
        expect(() => spaces.clientFor('ws-a')).toThrow(FOLDER_GONE);
        expect(spaces.refuseWrite({ id: 'x', keyEpoch: 9, workspaceId: 'ws-a' })).toBe(FOLDER_GONE);
        expect(spaces.clientOfNode('photo')).toBe(personal);
        // Another family's folder is untouched by the prune.
        expect(spaces.clientFor('ws-b')).toBe(other);

        // Listed again by a later sync: registered, and reachable once more.
        spaces.register('ws-a', { groupId: GROUP, client: family, refuseWrite: () => null });
        expect(spaces.clientFor('ws-a')).toBe(family);
        spaces.forget('ws-b');
        expect(() => spaces.clientFor('ws-b')).toThrow(FOLDER_GONE);
    });

    test('a prune keeps the folders still listed, and asks each folder why a write is refused', () => {
        const spaces = createSpaceRegistry<Fake>(() => fake('personal'));
        const kept = fake('kept');
        spaces.register('ws-a', {
            groupId: GROUP,
            client: kept,
            refuseWrite: (f) => (f.keyEpoch < 5 ? 'wait' : null),
        });
        spaces.register('ws-gone', {
            groupId: GROUP,
            client: fake('gone'),
            refuseWrite: () => null,
        });
        spaces.prune(GROUP, ['ws-a']);
        expect(spaces.clientFor('ws-a')).toBe(kept);
        expect(kept.closed).toBe(0);
        expect(spaces.refuseWrite({ id: 'f', keyEpoch: 4, workspaceId: 'ws-a' })).toBe('wait');
        expect(spaces.refuseWrite({ id: 'f', keyEpoch: 5, workspaceId: 'ws-a' })).toBeNull();
        expect(spaces.refuseWrite({ id: 'f', keyEpoch: 1, workspaceId: 'ws-personal' })).toBeNull();
        expect(() => spaces.clientFor('ws-gone')).toThrow(FOLDER_GONE);
    });

    test('search and Recent reach a family folder only while it is registered, and hear when that changes', () => {
        const spaces = createSpaceRegistry<Fake>(() => fake('personal'));
        let heard = 0;
        spaces.subscribe(() => heard++);
        const family = fake('family');
        let folder = 'House';
        let opened = true;
        spaces.register('ws-a', {
            groupId: GROUP,
            client: family,
            refuseWrite: () => null,
            place: () => ({ family: 'Lindqvists', folder }),
            searchable: () => opened,
        });
        expect(heard).toBe(1);
        expect(spaces.entries()).toEqual([
            {
                workspaceId: 'ws-a',
                groupId: GROUP,
                client: family,
                family: 'Lindqvists',
                folder: 'House',
                searchable: true,
            },
        ]);
        // Renamed since: the hit says the name it has now.
        folder = 'Home';
        expect(spaces.entries()[0]!.folder).toBe('Home');
        // A later sync forked, or the folder's key no longer opens: read as it is now.
        opened = false;
        expect(spaces.entries()[0]!.searchable).toBe(false);
        // A sync registering the same client again changes nothing search reads.
        spaces.register('ws-a', { groupId: GROUP, client: family, refuseWrite: () => null });
        expect(heard).toBe(1);
        // Let go of (a removal, the family wiped here): its files leave search and Recent at once.
        spaces.prune(GROUP, []);
        expect(heard).toBe(2);
        expect(spaces.entries()).toEqual([]);
    });
});

/* A folder drawn from the device before its family's check answers: read by its own client, changed by nobody. */
describe('a family folder drawn from the device', () => {
    const folder = { id: 'f', keyEpoch: 1, workspaceId: 'ws-a' };
    function drawn() {
        const spaces = createSpaceRegistry<Fake>(() => fake('personal'));
        const device = fake('device', ['photo']);
        spaces.keepDevice('ws-a', { groupId: GROUP, client: device });
        return { spaces, device };
    }

    test('takes no write, and its work never falls to one’s own drive', async () => {
        const { spaces, device } = drawn();
        expect(spaces.clientFor('ws-a')).toBe(device);
        expect(spaces.groupOf('ws-a')).toBe(GROUP);
        expect(spaces.refuseWrite(folder)).toBe(FAMILY_BEING_CHECKED);
        expect(spaces.refuseChange('ws-a')).toBe(FAMILY_BEING_CHECKED);
        expect(spaces.refuseTrash('ws-a')).toBe(FAMILY_BEING_CHECKED);
        expect(spaces.familyAccess({ workspaceId: 'ws-a' }, folder)).toEqual({
            writable: false,
            waiting: false,
        });
        expect(await spaces.mayShareNow('ws-a')).toBe(false);
        // Search, Recent and an upload look for a node only where its family was checked.
        expect(spaces.clientOfNode('photo').name).toBe('personal');
        expect(spaces.entries()).toEqual([]);
    });

    test('is taken over by its own client, and goes on listing beside it until dropped', () => {
        const { spaces, device } = drawn();
        const own = fake('own');
        spaces.register('ws-a', { groupId: GROUP, client: own, refuseWrite: () => null });
        expect(spaces.clientFor('ws-a')).toBe(own);
        expect(spaces.refuseWrite(folder)).toBeNull();
        expect(spaces.deviceFor('ws-a')).toBe(device);
        spaces.dropDevice('ws-a');
        expect(spaces.deviceFor('ws-a')).toBeNull();
        expect(device.closed).toBe(1);
        expect(own.closed).toBe(0);
    });

    test('is closed by a lock, and gone for good once its family’s check leaves it out', () => {
        const locked = drawn();
        locked.spaces.closeAll();
        expect(locked.device.closed).toBe(1);
        expect(locked.spaces.has('ws-a')).toBe(false);

        const { spaces, device } = drawn();
        spaces.prune(GROUP, []);
        expect(device.closed).toBe(1);
        expect(() => spaces.clientFor('ws-a')).toThrow(FOLDER_GONE);
        const late = fake('late');
        spaces.keepDevice('ws-a', { groupId: GROUP, client: late });
        expect(late.closed).toBe(1);
        expect(spaces.deviceFor('ws-a')).toBeNull();
    });
});
