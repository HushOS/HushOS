import { writeFile } from 'node:fs/promises';
import type {
    BackupChange,
    BackupMark,
    BackupPlace,
    BackupReading,
    BackupRow,
    BackupVerdict,
    BackupViewer,
    BackupWrite,
} from '../src/drive/backup-record';

/*
 * Writes crates/hushos-core/fixtures/backup-record-cases.json: what the apps make of the sealed `backup`
 * record (src/drive/backup-record.ts and its twin). Every expected answer is stated here by hand; nothing
 * is asked of the code they test. Run with `bun run --cwd packages/crypto fixtures:backup-record`.
 */
const fixture = new URL(
    '../../../crates/hushos-core/fixtures/backup-record-cases.json',
    import.meta.url,
);

const id = (kind: number, n: number) =>
    `${String(kind).repeat(8)}-0000-4000-8000-${String(n).padStart(12, '0')}`;
/* Devices, shares, records and people, by name. */
const PHONE = id(1, 1);
const TABLET = id(1, 2);
const OLD_PHONE = id(1, 3);
const RECORD = id(2, 1);
const RECORD_2 = id(2, 2);
const RECORD_3 = id(2, 3);
const SAM_ID = id(3, 1);
const NORA_ID = id(3, 2);
const ERIK_ID = id(3, 3);
const SAM = `person:${SAM_ID}`;
const NORA = `person:${NORA_ID}`;
const SHARE = id(4, 1);
const SHARE_2 = id(4, 2);
const SHARE_3 = id(4, 3);
const LINK = `link:${id(5, 1)}`;
const LINK_2 = `link:${id(5, 2)}`;
const FAMILY_ID = id(6, 1);
const FAMILY = `family:${FAMILY_ID}`;
const SUMMER: BackupPlace = { space: id(7, 1), folder: id(8, 1) };
const CAMERA: BackupPlace = { space: id(7, 1), folder: id(8, 2) };

type Json = Record<string, unknown>;
/* `until`: a field of an app to come. */
type Yes = { who: string; seen?: string[]; sharing?: string; until?: string };
const record = (parts: Json = {}): Json => ({
    version: 1,
    id: RECORD,
    by: PHONE,
    replaces: [],
    undone: 0,
    devices: [device(PHONE, 'Maya’s iPhone', SUMMER)],
    folders: [],
    families: [],
    ...parts,
});
const device = (device: string, name: string, ...to: BackupPlace[]) => ({ id: device, name, to });
const yeses = (place: BackupPlace, ...yes: Yes[]) => ({ ...place, yes });
const row = (version: number, document: unknown, age: number | null = 5): BackupRow => ({
    version,
    age,
    document:
        document === null || typeof document === 'string' ? document : JSON.stringify(document),
});
const mark = (
    version: number,
    unread: number | null = null,
    id: string | null = RECORD,
    ...past: string[]
): BackupMark => ({ version, id, agreed: id !== null, past, unread });
/* The same on a device that hasn't asked its person since it met the record. */
const unasked = (mark: BackupMark): BackupMark => ({ ...mark, agreed: false });
const seen = (who: string, ...shares: string[]): BackupViewer => ({ who, shares });
const wait = (why: Extract<BackupVerdict, { do: 'wait' }>['why']): BackupVerdict => ({
    do: 'wait',
    why,
});
const go = (audience: string[], filled: BackupChange[] = []): BackupVerdict => ({
    do: 'go',
    audience,
    seen: filled,
});
const ask = (undone: number, ...who: BackupViewer[]): BackupVerdict => ({
    do: 'ask',
    who,
    first: false,
    asked: { record: RECORD, undone },
});
const askFirst = (record: string, undone: number, ...who: BackupViewer[]): BackupVerdict => ({
    do: 'ask',
    who,
    first: true,
    asked: { record, undone },
});

type Reading = Omit<BackupReading, 'record' | 'version' | 'past' | 'age' | 'me'>;
const reading = (
    state: BackupReading['state'],
    after: BackupMark | null,
    startedBy?: string | null,
): Reading => ({
    state,
    mark: after,
    restarted: startedBy !== undefined,
    startedBy: startedBy ?? null,
});
type Check = { place: BackupPlace; open: BackupViewer[]; verdict: BackupVerdict };
type News = { family: string; members: string[]; news: string[] };
type Change = {
    changes: BackupChange[];
    write: Omit<BackupWrite, 'document'> & { document: Json | null };
};
/* `me`: the device that reads, the phone unless said. */
const cases: ({
    name: string;
    me?: string;
    row: BackupRow;
    mark: BackupMark | null;
    reading: Reading;
} & {
    checks?: Check[];
    news?: News[];
    keys?: string[];
    change?: Change;
})[] = [];

const ALONE: Check = { place: SUMMER, open: [], verdict: go([]) };
const sam = (verdict: BackupVerdict, ...shares: string[]): Check => ({
    place: SUMMER,
    open: [seen(SAM, ...(shares.length ? shares : [SHARE]))],
    verdict,
});

/* ---- What the server's answer is taken for ---- */

const fresh = [
    { do: 'start', id: RECORD_2 },
    { do: 'device', name: 'Maya’s iPad', to: [SUMMER] },
] satisfies BackupChange[];
const anew = (...replaces: string[]) =>
    record({
        id: RECORD_2,
        by: TABLET,
        replaces,
        devices: [device(TABLET, 'Maya’s iPad', SUMMER)],
    });
/* Nothing of what is asked stands, and nothing is sent. */
const refused = (over: number, after: BackupMark | null): Change => ({
    changes: fresh,
    write: { document: null, over, applied: [false, false], full: false, mark: after },
});
const started = (over: number, ...replaces: string[]): Change => ({
    changes: fresh,
    write: {
        document: anew(...replaces),
        over,
        applied: [true, true],
        full: false,
        mark: mark(over + 1, null, RECORD_2, ...replaces),
    },
});

cases.push(
    {
        me: TABLET,
        name: 'no record, and none was ever seen',
        row: null,
        mark: null,
        reading: reading('new', null),
        checks: [
            ALONE,
            sam({
                do: 'ask',
                who: [seen(SAM, SHARE)],
                first: false,
                asked: { record: null, undone: 0 },
            }),
        ],
        change: started(0),
    },
    {
        me: TABLET,
        name: 'no answer from the server says nothing about who may see the folder',
        row: 'no-answer',
        mark: mark(4),
        reading: reading('no-answer', mark(4)),
        checks: [ALONE, sam(wait('no-answer'))],
        change: refused(0, mark(4)),
    },
    {
        me: TABLET,
        name: 'a record that is gone is read again first',
        row: null,
        mark: mark(4),
        reading: reading('again', mark(4, 0)),
        checks: [ALONE, sam(wait('again'))],
        change: refused(0, mark(4, 0)),
    },
    {
        me: TABLET,
        name: 'a record that is gone twice may be started again',
        row: null,
        mark: mark(4, 0),
        reading: reading('older', mark(4, 0)),
        checks: [ALONE, sam(wait('older'))],
        change: started(0, RECORD),
    },
    {
        name: 'an older version than this device has seen, though its yes would cover',
        row: row(3, record({ folders: [yeses(SUMMER, { who: SAM, seen: [SHARE] })] })),
        mark: mark(4),
        reading: reading('again', mark(4, 3)),
        checks: [ALONE, sam(wait('again'))],
    },
    {
        me: TABLET,
        name: 'an older version twice: the new one it starts is this device’s newest',
        row: row(3, record()),
        mark: mark(9, 3),
        reading: reading('older', mark(9, 3)),
        checks: [sam(wait('older'))],
        change: started(3, RECORD),
    },
    {
        name: 'a bad answer after another kind of bad answer is the first of its kind',
        row: null,
        mark: mark(4, 5),
        reading: reading('again', mark(4, 0)),
    },
    {
        me: TABLET,
        name: 'a record that does not open is read again first',
        row: row(5, null),
        mark: mark(4),
        reading: reading('again', mark(4, 5)),
        checks: [ALONE, sam(wait('again'))],
        change: refused(5, mark(4, 5)),
    },
    {
        me: TABLET,
        name: 'a record that does not open twice',
        row: row(5, null),
        mark: mark(4, 5),
        reading: reading('broken', mark(4, 5)),
        checks: [ALONE, sam(wait('broken'))],
        change: started(5, RECORD),
    },
    {
        name: 'a good answer after a bad one: the bad one is forgotten',
        row: row(5, record()),
        mark: mark(4, 5),
        reading: reading('ready', mark(5)),
        // Its own record stays: there is one, and it can be read.
        change: {
            changes: [fresh[0]!],
            write: { document: null, over: 5, applied: [false], full: false, mark: mark(5) },
        },
    },
    {
        me: TABLET,
        name: 'a record of a later app is never written over, and waits however often it is read',
        row: row(5, { ...record(), version: 2, devices: 'something else' }),
        mark: mark(4, 5),
        reading: reading('later', mark(5)),
        checks: [ALONE, sam(wait('later'))],
        change: refused(5, mark(5)),
    },
    {
        name: 'another device started the record again: its name, and the yeses given before are gone',
        row: row(6, anew(RECORD)),
        mark: mark(5),
        reading: reading('ready', unasked(mark(6, null, RECORD_2, RECORD)), 'Maya’s iPad'),
        checks: [ALONE, sam(askFirst(RECORD_2, 0, seen(SAM, SHARE)))],
        change: {
            changes: [{ do: 'device', name: 'Maya’s iPhone', to: [SUMMER] }],
            write: {
                document: {
                    ...anew(RECORD),
                    devices: [
                        device(TABLET, 'Maya’s iPad', SUMMER),
                        device(PHONE, 'Maya’s iPhone', SUMMER),
                    ],
                },
                over: 6,
                applied: [true],
                full: false,
                mark: unasked(mark(7, null, RECORD_2, RECORD)),
            },
        },
    },
    {
        name: 'started again where the record was gone: below the version seen, and still the newer one',
        row: row(1, anew(RECORD)),
        mark: mark(5),
        reading: reading('ready', unasked(mark(1, null, RECORD_2, RECORD)), 'Maya’s iPad'),
    },
    {
        name: 'started again twice while this device slept, by one that is no longer in it',
        row: row(7, record({ id: RECORD_3, by: TABLET, replaces: [RECORD, RECORD_2] })),
        mark: mark(5),
        reading: reading('ready', unasked(mark(7, null, RECORD_3, RECORD, RECORD_2)), null),
    },
    {
        name: 'the record that was replaced, served again with a higher version and its old yes',
        row: row(5, record({ folders: [yeses(SUMMER, { who: SAM, seen: [SHARE] })] })),
        mark: mark(1, 5, RECORD_2, RECORD),
        reading: reading('older', mark(1, 5, RECORD_2, RECORD)),
        checks: [ALONE, sam(wait('older'))],
    },
    {
        name: 'one that was replaced and names the one that replaced it: neither is gone by',
        row: row(9, record({ replaces: [RECORD_2] })),
        mark: mark(1, null, RECORD_2, RECORD),
        reading: reading('again', mark(1, 9, RECORD_2, RECORD)),
    },
    {
        me: TABLET,
        name: 'a record that says nothing of the one known here, with a yes of its own: a new one replaces both',
        row: row(
            9,
            record({
                id: RECORD_3,
                folders: [yeses(SUMMER, { who: SAM, seen: [SHARE] })],
            }),
        ),
        mark: mark(5, 9),
        reading: reading('older', mark(5, 9)),
        checks: [ALONE, sam(wait('older'))],
        change: {
            changes: fresh,
            write: {
                document: anew(RECORD, RECORD_3),
                over: 9,
                applied: [true, true],
                full: false,
                mark: mark(10, null, RECORD_2, RECORD, RECORD_3),
            },
        },
    },
    {
        me: TABLET,
        name: 'a later app’s record below the version seen is still never written over',
        row: row(1, { version: 2 }),
        mark: mark(5, 1),
        reading: reading('later', mark(5)),
        change: refused(1, mark(5)),
    },
);

cases.push({
    me: TABLET,
    name: 'the first record and the yes to its question in one write; one shown on a record is not its own',
    row: null,
    mark: null,
    reading: reading('new', null),
    change: {
        changes: [
            ...fresh,
            { do: 'yes', ...SUMMER, who: LINK, shares: [], asked: { record: null, undone: 0 } },
            { do: 'yes', ...SUMMER, who: SAM, shares: [], asked: { record: RECORD_2, undone: 0 } },
        ],
        write: {
            document: { ...anew(), folders: [yeses(SUMMER, { who: LINK })] },
            over: 0,
            applied: [true, true, true, false],
            full: false,
            mark: mark(1, null, RECORD_2),
        },
    },
});

cases.push({
    me: TABLET,
    name: 'a yes that waited since before there was a record doesn’t stand in one started over another',
    row: row(5, null),
    mark: mark(4, 5),
    reading: reading('broken', mark(4, 5)),
    change: {
        changes: [
            ...fresh,
            { do: 'yes', ...SUMMER, who: LINK, shares: [], asked: { record: null, undone: 0 } },
        ],
        write: { ...started(5, RECORD).write, applied: [true, true, false] },
    },
});

/* A key of photo tags: 32 bytes of `n`. */
const photoKey = (n: number) => Buffer.alloc(32, n).toString('base64url');

/* What isn't a record: each read twice already, so it is `broken`. */
const yes = (yes: unknown) => record({ folders: [{ ...SUMMER, yes: [yes] }] });
const nested = (depth: number) => `${'['.repeat(depth)}${']'.repeat(depth)}`;
const withField = (field: string) => `${JSON.stringify(record()).slice(0, -1)},"later":${field}}`;
for (const [name, document] of [
    ['not JSON', '{'],
    ['a list', []],
    ['no version', record({ version: undefined })],
    ['version 0', record({ version: 0 })],
    ['a version that is text', record({ version: '1' })],
    ['a version between two', record({ version: 1.5 })],
    ['no id', record({ id: undefined })],
    ['an id in capitals', record({ id: 'AAAAAAAA-0000-4000-8000-000000000001' })],
    ['nobody who started it', record({ by: undefined })],
    ['nothing said of what it replaces', record({ replaces: undefined })],
    ['a count below nothing', record({ undone: -1 })],
    ['a count JavaScript can’t hold', record({ undone: 2 ** 53 })],
    ['no devices', record({ devices: undefined })],
    ['a device without a name', record({ devices: [{ id: PHONE, to: [] }] })],
    [
        'a device with a folder of no drive',
        record({ devices: [{ ...device(PHONE, 'a'), to: [{ folder: SUMMER.folder }] }] }),
    ],
    ['a folder without its yeses', record({ folders: [SUMMER] })],
    ['a yes to no one', yes({ seen: [] })],
    ['a yes to a person without an id', yes({ who: 'person:sam', seen: [] })],
    ['a yes to a person with a line more', yes({ who: `${SAM}\n`, seen: [] })],
    ['a yes to a person on no share', yes({ who: SAM })],
    ['a yes to a person on a share that is none', yes({ who: SAM, seen: ['1'] })],
    ['a share made by a device that is none', yes({ who: SAM, seen: [], sharing: '1' })],
    ['a yes to a link without an id', yes({ who: 'link:' })],
    ['a family nobody was told in', record({ families: [{ id: FAMILY_ID }] })],
    ['keys that are no list', record({ keys: photoKey(1) })],
    ['a key too short', record({ keys: [photoKey(1), photoKey(1).slice(0, 42)] })],
    ['a key spelled another way', record({ keys: [`${photoKey(1).slice(0, 42)}F`] })],
    ['half a character', withField('"\\ud800"')],
    ['a number past every number', withField('1e999')],
    ['nested too deep', withField(nested(127))],
] as const)
    cases.push({
        name: `not a record: ${name}`,
        row: row(5, document),
        mark: mark(4, 5),
        reading: reading('broken', mark(4, 5)),
        checks: [sam(wait('broken'))],
    });
cases.push({
    name: 'nested as deep as the two can read',
    row: row(5, withField(nested(126))),
    mark: mark(5),
    reading: reading('ready', mark(5)),
});

/* ---- Who a yes covers ---- */

const covered = (name: string, parts: Json, ...checks: Check[]) =>
    cases.push({
        name,
        row: row(5, record(parts)),
        mark: mark(5),
        reading: reading('ready', mark(5)),
        checks,
    });
const check = (verdict: BackupVerdict, ...open: BackupViewer[]): Check => ({
    place: SUMMER,
    open,
    verdict,
});
const samSaw = { folders: [yeses(SUMMER, { who: SAM, seen: [SHARE] })] };
const filled = (...shares: string[]): BackupChange => ({
    do: 'seen',
    ...SUMMER,
    who: SAM,
    shares,
});

covered(
    'a person, for as long as a share it was seen on lives',
    samSaw,
    sam(go([SAM])),
    // Ended, and shared again: another share, so another question.
    sam(ask(0, seen(SAM, SHARE_2)), SHARE_2),
    // Shared twice, on the folder and the one above: covered, and the other is named with the next write.
    sam(go([SAM], [filled(SHARE_2, SHARE)]), SHARE_2, SHARE),
    // Somebody else, and Sam beside them: only the one there is no yes for is asked about.
    check(ask(0, seen(NORA, SHARE_3)), seen(SAM, SHARE), seen(NORA, SHARE_3)),
    // The same yes says nothing of another folder, or of a folder of that id in another drive.
    { place: CAMERA, open: [seen(SAM, SHARE)], verdict: ask(0, seen(SAM, SHARE)) },
    {
        place: { ...SUMMER, space: id(7, 2) },
        open: [seen(SAM, SHARE)],
        verdict: ask(0, seen(SAM, SHARE)),
    },
    ALONE,
);
covered(
    'a person whose yes is for a year’s share: it covers a photo that goes into that year, and none that goes into another, where a share of somebody else’s opens the folder to them',
    samSaw,
    sam(go([SAM], [filled(SHARE_2, SHARE)]), SHARE_2, SHARE),
    sam(ask(0, seen(SAM, SHARE_2)), SHARE_2),
);
covered(
    'a person another device was making a share for: whose this one is, nobody can say',
    { folders: [yeses(SUMMER, { who: SAM, seen: [], sharing: TABLET })] },
    sam(ask(0, seen(SAM, SHARE))),
    ALONE,
);
covered(
    'the next share of a person, made by another device: the one before still holds',
    { folders: [yeses(SUMMER, { who: SAM, seen: [SHARE], sharing: TABLET })] },
    sam(go([SAM])),
    sam(ask(0, seen(SAM, SHARE_2)), SHARE_2),
);
covered(
    'a yes that names no share and no device covers nobody',
    { folders: [yeses(SUMMER, { who: SAM, seen: [] })] },
    sam(ask(0, seen(SAM, SHARE))),
);
covered(
    'a person this device is making a share for',
    { folders: [yeses(SUMMER, { who: SAM, seen: [], sharing: PHONE })] },
    sam(go([SAM], [filled(SHARE)])),
    ALONE,
);
covered(
    'a link, and no other link; a family, and no other family',
    { undone: 7, folders: [yeses(SUMMER, { who: LINK }, { who: FAMILY })] },
    check(go([FAMILY, LINK]), seen(LINK), seen(FAMILY), seen(LINK)),
    check(ask(7, seen(LINK_2)), seen(LINK), seen(LINK_2)),
    check(ask(7, seen(`family:${id(6, 2)}`)), seen(`family:${id(6, 2)}`)),
);
covered(
    'a kind of viewer this app does not know: a yes to it counts for nothing',
    { folders: [yeses(SUMMER, { who: 'team:1' }, { who: SAM, seen: [SHARE] })] },
    check(wait('unknown'), seen('team:1')),
    check(wait('unknown'), seen(SAM, SHARE), seen('team:1')),
    sam(go([SAM])),
);

cases.push(
    {
        name: 'a device that has just met the record asks, whatever it says: it may be an old version of it',
        row: row(5, record(samSaw)),
        mark: null,
        reading: reading('ready', unasked(mark(5))),
        checks: [
            ALONE,
            sam(askFirst(RECORD, 0)),
            check(askFirst(RECORD, 0, seen(NORA, SHARE_3)), seen(SAM, SHARE), seen(NORA, SHARE_3)),
        ],
        change: {
            // The answer: its yes says nothing new, and this device goes by the record from now on.
            changes: [
                {
                    do: 'yes',
                    ...SUMMER,
                    who: SAM,
                    shares: [SHARE],
                    asked: { record: RECORD, undone: 0 },
                },
                { do: 'agree', asked: { record: RECORD, undone: 0 } },
            ],
            write: { document: null, over: 5, applied: [true, true], full: false, mark: mark(5) },
        },
    },
    {
        name: 'it asks until it has its answer, and an answer to an older question is none',
        row: row(6, record({ ...samSaw, undone: 1 })),
        mark: unasked(mark(5)),
        reading: reading('ready', unasked(mark(6))),
        checks: [sam(askFirst(RECORD, 1))],
        change: {
            changes: [
                { do: 'device', name: 'iPhone', to: [SUMMER] },
                { do: 'agree', asked: { record: RECORD, undone: 0 } },
            ],
            write: {
                document: record({
                    ...samSaw,
                    undone: 1,
                    devices: [device(PHONE, 'iPhone', SUMMER)],
                }),
                over: 6,
                applied: [true, false],
                full: false,
                mark: unasked(mark(7)),
            },
        },
    },
);

/* ---- News of a family ---- */

cases.push(
    {
        name: 'who is new in a family she said yes to',
        row: row(
            5,
            record({
                folders: [yeses(SUMMER, { who: FAMILY })],
                families: [{ id: FAMILY_ID, told: [SAM_ID] }],
            }),
        ),
        mark: mark(5),
        reading: reading('ready', mark(5)),
        news: [
            { family: FAMILY_ID, members: [SAM_ID, NORA_ID, NORA_ID], news: [NORA_ID] },
            { family: FAMILY_ID, members: [SAM_ID], news: [] },
            // Not one she said yes to.
            { family: id(6, 2), members: [NORA_ID], news: [] },
        ],
        change: {
            // Erik left: if he comes back he is new again.
            changes: [
                { do: 'told', family: FAMILY_ID, add: [NORA_ID, ERIK_ID], gone: [ERIK_ID, SAM_ID] },
                { do: 'told', family: id(6, 2), add: [NORA_ID], gone: [] },
            ],
            write: {
                document: record({
                    folders: [yeses(SUMMER, { who: FAMILY })],
                    families: [{ id: FAMILY_ID, told: [NORA_ID] }],
                }),
                over: 5,
                applied: [true, false],
                full: false,
                mark: mark(6),
            },
        },
    },
    {
        name: 'no news from a record that can’t be read',
        row: 'no-answer',
        mark: mark(5),
        reading: reading('no-answer', mark(5)),
        news: [{ family: FAMILY_ID, members: [NORA_ID], news: [] }],
    },
);

/* ---- Changes ---- */

const changed = (
    name: string,
    before: Json,
    changes: BackupChange[],
    after: Json | null,
    applied = changes.map(() => true),
    age: number | null = 5,
) =>
    cases.push({
        name,
        row: row(5, record(before), age),
        mark: mark(5),
        reading: reading('ready', mark(5)),
        change: {
            changes,
            write: {
                document: after && record(after),
                over: 5,
                applied,
                full: false,
                mark: after ? mark(6) : mark(5),
            },
        },
    });
const sayYes = (who: string, undone: number, ...shares: string[]): BackupChange => ({
    do: 'yes',
    ...SUMMER,
    who,
    shares,
    asked: { record: RECORD, undone },
});
const takeBack = (who: string): BackupChange => ({ do: 'take-back', ...SUMMER, who });
const samSeen = (...seen: string[]) => ({ folders: [yeses(SUMMER, { who: SAM, seen })] });
const sharing = (sharing: string, ...seen: string[]) => ({
    folders: [yeses(SUMMER, { who: SAM, seen, sharing })],
});

changed(
    'a yes before the share, and to a link and a family',
    {},
    [sayYes(SAM, 0), sayYes(LINK, 0), sayYes(FAMILY, 0)],
    {
        folders: [
            yeses(SUMMER, { who: SAM, seen: [], sharing: PHONE }, { who: LINK }, { who: FAMILY }),
        ],
    },
);
changed(
    'a yes to somebody shared with again keeps the shares it was seen on',
    samSeen(SHARE),
    [sayYes(SAM, 0, SHARE_2, SHARE)],
    samSeen(SHARE, SHARE_2),
);
changed(
    'a yes before the next share, beside the ones it was seen on',
    samSeen(SHARE),
    [sayYes(SAM, 0)],
    sharing(PHONE, SHARE),
);
changed('the same yes again writes nothing', samSeen(SHARE), [sayYes(SAM, 0, SHARE)], null);
changed(
    'a yes from before something was taken back',
    { undone: 3 },
    [sayYes(SAM, 2, SHARE)],
    null,
    [false],
);
changed('a yes that names a count to come', { undone: 3 }, [sayYes(SAM, 4, SHARE)], null, [false]);
changed(
    'a yes to a question from another record, or from before there was one',
    {},
    [
        { ...sayYes(SAM, 0, SHARE), asked: { record: RECORD_2, undone: 0 } },
        { ...sayYes(LINK, 0), asked: { record: null, undone: 0 } },
    ],
    null,
    [false, false],
);
changed(
    'a yes for a folder nothing backs up to',
    { devices: [device(PHONE, 'Maya’s iPhone', CAMERA)] },
    [sayYes(SAM, 0, SHARE)],
    null,
    [false],
);
changed(
    'taking back',
    { undone: 3, ...samSeen(SHARE) },
    [takeBack(SAM), sayYes(SAM, 3, SHARE), sayYes(NORA, 4, SHARE_3)],
    { undone: 4, folders: [yeses(SUMMER, { who: NORA, seen: [SHARE_3] })] },
    [true, false, true],
);
changed(
    'a no where there was no yes counts: one that waited offline comes too late',
    { undone: 3 },
    [takeBack(SAM), sayYes(SAM, 3, SHARE)],
    { undone: 4 },
    [true, false],
);
changed('the share this device made', sharing(PHONE), [filled(SHARE)], samSeen(SHARE));
changed(
    'a share that was changed, not made: the server keeps its id',
    sharing(PHONE, SHARE),
    [filled(SHARE)],
    samSeen(SHARE),
);
changed(
    'a share another device is making isn’t named by this one, who can’t know it is that one',
    sharing(TABLET),
    [filled(SHARE)],
    null,
    [false],
);
changed(
    'another share the yes covers is named, and what the other device is making stays open',
    sharing(TABLET, SHARE),
    [filled(SHARE_2, SHARE)],
    sharing(TABLET, SHARE, SHARE_2),
);
changed(
    'the share wasn’t made after all: the ones before still count',
    sharing(PHONE, SHARE),
    [filled()],
    samSeen(SHARE),
);
changed('nothing is given up for another device', sharing(TABLET, SHARE), [filled()], null, [
    false,
]);
changed(
    'asked instead, the person says yes: the share is named, whoever made it',
    sharing(TABLET),
    [sayYes(SAM, 0, SHARE)],
    sharing(TABLET, SHARE),
);
changed(
    'a share is named only on a yes that covers it',
    samSeen(SHARE),
    [filled(SHARE_2), { do: 'seen', ...SUMMER, who: NORA, shares: [SHARE_3] }],
    null,
    [false, false],
);
const waiting = {
    folders: [
        yeses(
            SUMMER,
            { who: SAM, seen: [], sharing: PHONE },
            { who: NORA, seen: [SHARE_3], sharing: TABLET },
            { who: LINK },
        ),
    ],
};
const tidy = (...devices: string[]): BackupChange => ({
    do: 'tidy',
    devices: devices.length ? devices : null,
});
const aged = (name: string, age: number | null, changes: BackupChange[], after: Json | null) =>
    changed(name, waiting, changes, after, undefined, age);
aged('a yes waits for its share ten minutes: not over yet', 599, [tidy()], null);
aged('a yes whose record’s age nobody knows waits on', null, [tidy()], null);
aged('a yes that waited ten minutes goes, uncounted', 600, [tidy()], {
    folders: [yeses(SUMMER, { who: NORA, seen: [SHARE_3] }, { who: LINK })],
});
aged('a yes that got its share in the same write stays', 600, [filled(SHARE), tidy()], {
    folders: [
        yeses(SUMMER, { who: SAM, seen: [SHARE] }, { who: NORA, seen: [SHARE_3] }, { who: LINK }),
    ],
});
const twoDevices = {
    undone: 2,
    devices: [
        device(PHONE, 'Maya’s iPhone', SUMMER),
        device(OLD_PHONE, 'Maya’s old iPhone', SUMMER, CAMERA),
    ],
    folders: [
        yeses(SUMMER, { who: SAM, seen: [SHARE] }),
        yeses(CAMERA, { who: LINK }, { who: FAMILY }),
    ],
    families: [{ id: FAMILY_ID, told: [SAM_ID] }],
};
const oneDevice = {
    undone: 2,
    devices: [device(PHONE, 'Maya’s iPhone', SUMMER)],
    folders: [yeses(SUMMER, { who: SAM, seen: [SHARE] })],
};
changed(
    'a device that is signed out takes its folders along, but not what others back up to, and no count moves',
    twoDevices,
    [tidy(PHONE, TABLET), sayYes(NORA, 2, SHARE_3)],
    {
        ...oneDevice,
        folders: [yeses(SUMMER, { who: SAM, seen: [SHARE] }, { who: NORA, seen: [SHARE_3] })],
    },
);
changed(
    'backup turned off on one device',
    twoDevices,
    [{ do: 'drop-device', id: OLD_PHONE }],
    oneDevice,
);
changed(
    'a device that moved to another folder takes no yes along',
    oneDevice,
    [{ do: 'device', name: 'iPhone', to: [CAMERA] }],
    { undone: 2, devices: [device(PHONE, 'iPhone', CAMERA)] },
);
/* Summer, sent again into a family's folder: another space, another id. */
const FAMILY_SUMMER: BackupPlace = { space: id(7, 2), folder: id(8, 3) };
const toFamily: BackupChange = { do: 'moved', from: SUMMER, to: FAMILY_SUMMER };
const yesToFamily = (place: BackupPlace): BackupChange => ({
    do: 'yes',
    ...place,
    who: FAMILY,
    shares: [],
    asked: { record: RECORD, undone: 2 },
});
changed(
    'a folder sent again elsewhere: every device that backs up to it follows, a yes to the old place goes, and one to the new stands',
    twoDevices,
    [toFamily, yesToFamily(FAMILY_SUMMER)],
    {
        ...twoDevices,
        devices: [
            device(PHONE, 'Maya’s iPhone', FAMILY_SUMMER),
            device(OLD_PHONE, 'Maya’s old iPhone', FAMILY_SUMMER, CAMERA),
        ],
        folders: [
            yeses(CAMERA, { who: LINK }, { who: FAMILY }),
            yeses(FAMILY_SUMMER, { who: FAMILY }),
        ],
    },
);
changed(
    'a yes to the place it was moved from doesn’t stand any more',
    oneDevice,
    [toFamily, yesToFamily(SUMMER)],
    { undone: 2, devices: [device(PHONE, 'Maya’s iPhone', FAMILY_SUMMER)] },
    [true, false],
);
changed(
    'a folder nothing backs up to was moved, or this one within another drive of the same ids: nothing to follow',
    oneDevice,
    [
        { do: 'moved', from: CAMERA, to: FAMILY_SUMMER },
        { do: 'moved', from: { ...SUMMER, space: id(7, 2) }, to: FAMILY_SUMMER },
    ],
    null,
    [false, false],
);
changed(
    'moved to where the device backs up already: one entry is left, with what this app doesn’t know of it',
    {
        devices: [
            { ...device(PHONE, 'iPhone', CAMERA), to: [{ ...SUMMER, albums: true }, CAMERA] },
        ],
    },
    [{ do: 'moved', from: SUMMER, to: CAMERA }],
    { devices: [{ ...device(PHONE, 'iPhone', CAMERA), to: [{ ...CAMERA, albums: true }] }] },
);
changed('the device list isn’t known: no device goes', twoDevices, [tidy()], null);
const later = {
    later: { a: [1, null, 'ä'] },
    devices: [
        {
            ...device(PHONE, 'Maya’s iPhone'),
            to: [{ ...SUMMER, albums: true }],
            lastSent: '2026-12-22',
        },
    ],
    folders: [
        {
            ...yeses(SUMMER, { who: 'team:1' }, { who: LINK, until: 'May' }),
            colour: 'green',
        },
    ],
    families: [],
};
changed(
    'what this app doesn’t know stays where it is',
    later,
    [
        { do: 'device', name: 'iPhone', to: [SUMMER, CAMERA] },
        sayYes(LINK, 0),
        sayYes(SAM, 0),
        tidy(),
    ],
    {
        ...later,
        devices: [
            { ...later.devices[0], name: 'iPhone', to: [{ ...SUMMER, albums: true }, CAMERA] },
        ],
        folders: [
            {
                ...later.folders[0],
                yes: [
                    { who: 'team:1' },
                    { who: LINK, until: 'May' },
                    { who: SAM, seen: [], sharing: PHONE },
                ],
            },
        ],
    },
);

/* ---- The keys photo tags were made with before ---- */

/* `n` was replaced: 99 is the one in use. */
const addKey = (n: number): BackupChange => ({
    do: 'old-key',
    key: photoKey(n),
    now: photoKey(99),
});
const keys = (...ns: number[]) => ({ keys: ns.map(photoKey) });
changed('the first key of photo tags that was replaced', {}, [addKey(1)], keys(1));
changed('another was replaced, and the one before stays', keys(1), [addKey(2)], keys(1, 2));
changed('a key another device added already changes nothing', keys(1, 2), [addKey(1)], null);
changed(
    'eight are kept, and the oldest goes',
    keys(1, 2, 3, 4, 5, 6, 7),
    [addKey(8), addKey(9)],
    keys(2, 3, 4, 5, 6, 7, 8, 9),
);
changed(
    'a record of an app that keeps more loses the oldest, never the one just added',
    keys(1, 2, 3, 4, 5, 6, 7, 8, 9, 10),
    [addKey(11)],
    keys(4, 5, 6, 7, 8, 9, 10, 11),
);
cases.push(
    {
        name: 'the keys, to know one’s own photos by',
        row: row(5, record(keys(1, 2))),
        mark: mark(5),
        reading: reading('ready', mark(5)),
        keys: keys(1, 2).keys,
    },
    {
        name: 'the newest eight of a record of an app that keeps more',
        row: row(5, record(keys(1, 2, 3, 4, 5, 6, 7, 8, 9, 10))),
        mark: mark(5),
        reading: reading('ready', mark(5)),
        keys: keys(3, 4, 5, 6, 7, 8, 9, 10).keys,
    },
    {
        name: 'no keys from a record that can’t be gone by',
        row: row(4, record(keys(1))),
        mark: mark(5),
        reading: reading('again', mark(5, 4)),
        keys: [],
    },
);

await writeFile(
    fixture,
    `${JSON.stringify(
        {
            about: 'What the apps make of the sealed `backup` record (packages/crypto/src/drive/backup-record.ts and its twin in this crate; the rules are in docs/photos-design.md 3.3). Written by packages/crypto/scripts/backup-record-cases.ts; every expected answer is stated there by hand. `row` is the server’s answer, `mark` what the device kept, and the rest what follows. The digests are Python’s hashlib over the lines.',
            digests: [
                { audience: [], digest: 'LFgclD0s6ZP_vePGUJlLo0Rmtjk3pAsNjeEJlagEKRk' },
                {
                    // The one server-side example (packages/db/src/drive.audience.test.ts), in base64url.
                    audience: [
                        'person:0b6f3a52-6f0f-4c0e-9a54-1f6a1d0c8e11',
                        'family:c0a8d1e2-7b36-4a95-8f0d-6e5b4c3d2a19',
                        'person:f2d1c7a0-3e55-4b8e-8a61-7f0f4f1b2c33',
                        'link:5a9e2d34-9d1c-4f77-b7c0-2f4e6a8b9c10',
                        'person:0b6f3a52-6f0f-4c0e-9a54-1f6a1d0c8e11',
                    ],
                    digest: 'URekCr6Jt3pPoxkpuMMET2rDbSRC2CUzp_nSIy7Cyo4',
                },
            ],
            cases,
        },
        null,
        4,
    )}\n`,
);
