import type { DriveApi } from './api';
import { DriveApiError } from './api';
import type { DriveNode, Rpc } from './client';
import type { CryptoResults } from '@hushos/crypto';
import {
    BACKUP_DOCUMENT,
    isBackupId,
    type BackupAsked,
    type BackupChange,
    type BackupMark,
    type BackupPlace,
    type BackupSeen,
} from '@hushos/crypto/backup-record';

/*
 * The `backup` record (docs/photos-design.md 3.3) as a browser uses it. A browser backs nothing up. It
 * says who will see new photos before somebody is let into a folder a phone backs up to, and writes the
 * answer into the record, so the phone doesn't ask again. What is in the record, and what of it counts,
 * is decided in packages/crypto/src/drive/backup-record.ts, in the crypto worker: keys are in the record,
 * so the page is told of folders and devices alone.
 *
 * The yes is written once, right after the share or link was made, and names it. Never before: only the
 * device that shares goes by a yes without its share, and this one sends no photos. So nothing is left
 * behind when a share fails, and one the browser never got to write is a question on the phone.
 */

/* What this browser keeps of the record between reads, in its own storage. */
export type BackupMarks = {
    read(): BackupMark | null;
    write(mark: BackupMark): void;
    /* One read or write at a time over every tab, in a browser that can (`keep` for one that can't). */
    alone<T>(work: () => Promise<T>): Promise<T>;
};

/* A folder photos arrive in that whoever is let into the item will see too. */
export type BackupFolder = {
    place: BackupPlace;
    name: string;
    /* It is the item itself, or the year in it: "backs up here". */
    here: boolean;
    devices: string[];
};
/* What was said before somebody was let in, and the record it was read from: what a yes is an answer to. */
export type BackupSaid = { folders: BackupFolder[]; asked: BackupAsked };
/* A folder and the ones above it, as the device's own copy of the tree has them or the server answers. */
export type FolderPath = { name: string; above: string[] };

/* The folder a phone makes in the backup folder for each year. */
const YEAR = /^\d{4}$/;
const TRIES = 3;
/* What a page may change: it has no keys. */
type PageChange = Exclude<BackupChange, { do: 'old-key' }>;
/* Two phones of one name are said once. */
const name = (devices: string[], device: string) => {
    if (!devices.includes(device)) devices.push(device);
};

/*
 * Whether `next` may take the place of the mark kept now: another tab may have moved it on since this one
 * read. Of one record the later version is the newer; of two, the one that replaced the other.
 */
const follows = (kept: BackupMark | null, next: BackupMark) =>
    !kept?.id || (next.id === kept.id ? next.version >= kept.version : next.past.includes(kept.id));

/* As the record spells an id. Spelled otherwise, a yes would be lost without a word (changeBackupRecord). */
function idOf(id: string) {
    const lower = id.toLowerCase();
    if (!isBackupId(lower)) throw new Error('A yes in the backup record names no valid id.');
    return lower;
}

export function createBackupRecord(deps: {
    api: Pick<DriveApi, 'document' | 'putDocument'>;
    rpc: Rpc;
    /* The person's own drive, where the record is. */
    drive: () => string;
    /* This device's id in the account. */
    device: () => Promise<string>;
    marks: BackupMarks;
    /* Null where the folder isn't there for this person. */
    pathOf: (place: BackupPlace) => Promise<FolderPath | null>;
}) {
    const { api, rpc, marks } = deps;
    /*
     * False where another tab read a newer record while the worker had this one open, in a browser that
     * can't keep two tabs apart: what was made of this one isn't to be gone by.
     */
    const keep = (mark: BackupMark | null) => {
        if (!mark) return true;
        if (!follows(marks.read(), mark)) return false;
        marks.write(mark);
        return true;
    };

    /* The record as the server has it now, and what this browser knows of it, for the worker. */
    async function row(me: string) {
        const workspaceId = deps.drive();
        const { document } = await api.document(workspaceId, BACKUP_DOCUMENT);
        const row = document && { version: document.version, envelope: document.envelope };
        return { workspaceId, row, mark: marks.read(), me };
    }
    /* `none`: there is no record and never was one here, which one that can't be gone by is not. */
    async function look(): Promise<BackupSeen & { none: boolean }> {
        for (let tries = 0; tries < TRIES; tries++) {
            const at = await row('');
            const seen = await rpc('driveReadBackup', at);
            if (keep(seen.mark)) return { ...seen, none: !at.row && !at.mark?.version };
        }
        return { mark: marks.read(), record: null, none: false };
    }

    /*
     * The folders photos arrive in that letting somebody into `items` opens: an item itself or one below
     * it, and for a year's folder the one above it. Null when there is none, and when the record isn't to
     * be gone by: then nothing is said and nothing written, and the phone asks.
     */
    async function said(
        items: DriveNode | readonly DriveNode[],
        /* A year's folder on its own is left behind when it is moved: new photos go into another. */
        { moving = false } = {},
    ): Promise<BackupSaid | null> {
        const among = [items].flat().filter(({ kind }) => kind === 'folder');
        if (!among.length) return null;
        const { record } = await marks.alone(look);
        if (!record) return null;
        const folders: BackupFolder[] = [];
        for (const { name: device, to } of record.devices)
            for (const place of to) {
                const near = among.filter(({ workspaceId }) => workspaceId === place.space);
                if (!near.length) continue;
                const known = folders.find((folder) => folder.place.folder === place.folder);
                if (known) {
                    name(known.devices, device);
                    continue;
                }
                const own = near.find(
                    ({ id, parentId, name }) =>
                        id === place.folder ||
                        (!moving && parentId === place.folder && YEAR.test(name)),
                );
                const path = own ? null : await deps.pathOf(place);
                if (own || near.some(({ id }) => path?.above.includes(id)))
                    folders.push({
                        place,
                        name: path?.name ?? own!.name,
                        here: own !== undefined,
                        devices: [device],
                    });
            }
        return folders.length
            ? { folders, asked: { record: record.id, undone: record.undone } }
            : null;
    }

    /* The folders this account's devices back up to in a family's spaces, for leaving it. */
    async function inside(space: (id: string) => boolean): Promise<BackupFolder[]> {
        const { record } = await marks.alone(look);
        const folders: BackupFolder[] = [];
        for (const { name: device, to } of record?.devices ?? [])
            for (const place of to) {
                if (!space(place.space)) continue;
                const known = folders.find((folder) => folder.place.folder === place.folder);
                if (known) {
                    name(known.devices, device);
                    continue;
                }
                const path = await deps.pathOf(place);
                if (path) folders.push({ place, name: path.name, here: false, devices: [device] });
            }
        return folders;
    }

    /*
     * The ids of every folder this account's devices back up to, also of one in a family that isn't open
     * here, so nothing is asked about any. Null while there is a record that isn't to be gone by.
     */
    async function everywhere(): Promise<ReadonlySet<string> | null> {
        const { record, none } = await marks.alone(look);
        if (!record) return none ? new Set() : null;
        return new Set(record.devices.flatMap(({ to }) => to.map(({ folder }) => folder)));
    }

    /*
     * Writes what `make` has the worker make of the newest record there is, and again of the next one when another
     * device wrote first. Null when there is no record to change.
     */
    function write(
        make: (at: Awaited<ReturnType<typeof row>>) => Promise<CryptoResults['driveChangeBackup']>,
    ): Promise<boolean[] | null> {
        return marks.alone(async () => {
            const me = idOf(await deps.device());
            for (let tries = 0; tries < TRIES; tries++) {
                const at = await row(me);
                const { mark, write } = await make(at);
                if (!keep(mark)) continue;
                if (!write) break;
                if (!write.sealed) return write.applied;
                const { over, envelope, workspaceKeyVersion } = write.sealed;
                try {
                    await api.putDocument(at.workspaceId, BACKUP_DOCUMENT, {
                        version: over,
                        envelope,
                        keyVersion: workspaceKeyVersion,
                    });
                } catch (error) {
                    if (error instanceof DriveApiError && error.code === 'stale') continue;
                    throw error;
                }
                // Only now that the server took it (changeBackupRecord).
                keep(write.mark);
                return write.applied;
            }
            return null;
        });
    }
    const change = async (changes: readonly PageChange[]) =>
        (await write((at) => rpc('driveChangeBackup', { ...at, changes }))) ??
        changes.map(() => false);

    /*
     * After this browser replaced the account key: the key photo tags were made with before, as the worker
     * sealed it (`replacedPhotoKey`), into the record, so that phones still know those photos as this person's.
     * True once there is nothing left to do with it: it is there, or it isn't this account's. False without a
     * record to add it to, which a phone may still make.
     */
    const keepPhotoKey = async (sealed: string) =>
        (await write((at) => rpc('driveKeepPhotoKey', { ...at, sealed }))) !== null;

    /*
     * The yes the person gave by letting a person or a link in, once that is done: by the account's id and
     * the share that was made, or by the link's. False where it doesn't stand or couldn't be saved: the
     * phone asks.
     */
    async function agreed(
        { folders, asked }: BackupSaid,
        kind: 'person' | 'link',
        id: string,
        share?: string,
    ): Promise<boolean> {
        const who = `${kind}:${idOf(id)}`;
        const shares = share === undefined ? [] : [idOf(share)];
        const applied = await change(
            folders.map(({ place }) => ({ do: 'yes', ...place, who, shares, asked })),
        ).catch(() => [false]);
        return applied.every(Boolean);
    }

    /*
     * After a move. `folders`: each folder that has another id now, sent again to another drive; every device
     * that backs up to one follows it. `open`: who the dialog said will see the photos where they are now,
     * each with the shares they can open it by. Someone without a share is known to this device only: no yes
     * covers them, and the phone asks. One write, so that no phone finds the place without its yeses. With
     * `folders`, a folder not among them is where it was, and gets none; without, all kept their ids.
     */
    async function moved(
        folders: readonly { from: BackupPlace; to: BackupPlace }[],
        said: BackupSaid | null,
        open: readonly { who: string; shares: readonly string[] }[],
    ): Promise<boolean> {
        const now = (place: BackupPlace) =>
            folders.find(({ from }) => from.space === place.space && from.folder === place.folder)
                ?.to ?? (folders.length ? null : place);
        const yeses = (said?.folders ?? []).flatMap(({ place }): PageChange[] => {
            const at = now(place);
            if (!at) return [];
            return open.flatMap(({ who, shares }): PageChange[] => {
                const [kind, id] = who.split(':') as [string, string];
                if (kind === 'person' && !shares.length) return [];
                return [
                    {
                        do: 'yes',
                        ...at,
                        who: `${kind}:${idOf(id)}`,
                        shares: shares.map(idOf),
                        asked: said!.asked,
                    },
                ];
            });
        });
        if (!folders.length && !yeses.length) return true;
        const applied = await change([
            ...folders.map(({ from, to }): PageChange => ({ do: 'moved', from, to })),
            ...yeses,
        ]).catch(() => null);
        return applied !== null && applied.slice(folders.length).every(Boolean);
    }

    return { said, inside, everywhere, agreed, moved, keepPhotoKey };
}
