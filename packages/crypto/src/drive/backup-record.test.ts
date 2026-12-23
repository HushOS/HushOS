import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
    BACKUP_DOCUMENT,
    backupFamilyNews,
    backupPhotoKeys,
    changeBackupRecord,
    checkBackupFolder,
    readBackupRecord,
    uploadAudienceDigest,
    type BackupAsked,
    type BackupChange,
    type BackupMark,
    type BackupPlace,
    type BackupReading,
    type BackupRow,
    type BackupVerdict,
    type BackupViewer,
    type BackupWrite,
} from './backup-record';
import { encode } from '../primitives/keys';
import { DOCUMENT_MAX_BYTES, openDocument, sealDocument } from './drive';

type Case = {
    name: string;
    me?: string;
    row: BackupRow;
    mark: BackupMark | null;
    reading: Omit<BackupReading, 'record' | 'version' | 'past' | 'age' | 'me'>;
    checks?: { place: BackupPlace; open: BackupViewer[]; verdict: BackupVerdict }[];
    news?: { family: string; members: string[]; news: string[] }[];
    keys?: string[];
    change?: {
        changes: BackupChange[];
        write: Omit<BackupWrite, 'document'> & { document: unknown };
    };
};
/* The same cases the core's twin reads; the answers are stated by hand in scripts/backup-record-cases.ts. */
const { cases, digests } = JSON.parse(
    readFileSync(
        new URL(
            '../../../../crates/hushos-core/fixtures/backup-record-cases.json',
            import.meta.url,
        ),
        'utf8',
    ),
) as { cases: Case[]; digests: { audience: string[]; digest: string }[] };

/* The core is given text; the web what openDocument makes of it, which is nothing if it isn't JSON. */
function opened(row: BackupRow): BackupRow {
    if (row === null || row === 'no-answer' || row.document === null) return row;
    try {
        return { ...row, document: JSON.parse(row.document as string) };
    } catch {
        return { ...row, document: null };
    }
}

const MAYAS_PHONE = '11111111-0000-4000-8000-000000000001';
test.each(cases)(
    '$name',
    ({ me = MAYAS_PHONE, row, mark, reading: expected, checks, news, keys, change }) => {
        const reading = readBackupRecord(opened(row), mark, me);
        const {
            version: _version,
            record: _record,
            past: _past,
            age: _age,
            me: _me,
            ...read
        } = reading;
        expect(read).toEqual(expected);
        for (const { place, open, verdict } of checks ?? [])
            expect(checkBackupFolder(reading, place, open)).toEqual(verdict);
        for (const { family, members, news: told } of news ?? [])
            expect(backupFamilyNews(reading, family, members)).toEqual(told);
        if (keys) expect(backupPhotoKeys(reading).map(encode)).toEqual(keys);
        if (!change) return;
        // Twice: what was read stays as it was, or a write made again on it would count twice.
        for (let time = 0; time < 2; time++) {
            expect(changeBackupRecord(reading, change.changes)).toEqual(change.write);
        }
    },
);

test('the audience’s digest is the server’s, in any order and with somebody named twice', () => {
    for (const { audience, digest } of digests) {
        expect(uploadAudienceDigest(audience)).toBe(digest);
        expect(uploadAudienceDigest([...audience].reverse().concat(audience))).toBe(digest);
    }
});

/* ---- Two devices, and the server's one rule: a write names the version it replaces ---- */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SUMMER = { space: uuid(1), folder: uuid(2) };
const [PHONE, TABLET, SHARE, NEXT_SHARE] = [uuid(3), uuid(4), uuid(5), uuid(6)];
const SAM = `person:${uuid(7)}`;
const NORA = `person:${uuid(8)}`;

class Server {
    row: Exclude<BackupRow, 'no-answer'> = null;
    /* Of the row there is, in seconds. */
    age = 0;
    /* Whether it took the write; `stale` otherwise. */
    put(over: number, document: string) {
        if (over !== (this.row?.version ?? 0)) return false;
        this.row = { version: over + 1, document: JSON.parse(document), age: null };
        this.age = 0;
        return true;
    }
}
class Device {
    mark: BackupMark | null = null;
    constructor(
        readonly server: Server,
        readonly id: string,
    ) {}
    read() {
        const { row, age } = this.server;
        const reading = readBackupRecord(row && { ...row, age }, this.mark, this.id);
        this.mark = reading.mark;
        return reading;
    }
    /* One write from what was read, `between` it and the server; made again on the newest row when stale. */
    write(changes: BackupChange[], between?: () => void): boolean[] {
        const write = changeBackupRecord(this.read(), changes);
        between?.();
        const { document } = write;
        if (document && !this.server.put(write.over, JSON.stringify(document)))
            return this.write(changes);
        this.mark = write.mark;
        return write.applied;
    }
    turnOn(between?: () => void) {
        return this.write(
            [
                { do: 'start', id: crypto.randomUUID() },
                { do: 'device', name: this.id.slice(-1), to: [SUMMER] },
            ],
            between,
        );
    }
    /* The one question after it has met a record. */
    agrees() {
        return this.write([{ do: 'agree', asked: this.asks() }]);
    }
    sees(...open: BackupViewer[]) {
        return checkBackupFolder(this.read(), SUMMER, open);
    }
    /* What a question shown on this device now is shown on. */
    asks() {
        const { record } = this.read();
        return { record: record?.id ?? null, undone: record?.undone ?? 0 };
    }
}
const yes = (who: string, asked: BackupAsked, ...shares: string[]): BackupChange => ({
    do: 'yes',
    ...SUMMER,
    who,
    shares,
    asked,
});
const TIDY: BackupChange = { do: 'tidy', devices: null };
const takeBack = (who: string): BackupChange => ({ do: 'take-back', ...SUMMER, who });
const sam = { who: SAM, shares: [SHARE] };
const nora = { who: NORA, shares: [NEXT_SHARE] };
const pair = () => {
    const server = new Server();
    return { server, phone: new Device(server, PHONE), tablet: new Device(server, TABLET) };
};
const both = () => {
    const devices = pair();
    devices.phone.turnOn();
    devices.tablet.turnOn();
    devices.tablet.agrees();
    return devices;
};

describe('two devices at once', () => {
    test('both turn backup on: one record, and both are in it', () => {
        const { phone, tablet } = pair();
        expect(phone.turnOn(() => tablet.turnOn())).toEqual([false, true]);
        const record = tablet.read().record!;
        expect(record.by).toBe(TABLET);
        expect(record.devices.map(({ id }) => id)).toEqual([TABLET, PHONE]);
        // The record it lost against isn't taken for one started again.
        expect(phone.read().restarted).toBe(false);
    });
    test('two yeses are both kept, whichever is first', () => {
        for (const [first, second] of [
            [SAM, NORA],
            [NORA, SAM],
        ] as const) {
            const { phone, tablet } = both();
            const shares = { [SAM]: SHARE, [NORA]: NEXT_SHARE };
            const say = (device: Device, who: string, between?: () => void) =>
                device.write([yes(who, device.asks(), shares[who]!)], between);
            expect(say(phone, second, () => say(tablet, first))).toEqual([true]);
            for (const device of [phone, tablet])
                expect(device.sees(sam, nora)).toEqual({
                    do: 'go',
                    audience: [SAM, NORA],
                    seen: [],
                });
        }
    });
    test('taken back while a yes is on its way: the yes doesn’t stand, in either order', () => {
        const late = both();
        late.phone.write([yes(SAM, late.phone.asks(), SHARE)]);
        // The tablet's question was shown before Sam was taken out, its yes sent after.
        const shown = late.tablet.asks();
        expect(
            late.tablet.write([yes(SAM, shown, SHARE, NEXT_SHARE)], () =>
                late.phone.write([takeBack(SAM)]),
            ),
        ).toEqual([false]);
        expect(late.tablet.sees(sam)).toMatchObject({ do: 'ask', asked: { undone: 1 } });
        // The other way round: the yes is there first, and taking back finds the newest record.
        const first = both();
        first.phone.write([yes(SAM, first.phone.asks(), SHARE)]);
        expect(
            first.phone.write([takeBack(SAM)], () =>
                first.tablet.write([yes(NORA, first.tablet.asks(), NEXT_SHARE)]),
            ),
        ).toEqual([true]);
        expect(first.tablet.sees(sam, nora)).toMatchObject({ do: 'ask', who: [sam] });
    });
    test('a yes from last week, sent by a device that was offline, brings nothing back', () => {
        const { phone, tablet } = both();
        phone.write([yes(SAM, phone.asks(), SHARE)]);
        const shown = tablet.asks();
        phone.write([takeBack(SAM)]);
        phone.write([yes(NORA, phone.asks(), NEXT_SHARE)]);
        expect(tablet.write([yes(SAM, shown, SHARE)])).toEqual([false]);
        expect(tablet.sees(sam)).toMatchObject({ do: 'ask' });
        // Asked again, on the record as it is now: now it is a yes.
        expect(tablet.write([yes(SAM, tablet.asks(), SHARE)])).toEqual([true]);
        expect(phone.sees(sam)).toMatchObject({ do: 'go' });
    });
    test('nor does it on a record started again since, where nothing was taken back yet', () => {
        const { server, phone, tablet } = both();
        const shown = tablet.asks();
        phone.write([yes(SAM, phone.asks(), SHARE)]);
        phone.write([takeBack(SAM)]);
        server.row = null;
        phone.read();
        phone.turnOn();
        tablet.turnOn();
        expect(tablet.asks().undone).toBe(shown.undone);
        expect(tablet.write([yes(SAM, shown, SHARE)])).toEqual([false]);
    });
    test('a device signed out while another’s question is open: asked once, not twice', () => {
        const { phone, tablet } = both();
        phone.write([yes(NORA, phone.asks(), NEXT_SHARE)]);
        const shown = tablet.asks();
        phone.write([{ do: 'tidy', devices: [TABLET] }]);
        expect(tablet.write([yes(SAM, shown, SHARE)])).toEqual([true]);
    });
    test('a folder nobody backs up to and back again: the old yes is gone, uncounted', () => {
        const { phone, tablet } = both();
        const shown = tablet.asks();
        phone.write([yes(SAM, shown, SHARE)]);
        phone.write([{ do: 'drop-device', id: PHONE }]);
        tablet.write([{ do: 'drop-device', id: TABLET }]);
        expect(tablet.write([yes(SAM, shown, SHARE)])).toEqual([false]);
        phone.turnOn();
        expect(phone.sees(sam)).toMatchObject({ do: 'ask', who: [sam], asked: { undone: 0 } });
    });
});

describe('a no before the yes', () => {
    test('a yes that waited offline comes after a no: Sam is asked about, not let in', () => {
        const { phone, tablet } = both();
        const shown = tablet.asks();
        // No yes to take back: the phone was asked the same question, and she said no there.
        phone.write([takeBack(SAM)]);
        expect(tablet.write([yes(SAM, shown, SHARE)])).toEqual([false]);
        expect(tablet.sees(sam)).toMatchObject({ do: 'ask' });
    });
});

describe('sharing, a yes at a time', () => {
    const named: BackupChange = { do: 'seen', ...SUMMER, who: SAM, shares: [SHARE] };
    test('shared on another device: nobody is asked once it has named the share', () => {
        const { phone, tablet } = both();
        tablet.write([yes(SAM, tablet.asks())]);
        // Sam isn't in yet: nobody new can open the folder.
        expect(phone.sees()).toMatchObject({ do: 'go', audience: [] });
        tablet.write([named]);
        for (const device of [phone, tablet])
            expect(device.sees(sam)).toEqual({ do: 'go', audience: [SAM], seen: [] });
        // It ends, and Sam gets another one next year.
        expect(phone.sees({ who: SAM, shares: [NEXT_SHARE] })).toMatchObject({ do: 'ask' });
    });
    test('that device ended before it named the share: the phone asks, however young the yes', () => {
        const { phone, tablet } = both();
        tablet.write([yes(SAM, tablet.asks())]);
        // This may be Erik's share to him, as far as the phone can tell.
        expect(phone.sees(sam)).toMatchObject({ do: 'ask', who: [sam], first: false });
        expect(phone.write([named])).toEqual([false]);
        phone.write([yes(SAM, phone.asks(), SHARE)]);
        expect(phone.sees(sam)).toMatchObject({ do: 'go' });
    });
    test('shared on the phone itself: it goes on, and names the share where that was left out', () => {
        const { server, phone, tablet } = both();
        phone.write([yes(SAM, phone.asks())]);
        const verdict = phone.sees(sam);
        expect(verdict).toMatchObject({ do: 'go', audience: [SAM] });
        server.age = 700;
        phone.write([...(verdict.do === 'go' ? verdict.seen : []), TIDY]);
        expect(tablet.sees(sam)).toMatchObject({ do: 'go' });
    });
    test('the share never came: the yes goes, and Sam is asked about when he does come', () => {
        const { server, phone } = both();
        phone.write([yes(SAM, phone.asks())]);
        server.age = 600;
        phone.write([TIDY]);
        expect(phone.sees(sam)).toMatchObject({ do: 'ask' });
    });
    test('a phone clearing up an old record leaves a yes that was saved meanwhile', () => {
        const { server, phone, tablet } = both();
        tablet.write([yes(NORA, tablet.asks())]);
        server.age = 700;
        phone.write([TIDY], () => tablet.write([yes(SAM, tablet.asks())]));
        expect(tablet.sees(sam)).toMatchObject({ do: 'go' });
    });
});

describe('the server serves something else', () => {
    test('the version from before a take-back, to the phone that made it and signed in anew', () => {
        const { server, phone } = both();
        phone.write([yes(SAM, phone.asks(), SHARE)]);
        const before = server.row;
        phone.write([takeBack(SAM)]);
        server.row = before;
        // With what it keeps, it knows better.
        expect(phone.sees(sam)).toMatchObject({ do: 'wait' });
        const again = new Device(server, PHONE);
        expect(again.sees()).toMatchObject({ do: 'go' });
        for (let time = 0; time < 2; time++)
            expect(again.sees(sam)).toMatchObject({ do: 'ask', first: true, who: [] });
        again.agrees();
        expect(again.sees(sam)).toMatchObject({ do: 'go' });
        // And the next sign-in asks again.
        expect(new Device(server, PHONE).sees(sam)).toMatchObject({ do: 'ask', first: true });
    });
    test('an old version of a record started again, to a device that knew the one before it', () => {
        const { server, phone, tablet } = both();
        server.row = null;
        phone.read();
        phone.turnOn();
        phone.write([yes(SAM, phone.asks(), SHARE)]);
        const before = server.row;
        phone.write([takeBack(SAM)]);
        server.row = before;
        expect(tablet.sees(sam)).toMatchObject({ do: 'ask', first: true });
    });
    test('junk once: read again, and nothing is lost', () => {
        const { server, phone, tablet } = both();
        tablet.write([yes(SAM, tablet.asks(), SHARE)]);
        const good = server.row;
        const age = null;
        for (const junk of [
            null,
            { version: 9, document: {}, age },
            { version: 9, document: null, age },
        ]) {
            server.row = junk;
            // No record can be started from one bad read, only from a second fetch that says the same.
            expect(phone.turnOn()).toEqual([false, false]);
            expect(server.row).toBe(junk);
            server.row = good;
            expect(phone.sees(sam)).toMatchObject({ do: 'go' });
        }
    });
    test('started again on one device: the other asks, says so once, and is in it again', () => {
        const { server, phone, tablet } = both();
        phone.write([yes(SAM, phone.asks(), SHARE)]);
        const before = server.row!;
        server.row = null;
        phone.read();
        expect(phone.turnOn()).toEqual([true, true]);
        // Version 1 again, and the tablet has seen 3: the new record says itself what it replaces.
        const reading = tablet.read();
        expect([reading.restarted, reading.startedBy]).toEqual([true, PHONE.slice(-1)]);
        expect(tablet.sees()).toMatchObject({ do: 'go' });
        expect(tablet.turnOn()).toEqual([false, true]);
        expect(tablet.read().restarted).toBe(false);
        for (const device of [phone, tablet]) {
            expect(device.sees(sam)).toMatchObject({ do: 'ask' });
            expect(device.read().record!.devices.map(({ id }) => id)).toEqual([PHONE, TABLET]);
        }
        // The old one, with its yes, from a server that kept it: neither goes by it again.
        server.row = before;
        for (const device of [phone, tablet]) {
            expect(device.sees(sam)).toEqual({ do: 'wait', why: 'again' });
            expect(device.sees(sam)).toEqual({ do: 'wait', why: 'older' });
        }
    });
    test('started again on both at once: the first stands, and nothing is asked twice', () => {
        const { server, phone, tablet } = both();
        server.row = { version: 9, document: null, age: null };
        phone.read();
        tablet.read();
        expect(phone.turnOn(() => tablet.turnOn())).toEqual([false, true]);
        expect(phone.read().record).toMatchObject({
            by: TABLET,
            devices: [{ id: TABLET }, { id: PHONE }],
        });
    });
});

/* ---- Its size, and its seal ---- */

test('a record of exactly the document’s limit is written, and one byte more is not', () => {
    const server = new Server();
    const phone = new Device(server, PHONE);
    phone.turnOn();
    const reading = phone.read();
    const named = (name: string) =>
        changeBackupRecord(reading, [{ do: 'device', name, to: [SUMMER] }]);
    // In bytes, not letters: an ä is two.
    const bytes = (name: string) => Buffer.byteLength(JSON.stringify(named(name).document));
    const most = `ä${'a'.repeat(DOCUMENT_MAX_BYTES - bytes('') - 2)}`;
    expect(bytes(most)).toBe(DOCUMENT_MAX_BYTES);
    expect(named(`${most}a`)).toEqual({
        document: null,
        over: 1,
        applied: [false],
        full: true,
        mark: reading.mark,
    });
});

test('it is sealed for its own drive, kind and version', async () => {
    const [key, workspaceId] = [new Uint8Array(32).fill(1), uuid(9)];
    const server = new Server();
    new Device(server, PHONE).turnOn();
    const { document } = server.row!;
    const context = { workspaceId, kind: BACKUP_DOCUMENT, version: 1 };
    const envelope = await sealDocument(document, key, context);
    expect(await openDocument(envelope, key, context)).toEqual(document);
    // As another version, so the server can't pass an old record for a new one.
    for (const other of [{ version: 2 }, { kind: 'tags' }, { workspaceId: uuid(10) }])
        await expect(openDocument(envelope, key, { ...context, ...other })).rejects.toThrow();
});

test('a change that names nobody, or nothing, is a mistake of the app’s', () => {
    const tagKey = (n: number) => encode(new Uint8Array(32).fill(n));
    const { phone } = both();
    const place = { ...SUMMER };
    const asked = phone.asks();
    const wrong: BackupChange[] = [
        yes('team:1', asked),
        yes('person:sam', asked),
        yes(`link:${uuid(1)}`, asked, SHARE),
        yes(SAM, asked, 'share'),
        yes(SAM, { ...asked, record: 'record' }),
        { do: 'take-back', space: place.space, folder: 'Summer', who: SAM },
        { do: 'drop-device', id: 'phone' },
        { do: 'old-key', key: encode(new Uint8Array(31)), now: tagKey(1) },
        { do: 'old-key', key: tagKey(1), now: encode(new Uint8Array(31)) },
        // The one in use.
        { do: 'old-key', key: tagKey(1), now: tagKey(1) },
        { do: 'moved', from: place, to: { ...place, folder: 'Summer' } },
        { do: 'moved', from: { ...place, space: '' }, to: place },
        { do: 'device', name: 'a', to: [{ ...place, space: '' }] },
        { do: 'told', family: uuid(1), add: ['Nora'], gone: [] },
    ];
    for (const change of wrong)
        expect(() => phone.write([change])).toThrow(/backup|yes names|key of photo tags/);
    expect(() => changeBackupRecord(readBackupRecord(null, null, 'phone'), [])).toThrow(/backup/);
});
