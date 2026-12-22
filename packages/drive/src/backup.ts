import type { DriveApi } from './api';
import { DriveApiError } from './api';
import type { DriveNode, Rpc } from './client';
import {
    BACKUP_DOCUMENT,
    changeBackupRecord,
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
    /* One read or write at a time over every tab, so that none puts an older mark in a newer one's place. */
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
        if (reading.mark) marks.write(reading.mark);
        return reading;
    }

    /*
     * The folders photos arrive in that letting somebody into `item` opens: the item itself or one below
     * it, and for a year's folder the one above it. Null when there is none, and when the record isn't to
     * be gone by: then nothing is said and nothing written, and the phone asks.
     */
    async function said(item: DriveNode): Promise<BackupSaid | null> {
        if (item.kind !== 'folder') return null;
        const { record } = await marks.alone(() => look(''));
        if (!record) return null;
        const folders: BackupFolder[] = [];
        for (const { name: device, to } of record.devices)
            for (const place of to) {
                if (place.space !== item.workspaceId) continue;
                const known = folders.find((folder) => folder.place.folder === place.folder);
                if (known) {
                    name(known.devices, device);
                    continue;
                }
                const year = item.parentId === place.folder && YEAR.test(item.name);
                const here = place.folder === item.id || year;
                const path = here ? null : await deps.pathOf(place);
                if (here || path?.above.includes(item.id))
                    folders.push({
                        place,
                        name: path?.name ?? item.name,
                        here,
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
            const me = await deps.device();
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
                if (write.mark) marks.write(write.mark);
                return write.applied;
            }
            return changes.map(() => false);
        });
    }

    /*
     * The yes the person gave by letting `who` in, once that is done. `shares`: the share that was made,
     * for a person. False where it doesn't stand or couldn't be saved: the phone asks.
     */
    async function agreed(
        { folders, asked }: BackupSaid,
        who: `person:${string}` | `link:${string}`,
        shares: readonly string[],
    ): Promise<boolean> {
        const applied = await change(
            folders.map(({ place }) => ({ do: 'yes', ...place, who, shares, asked })),
        ).catch(() => [false]);
        return applied.every(Boolean);
    }

    return { said, inside, agreed };
}
