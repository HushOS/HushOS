import { describe, expect, test } from 'vitest';
import { savePlan } from './edit-save';
import { audienceNow, type WhoCanOpen } from './who-can-open';

/*
 * A shared photo's location is asked about before a save leaves it in the history. Who can open the
 * file is the server's to say at the save: what is shared, and which folders the file is in now. When
 * either isn't known the answer is "don't know", which the save takes for shared, never "only you".
 */

const sam = { id: 'u1', name: 'Sam' };
const photo = { id: 'photo', workspaceId: 'mine', parentId: 'trip' };
const ask = (whoCanOpen: WhoCanOpen | null) =>
    savePlan({
        apart: false,
        source: { width: 96, height: 64 },
        textInk: () => null,
        edit: { ops: [], removeDetails: true },
        behind: [{ ops: [], location: true }],
        whoCanOpen,
    }).ask;

/* A drive as its server has it: each folder's parent, and what is shared. Both can change between two asks. */
function server() {
    const drive = {
        parents: { trip: 'top', top: null } as Record<string, string | null>,
        people: {} as Record<string, typeof sam>,
        links: [] as string[],
        asked: 0,
    };
    const client = {
        workspace: { workspaceId: 'mine' },
        sharingNow: async (file: { parentId: string | null }) => {
            drive.asked++;
            const above: { id: string; parentId: string | null }[] = [];
            for (
                let id = file.parentId;
                id !== null && id in drive.parents;
                id = above.at(-1)!.parentId
            )
                above.push({ id, parentId: drive.parents[id]! });
            return {
                above,
                mine: {
                    shares: Object.entries(drive.people).map(([id, grantee]) => ({
                        node: { id },
                        grantee,
                    })),
                    links: drive.links.map((id) => ({ node: { id } })),
                },
            };
        },
    };
    return { drive, client };
}

describe('who can open the file a save writes', () => {
    test('nobody, then whoever the folder above it was moved under since', async () => {
        const { drive, client } = server();
        drive.parents.family = 'top';
        drive.people.family = sam;
        drive.links.push('family');
        const before = await audienceNow(client, photo);
        expect(ask(before)).toBeNull();
        // Another device moves Trip into the shared folder: the photo's own folder is still Trip.
        drive.parents.trip = 'family';
        const after = await audienceNow(client, photo);
        expect(after).toEqual({ kind: 'known', people: [sam], links: 1 });
        expect(ask(after)).toBe('location');
    });

    test('folders that don’t lead to the drive’s top one are not known: the location is asked about', async () => {
        const { drive, client } = server();
        drive.parents.trip = 'somewhere';
        expect(await audienceNow(client, photo)).toBeNull();
        delete drive.parents.trip;
        expect(await audienceNow(client, photo)).toBeNull();
        expect(ask(null)).toBe('location');
    });

    test('another drive’s folder, or no drive open, is never only you', async () => {
        const { drive, client } = server();
        const theirs = await audienceNow(client, { ...photo, workspaceId: 'family' });
        expect(ask(theirs)).toBe('location');
        expect(await audienceNow({ ...client, workspace: undefined }, photo)).toBeNull();
        expect(drive.asked).toBe(0);
    });
});
