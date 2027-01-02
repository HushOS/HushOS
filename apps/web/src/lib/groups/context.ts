import type {
    AreaRotationInput,
    CryptoRequests,
    CryptoResults,
    GroupPin,
    GroupView,
    GroupWriter,
    PinHistory,
} from '@hushos/crypto';
import type { AnyIdentityEnvelope } from '@hushos/crypto/identity-v3';
import { askPersistentStorage, type FamilyGuardStore } from '@/lib/trust/contact-guard';
import type { EndsRead } from '@/lib/editor/draft-ends';
import type { LoadedSettings } from '@/lib/trust/contacts';
import type { AddLinkAnswers, GroupsApi } from './api';
import type { OutboxEntry, SendOutcome } from './outbox';
import type { FailedSync } from './refused';
import type { GroupStore } from './store';
import type { AreaState, SyncResult } from './sync';

/*
 * What the families data layer runs on, gathered so each module takes it as
 * one argument and a test can stand every part in for the real one: the group
 * routes, the crypto worker (where every accepted chain, seed and area key
 * lives; this side gets plain views and sealed records), the device store,
 * the settings document (where the cross-device pin lives), and the Web Lock
 * that keeps one tab writing a family's member list at a time.
 */

/* The worker operations this layer calls. */
export type GroupOperation =
    | 'groupCreate'
    | 'groupAccept'
    /* The join code a newcomer compares, over what route 5 serves: nothing kept. */
    | 'groupJoinPreview'
    | 'groupJoinCheck'
    | 'groupOpenSeal'
    | 'groupOpenArea'
    | 'groupStage'
    | 'groupRestage'
    | 'groupDrop'
    | 'groupGrants'
    /* The current family key sealed again to holders whose keys were folded in (route 9). */
    | 'groupReseal'
    /* The family key's own change to the larger size (route 10). */
    | 'groupLargerKey'
    /* A family folder's previous top-folder key checked, and repaired when it does not open (route 28). */
    | 'groupPreviousRoot'
    /* Folders the family's member list names that aren't its own, which the worker ignored. */
    | 'groupForeignListings'
    | 'groupForget'
    /* A member's join code over the committed chain, read to an older app's newcomer (one way). */
    | 'groupJoinCode'
    /* The newcomer's join on first use: the joins record of the head that lets them in. */
    | 'groupJoinFirstUse'
    /* The family check: the pair code with one member, and what "They match" writes. */
    | 'groupPairCode'
    | 'groupPairMatch'
    /* Invite someone's signed statement, and what a waiting person's gives at Let them in. */
    | 'groupInviteSign'
    | 'groupInvitedRoles'
    /* The family guard an acceptance handed back is stored: writes into the family go on again. */
    | 'groupGuardKept'
    /* The family taken over by the stand-in its member list names (route 33). */
    | 'groupTakeover'
    /* A folder's key sealed for this device to keep, and the family read back from it at a launch. */
    | 'groupKeepArea'
    | 'groupOpenDevice'
    | 'groupReadDevice'
    | 'groupCloseDevice'
    | 'groupStoreSeal'
    | 'groupStoreOpen'
    | 'identityConsent'
    /* The folders' lists of links that a key change opened, which are kept whatever comes of it. */
    | 'driveAddLinksSeen'
    | 'driveOpenNodes';
export type GroupRpc = <K extends GroupOperation>(
    operation: K,
    input: CryptoRequests[K],
) => Promise<CryptoResults[K]>;

/*
 * What the data layer did on its own that the person should hear about. The
 * UI words them; folder names are sealed, so a folder is named by its id.
 */
export type GroupNotice =
    /* A workspace document did not open, even read again, and went on empty in a rotation. */
    | { kind: 'documents-cleared'; workspaceId: string; document: string }
    /* This device's saved check did not open (a master-key rotation): checked again from version 1. */
    | { kind: 'record-reset'; groupId: string }
    /* Changes that had not reached the server did not open on this device and were dropped. */
    | { kind: 'changes-lost'; groupId: string; count: number }
    /* An earlier version's held-back admission of this person, never sent, was dropped. */
    | { kind: 'admission-dropped'; groupId: string; userId: string }
    /*
     * The family's member list names folders that aren't its own: `owner`'s (another family
     * opened them here), or this account's own files when null. Ignored, never trusted; said
     * on the family's page (lib/families/families.ts, foreignListingsQueryOptions), and for good, since a
     * member list keeps everything it names.
     */
    | { kind: 'foreign-listing'; groupId: string; owner: string | null; count: number };

/*
 * A family check (docs/optional-verification.md 3.4, 7.2), as filed in the
 * settings: a pair check (`with`, `code`), or an anchor this person vouched
 * for without one (`how`: created, a join code compared, or `before`, a
 * family accepted before first use existed). Any record means checked.
 */
export type FamilyCheck = NonNullable<LoadedSettings['settings']['familyChecks']>[string];

export type GroupSettings = LoadedSettings['settings'] & { groups?: Record<string, GroupPin> };

/*
 * This device's family guard (docs/optional-verification.md 2.8): the latest
 * pin it accepted for each family, kept apart from the device record and the
 * settings, never cleared by anything the server answers. `read` throws when
 * it could not be read (never "none"); `keep` merges a pin in, by its chain's digests, never lower,
 * and throws when nothing was written.
 */
export type FamilyGuard = {
    read(groupId: string): Promise<GroupPin | null>;
    keep(groupId: string, pin: GroupPin, history: PinHistory): Promise<GroupPin>;
};
/* One account's family guard, from the store that keeps every account's (lib/trust/contact-guard.ts). */
export function familyGuardOf(store: () => FamilyGuardStore, userId: string): FamilyGuard {
    return {
        read: (groupId) => store().family(userId, groupId),
        keep: (groupId, pin, history) => {
            // Best-effort storage may be cleared by the browser: the loss residual of 2.8.
            void askPersistentStorage();
            return store().keepFamily(userId, groupId, pin, history);
        },
    };
}

export type SettingsAccess = {
    /*
     * The stored settings, opened in the worker. Opening them is how the
     * worker learns the settings pins it takes as marks, so every acceptance
     * reads them through here first. A sync's own steps (its acceptance, the
     * pin it settles) may be handed one read for a short while
     * (lib/trust/contacts.ts); an act (a join, a creation, an admission sent, a
     * family check) asks `fresh` and reads them now.
     */
    read(options?: { fresh?: boolean }): Promise<{ settings: GroupSettings; version: number }>;
    /* Compare-and-set over `version`: false when another device saved first. */
    write(version: number, settings: GroupSettings): Promise<boolean>;
};

/*
 * What a roster call's rotations need from Drive, supplied by the family
 * folder clients (plan steps 6 and 7). Without it an answer that needs a
 * rotation rebuilt leaves the call in the outbox for a later open.
 */
export type RotationSource = {
    /*
     * Fresh rotation inputs for these areas: the root as route 29 serves it, a
     * target epoch drawn again, and the workspace documents of every kind
     * this client knows plus `kinds` (the ones a 409 document-stale named).
     */
    read(
        groupId: string,
        areas: { workspaceId: string; kinds: string[] }[],
    ): Promise<AreaRotationInput[]>;
    /* The worker opened this version of a folder's list of its links, whatever comes of the change. */
    linksRead?(workspaceId: string, version: number): void;
    /* Who wrote what the rotations re-sign, as group verdicts take them. */
    writers(groupId: string): Promise<GroupWriter[]>;
    /*
     * Walks a running Drive rotation in an area to its end (409 rotating, a
     * removal's finish step). The walk keeps every writer's record re-keyed,
     * so it needs no word of who is leaving.
     */
    finish(
        groupId: string,
        rotation: { workspaceId: string; rotationId: string; nodeId: string; targetEpoch: number },
    ): Promise<void>;
    /*
     * Reads each folder's signed list of shares under the member list as it is, so this device has
     * seen what it holds. Someone's shares outlive them only if it did before the member list that
     * marks them as left (docs/family-sharing-design.md 3, "The removal window"): asked while a
     * removal holds them, when they can list nothing more. Nothing counts as seen while someone has
     * left and the member list (`view`) doesn't say so yet (`left`): they still hold the folders'
     * keys, and a record they added since would get the next key. A folder whose list can't be read
     * now is left out; a removal never waits on it. `holds`: whether that hold is still counted on;
     * once it isn't, nothing read counts as seen.
     */
    seeShares?(groupId: string, view: GroupView, holds?: () => boolean): Promise<'seen' | 'left'>;
    /*
     * A sync opened the family's folders (their keys in the worker, their roots
     * listed): what `finish` walks them with follows the latest of them.
     */
    opened?(groupId: string, areas: AreaState[]): void;
    /* The families with a folder's client open in this tab, whatever is on the device (another tab may have wiped it). */
    held?(): string[];
    /* The family is being wiped: its folders' clients go now, before their mirrors, so none writes one back. */
    wiped?(groupId: string): void;
};

export type GroupContext = {
    userId: string;
    api: GroupsApi;
    rpc: GroupRpc;
    store: GroupStore;
    settings: SettingsAccess;
    guard: FamilyGuard;
    /*
     * Which unlock of the account this is: it moves on every lock and unlock.
     * An acceptance whose guard was stored after a lock writes nothing more on
     * its chain (docs/optional-verification.md 2.8: the unstored guard went
     * with the session, so the chain is as if never served).
     */
    session?: () => number;
    /* Runs `work` holding `hushos-group-write:<groupId>`, across this browser's tabs. */
    lock<T>(groupId: string, work: () => Promise<T>): Promise<T>;
    sleep(ms: number): Promise<void>;
    now(): Date;
    /* This account's identities as just fetched, for creation (groupCreate proves each). */
    identities(): Promise<{ identity: AnyIdentityEnvelope; history: AnyIdentityEnvelope[] }>;
    /*
     * Opens in the worker the identity the server has for this account now, with every earlier one:
     * another device may have replaced the keys since this one opened them.
     */
    openIdentity(): Promise<{ kemPublicKey: string }>;
    /*
     * Deletes what this device keeps of family folders, when their family is wiped from it: their
     * uploads and mirrors (forget-folders.ts). Rejects while any of it is left.
     */
    forgetFolders(workspaceIds: readonly string[]): Promise<void>;
    /* Only their copies (forget-copies.ts), for folders deleted from a family this account stays in. */
    forgetCopies(workspaceIds: readonly string[]): Promise<void>;
    /*
     * The family folders with a mirror on this device, whatever its records say: each of `named`
     * that has one, at least (all a browser that doesn't list its databases can be asked).
     */
    mirrored?(named: readonly string[]): Promise<string[]>;
    /*
     * The text editor's unsaved changes in family folders (lib/editor/draft-ends.ts): how often each
     * folder's family ended here, read before a check asks the server; held for this tab's editors
     * once that check accepted the family; and an end, which deletes them.
     */
    drafts: {
        read(): Promise<EndsRead>;
        hold(groupId: string, workspaceIds: readonly string[], read: EndsRead): Promise<void>;
        holds(): string[];
        letGo(groupId: string): void;
        end(workspaceIds: readonly string[], stay: string): Promise<void>;
    };
    rotations: RotationSource | null;
    /*
     * What a check found, told to this tab while the family's lock is still held (sync.ts `tell`, which
     * says who tells what). Called in one step: whoever hears it starts what it likes and is waited for
     * by nobody, so one that asks for this same lock gets it after the check has let go.
     */
    heard?: (groupId: string, result: SyncResult | FailedSync) => void;
    /*
     * A removal kept on this device ended with nobody waiting on it, in its words, said wherever the
     * person is. `removed`: they're out; else it stopped for good, and only a new press removes them.
     */
    removalEnded?(words: string, removed: boolean): void;
    /*
     * A take-over kept on this device ended with nobody waiting on it: who pressed it didn't hear (taking-over.ts).
     * `manages`: whether they manage the family now. One that landed long ago doesn't say so.
     */
    takeoverEnded?(entry: OutboxEntry, outcome: SendOutcome, manages: boolean): void;
    /*
     * What a manager chose for links in these folders, once whoever made them is out and the server
     * hasn't been told with their removal. The folders where it isn't done, to be asked again.
     */
    settleLinks?(workspaceIds: readonly string[], answers: AddLinkAnswers): Promise<string[]>;
    /*
     * Members no signed link leads to the new keys of, whom a change asked for here waits for: the
     * family's page offers Continue for them, before that change says so.
     */
    waitsForContinue?(groupId: string, userIds: readonly string[]): void;
    /*
     * A change signed here landed with folders' documents that didn't open and are empty now, whoever
     * asked for it, the family's own work included: said on the family's page.
     */
    documentsCleared?(groupId: string, notices: readonly GroupNotice[]): void;
};

/*
 * Right before anything the worker sealed is put on the device, with nothing awaited after: refused
 * once the session it was sealed in (`began`, GroupContext.session) is over. The device store opens
 * again for whoever signs in next, and a row of the last account's would land beside theirs.
 */
export function sameSession(ctx: Pick<GroupContext, 'session'>, began: number | undefined) {
    if (began !== undefined && ctx.session?.() !== began)
        throw new Error('Unlock your account first.');
}

/*
 * navigator.locks where there is one. Without it (an old browser, a test
 * environment) work for one group still runs one at a time in this tab.
 */
const local = new Map<string, Promise<unknown>>();
export function groupWriteLock<T>(groupId: string, work: () => Promise<T>): Promise<T> {
    const name = `hushos-group-write:${groupId}`;
    if (typeof navigator !== 'undefined' && navigator.locks)
        return navigator.locks.request(name, { mode: 'exclusive' }, work) as Promise<T>;
    const previous = local.get(name) ?? Promise.resolve();
    const next = previous.then(work, work);
    local.set(
        name,
        next.catch(() => {}),
    );
    return next;
}
