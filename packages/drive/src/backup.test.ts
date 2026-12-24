import {
    backupSeen,
    changeBackupRecord,
    checkBackupFolder,
    readBackupRecord,
    type BackupChange,
    type BackupMark,
} from '@hushos/crypto/backup-record';
import { describe, expect, test } from 'vitest';
import { DriveApiError, type DocumentView } from './api';
import { createBackupRecord, type FolderPath } from './backup';
import type { DriveNode, Rpc } from './client';

/*
 * What a browser says and writes about the folders phones back photos up to. The record itself is held to
 * its rules in packages/crypto; here a phone reads what the browser left, from a server that answers late,
 * not at all, or with an older record.
 */

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [DRIVE, FAMILY, PHONE, TABLET, BROWSER] = [id(1), id(2), id(3), id(4), id(5)];
const [TRIPS, SUMMER, YEAR, SCANS, WINTER] = [id(11), id(12), id(13), id(14), id(15)];
const [ERIKS, LINK] = [id(23), id(24)];
/* With letters in them, which have two cases. */
const [SAM, SHARE] = [id(21), id(22)].map((at) => at.replace('0000-4000', 'abcd-4eff')) as [
    string,
    string,
];

const paths: Record<string, FolderPath> = {
    [SUMMER]: { name: 'Summer', above: [id(10), TRIPS] },
    [WINTER]: { name: 'Winter', above: [id(20)] },
};
const node = (at: string, name: string, parentId: string, more = {}) =>
    ({ id: at, name, parentId, kind: 'folder', workspaceId: DRIVE, ...more }) as DriveNode;
const summer = node(SUMMER, 'Summer', TRIPS);
const place = { space: DRIVE, folder: SUMMER };

const [KEY, FOREIGN] = ['A'.repeat(43), 'of another account'];

type Row = { version: number; document: unknown };
function setup() {
    let row: Row | null = null;
    let mark: BackupMark | null = null;
    let puts = 0;
    const server = {
        /* What the next writes meet instead of being taken. */
        onPut: [] as (() => void)[],
        onRead: null as (() => Row | null) | null,
        /* What happens while the worker has a record open. */
        whileOpen: null as (() => Promise<void>) | null,
        /* What happens between a write that was taken and its answer. */
        afterPut: null as (() => Promise<void>) | null,
        get row() {
            return row;
        },
        get puts() {
            return puts;
        },
        get mark() {
            return mark;
        },
    };
    /* A phone's own write. */
    function phone(changes: BackupChange[], me = PHONE) {
        const read = readBackupRecord(row && { ...row, age: null }, null, me);
        const write = changeBackupRecord(read, changes);
        expect(write.applied).not.toContain(false);
        row = { version: write.over + 1, document: write.document };
    }
    const api = {
        document: async () => {
            const served = server.onRead ? server.onRead() : row;
            return {
                document: served && {
                    version: served.version,
                    envelope: JSON.stringify(served),
                    envelopeSuite: 1,
                },
            } as { document: DocumentView | null };
        },
        putDocument: async (
            _ws: string,
            _kind: string,
            input: { version: number; envelope: string },
        ) => {
            puts++;
            server.onPut.shift()?.();
            if ((row?.version ?? 0) !== input.version)
                throw new DriveApiError('Changed since.', 'stale', 409);
            row = JSON.parse(input.envelope) as Row;
            await server.afterPut?.();
            return { document: {} as DocumentView };
        },
    };
    /* The crypto worker without its seal: the real one is in packages/crypto (session.ts). */
    const rpc = (async (
        operation: string,
        input: {
            row: { version: number; envelope: string } | null;
            mark: BackupMark | null;
            me: string;
            changes: BackupChange[];
            sealed: string;
        },
    ) => {
        const served = input.row && (JSON.parse(input.row.envelope) as Row);
        // As the seal does: another version's bytes don't open.
        const opens = served?.version === input.row?.version;
        const read = readBackupRecord(
            served && {
                version: input.row!.version,
                document: opens ? served.document : null,
                age: null,
            },
            input.mark,
            input.me,
        );
        const { whileOpen } = server;
        server.whileOpen = null;
        await whileOpen?.();
        if (operation === 'driveReadBackup') return backupSeen(read);
        if (!read.record) return { ...backupSeen(read), write: null };
        // The worker opens a key only this account's new key opens (packages/crypto).
        const changes =
            operation === 'driveKeepPhotoKey'
                ? input.sealed === FOREIGN
                    ? []
                    : [{ do: 'old-key' as const, key: input.sealed, now: 'Q'.repeat(43) }]
                : input.changes;
        const { document, over, applied, mark } = changeBackupRecord(read, changes);
        const envelope = JSON.stringify({ version: over + 1, document });
        const sealed = document && { over, envelope, workspaceKeyVersion: 1 };
        return { ...backupSeen(read), write: { applied, sealed, mark } };
    }) as unknown as Rpc;
    const browser = createBackupRecord({
        api: api as never,
        rpc,
        drive: () => DRIVE,
        device: async () => BROWSER,
        marks: {
            read: () => mark,
            write: (next) => void (mark = next),
            alone: (work) => work(),
        },
        pathOf: async ({ folder }) => paths[folder] ?? null,
    });
    /* Whether Maya's phone, which knows the record, asks before it sends to where these can see it. */
    function asks(who: string, shares: string[]) {
        const known = { version: 1, id: id(9), agreed: true, past: [], unread: null };
        const read = readBackupRecord(row && { ...row, age: null }, known, PHONE);
        return checkBackupFolder(read, place, [{ who, shares }]).do;
    }
    return { server, phone, browser, asks };
}
function backingUp(to = [place]) {
    const all = setup();
    all.phone([
        { do: 'start', id: id(9) },
        { do: 'device', name: 'Maya’s iPhone', to },
    ]);
    return all;
}

describe('what is said before somebody is let in', () => {
    test('for the folder, one above it and the year in it, and for nothing else', async () => {
        const { browser } = backingUp();
        const said = async (item: DriveNode) =>
            (await browser.said(item))?.folders.map(({ name, here }) => [name, here]);
        expect(await said(summer)).toEqual([['Summer', true]]);
        expect(await said(node(TRIPS, 'Trips', id(10)))).toEqual([['Summer', false]]);
        expect(await said(node(YEAR, '2026', SUMMER))).toEqual([['2026', true]]);
        // No photo lands in these.
        expect(await said(node(SCANS, 'Scans', SUMMER))).toBeUndefined();
        expect(await said(node(YEAR, '2026', TRIPS))).toBeUndefined();
        expect(await said(node(SUMMER, 'Summer', TRIPS, { workspaceId: FAMILY }))).toBeUndefined();
        expect(await said(node(id(30), '2026', SUMMER, { kind: 'file' }))).toBeUndefined();
    });

    test('each device is named, two of one name once', async () => {
        const { browser, phone } = backingUp();
        phone([{ do: 'device', name: 'Maya’s iPad', to: [place] }], TABLET);
        phone([{ do: 'device', name: 'Maya’s iPhone', to: [place] }], id(6));
        expect((await browser.said(summer))!.folders).toEqual([
            { place, name: 'Summer', here: true, devices: ['Maya’s iPhone', 'Maya’s iPad'] },
        ]);
    });

    test('nothing without a record, or by one older than was seen', async () => {
        const none = setup();
        expect(await none.browser.said(summer)).toBeNull();

        const { browser, server, phone } = backingUp();
        const old = server.row!;
        phone([{ do: 'device', name: 'New name', to: [place] }]);
        expect(await browser.said(summer)).not.toBeNull();
        server.onRead = () => old;
        expect(await browser.said(summer)).toBeNull();
        server.onRead = null;
        expect(await browser.said(summer)).not.toBeNull();
    });

    test('leaving a family names the folders in it that are still there', async () => {
        const { browser } = backingUp([
            place,
            { space: FAMILY, folder: WINTER },
            { space: FAMILY, folder: id(40) },
        ]);
        const inside = await browser.inside((space) => space === FAMILY);
        expect(inside.map(({ name }) => name)).toEqual(['Winter']);
    });
});

describe('every folder that is backed up to', () => {
    test('is named without being looked for, also one that isn’t here', async () => {
        const { browser, phone } = backingUp([place, { space: FAMILY, folder: id(40) }]);
        phone([{ do: 'device', name: 'Maya’s iPad', to: [place] }], TABLET);
        expect(await browser.everywhere()).toEqual(new Set([SUMMER, id(40)]));
    });

    test('is none without a record, and not known by one that can’t be gone by', async () => {
        const { browser, server, phone } = setup();
        expect(await browser.everywhere()).toEqual(new Set());
        // Damaged from the first look on, and still so at the next.
        server.onRead = () => ({ version: 1, document: 'damaged' });
        expect(await browser.everywhere()).toBeNull();
        expect(await browser.everywhere()).toBeNull();
        server.onRead = null;
        phone([
            { do: 'start', id: id(9) },
            { do: 'device', name: 'Maya’s iPhone', to: [place] },
        ]);
        expect(await browser.everywhere()).toEqual(new Set([SUMMER]));
        // It was here, and the server says there is none.
        server.onRead = () => null;
        expect(await browser.everywhere()).toBeNull();
        server.onRead = null;
        expect(await browser.everywhere()).toEqual(new Set([SUMMER]));
    });
});

describe('the yes', () => {
    test('covers the share that was made, and no other of the same person', async () => {
        const { browser, asks } = backingUp();
        const said = (await browser.said(summer))!;
        expect(asks(`person:${SAM}`, [SHARE])).toBe('ask');
        expect(await browser.agreed(said, 'person', SAM, SHARE)).toBe(true);
        expect(asks(`person:${SAM}`, [SHARE])).toBe('go');
        expect(asks(`person:${SAM}`, [ERIKS])).toBe('ask');
    });

    test('covers a link by its id', async () => {
        const { browser, asks } = backingUp();
        await browser.agreed((await browser.said(summer))!, 'link', LINK);
        expect(asks(`link:${LINK}`, [])).toBe('go');
        expect(asks(`link:${id(25)}`, [])).toBe('ask');
    });

    test('is made on the record another device wrote meanwhile, which keeps what that one wrote', async () => {
        const { browser, server, phone, asks } = backingUp();
        const said = (await browser.said(summer))!;
        server.onPut.push(() =>
            phone([{ do: 'device', name: 'Maya’s iPad', to: [place] }], TABLET),
        );
        expect(await browser.agreed(said, 'person', SAM, SHARE)).toBe(true);
        expect(asks(`person:${SAM}`, [SHARE])).toBe('go');
        expect((await browser.said(summer))!.folders[0]!.devices).toContain('Maya’s iPad');
    });

    test('falls away when a phone took one back after the dialog was opened', async () => {
        const { browser, server, phone, asks } = backingUp();
        const said = (await browser.said(summer))!;
        const old = server.row!;
        phone([{ do: 'take-back', ...place, who: `person:${SAM}` }]);
        expect(await browser.agreed(said, 'person', SAM, SHARE)).toBe(false);
        expect(asks(`person:${SAM}`, [SHARE])).toBe('ask');
        // Nothing was written, and the record it was asked of is remembered all the same.
        server.onRead = () => old;
        expect(await browser.said(summer)).toBeNull();
    });

    test('that the server never took leaves the record as readable as before', async () => {
        const { browser, server, asks } = backingUp();
        const said = (await browser.said(summer))!;
        server.onPut.push(() => {
            throw new Error('Offline.');
        });
        expect(await browser.agreed(said, 'person', SAM, SHARE)).toBe(false);
        expect(asks(`person:${SAM}`, [SHARE])).toBe('ask');
        // A mark kept for the write that failed would make the server's record look like an old one.
        expect(await browser.said(summer)).not.toBeNull();
    });

    test('never starts a record: with none left, nothing is written', async () => {
        const { browser, server } = backingUp();
        const said = (await browser.said(summer))!;
        server.onRead = () => null;
        // The second look at it is the one a phone may start a record after.
        for (let look = 0; look < 2; look++)
            expect(await browser.agreed(said, 'person', SAM, SHARE)).toBe(false);
        expect(server.puts).toBe(0);
    });

    test('isn’t written onto an older record served in the newest one’s place', async () => {
        const { browser, server, phone } = backingUp();
        const old = server.row!;
        phone([{ do: 'device', name: 'New name', to: [place] }]);
        const said = (await browser.said(summer))!;
        server.onRead = () => old;
        expect(await browser.agreed(said, 'person', SAM, SHARE)).toBe(false);
        expect(server.puts).toBe(0);
    });

    test('is saved whatever case an id comes in, and one that is no id says so', async () => {
        const { browser, asks } = backingUp();
        const said = (await browser.said(summer))!;
        expect(await browser.agreed(said, 'person', SAM.toUpperCase(), SHARE.toUpperCase())).toBe(
            true,
        );
        expect(asks(`person:${SAM}`, [SHARE])).toBe('go');
        for (const wrong of ['', 'sam', `${SAM} `, `person:${SAM}`]) {
            await expect(browser.agreed(said, 'person', wrong, SHARE)).rejects.toThrow('valid id');
            await expect(browser.agreed(said, 'person', SAM, wrong)).rejects.toThrow('valid id');
            await expect(browser.agreed(said, 'link', wrong)).rejects.toThrow('valid id');
        }
    });
});

describe('a move', () => {
    const familys = { space: FAMILY, folder: WINTER };
    const again = [{ from: place, to: familys }];
    const family = { who: `family:${id(50)}`, shares: [] };
    const check = (server: { row: Row | null }, at: typeof place, who: string, shares: string[]) =>
        checkBackupFolder(
            readBackupRecord(
                { ...server.row!, age: null },
                { version: 1, id: id(9), agreed: true, past: [], unread: null },
                PHONE,
            ),
            at,
            [{ who, shares }],
        ).do;

    test('to another drive: the phone finds its folder there, open to the family it was told of, in one write', async () => {
        const { browser, server } = backingUp();
        const said = (await browser.said([summer], { moving: true }))!;
        expect(await browser.moved(again, said, [family])).toBe(true);
        expect(server.puts).toBe(1);
        const record = server.row!.document as { devices: { to: unknown[] }[] };
        expect(record.devices[0]!.to).toEqual([familys]);
        expect(check(server, familys, family.who, [])).toBe('go');
        expect(check(server, familys, `family:${id(51)}`, [])).toBe('ask');
    });

    test('of which nothing was said still takes the phone along, and it asks', async () => {
        const { browser, server } = backingUp();
        expect(await browser.moved(again, null, [family])).toBe(true);
        expect(check(server, familys, family.who, [])).toBe('ask');
    });

    test('that stopped before a folder leaves that one without a yes', async () => {
        const winter = { space: DRIVE, folder: WINTER };
        const { browser, server } = backingUp([place, winter]);
        const both = [summer, node(WINTER, 'Winter', id(20))];
        const said = (await browser.said(both, { moving: true }))!;
        expect(said.folders).toHaveLength(2);
        await browser.moved(again, said, [family]);
        expect(check(server, familys, family.who, [])).toBe('go');
        expect(check(server, winter, family.who, [])).toBe('ask');
    });

    test('within the drive: a yes for whoever has a share there, none for somebody the server left out', async () => {
        const { browser, server } = backingUp();
        const said = (await browser.said(summer, { moving: true }))!;
        const left = `person:${ERIKS}`;
        await browser.moved([], said, [
            { who: `person:${SAM}`, shares: [SHARE] },
            { who: left, shares: [] },
            { who: `link:${LINK}`, shares: [] },
        ]);
        expect(check(server, place, `person:${SAM}`, [SHARE])).toBe('go');
        expect(check(server, place, `link:${LINK}`, [])).toBe('go');
        expect(check(server, place, left, [id(26)])).toBe('ask');
        // Not even as one this browser is about to share with: it sends no photos, and never follows up.
        expect(JSON.stringify(server.row)).not.toContain(ERIKS);
    });

    test('of folders no phone backs up to writes nothing', async () => {
        const { browser, server } = backingUp();
        const from = { space: DRIVE, folder: SCANS };
        await browser.moved([{ from, to: familys }], null, []);
        expect(server.puts).toBe(0);
    });

    test('of a year’s folder on its own says nothing: new photos stay behind', async () => {
        const { browser } = backingUp();
        expect(await browser.said(node(YEAR, '2026', SUMMER), { moving: true })).toBeNull();
    });
});

/* A browser without Web Locks: nothing keeps two tabs apart. */
test('a tab whose write is answered late leaves the mark of what was read since', async () => {
    const { browser, server, phone } = backingUp();
    const said = (await browser.said(summer))!;
    server.afterPut = async () => {
        phone([{ do: 'device', name: 'New name', to: [place] }]);
        await browser.said(summer);
        expect(server.mark!.version).toBe(3);
    };
    expect(await browser.agreed(said, 'person', SAM, SHARE)).toBe(true);
    expect(server.mark!.version).toBe(3);
});

test('what another tab read since is gone by, not the older record this one had open', async () => {
    const { browser, server, phone } = backingUp();
    phone([{ do: 'device', name: 'Second name', to: [place] }]);
    phone([{ do: 'device', name: 'Third name', to: [place] }]);
    const third = server.row!;
    const elsewhere = (name: string) => async () => {
        server.onRead = null;
        phone([{ do: 'device', name, to: [place] }]);
        await browser.said(summer);
    };
    expect(third.version).toBe(3);
    server.whileOpen = elsewhere('Fourth name');
    const said = (await browser.said(summer))!;
    expect(said.folders[0]!.devices).toEqual(['Fourth name']);

    // Served the older one every time, nothing is said.
    server.whileOpen = async () => {
        await elsewhere('Fifth name')();
        server.onRead = () => third;
    };
    expect(await browser.said(summer)).toBeNull();
    server.onRead = null;

    // And a write made on the older one never goes out.
    server.whileOpen = elsewhere('Sixth name');
    expect(await browser.agreed(said, 'person', SAM, SHARE)).toBe(true);
    expect(server.puts).toBe(1);
});

test('a record started again takes the place of the one it replaced, at a lower version', async () => {
    const { browser, server } = backingUp();
    const { document } = server.row! as { document: Record<string, unknown> };
    server.onRead = () => ({ version: 7, document });
    await browser.said(summer);
    server.onRead = () => ({ version: 1, document: { ...document, id: id(8), replaces: [id(9)] } });
    expect(await browser.said(summer)).not.toBeNull();
    expect(server.mark).toMatchObject({ version: 1, id: id(8) });
});

describe('the photo key before an account key this browser replaced', () => {
    const keys = (row: Row | null) => (row!.document as { keys?: string[] }).keys;

    test('waits for a record, and is added to the newest one', async () => {
        const { browser, phone, server } = setup();
        expect(await browser.keepPhotoKey(KEY)).toBe(false);
        expect(server.puts).toBe(0);
        phone([{ do: 'start', id: id(9) }]);
        // A phone writes first: its change stays, and the key goes over it.
        server.onPut.push(() => phone([{ do: 'device', name: 'Maya’s iPhone', to: [place] }]));
        expect(await browser.keepPhotoKey(KEY)).toBe(true);
        expect(keys(server.row)).toEqual([KEY]);
        expect((await browser.said(summer))?.folders).toHaveLength(1);
    });

    test('is still to be done when the server doesn’t take it, and nothing is left to do with another account’s', async () => {
        const { browser, server } = backingUp();
        server.onPut.push(() => {
            throw new DriveApiError('Try again.', 'unavailable', 503);
        });
        await expect(browser.keepPhotoKey(KEY)).rejects.toThrow('Try again');
        expect(await browser.keepPhotoKey(FOREIGN)).toBe(true);
        expect(keys(server.row) ?? []).toEqual([]);
    });
});
