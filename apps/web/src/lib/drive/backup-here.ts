import {
    createBackupRecord,
    type BackupFolder,
    type BackupMarks,
    type FolderPath,
} from '@hushos/drive/backup';
import type { DriveNode } from '@hushos/drive/client';
import type { BackupMark, BackupPlace } from '@hushos/crypto/backup-record';
import type { QueryClient } from '@tanstack/react-query';
import { sessionNow } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';
import { clientFor, driveClient } from '@/lib/drive/drive';
import { driveApi } from '@/lib/drive/drive-api';
import { settingsQueryOptions } from '@/lib/trust/contacts';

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

/* Someone who will see what arrives, as a dialog names them and as the record spells them. */
export type Seer = {
    kind: 'family' | 'person' | 'link';
    /* Empty for somebody only the device's own list has, who isn't a contact. */
    name: string;
    who: string;
    shares: string[];
};
/*
 * Everyone who can open what arrives in `folder`, the family first where it is one's (`family`: null where
 * the photos were in that family's folders already). People go by the name this account knows them by.
 */
export async function seersOf(
    queryClient: QueryClient,
    userId: string,
    folder: DriveNode,
    family: { groupId: string; name: string } | null,
): Promise<Seer[]> {
    const [openers, { settings }] = await Promise.all([
        clientFor(folder.workspaceId).whoCanOpen(folder),
        queryClient.fetchQuery(settingsQueryOptions(userId)),
    ]);
    const known = new Map(
        Object.values(settings.contacts).map((pin) => [pin.userId.toLowerCase(), pin.name]),
    );
    const people = openers.filter(({ kind }) => kind === 'person');
    const links = openers.filter(({ kind }) => kind === 'link');
    return [
        ...(family
            ? [
                  {
                      kind: 'family' as const,
                      name: family.name,
                      who: `family:${family.groupId}`,
                      shares: [],
                  },
              ]
            : []),
        ...people.map(({ id, name, shares }) => ({
            kind: 'person' as const,
            name: known.get(id) ?? name ?? '',
            who: `person:${id}`,
            shares,
        })),
        ...links.map(({ id }) => ({
            kind: 'link' as const,
            name: '',
            who: `link:${id}`,
            shares: [],
        })),
    ];
}
/*
 * "Everyone in Lindqvist family, Sam and anyone with the link": all of them, never "and 3 others". Two
 * people of one first name go by their whole names, so that neither hides the other.
 */
export function seen(seers: readonly Seer[], firstName: (name: string) => string) {
    const people = seers.filter(({ kind }) => kind === 'person');
    const named = people.map(({ name }) => name).filter(Boolean);
    const unnamed = people.length - named.length;
    const names = [
        ...seers.filter(({ kind }) => kind === 'family').map(({ name }) => `everyone in ${name}`),
        ...named.map((name) =>
            named.filter((other) => firstName(other) === firstName(name)).length > 1
                ? name
                : firstName(name),
        ),
        ...(unnamed === 1 ? ['someone else it’s shared with'] : []),
        ...(unnamed > 1 ? [`${unnamed} other people it’s shared with`] : []),
        ...(seers.some(({ kind }) => kind === 'link') ? ['anyone with the link'] : []),
    ];
    const list = [names.slice(0, -1).join(', '), names.at(-1)].filter(Boolean).join(' and ');
    return list.charAt(0).toUpperCase() + list.slice(1);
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
