import { sha256 } from '@noble/hashes/sha2.js';
import { DOCUMENT_MAX_BYTES } from './drive';
import { CryptoError } from '../primitives/errors';
import { decode, encode } from '../primitives/keys';

/*
 * The `backup` record (docs/photos-design.md 3.3): which of a person's devices back photos up, to which
 * folders, and who they said may see what arrives there. One sealed document of their own drive
 * (sealDocument, kind `backup`), so nobody else opens it. The twin of
 * crates/hushos-core/src/drive/backup_record.rs: crates/hushos-core/fixtures/backup-record-cases.json
 * holds both to one answer. Change neither alone.
 *
 * Pure: a row as the server gave it in, a decision or the next document out. Reading, sealing and
 * sending are the caller's, who sends one set of changes made on the newest row, and makes them again
 * on the next one when the server says `stale`. Never a document prepared earlier: that is what keeps
 * two devices from undoing each other without a clock.
 *
 * The rule under all of it: no answer is never "nobody", and never a yes.
 */

export const BACKUP_DOCUMENT = 'backup';
const VERSION = 1;
/*
 * A yes is saved before the share is made, and the server makes the share's id, so for a moment there is
 * none to name: until then only the device that is sharing goes by it. An app that ended in between leaves
 * one behind, which is cleared away after this long. Only tidying: the time is the server's word.
 */
export const BACKUP_SHARE_WAIT_SECONDS = 600;
/*
 * How many earlier keys of photo tags count, the oldest going first. Files tagged under one that went
 * are compared by what is in them.
 */
const KEYS_MOST = 8;

/*
 * The row as it was served: nothing came back; there is none; or one, `document` as openDocument gives it,
 * null if it didn't open. `age`: seconds since it was written, both times the server's (the row's
 * `updatedAt` against the same answer's `Date`), null if not known.
 */
export type BackupRow =
    | 'no-answer'
    | null
    | { version: number; document: unknown; age: number | null };
/*
 * What this device keeps of the record between reads. `version`: the newest it opened. `id`: which record
 * that was. `agreed`: the person has said on this device who may see new photos, since it met that record.
 * `past`: the records that one replaced. `unread`: the version it couldn't use at the last read, so that
 * one bad read decides nothing.
 */
export type BackupMark = {
    version: number;
    id: string | null;
    agreed: boolean;
    past: string[];
    unread: number | null;
};
/*
 * Someone who can open the folder the photo goes into (a year's), as the server's audience spells them. A
 * person's `shares`: the live ones on that folder and those above it, never one on another year, or a yes
 * for a year's share would cover any share to the same person.
 */
export type BackupViewer = { who: string; shares: readonly string[] };
export type BackupPlace = { space: string; folder: string };

export type BackupState =
    | 'ready'
    /* None, and this device never saw one. */
    | 'new'
    | 'no-answer'
    /* It can't be used: read it again before anything else. */
    | 'again'
    /* Not the record this device knows: older, one it replaced, another altogether, or gone. */
    | 'older'
    | 'broken'
    /* Written by a later app: never written over. */
    | 'later';
export type BackupReading = {
    state: BackupState;
    /* To be kept in place of the one given. */
    mark: BackupMark | null;
    /* Another device started the record again: this one says so, and puts its own entry back. True once. */
    restarted: boolean;
    /* That device's name, where the record has it. */
    startedBy: string | null;
    /* The row's version, 0 for none: what a write replaces. */
    version: number;
    /* For the functions below alone. `me`: this device. `record`: null unless `ready`. `past`: what a new one replaces. */
    readonly record: BackupRecord | null;
    readonly past: readonly string[];
    readonly age: number | null;
    readonly me: string;
};
/* What a question was shown on: the record, null while there is none, and what was taken back in it by then. */
export type BackupAsked = { record: string | null; undone: number };
export type BackupVerdict =
    /*
     * Back up, naming `audience`. `seen`: changes to save with the next write, not worth waiting for. Only
     * from a check of the backup folder itself: a year's own share would lend its yes to one on them all.
     */
    | { do: 'go'; audience: string[]; seen: BackupChange[] }
    /*
     * Ask. `who`: the ones without a yes. `first`: this device has just met the record, and can't tell an
     * old version of it from the newest. So it asks about everyone who can open the folder, whatever the
     * record says, and once for all its folders that others can open. The answer is a yes for each of
     * them, and `agree`. A yes carries `asked`.
     */
    | { do: 'ask'; who: BackupViewer[]; first: boolean; asked: BackupAsked }
    /* `unknown`: a kind of viewer this app doesn't know. */
    | { do: 'wait'; why: Exclude<BackupState, 'ready' | 'new'> | 'unknown' };
export type BackupChange =
    /* A new record: the first, or in place of one that couldn't be used twice. */
    | { do: 'start'; id: string }
    /* This device's entry, whole. */
    | { do: 'device'; name: string; to: readonly BackupPlace[] }
    | { do: 'drop-device'; id: string }
    /*
     * The folder at `from` was sent again to where it has another id, `to`: every device that backs up to
     * it backs up there. No yes goes along, so the app that moves it adds one for each person it named.
     */
    | { do: 'moved'; from: BackupPlace; to: BackupPlace }
    /* `shares` empty: this device is about to make the share, and names it with `seen` once it is there. */
    | ({ do: 'yes'; who: string; shares: readonly string[]; asked: BackupAsked } & BackupPlace)
    /* A no as well, where there was no yes: one that is still on its way must not land after it. */
    | ({ do: 'take-back'; who: string } & BackupPlace)
    /* The answer to a `first` question, beside its yeses. */
    | { do: 'agree'; asked: BackupAsked }
    /* The share this device made, or ones a yes covers and doesn't name yet (BackupVerdict's `seen`). */
    | ({ do: 'seen'; who: string; shares: readonly string[] } & BackupPlace)
    /* Members the person has been told of, and ones who are in the family no more. */
    | { do: 'told'; family: string; add: readonly string[]; gone: readonly string[] }
    /*
     * A key this account's photo tags were made with before its account key was replaced (photoTagKey), so
     * that its own files are known all the same. Never `now`, the one in use: a new account key keeps the
     * workspace key, so whoever had the old one can still open this record.
     */
    | { do: 'old-key'; key: string; now: string }
    /*
     * Drops the devices that aren't among `devices`, the account's own (null if not known), and each yes
     * whose share never came: after any `seen` of the same write, which names one.
     */
    | { do: 'tidy'; devices: readonly string[] | null };
export type BackupWrite = {
    /* What to seal as version `over` + 1 (sealDocument); null when nothing changes. */
    document: BackupRecord | null;
    over: number;
    /* Whether each change stands. A yes that doesn't: ask the question again, if there still is one. */
    applied: boolean[];
    /* It would pass the document's limit: nothing was changed. */
    full: boolean;
    /*
     * To be kept once the server took it, or at once where there is nothing to send. A record started over
     * an older row has a lower version than before.
     */
    mark: BackupMark | null;
};

/* ---- The document ---- */

/* `sharing`: the device that is making the next share of theirs. */
type Yes = { who: string; seen?: string[]; sharing?: string };
type Folder = BackupPlace & { yes: Yes[] };
type Device = { id: string; name: string; to: BackupPlace[] };
type Family = { id: string; told: string[] };
export type BackupRecord = {
    version: 1;
    id: string;
    /* The device that started it, and the records it was started in place of. */
    by: string;
    replaces: string[];
    undone: number;
    devices: Device[];
    folders: Folder[];
    families: Family[];
    /* The keys photo tags were made with before, oldest first, in base64url. */
    keys?: string[];
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KNOWN = /^(person|link|family):(.*)$/s;
/* As serde_json refuses it: containers more than 127 deep. */
const DEPTH = 127;

/* An id as the record holds it. Any other spelling is refused, here and by the core. */
export const isBackupId = (id: string) => UUID.test(id);
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
const isList = <T>(value: unknown, is: (item: unknown) => item is T): value is T[] =>
    Array.isArray(value) && value.every(is);
const isCount = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const isPlace = (value: unknown): value is BackupPlace =>
    isObject(value) && isUuid(value.space) && isUuid(value.folder);
const isKnown = (who: string) => isUuid(KNOWN.exec(who)?.[2]);
/* A `who` this app doesn't know is somebody's all the same: kept, and it counts for nothing. */
const isYes = (value: unknown): value is Yes =>
    isObject(value) &&
    typeof value.who === 'string' &&
    (!KNOWN.test(value.who) || isKnown(value.who)) &&
    (value.who.startsWith('person:')
        ? isList(value.seen, isUuid) && (value.sharing === undefined || isUuid(value.sharing))
        : true);
const isFolder = (value: unknown): value is Folder =>
    isPlace(value) && isList((value as Partial<Folder>).yes, isYes);
const isDevice = (value: unknown): value is Device =>
    isObject(value) &&
    isUuid(value.id) &&
    typeof value.name === 'string' &&
    isList(value.to, isPlace);
function isPhotoKey(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    try {
        decode(value, 32).fill(0);
        return true;
    } catch {
        return false;
    }
}
const isFamily = (value: unknown): value is Family =>
    isObject(value) && isUuid(value.id) && isList(value.told, isUuid);

/* No half of a character pair, which JSON can spell and UTF-8 can't hold. */
const isWhole = (text: string) => !/\p{Surrogate}/u.test(text);
/* Text, numbers and nesting the core's JSON reader refuses too, or the phones would find broken what the web wrote. */
function readable(value: unknown, depth = DEPTH): boolean {
    if (typeof value === 'string') return isWhole(value);
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value !== 'object' || value === null) return true;
    if (depth === 0) return false;
    return Object.entries(value).every(([key, item]) => isWhole(key) && readable(item, depth - 1));
}

function parse(value: unknown): BackupRecord | 'later' | 'broken' {
    if (!isObject(value) || !readable(value) || !isCount(value.version)) return 'broken';
    if (value.version > VERSION) return 'later';
    return value.version === VERSION &&
        isUuid(value.id) &&
        isUuid(value.by) &&
        isList(value.replaces, isUuid) &&
        isCount(value.undone) &&
        isList(value.devices, isDevice) &&
        isList(value.folders, isFolder) &&
        isList(value.families, isFamily) &&
        (value.keys === undefined || isList(value.keys, isPhotoKey))
        ? (value as BackupRecord)
        : 'broken';
}

/* ---- Reading ---- */

const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])];

/*
 * One answer of the server, read. Everything below is asked of this, never of the row again: the mark it
 * returns already counts this read, and one bad answer looked at twice would pass for two.
 */
export function readBackupRecord(
    row: BackupRow,
    mark: BackupMark | null,
    me: string,
): BackupReading {
    const version = row === 'no-answer' ? 0 : (row?.version ?? 0);
    const known = {
        version: mark?.version ?? 0,
        id: mark?.id ?? null,
        agreed: mark?.agreed ?? false,
        past: mark?.past ?? [],
    };
    const past = known.id ? union(known.past, [known.id]) : known.past;
    const age = row === 'no-answer' ? null : (row?.age ?? null);
    const none = { restarted: false, startedBy: null, version, record: null, past, age, me };
    // Twice at one version before it is believed: a bad answer may be the only one of its kind.
    const unusable = (state: 'older' | 'broken', others: string[] = []): BackupReading => ({
        ...none,
        state: mark?.unread === version ? state : 'again',
        mark: { ...known, unread: version },
        past: union(past, others),
    });
    if (row === 'no-answer') return { ...none, state: 'no-answer', mark };
    if (!row) return known.version ? unusable('older') : { ...none, state: 'new', mark };
    const record = parse(row.document);
    // What can't be used proves nothing, its version included: the mark stays where it was.
    if (record === 'broken') return unusable('broken');
    if (record === 'later')
        return {
            ...none,
            state: 'later',
            mark: { ...known, version: Math.max(version, known.version), unread: null },
        };
    /*
     * One that names the record known here as replaced was started by a device of this person's, whatever
     * its version. Any other is not to be gone by: the server may have kept an old one, and what was
     * taken back since would count again.
     */
    const restarted = known.id !== null && record.replaces.includes(known.id);
    const follows = known.id === null || known.id === record.id;
    if (known.past.includes(record.id) || !(restarted || (follows && version >= known.version)))
        return unusable('older', [record.id, ...record.replaces]);
    return {
        state: 'ready',
        mark: {
            version,
            id: record.id,
            agreed: known.agreed && known.id === record.id,
            past: union(known.past, record.replaces),
            unread: null,
        },
        restarted,
        startedBy: restarted
            ? (record.devices.find((device) => device.id === record.by)?.name ?? null)
            : null,
        version,
        record,
        past,
        age,
        me,
    };
}

/*
 * The keys this account's photo tags were made with before, for photoTaggedBefore: the newest eight,
 * whatever another app kept. None without a record that can be gone by.
 */
export const backupPhotoKeys = ({ record }: BackupReading) =>
    (record?.keys ?? []).slice(-KEYS_MOST).map((key) => decode(key, 32));

/*
 * What a page is told of the record: which folders the person's devices back up to, and what an answer
 * names it by. The whole record stays in the crypto worker, for keys are in it.
 */
export type BackupSeen = {
    /* What to keep, as in BackupReading. */
    mark: BackupMark | null;
    /* Null when there is none to go by. */
    record: Pick<BackupRecord, 'id' | 'undone' | 'devices'> | null;
};
export const backupSeen = ({ mark, record }: BackupReading): BackupSeen => ({
    mark,
    record: record && {
        id: record.id,
        undone: record.undone,
        devices: record.devices.map(({ id, name, to }) => ({ id, name, to: to.map(pick) })),
    },
});

const samePlace = (a: BackupPlace) => (b: BackupPlace) =>
    a.space === b.space && a.folder === b.folder;
const yesTo = (record: BackupRecord, place: BackupPlace, who: string) =>
    record.folders.find(samePlace(place))?.yes.find((yes) => yes.who === who);
/* A person's yes holds while one of the shares it was seen on is live, and for the device making the next. */
function covers(yes: Yes, shares: readonly string[], me: string) {
    const seen = seenOn(yes);
    return !seen || yes.sharing === me || seen.some((share) => shares.includes(share));
}
/* The shares a person's yes names; nobody else's yes names any. */
const seenOn = (yes: Yes) => (yes.who.startsWith('person:') ? yes.seen! : null);

/*
 * Whether a photo may go up to where `open` can see it, the backup folder being `place`. Asked before a
 * batch begins and again before one is finished, with the record as it is then.
 */
export function checkBackupFolder(
    reading: BackupReading,
    place: BackupPlace,
    open: readonly BackupViewer[],
): BackupVerdict {
    // Nobody but its owner: the server is told so, and refuses if it isn't so.
    if (!open.length) return { do: 'go', audience: [], seen: [] };
    const { state, record, me } = reading;
    if (state !== 'ready' && state !== 'new') return { do: 'wait', why: state };
    if (open.some(({ who }) => !isKnown(who))) return { do: 'wait', why: 'unknown' };
    const asked = open.filter(({ who, shares }) => {
        const yes = record && yesTo(record, place, who);
        return !yes || !covers(yes, shares, me);
    });
    const first = state === 'ready' && !reading.mark!.agreed;
    if (asked.length || first)
        return {
            do: 'ask',
            who: asked,
            first,
            asked: { record: record?.id ?? null, undone: record?.undone ?? 0 },
        };
    return {
        do: 'go',
        audience: [...new Set(open.map(({ who }) => who))].sort(),
        seen: open
            .filter(({ who, shares }) => {
                const seen = seenOn(yesTo(record!, place, who)!);
                return seen && shares.some((share) => !seen.includes(share));
            })
            .map(({ who, shares }) => ({ do: 'seen', ...pick(place), who, shares: [...shares] })),
    };
}
const pick = ({ space, folder }: BackupPlace): BackupPlace => ({ space, folder });

/*
 * Who in a family the person hasn't been told of, for the notice "Nora can now see Summer". `members`:
 * from the family's signed list, without the person. Backup doesn't wait for it.
 */
export function backupFamilyNews(
    { record }: BackupReading,
    family: string,
    members: readonly string[],
): string[] {
    if (!record || !saidYesToFamily(record, family)) return [];
    const told = record.families.find(({ id }) => id === family)?.told ?? [];
    return [...new Set(members)].filter((member) => !told.includes(member)).sort();
}
const saidYesToFamily = (record: BackupRecord, family: string) =>
    record.folders.some(({ yes }) => yes.some(({ who }) => who === `family:${family}`));

/* ---- Writing ---- */

function requireIds(...ids: readonly string[]) {
    if (!ids.every(isUuid)) throw new CryptoError('This backup record change names no valid id.');
}
function requireWho(change: { who: string; shares?: readonly string[] } & BackupPlace) {
    requireIds(change.space, change.folder, ...(change.shares ?? []));
    if (!isKnown(change.who))
        throw new CryptoError('This backup record change names nobody known.');
    if (change.shares?.length && !change.who.startsWith('person:'))
        throw new CryptoError('Only a person’s yes names shares.');
}

/*
 * Makes one change on `record`, in place, and says whether it stands. `shown`: the record a question has
 * to have been shown on.
 */
function apply(
    record: BackupRecord,
    change: Exclude<BackupChange, { do: 'start' }>,
    { age, me }: BackupReading,
    shown: string | null | undefined,
): boolean {
    // Another record, or something was taken back in it since the question was shown.
    const stands = (asked: BackupAsked) => {
        if (asked.record !== null) requireIds(asked.record);
        return asked.record === shown && asked.undone === record.undone;
    };
    switch (change.do) {
        case 'device': {
            if (!isList(change.to, isPlace) || !isWhole(change.name))
                throw new CryptoError('This device’s backup entry isn’t valid.');
            const was = record.devices.find(({ id }) => id === me);
            const to = change.to.map((place) => was?.to.find(samePlace(place)) ?? pick(place));
            if (was) Object.assign(was, { name: change.name, to });
            else record.devices.push({ id: me, name: change.name, to });
            return true;
        }
        case 'drop-device':
            requireIds(change.id);
            record.devices = record.devices.filter(({ id }) => id !== change.id);
            return true;
        case 'moved': {
            const { from, to } = change;
            requireIds(from.space, from.folder, to.space, to.folder);
            const devices = record.devices.filter((device) => device.to.some(samePlace(from)));
            for (const device of devices)
                device.to = device.to
                    .map((place) => (samePlace(from)(place) ? { ...place, ...pick(to) } : place))
                    .filter((place, at, all) => all.findIndex(samePlace(place)) === at);
            return devices.length > 0;
        }
        case 'yes': {
            requireWho(change);
            if (!stands(change.asked)) return false;
            if (!record.devices.some(({ to }) => to.some(samePlace(change)))) return false;
            let folder = record.folders.find(samePlace(change));
            if (!folder) record.folders.push((folder = { ...pick(change), yes: [] }));
            let yes = folder.yes.find(({ who }) => who === change.who);
            const person = change.who.startsWith('person:');
            if (!yes) folder.yes.push((yes = { who: change.who, ...(person && { seen: [] }) }));
            if (!person) return true;
            if (change.shares.length) yes.seen = union(yes.seen!, change.shares);
            else yes.sharing = me;
            return true;
        }
        case 'take-back': {
            requireWho(change);
            const folder = record.folders.find(samePlace(change));
            if (folder) folder.yes = folder.yes.filter(({ who }) => who !== change.who);
            record.undone += 1;
            return true;
        }
        case 'agree':
            return stands(change.asked);
        case 'seen': {
            requireWho(change);
            const yes = yesTo(record, change, change.who);
            const seen = yes && seenOn(yes);
            if (!seen || !covers(yes, change.shares, me)) return false;
            yes.seen = union(seen, change.shares);
            if (yes.sharing === me) delete yes.sharing;
            return true;
        }
        case 'told': {
            requireIds(change.family, ...change.add, ...change.gone);
            if (!saidYesToFamily(record, change.family)) return false;
            let family = record.families.find(({ id }) => id === change.family);
            if (!family) record.families.push((family = { id: change.family, told: [] }));
            family.told = union(family.told, change.add).filter((id) => !change.gone.includes(id));
            return true;
        }
        case 'old-key': {
            if (!isPhotoKey(change.key) || !isPhotoKey(change.now))
                throw new CryptoError('This isn’t a key of photo tags.');
            if (change.key === change.now)
                throw new CryptoError('This key of photo tags is still in use.');
            const keys = record.keys ?? [];
            // Where it is already it stays: the device that replaced the account key adds it, and so does
            // every other as it finds the new one.
            if (!keys.includes(change.key)) record.keys = [...keys, change.key].slice(-KEYS_MOST);
            return true;
        }
        case 'tidy': {
            const { devices } = change;
            if (devices) record.devices = record.devices.filter(({ id }) => devices.includes(id));
            if (age !== null && age >= BACKUP_SHARE_WAIT_SECONDS)
                for (const folder of record.folders) {
                    for (const yes of folder.yes) if (seenOn(yes)) delete yes.sharing;
                    folder.yes = folder.yes.filter((yes) => seenOn(yes)?.length !== 0);
                }
            return true;
        }
    }
}

/*
 * The record with these changes made on it. When the server answers `stale`, the same changes are made on
 * the row it has now, read anew.
 *
 * The write's `mark` is kept only once the server took the write. Kept after a `stale` one, it would say
 * that the person has agreed to a record this device never wrote.
 */
export function changeBackupRecord(
    reading: BackupReading,
    changes: readonly BackupChange[],
): BackupWrite {
    const { state, version: over, record: held, past, me } = reading;
    let mark = reading.mark;
    requireIds(me);
    const before = held && JSON.stringify(held);
    // A copy: what was read stays as it was, for another question or a second write.
    let record = held && (JSON.parse(before!) as BackupRecord);
    // A yes from before there was a record stands in the first one, and in none started over another.
    let shown: string | null | undefined = held?.id;
    const applied = changes.map((change) => {
        if (change.do !== 'start') {
            const stands = record !== null && apply(record, change, reading, shown);
            if (change.do === 'agree' && stands && mark) mark = { ...mark, agreed: true };
            return stands;
        }
        requireIds(change.id);
        if (record || !['new', 'older', 'broken'].includes(state)) return false;
        record = {
            version: 1,
            id: change.id,
            by: me,
            replaces: [...past],
            undone: 0,
            devices: [],
            folders: [],
            families: [],
        };
        if (state === 'new') shown = null;
        return true;
    });
    if (!record) return { document: null, over, applied, full: false, mark };
    const now: BackupRecord = record;
    // A folder no device backs up to, and a family nobody said yes to, have nothing left to say.
    now.folders = now.folders.filter((folder) =>
        now.devices.some(({ to }) => to.some(samePlace(folder))),
    );
    now.families = now.families.filter(({ id }) => saidYesToFamily(now, id));
    const text = JSON.stringify(now);
    if (text === before) return { document: null, over, applied, full: false, mark };
    if (new TextEncoder().encode(text).length > DOCUMENT_MAX_BYTES)
        return {
            document: null,
            over,
            applied: changes.map(() => false),
            full: true,
            mark: reading.mark,
        };
    const written = {
        version: over + 1,
        id: now.id,
        agreed: held === null || mark!.agreed,
        past: union(mark?.past ?? [], now.replaces),
        unread: null,
    };
    return { document: now, over, applied, full: false, mark: written };
}

/*
 * What a batch upload sends of who may open the folder: SHA-256 over the label and the entries, sorted,
 * each on a line of its own. As the server works it out (audienceDigest in packages/db/src/drive.ts).
 */
export function uploadAudienceDigest(audience: readonly string[]): string {
    const lines = ['hushos/upload-audience/v1', ...[...new Set(audience)].sort()];
    return encode(sha256(new TextEncoder().encode(lines.join('\n'))));
}
