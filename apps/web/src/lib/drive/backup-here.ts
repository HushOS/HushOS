import {
    createBackupRecord,
    type BackupFolder,
    type BackupMarks,
    type FolderPath,
} from '@hushos/drive/backup';
import type { BackupMark, BackupPlace } from '@hushos/crypto/backup-record';
import { sessionNow } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';
import { clientFor, driveClient } from '@/lib/drive/drive';
import { driveApi } from '@/lib/drive/drive-api';

/*
 * The folders this account's phones back photos up to, as the sealed record in the person's own drive has
 * them (packages/drive/src/backup.ts), for what a dialog says before it lets more people into one.
 */
export function backupRecord(userId: string) {
    return createBackupRecord({
        api: driveApi,
        rpc: authClient.rpc,
        drive: () => {
            const own = driveClient.workspace;
            if (!own) throw new Error('Open Drive first.');
            return own.workspaceId;
        },
        device: async () => {
            const { device } = await authClient.session();
            if (!device) throw new Error('This browser isn’t one of the account’s devices.');
            return device.id;
        },
        marks: marksOf(userId),
        pathOf,
    });
}

async function pathOf({ space, folder }: BackupPlace): Promise<FolderPath | null> {
    try {
        const client = clientFor(space);
        const listing = client.settledListing(folder) ?? (await client.listFolder(folder));
        return {
            name: listing.folder.name,
            above: listing.ancestors.map(({ id }) => id),
        };
    } catch {
        // Deleted, or in a family that isn't on this device.
        return null;
    }
}

/*
 * The newest record this browser has seen, so that an older one served later isn't gone by. In the clear
 * while locked: a number and random ids. A sign-out deletes it, and nothing is written after one.
 */
function marksOf(userId: string): BackupMarks {
    const stands = sessionNow();
    const key = `hushos.backup-mark:${userId}`;
    return {
        read() {
            try {
                return JSON.parse(localStorage.getItem(key) ?? 'null') as BackupMark | null;
            } catch {
                return null;
            }
        },
        write(mark) {
            if (!stands()) return;
            try {
                localStorage.setItem(key, JSON.stringify(mark));
            } catch {
                // Storage refused (full, private browsing): judged by the last one that was kept.
            }
        },
        alone: async (work) =>
            typeof navigator !== 'undefined' && navigator.locks
                ? await navigator.locks.request(key, work)
                : await work(),
    };
}

/* The longest a dialog's button waits for the record. */
export const RECORD_WAIT_MS = 2_000;
/* What was read, or null once that took too long: a late answer changes nothing on the screen. */
export async function soon<T>(read: Promise<T>): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), RECORD_WAIT_MS);
    });
    return Promise.race([read, late]).finally(() => clearTimeout(timer));
}

const both = (names: string[], many: string) =>
    names.length > 2 ? `${names.length} ${many}` : names.join(' and ');

/* "Maya’s iPhone backs up here.", or by the folders' names where the dialog is about another. */
export function backsUp(folders: readonly BackupFolder[]) {
    const devices = [...new Set(folders.flatMap((folder) => folder.devices))];
    const where = folders.some(({ here }) => here)
        ? 'here'
        : `to ${both(
              folders.map(({ name }) => name),
              'folders',
          )}`;
    return `${both(devices, 'of your devices')} ${devices.length === 1 ? 'backs' : 'back'} up ${where}.`;
}
