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
        pathOf: pathHere,
    });
}

/* The ids of all of them, for telling what is a photo (lib/photos/photos.ts). */
export async function backupFolderIds(userId: string): Promise<ReadonlySet<string>> {
    const folders = await backupRecord(userId).everywhere();
    if (!folders) throw new Error('The backup record can’t be read.');
    return folders;
}

async function pathHere({ space, folder }: BackupPlace): Promise<FolderPath | null> {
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

/* Someone a dialog names: a contact by the name this account keeps, anyone else by their address. */
export type Named = { contact: string | null; email: string | null };
/*
 * Their first name for a contact, as the Share dialog says it too. A name only the server gives is never
 * said here: it would read like a contact's. Empty for somebody only the device's own list has.
 */
export const calledBy = ({ contact, email }: Named, firstName: (name: string) => string) =>
    contact ? firstName(contact) : (email ?? '');

/* Someone who will see what arrives, as a dialog names them and as the record spells them. */
export type Seer = { who: string; shares: string[] } & (
    | { kind: 'family'; name: string }
    | ({ kind: 'person' } & Named)
    | { kind: 'link' }
);
/*
 * Everyone who can open what arrives in `folder`, the family first where it is one's (`family`: null where
 * the photos were in that family's folders already).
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
    const contacts = new Map(
        Object.values(settings.contacts).map((pin) => [pin.userId.toLowerCase(), pin.name]),
    );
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
        ...openers.map(({ kind, id, email, shares }): Seer => {
            const who = `${kind}:${id}`;
            return kind === 'link'
                ? { kind, who, shares }
                : { kind, contact: contacts.get(id) ?? null, email, who, shares };
        }),
    ];
}
/*
 * "Everyone in Lindqvist family, Sam and anyone with the link": all of them, never "and 3 others". Two
 * contacts of one first name go by their whole names, so that neither hides the other.
 */
export function seen(seers: readonly Seer[], firstName: (name: string) => string) {
    const people = seers.filter((seer) => seer.kind === 'person');
    const named = people.filter(({ contact, email }) => contact ?? email);
    const unnamed = people.length - named.length;
    const names = [
        ...seers.flatMap((seer) => (seer.kind === 'family' ? [`everyone in ${seer.name}`] : [])),
        ...named.map((person) => {
            const called = calledBy(person, firstName);
            const shared = named.filter((other) => calledBy(other, firstName) === called);
            return shared.length > 1 && person.contact ? person.contact : called;
        }),
        ...(unnamed === 1 ? ['someone else it’s shared with'] : []),
        ...(unnamed > 1 ? [`${unnamed} other people it’s shared with`] : []),
        ...(seers.some(({ kind }) => kind === 'link') ? ['anyone with the link'] : []),
    ];
    const list = [names.slice(0, -1).join(', '), names.at(-1)].filter(Boolean).join(' and ');
    // A name or an address that comes first stays as it is written.
    return named.length && !seers.some(({ kind }) => kind === 'family')
        ? list
        : list.charAt(0).toUpperCase() + list.slice(1);
}

/*
 * Those of `now` that weren't among `said`, whom a dialog named: by account or link, as the record keeps each yes,
 * and not by name. So another link counts, though a dialog says "anyone with the link" of one or many. Those who
 * are gone leave fewer than were said, which nobody has to be asked about.
 */
export function newAmong(said: readonly Seer[], now: readonly Seer[]) {
    const before = new Set(said.map(({ who }) => who));
    return now.filter(({ who }) => !before.has(who));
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
