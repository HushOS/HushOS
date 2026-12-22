import type { DriveApi } from './api';
import { DriveApiError } from './api';
import type { DriveNode, Rpc } from './client';
import {
    BACKUP_DOCUMENT,
    changeBackupRecord,
    isBackupId,
    readBackupRecord,
    type BackupAsked,
    type BackupChange,
    type BackupMark,
    type BackupPlace,
    type BackupReading,
    type BackupRow,
} from '@hushos/crypto/backup-record';

/*
 * The `backup` record (docs/photos-design.md 3.3) as a browser uses it. A browser backs nothing up. It
 * says who will see new photos before somebody is let into a folder a phone backs up to, and writes the
 * answer into the record, so the phone doesn't ask again. What is in the record, and what of it counts,
 * is decided in packages/crypto/src/drive/backup-record.ts.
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
    const keep = (mark: BackupMark) => {
        if (follows(marks.read(), mark)) marks.write(mark);
    };

    async function row(): Promise<BackupRow> {
        const drive = deps.drive();
        const { document } = await api.document(drive, BACKUP_DOCUMENT);
        if (!document) return null;
        const { version, envelope } = document;
        const opened = await rpc('driveOpenDocument', {
            workspaceId: drive,
            kind: BACKUP_DOCUMENT,
            version,
            envelope,
        }).catch(() => null);
        // No age: a browser leaves the clearing up to the phones.
        return { version, document: opened?.document ?? null, age: null };
    }
    async function look(me: string): Promise<BackupReading> {
        const reading = readBackupRecord(await row(), marks.read(), me);
        if (reading.mark) keep(reading.mark);
        return reading;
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
        const { record } = await marks.alone(() => look(''));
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
        const { record } = await marks.alone(() => look(''));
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

    /* Makes `changes` on the newest record there is, and again on the next one when another device wrote first. */
    function change(changes: readonly BackupChange[]): Promise<boolean[]> {
        return marks.alone(async () => {
            const drive = deps.drive();
            const me = idOf(await deps.device());
            for (let tries = 0; tries < TRIES; tries++) {
                const reading = await look(me);
                if (!reading.record) break;
                const write = changeBackupRecord(reading, changes);
                if (!write.document) return write.applied;
                const { envelope, workspaceKeyVersion } = await rpc('driveSealDocument', {
                    workspaceId: drive,
                    kind: BACKUP_DOCUMENT,
                    version: write.over + 1,
                    document: write.document,
                });
                try {
                    await api.putDocument(drive, BACKUP_DOCUMENT, {
                        version: write.over,
                        envelope,
                        keyVersion: workspaceKeyVersion,
                    });
                } catch (error) {
                    if (error instanceof DriveApiError && error.code === 'stale') continue;
                    throw error;
                }
                // Only now that the server took it (changeBackupRecord).
                if (write.mark) keep(write.mark);
                return write.applied;
            }
            return changes.map(() => false);
        });
    }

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
        const yeses = (said?.folders ?? []).flatMap(({ place }): BackupChange[] => {
            const at = now(place);
            if (!at) return [];
            return open.flatMap(({ who, shares }): BackupChange[] => {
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
            ...folders.map(({ from, to }): BackupChange => ({ do: 'moved', from, to })),
            ...yeses,
        ]).catch(() => null);
        return applied !== null && applied.slice(folders.length).every(Boolean);
    }

    return { said, inside, agreed, moved };
}
