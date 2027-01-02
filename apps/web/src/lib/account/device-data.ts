/*
 * Everything this browser keeps for an account, in one place. Signing out
 * (lib/auth/sign-out.ts), and learning this browser was removed, delete all of it:
 * a browser someone signed out of holds nothing of theirs. Other tabs are told
 * first (announceSignOut), the parts that write these (uploads, the mirror,
 * families) are stopped by their own owners, and this then deletes what they
 * leave, by name.
 *
 * A new place that keeps anything about an account, or about what it did, is
 * registered here, or it outlives sign-out, and the file that touches it is
 * listed in STORAGE_OWNERS (device-data.test.ts holds the source to both).
 * While the account is only locked, what is kept should be sealed under a key
 * the unlocked account alone has (the rollback marks, the stash, families);
 * say so beside the entry when it is not.
 */

export const ACCOUNT_DATA = {
    /* localStorage, by exact key and by prefix. */
    local: {
        keys: [
            // The saved unlock: user id, device key id and the account key sealed under it.
            // Lock keeps it with no device and the lock time; the auth client also clears it.
            'hushos-device-unlock',
            // A saved return to a link, its key in the fragment (lib/auth/return-to.ts).
            'hushos.return',
            // Which requests to approve on another device this browser showed today, by class
            // (lib/auth/approvals.ts): the day, and request ids, to hold its own five-a-day limit.
            // In the clear while locked: random ids of requests that ended within minutes.
            'hushos-approval-prompts',
            // The name a person had remembered on the page of a link that takes files
            // (lib/drive/add-page/sender-name.ts). In the clear while locked: that page needs no account.
            'hushos.sender-name',
            // How large the photos are on the Photos page (lib/photos/size.ts): a number.
            'hushos.photo-size',
        ],
        prefixes: [
            // Rollback marks, sealed (lib/trust/rollback-marks.ts).
            'hushos.marks:',
            // Rollback marks earlier versions kept in the clear, until an unlock seals them.
            'hushos.settings-seen:',
            'hushos.settings-document-seen:',
            'hushos.identity-seen:',
            // That this account turned Web Push on in this browser (lib/account/web-push.ts).
            'hushos.web-push:',
            // That this account closed the offer to turn notifications on here (lib/account/web-push.ts).
            'hushos.web-push-ask:',
            // Which version of each family folder's list of shares this browser has seen
            // (lib/families/family-sharing.ts): list versions and digests, no names or keys.
            'hushos.family-shares-mark:',
            // The highest document number of each folder's list those marks were taken at, apart,
            // so a tab of an earlier release can't drop it (lib/families/family-sharing.ts).
            'hushos.family-shares-number:',
            // The family shares and links this account ended whose removal from the folder's list is
            // still to be written (lib/families/family-sharing.ts): random ids, a list version, a digest.
            'hushos.family-shares-pending:',
            // The highest version of each family folder's list of links this browser has read
            // (lib/drive/links-seen.ts): a number per workspace id.
            'hushos.links-seen:',
            // Which items that don't open this account was told of (lib/drive/unopened-items.ts): a
            // digest of random ids. In the clear while locked.
            'hushos.unopened-said:',
            // Where each drive stood when a look at what others' moves replaced left nothing more to
            // do (lib/drive/kept-items.ts): a change number per workspace id.
            'hushos.kept-checked:',
            // The newest record of the account's photo backup this browser has seen
            // (lib/drive/backup-here.ts): a version number and random ids, in the clear while locked.
            'hushos.backup-mark:',
            // Items this browser restored after someone else's change, until seen (lib/drive/restored.ts):
            // item and account ids and a time, as the tree mirror holds them, in the clear while locked.
            'hushos.restored:',
            // What a file's record is still owed of a new version (lib/drive/owed-photos.ts): random ids, a
            // time, and the `photo` value sealed under that version's key. In the clear while locked.
            'hushos.photo-owed:',
            // Uploads cancelled while nobody answered (lib/drive/transfers/late-cancels.ts): random ids. In
            // the clear while locked.
            'hushos.upload-cancels:',
            // How many invited friends, and how much space from them, Invite friends last showed here
            // (lib/billing/invite.ts), so a new one arrives once. Counts, in the clear while locked.
            'hushos.invites-seen:',
        ],
    },
    /* This tab's sessionStorage; other tabs clear theirs when they see the sign-out. */
    session: {
        keys: [
            // The address a sign-up or reset link was sent to (components/auth/email-step.tsx).
            'hushos-link-sent',
            // The token of a family's invitation, and of an affiliate's (lib/auth/mailed-token.ts).
            'hushos.invite',
            'hushos.affiliate-invite',
            // The account that left for a family's checkout, and when (lib/families/family-checkout.ts).
            'hushos.family-checkout',
        ],
    },
    /* IndexedDB, deleted rather than emptied, by name and by prefix. */
    databases: {
        names: [
            // This browser's Ed25519 device key, its user id, device id and email digest. Read
            // before unlock to sign back in to the same device, so kept in the clear while locked.
            'hushos-device-identity',
            // The non-extractable key the saved unlock is sealed under.
            'hushos-device-keys',
            // The upload journal (packages/drive/src/journal.ts).
            'hushos-drive',
            // The tree mirror of the personal workspace (packages/drive/src/mirror.ts).
            'hushos-drive-mirror',
            // Families' sealed records (lib/groups/store.ts).
            'hushos-groups',
            // The contact guard: whom this account acted on and the keys it trusted, sealed
            // (lib/trust/contact-guard.ts).
            'hushos-contact-guard',
            // Each family's guard: the latest member list this device accepted, sealed
            // (lib/trust/contact-guard.ts createIndexedDbFamilyGuard).
            'hushos-family-guard',
            // The text editor's unsaved text by account and file, sealed under a key from the
            // account root (lib/editor/drafts.ts). Found by keyed slots: how many there are and when each
            // was written is all a locked browser shows, never which file. Beside them, by a keyed tag,
            // how often a family folder's family ended here (lib/editor/draft-ends.ts): a number.
            'hushos-drafts',
            // The thumbnails Photos has shown, each sealed under its file's key as the server holds it
            // (lib/photos/thumbnail-store.ts). While locked: how many, versions' random ids, sizes and
            // the order they were last seen in.
            'hushos-photo-thumbnails',
        ],
        // Each family folder's mirror (lib/groups/store.ts AREA_MIRROR_PREFIX).
        prefixes: ['hushos-drive-mirror:'],
    },
    /*
     * The origin private file system: the sealed stash and the lock revision beside it, and
     * the folder unsealed stashes were kept in before (lib/drive/transfers/stash.ts). `hushos-stash-written`
     * says one may be there, and goes only once they did.
     */
    files: {
        entries: ['upload-stash-sealed', 'upload-stash-revision', 'upload-stash'],
        marker: 'hushos-stash-written',
    },
} as const;

/*
 * Kept after sign-out: how the site looks and sounds on this browser, which
 * says nothing about who used it, and one notice.
 */
export const KEPT = {
    cookies: ['hushos-theme', 'hushos-contrast', 'sidebar_state'],
    // `hushos-step-methods`: whether this server said it reads `twoStepMethods` at the last
    // sign-in attempt here, by anyone, for any address (packages/auth/src/client.ts). A fact
    // about the server's release, the same for every account, and nothing of who signed in.
    local: [
        'hushos-sounds',
        'hushos.drive.view',
        'hushos.folder-sort',
        'hushos-json-view',
        'hushos-step-methods',
    ],
    // "This browser was removed from your account.": set by the removal's own wipe, read and
    // deleted once by the sign-in page that follows. It holds only that it happened.
    // TanStack Router's scroll positions for this tab (`tsr-scroll-restoration-v1_3`): element
    // selectors and offsets under random keys, nothing of the account.
    // That the page is about to reload itself (own-reload.ts): the next load takes it away.
    // How often this tab has tried to load a page whose files were missing, and when last
    // (load-again.ts): a number and a time, gone once a page is drawn.
    session: [
        'hushos-device-removed',
        'tsr-scroll-restoration-v1_3',
        'hushos.own-reload',
        'hushos.load-again',
    ],
} as const;

/*
 * The session and sign-up cookies: HttpOnly, set by the server and cleared by
 * it (Max-Age=0) when it ends the session (packages/auth/src/http.ts).
 */
export const SERVER_COOKIES = ['hushos-session', 'hushos-enrollment'] as const;

type Domain = 'local' | 'session' | 'databases' | 'files' | 'cookies';
/*
 * The only files that reach browser storage, and the names each may use, by
 * where they live: the registered wrappers. device-data.test.ts fails on raw
 * storage access in any other file, on a name a file uses that it does not
 * declare here (literal, template or imported constant), and on a declared
 * name that is not in ACCOUNT_DATA, KEPT or SERVER_COOKIES for the same place.
 * Each storage call's name must resolve, in its own file, to one declared for
 * the place that call reaches, unless the file passes callers' names through.
 * A name ending in ':' is a prefix.
 */
export const STORAGE_OWNERS: Record<
    string,
    Partial<Record<Domain, readonly string[]>> & {
        /* Places this file reaches with names its callers give it, each declared by them. */
        passThrough?: readonly Domain[];
    }
> = {
    'apps/web/src/components/drive/folder-view.tsx': {
        local: ['hushos.drive.view', 'hushos.folder-sort'],
    },
    'apps/web/src/components/drive/viewers/json-view.tsx': { local: ['hushos-json-view'] },
    'apps/web/src/components/ui/sidebar.tsx': { cookies: ['sidebar_state'] },
    'apps/web/src/lib/platform/theme.ts': {
        cookies: ['hushos-theme', 'hushos-contrast', 'sidebar_state'],
    },
    'apps/web/src/lib/platform/own-reload.ts': { session: ['hushos.own-reload'] },
    'apps/web/src/lib/platform/load-again.ts': { session: ['hushos.load-again'] },
    'apps/web/src/lib/platform/sounds.ts': { local: ['hushos-sounds'] },
    'apps/web/src/lib/auth/return-to.ts': { local: ['hushos.return'] },
    'apps/web/src/lib/drive/add-page/sender-name.ts': { local: ['hushos.sender-name'] },
    'apps/web/src/lib/auth/approvals.ts': { local: ['hushos-approval-prompts'] },
    'apps/web/src/lib/account/web-push.ts': { local: ['hushos.web-push:', 'hushos.web-push-ask:'] },
    'apps/web/src/lib/trust/rollback-marks.ts': {
        // The storage it is given; the keys it finds there by listing them.
        passThrough: ['local'],
        local: [
            'hushos.marks:',
            'hushos.settings-seen:',
            'hushos.settings-document-seen:',
            'hushos.identity-seen:',
        ],
    },
    'apps/web/src/lib/drive/transfers/stash.ts': {
        // Each stash inside upload-stash-sealed is named at random.
        passThrough: ['files'],
        files: ['upload-stash-sealed', 'upload-stash-revision', 'upload-stash'],
        local: ['hushos-stash-written'],
    },
    'apps/web/src/lib/families/family-checkout.ts': { session: ['hushos.family-checkout'] },
    'apps/web/src/lib/families/family-sharing.ts': {
        local: [
            'hushos.family-shares-mark:',
            'hushos.family-shares-number:',
            'hushos.family-shares-pending:',
        ],
    },
    'apps/web/src/lib/drive/links-seen.ts': { local: ['hushos.links-seen:'] },
    'apps/web/src/lib/drive/unopened-items.ts': { local: ['hushos.unopened-said:'] },
    'apps/web/src/lib/drive/backup-here.ts': { local: ['hushos.backup-mark:'] },
    'apps/web/src/lib/drive/kept-items.ts': { local: ['hushos.kept-checked:'] },
    'apps/web/src/lib/drive/restored.ts': { local: ['hushos.restored:'] },
    'apps/web/src/lib/drive/owed-photos.ts': { local: ['hushos.photo-owed:'] },
    'apps/web/src/lib/drive/transfers/late-cancels.ts': { local: ['hushos.upload-cancels:'] },
    'apps/web/src/lib/billing/invite.ts': { local: ['hushos.invites-seen:'] },
    'apps/web/src/lib/auth/mailed-token.ts': {
        // The page that opens the link says which of the two is its own.
        passThrough: ['session'],
        session: ['hushos.invite', 'hushos.affiliate-invite'],
    },
    'apps/web/src/lib/auth/link-sent.ts': { session: ['hushos-link-sent'] },
    'apps/web/src/lib/groups/store.ts': { databases: ['hushos-groups', 'hushos-drive-mirror:'] },
    'apps/web/src/lib/trust/contact-guard.ts': {
        databases: ['hushos-contact-guard', 'hushos-family-guard'],
    },
    'apps/web/src/lib/editor/draft-ends.ts': { databases: ['hushos-drafts'] },
    'apps/web/src/lib/photos/size.ts': { local: ['hushos.photo-size'] },
    'apps/web/src/lib/photos/thumbnail-store.ts': { databases: ['hushos-photo-thumbnails'] },
    'apps/web/src/lib/account/account-database.ts': { databases: [], passThrough: ['databases'] },
    'apps/web/src/lib/groups/client.ts': { databases: [] },
    'apps/web/src/lib/families/spaces.ts': { databases: [] },
    'apps/web/src/lib/drive/drive.ts': { databases: [] },
    'apps/web/src/lib/drive/transfers/transfers.ts': { databases: [] },
    // The save runs' rows, in the upload journal's database (packages/drive/src/journal.ts).
    'apps/web/src/lib/drive/runs/save-runs.ts': { databases: [] },
    // The store is zustand's persist, which names its key itself ('hushos-device-unlock').
    'packages/auth/src/store.ts': { local: ['hushos-device-unlock'], passThrough: ['local'] },
    'packages/auth/src/client.ts': {
        local: ['hushos-step-methods'],
        session: ['hushos-device-removed'],
        passThrough: ['local'],
    },
    'packages/auth/src/with-storage-events.ts': { local: [] },
    'packages/auth/src/device-storage.ts': {
        databases: ['hushos-device-keys', 'hushos-device-identity'],
        passThrough: ['databases'],
    },
    'packages/auth/src/http.ts': { cookies: ['hushos-session', 'hushos-enrollment'] },
    'packages/drive/src/mirror.ts': { databases: ['hushos-drive-mirror'] },
    'packages/drive/src/journal.ts': { databases: ['hushos-drive'] },
    'packages/drive/src/connection.ts': { databases: [], passThrough: ['databases'] },
};

/*
 * Deletes one database, failing (so the caller says so and tries again) when
 * it has not gone within `patience` of being asked, however the browser
 * answers: another tab holding it open (those close on `versionchange`), or
 * no answer at all, as a delete queued behind one that stalled gets. One
 * delete per database at a time: a second ask waits on the first rather than
 * queue behind it, each within its own deadline.
 */
const deletes = new WeakMap<IDBFactory, Map<string, Promise<void>>>();
export function deleteDatabase(name: string, patience = 5_000) {
    let deleting = deletes.get(indexedDB);
    if (!deleting) deletes.set(indexedDB, (deleting = new Map()));
    let pending = deleting.get(name);
    if (!pending) {
        const started = new Promise<void>((resolve, reject) => {
            const request = indexedDB.deleteDatabase(name);
            request.onsuccess = () => resolve();
            request.onerror = () =>
                reject(request.error ?? new Error('Device storage could not be cleared.'));
        });
        pending = started;
        deleting.set(name, started);
        const list = deleting;
        started
            .finally(() => {
                if (list.get(name) === started) list.delete(name);
            })
            .catch(() => {});
    }
    return within(pending, patience, 'Device storage is busy in another tab.');
}

/* `work`, or a rejection once `ms` have passed from now, whichever comes first. */
export function within<T>(work: Promise<T>, ms: number, message: string) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
    });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

type FileRoot = Pick<FileSystemDirectoryHandle, 'removeEntry'>;

const notFound = (error: unknown) =>
    error instanceof DOMException && error.name === 'NotFoundError';

function storageOf(kind: 'localStorage' | 'sessionStorage') {
    try {
        return window[kind];
    } catch {
        return null;
    }
}

function forgetKeys(
    storage: Storage | null,
    keys: readonly string[],
    prefixes: readonly string[] = [],
) {
    if (!storage) return;
    const names = new Set<string>(keys);
    for (let index = 0; index < storage.length; index++) {
        const name = storage.key(index);
        if (name && prefixes.some((prefix) => name.startsWith(prefix))) names.add(name);
    }
    for (const name of names) storage.removeItem(name);
}

/* This tab's sessionStorage entries for an account. */
export function forgetSessionData() {
    forgetKeys(storageOf('sessionStorage'), ACCOUNT_DATA.session.keys);
}

async function forgetDatabases() {
    if (typeof indexedDB === 'undefined') return;
    const names = new Set<string>(ACCOUNT_DATA.databases.names);
    if (typeof indexedDB.databases === 'function')
        for (const { name } of await indexedDB.databases())
            if (name && ACCOUNT_DATA.databases.prefixes.some((prefix) => name.startsWith(prefix)))
                names.add(name);
    await Promise.all([...names].map((name) => deleteDatabase(name)));
}

async function forgetFiles(root: () => Promise<FileRoot>) {
    const local = storageOf('localStorage');
    let handle: FileRoot;
    try {
        handle = await root();
    } catch (error) {
        // No private file system here (WebKit under automation, a private window): nothing to
        // delete unless a stash was written, and then what is left must be said. An unreadable
        // marker counts as written, as lib/drive/transfers/stash.ts reads it.
        if (!local || local.getItem(ACCOUNT_DATA.files.marker) !== null) throw error;
        return;
    }
    for (const name of ACCOUNT_DATA.files.entries)
        await handle.removeEntry(name, { recursive: true }).catch((error: unknown) => {
            if (!notFound(error)) throw error;
        });
    local?.removeItem(ACCOUNT_DATA.files.marker);
}

/*
 * This browser's push subscription (lib/account/web-push.ts): the server deletes its registration with
 * the session, and unregistering the worker drops the subscription with it, so nothing here can
 * be pushed to for the account any more.
 */
async function forgetPush() {
    if (typeof navigator === 'undefined' || !navigator.serviceWorker) return;
    const registration = await navigator.serviceWorker.getRegistration('/hushos-push/');
    await registration?.unregister();
}

/*
 * Deletes every registered store, each tried whatever another does; rejects
 * with the first failure once all settled, so the caller can say so and try
 * again. Preferences in KEPT stay.
 */
export async function forgetBrowserData(options: { files?: () => Promise<FileRoot> } = {}) {
    const root =
        options.files ??
        (() => {
            if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory)
                return Promise.reject(new Error('No private file system here.'));
            return navigator.storage.getDirectory();
        });
    // Told again, without waiting: a removed browser comes here without signing out.
    void announceSignOut({ heardWithin: 0, releasedWithin: 0 });
    const results = await Promise.allSettled([
        (async () =>
            forgetKeys(
                storageOf('localStorage'),
                ACCOUNT_DATA.local.keys,
                ACCOUNT_DATA.local.prefixes,
            ))(),
        (async () => forgetSessionData())(),
        forgetDatabases(),
        forgetFiles(root),
        forgetPush(),
    ]);
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
}

/*
 * Signing out tells every other tab of this browser, before the session ends
 * and before anything is deleted: it is the only way their sessionStorage goes
 * (no other tab can reach it), they must stop writing what this tab is about to
 * delete, and they release the uploads they began while the session can still
 * release them (the server's reservations would otherwise hold quota for a
 * day). Said on a BroadcastChannel of its own, so it does not rest on a storage
 * event for the saved unlock, which a browser that never saved one never fires.
 *
 * Every message names the tab that sent it. A tab ignores its own, which its
 * own listening channel would otherwise hear, so a tab never drops its own
 * uploads before its sign-out has stopped them itself.
 */
const SIGNED_OUT = 'hushos-signed-out';
const TAB = typeof crypto === 'undefined' ? String(Math.random()) : crypto.randomUUID();
type Said = { kind: 'signing-out' | 'heard' | 'released'; id: string; from: string };

/* How long a signing-out tab listens for other tabs to say they heard it. */
export const HEARD_WITHIN_MS = 300;
/* How long it waits, in all, for those tabs to release their uploads. */
export const RELEASED_WITHIN_MS = 4_000;

function channel() {
    try {
        return new BroadcastChannel(SIGNED_OUT);
    } catch {
        return null;
    }
}

/*
 * Tells every other tab, and waits until each that answered within HEARD_WITHIN_MS has
 * released its uploads, or RELEASED_WITHIN_MS has passed. Resolves with how many heard and
 * how many released; never rejects.
 */
export async function announceSignOut({
    heardWithin = HEARD_WITHIN_MS,
    releasedWithin = RELEASED_WITHIN_MS,
} = {}) {
    const sender = channel();
    if (!sender) return { heard: 0, released: 0 };
    const id = typeof crypto === 'undefined' ? String(Math.random()) : crypto.randomUUID();
    const heard = new Set<string>();
    const released = new Set<string>();
    let listening = true;
    let done!: () => void;
    const allReleased = new Promise<void>((resolve) => {
        done = resolve;
    });
    const check = () => {
        if (!listening && [...heard].every((tab) => released.has(tab))) done();
    };
    sender.onmessage = (event: MessageEvent<Said>) => {
        const said = event.data;
        if (!said || said.id !== id || said.from === TAB) return;
        if (said.kind === 'heard') heard.add(said.from);
        if (said.kind === 'released') {
            heard.add(said.from);
            released.add(said.from);
        }
        check();
    };
    try {
        sender.postMessage({ kind: 'signing-out', id, from: TAB } satisfies Said);
        await new Promise((resolve) => setTimeout(resolve, heardWithin));
        listening = false;
        check();
        await within(allReleased, Math.max(0, releasedWithin - heardWithin), 'Late').catch(
            () => {},
        );
    } finally {
        sender.close();
    }
    return { heard: heard.size, released: released.size };
}

/* What a tab does when another signs out (its uploads, lib/drive/transfers/transfers.ts; lib/account/device-session.ts). */
const elsewhere = new Set<() => unknown>();
export function onSignedOutElsewhere(listener: () => unknown) {
    elsewhere.add(listener);
    return () => void elsewhere.delete(listener);
}

/* Installed once in every tab (lib/auth/auth-client.ts). */
export function watchSignOutElsewhere() {
    const listener = channel();
    if (!listener) return () => {};
    listener.onmessage = (event: MessageEvent<Said>) => {
        const said = event.data;
        if (!said || said.kind !== 'signing-out' || said.from === TAB) return;
        const answer = (kind: Said['kind']) => {
            try {
                listener.postMessage({ kind, id: said.id, from: TAB } satisfies Said);
            } catch {
                /* The signing-out tab stops waiting on its own. */
            }
        };
        answer('heard');
        forgetSessionData();
        const work = [...elsewhere].map(async (follow) => follow());
        void within(Promise.allSettled(work), RELEASED_WITHIN_MS, 'Late')
            .then((results) => {
                for (const result of results)
                    if (result.status === 'rejected')
                        console.error(
                            'Part of another tab’s sign-out could not be followed here.',
                            result.reason,
                        );
            })
            .catch(() => {})
            .finally(() => answer('released'));
    };
    return () => listener.close();
}
