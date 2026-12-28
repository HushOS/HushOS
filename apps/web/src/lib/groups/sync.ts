import type {
    CryptoResults,
    GroupPin,
    GroupView,
    PinHistory,
    RosterFork,
    ServedChain,
} from '@hushos/crypto';
import { SPLIT_CHAIN } from '@hushos/crypto/protocol';
import {
    acceptFromRecord,
    accountError,
    lostRace,
    servedRaceMessage,
} from '@hushos/crypto/record-acceptance';
import {
    GroupApiError,
    NO_ANSWER,
    isNotMember,
    isRefusal,
    type MemberIdentity,
    type ServedRosterPage,
    type SpaceList,
} from './api';
import {
    GuardConflictError,
    GuardRacedError,
    GuardUnreadableError,
    GuardUnsavedError,
} from '@/lib/trust/contact-guard';
import { guardTurn } from '@/lib/trust/guard-turn';
import { sameSession, type GroupContext, type GroupNotice } from './context';
import { sayRemoved, type KeptRemoval } from './kept-removals';
import { fillTheRest, flushOutbox } from './outbox';
import { settlePin, type OpenedArea } from './pins';
import {
    failedSync,
    FamilyRefusedError,
    isFamilyRefused,
    saysRefused,
    type FailedSync,
} from './refused';
import {
    changeState,
    closeState,
    familyState,
    mayShow,
    noteEnd,
    openState,
    sealState,
    stayOf,
} from './kept-state';
import type { FamilyState } from './store';
import type { EndsRead } from '@/lib/editor/draft-ends';

/*
 * Syncing one family (the 1c plan, section 2 "Sync", and 1.4): the member
 * list from route 5, accepted in the worker against this person's marks; the
 * device record and the settings pin written from that committed acceptance
 * only; then every family folder from route 25 opened, and each folder's root
 * listed, since the worker counts an area writable only once it has opened a
 * root under the area's write version itself; and, once the settings pin is
 * settled, a self-grant stored where the worker made one, and where this
 * account stands kept on the device (`FamilyState`).
 *
 * This module never vouches for first keys on its own: it passes `creating`
 * only for the creator's own outbox entry (outbox.ts), and never `joining`
 * (join.ts alone does, join-only.test.ts).
 */

export type AreaState = {
    workspaceId: string;
    opened: CryptoResults['groupOpenArea'] | null;
    /* Why it is not open, when it is not: shown as "Couldn't check this folder's keys". */
    error: string | null;
    /* Whether the root opened here under the area's write version (what the worker counts). */
    rootListed: boolean;
    /* The folder's name, from its root's sealed metadata; null when the root did not open. */
    name: string | null;
    /* Route 25's view of the area: what its Drive client opens (lib/families/spaces.ts). */
    view: {
        workspaceKeyVersion: number;
        changeSeq: number;
        root: AreaRoot | null;
        rotation: {
            id: string;
            nodeId: string;
            targetEpoch: number;
            startedBy?: string | null;
            left?: boolean;
        } | null;
    };
    /* What this device may do in it, as the worker will allow it (areaWrite). */
    write: AreaWrite;
    /* Whether this account manages the family, by the member list the sync accepted. */
    manager: boolean;
};
type AreaRoot = NonNullable<
    Extract<SpaceList[number]['areas'][number], { idSeed: string }>['root']
>;

/*
 * Whether a family folder may be written on this device, as the worker decides
 * it (plan section 5, F9): it opened at the member list's latest key version,
 * the server serves that version, and its root opened here under it. Else
 * `read-only` (no grant at the latest version, or no root, so its keys could
 * not be checked) or `keys-changed` (the server is behind or ahead of the
 * member list, or the root is not under the latest key: a key change the
 * server withheld, or one it ran ahead of). The worker refuses every write
 * that is not `writable` whatever this says; this only lets the page say so.
 */
export type AreaWrite = 'writable' | 'read-only' | 'keys-changed';

/*
 * Why nothing may be added to `folder` in a family folder now, or null: the
 * worker refuses a write the member list does not allow whatever this says
 * (F9), and a folder a running key change has not reached yet (its key epoch
 * below the walk's target) takes nothing until it has (docs/groups-server.md
 * 8, decision D9). Uploads wait for that one (`waitsForKeyChange`) and go on
 * their own once the walk has re-keyed the folder or ended.
 */
export function writeRefusal(
    state: Pick<AreaState, 'write' | 'view'> | undefined,
    folder: KeyedNode,
) {
    const refused = changeRefusal(state);
    if (refused) return refused;
    if (waitsForKeyChange(state, folder))
        return 'This folder is being updated. Uploads wait for it.';
    return null;
}
/*
 * Why nothing in a family folder may be changed now (its family not open here, its keys not
 * checked, or changed since), or null while it is writable: a save run's clean-up asks it before
 * every trash and delete forever, as the folder's own pages offer them only while it is writable.
 */
export function changeRefusal(state: Pick<AreaState, 'write'> | undefined) {
    if (!state) return 'Open the family again, then try again.';
    if (state.write === 'read-only') return 'This folder is read only here.';
    if (state.write === 'keys-changed') return 'Use Check again on the folder, then try again.';
    if (state.write !== 'writable') return 'Open the family again, then try again.';
    return null;
}
/* A node as the walk's rule reads it: its key epoch and the parent epoch its envelope is under. */
export type KeyedNode = { keyEpoch: number; parentKeyEpoch?: number; parentId?: string | null };
/*
 * Whether a running key change has yet to reach `folder`, by the walk's own
 * rule (listRotationWork): its key epoch below the target, or its envelope
 * still under a parent epoch below it. A top folder's envelope is under its
 * area's key version, which is no node epoch, so only its key epoch counts.
 */
export function keyChangeAhead(rotation: { targetEpoch: number } | null, folder: KeyedNode) {
    if (!rotation) return false;
    if (folder.keyEpoch < rotation.targetEpoch) return true;
    return (
        folder.parentId !== null &&
        folder.parentId !== undefined &&
        folder.parentKeyEpoch !== undefined &&
        folder.parentKeyEpoch < rotation.targetEpoch
    );
}
export function waitsForKeyChange(
    state: Pick<AreaState, 'write' | 'view'> | undefined,
    folder: KeyedNode,
) {
    return Boolean(state?.write === 'writable' && keyChangeAhead(state.view.rotation, folder));
}
export function areaWrite(state: Pick<AreaState, 'opened' | 'rootListed' | 'view'>): AreaWrite {
    const reason = state.opened?.reason;
    if (!state.opened || reason === 'no-grant-at-latest') return 'read-only';
    if (reason === 'server-behind' || reason === 'server-ahead') return 'keys-changed';
    if (state.rootListed) return 'writable';
    return state.view.root ? 'keys-changed' : 'read-only';
}

export type SyncResult =
    | {
          status: 'accepted';
          view: GroupView;
          areas: AreaState[];
          pinSaved: boolean;
          notices: GroupNotice[];
      }
    | { status: 'fork'; fork: RosterFork }
    /* No mark on this device or in settings: only the join flow can start this family here. */
    | { status: 'unchecked'; notices: GroupNotice[] }
    /* Accepted but not admitted yet: the join flow's waiting step. */
    | { status: 'waiting' }
    /* `not-member`: the family is gone from this device. */
    | { status: 'wiped' };

const MAX_PAGES = 64;

/*
 * Route 5 from `after` to the head, a page at a time: rosters in order, every
 * signer key any page named, and the successions and first keys of the last
 * page (each page serves them all). Pages that disagree on the first keys
 * are refused: one served chain has one version 1.
 */
export async function fetchServed(
    ctx: GroupContext,
    groupId: string,
    after: number,
): Promise<{ served: ServedChain; head: ServedRosterPage['head'] }> {
    const rosters: ServedChain['rosters'] = [];
    const signerKeys: Record<string, string> = {};
    let last: ServedRosterPage | null = null;
    let cursor = after;
    for (let page = 0; page < MAX_PAGES; page++) {
        const served: ServedRosterPage = await ctx.api.rosters(groupId, cursor);
        if (
            last &&
            (last.firstKeys.ed25519PublicKey !== served.firstKeys.ed25519PublicKey ||
                last.firstKeys.mlDsaPublicKey !== served.firstKeys.mlDsaPublicKey)
        )
            throw new Error('The server sent this family’s member list inconsistently.');
        for (const roster of served.rosters)
            rosters.push({
                statement: roster.statement,
                signature: roster.signature,
                signerSignature: roster.signerSignature,
            });
        Object.assign(signerKeys, served.signerKeys);
        last = served;
        if (served.next === null || served.next === undefined) break;
        if (served.next <= cursor) throw new Error('The server sent a member list page twice.');
        cursor = served.next;
    }
    if (!last || (last.next !== null && last.next !== undefined))
        throw new Error('This family’s member list is too long to load.');
    return {
        served: {
            rosters,
            successions: last.successions.map((succession) => ({
                statement: succession.statement,
                signature: succession.signature,
                signerSignature: succession.signerSignature,
            })),
            firstKeys: last.firstKeys,
            signerKeys,
        },
        head: last.head,
    };
}

/* Route 6, every page: each member's served identity and succession links, by user id. */
export async function fetchIdentities(ctx: GroupContext, groupId: string) {
    const out = new Map<string, MemberIdentity>();
    let after: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
        const { identities, next } = await ctx.api.identities(groupId, after);
        for (const member of identities) out.set(member.userId, member);
        if (!next) return out;
        after = next;
    }
    throw new Error('This family has too many members to load.');
}

type Accepted = Extract<CryptoResults['groupAccept'], { status: 'accepted' }>;
type Fork = Extract<CryptoResults['groupAccept'], { status: 'fork' }>;

/*
 * This device's family guard for the worker (docs/optional-verification.md
 * 2.8): what it holds, or 'unreadable' when its store could not be read, which
 * the worker refuses (never first use, and nothing taken on it). Read afresh
 * for every call, so a guard another tab stored meanwhile is a mark here too.
 */
export async function heldGuard(
    ctx: GroupContext,
    groupId: string,
): Promise<GroupPin | 'unreadable' | null> {
    try {
        return await ctx.guard.read(groupId);
    } catch {
        return 'unreadable';
    }
}

/*
 * The guard an acceptance hands back, stored (merged, never lower) before
 * anything else of it is: the device record, the settings pin, a seal, a grant
 * or an admission. A write that fails stops all of those (the sync reports it,
 * and the next acceptance hands the same guard back to store); one from
 * another history is refused, and so is the acceptance's result.
 */
export async function keepGuard(
    ctx: GroupContext,
    groupId: string,
    guard: GroupPin | null,
    history: PinHistory | null,
    began = ctx.session?.(),
    /* A wipe's guard: stored, with no writes to release (the family is being let go of). */
    { release = true }: { release?: boolean } = {},
) {
    if (!guard) return;
    if (!history) throw new GuardUnsavedError();
    let stored: GroupPin;
    try {
        stored = await ctx.guard.keep(groupId, guard, history);
    } catch (error) {
        if (error instanceof GuardConflictError || error instanceof GuardRacedError) throw error;
        throw new GuardUnsavedError(error);
    }
    // A lock while it was stored: that session's chain is gone, so nothing more is written on it.
    sameSession(ctx, began);
    // The worker keeps every write into the family waiting from the commit until it hears the
    // guard is stored, and only for a stored guard that covers the one it handed back.
    if (!release) return;
    const { kept } = await ctx.rpc('groupGuardKept', { groupId, guard: stored });
    if (!kept) throw new GuardUnsavedError();
}

/*
 * One acceptance of what route 5 serves after this device's record (from
 * version 1 without one), with the settings read first so the worker holds
 * their pin as a mark. A chain that does not continue the record is fetched
 * again from version 1, where the record is one more mark (design 2.4, step
 * 3). The record is written only from a committed acceptance.
 *
 * Three recoveries, all on the worker's own word:
 * - staged calls whose roster the accepted chain holds (another tab landed
 *   them, or a resend this tab never heard back from) come back as `dropped`;
 *   their outbox rows go only once the record is written, and never the row
 *   of `owner` (a creation, whose seed stays until the settings pin is);
 * - a record that does not open (`record-unreadable`, after a master-key
 *   rotation) is deleted, and the caller starts over without it;
 * - a record the worker refuses even from version 1 has its cache left out
 *   (`withoutCache`): the chain is accepted from version 1 against the
 *   settings pin and the record's own pin, so nothing below the record's
 *   version and digest is ever taken, whatever settings the server serves;
 *   the record is overwritten only by that acceptance.
 */
export async function acceptServed(
    ctx: GroupContext,
    groupId: string,
    options: { creating?: string | null; owner?: string | null } = {},
): Promise<Accepted | Fork | { status: 'record-unreadable' }> {
    for (let attempt = 0; ; attempt++)
        try {
            return await acceptOnce(ctx, groupId, options);
        } catch (error) {
            // A run that lost a race with a later acceptance in this worker (a background sync
            // finishing after the foreground's), or met a roster committed meanwhile at its own
            // version: nothing of it was kept. Read the record and settings again and accept once
            // more, quietly; the next run either lands or, for a split view, answers the fork.
            if (!lostRace(error)) throw error;
            if (attempt >= 2)
                throw new FamilyRefusedError(
                    new Error(servedRaceMessage((error as Error).message === SPLIT_CHAIN)),
                );
        }
}

/*
 * By account and family: the versions of its list that name none of this account's keys, judged with
 * those the server has. The keys are asked for again only when that changes.
 */
const wrongAsServed = new Map<string, string>();

async function acceptOnce(
    ctx: GroupContext,
    groupId: string,
    options: { creating?: string | null; owner?: string | null },
): Promise<Accepted | Fork | { status: 'record-unreadable' }> {
    await ctx.settings.read();
    const began = ctx.session?.();
    const row = await ctx.store.chain(ctx.userId, groupId);
    let kept: (() => void) | undefined;
    const accept = async (after: number, withoutCache: boolean, retried: boolean) => {
        const { served } = await fetchServed(ctx, groupId, after);
        // Writes into the family wait from here until its guard is stored, or was not.
        kept ??= guardTurn(groupId);
        // The family guard is a mark like the record's pin: a `not-member` wipe never clears it.
        const guard = await heldGuard(ctx, groupId);
        const result = await ctx
            .rpc('groupAccept', {
                userId: ctx.userId,
                groupId,
                served,
                record: row?.envelope ?? null,
                checkedAt: ctx.now().toISOString(),
                creating: options.creating ? { stagedEnvelope: options.creating } : null,
                guard,
                ...(withoutCache ? { withoutCache } : {}),
                // A refusal the ladder retries keeps the family committed (and its folders readable).
                ...(retried ? { retried } : {}),
            })
            .catch((error: unknown) => {
                // Any other error says nothing of the family served, and changes nothing.
                throw saysRefused(error) ? new FamilyRefusedError(error) : error;
            });
        // Only a join answers these, and a sync never joins.
        if (
            result.status === 'changed' ||
            result.status === 'not-admitted' ||
            result.status === 'join-unreadable'
        )
            throw new Error('The family could not be checked. Try again.');
        return result;
    };
    // The order is the shared one (@hushos/crypto/record-acceptance, the core's accept_served):
    // continuing the record's cache, then from version 1 with it, then from version 1 without the
    // cache but with the record's pin as a mark, never below the record's version and digest, so
    // a server that gets the cache refused and serves older settings rolls nothing back. The
    // route's answer is the route's, and a lost race is the caller's to read again.
    const judge = () =>
        acceptFromRecord(
            row ? (row.rosterVersion ?? 0) : null,
            accept,
            // The route's own answers, and a session or account that changed meanwhile.
            (error) => error instanceof GroupApiError || accountError(error),
        );
    let result: Awaited<ReturnType<typeof accept>>;
    // The worker lets go of a call that landed as it names it: once, whichever look that was.
    const landed = new Set<string>();
    const look = async () => {
        const judged = await judge();
        if (judged.status === 'accepted') for (const id of judged.dropped) landed.add(id);
        return judged;
    };
    try {
        result = await look();
        // A list that names none of this account's keys as they are open here: they may be from
        // another device, and the record keeps what it says of them. Judged again with those the
        // server has now, before anything of it is stored; and once more where a newer list comes
        // with that, since the keys were asked for before it was.
        const wrongAt = () =>
            result.status === 'accepted' ? result.view.ownEntryWrongAt.join() : '';
        const mine = `${ctx.userId}:${groupId}`;
        for (let looks = 0; wrongAt() && wrongAt() !== wrongAsServed.get(mine); looks++) {
            if (looks === 3) throw new GroupApiError(NO_ANSWER, 0, null, null);
            const before = wrongAt();
            await ctx.openIdentity();
            result = await look();
            wrongAsServed.set(mine, before);
        }
        if (!wrongAt()) wrongAsServed.delete(mine);
        if (result.status === 'record-unreadable') {
            await ctx.store.deleteChain(ctx.userId, groupId);
            return result;
        }
        // The guard first (2.8): a crash after it leaves the guard at or above the record, never below,
        // and nothing is written under this acceptance until it is stored.
        if (result.status === 'accepted')
            await keepGuard(ctx, groupId, result.guard, result.history, began);
    } finally {
        kept?.();
    }
    if (result.status === 'accepted' && result.record) {
        // Records reach disk in commit order: putChain never writes over a record at a later
        // roster version (a background acceptance finishing after the foreground's), and the
        // record is written before the settings pin is (afterAccept).
        sameSession(ctx, began);
        await ctx.store.putChain({
            userId: ctx.userId,
            groupId,
            envelope: result.record,
            rosterVersion: result.view.rosterVersion,
            areas: Object.keys(result.view.areas),
        });
        // Served and accepted, so stored: those calls landed, and nothing is left to send.
        for (const id of landed) if (id !== options.owner) await ctx.store.deleteOutbox(id);
    }
    return result;
}

/*
 * Every family folder route 25 lists for the group, opened in the worker:
 * the self-grant where the worker found it current, else the area grant with
 * its granter's keys from route 6. Then each root is listed, which is what
 * lets the worker count the area writable (a null root never is). Nothing is
 * sent: a self-grant the worker made waits for the settings pin (afterAccept).
 */
export async function openAreas(
    ctx: GroupContext,
    groupId: string,
    view: GroupView,
): Promise<AreaState[]> {
    // Asked for together: the members' identities are needed only when the family has folders,
    // but waiting for the folders first costs a round trip on every sync.
    const members = fetchIdentities(ctx, groupId);
    members.catch(() => {});
    const { spaces } = await ctx.api.spaces();
    const space = spaces.find(
        (entry) => entry.space.kind === 'group' && entry.space.groupId === groupId,
    );
    if (!space) {
        // Out of the family since its member list was read: that answer is the end, not an empty family.
        await members.catch((error: unknown) => {
            if (isNotMember(error)) throw error;
        });
        return [];
    }
    const identities = await members;
    const me = view.members.find((member) => member.userId === ctx.userId.toLowerCase());
    const manager = me?.status === 'active' && me.roles.includes('members');
    const out: AreaState[] = [];
    for (const area of space.areas) {
        if (!('idSeed' in area)) continue;
        const state: AreaState = {
            workspaceId: area.workspaceId,
            opened: null,
            error: null,
            rootListed: false,
            name: null,
            view: {
                workspaceKeyVersion: area.workspaceKeyVersion,
                changeSeq: area.changeSeq,
                root: area.root,
                rotation: area.rotation,
            },
            write: 'read-only',
            manager,
        };
        out.push(state);
        try {
            const granter = area.grant ? identities.get(area.grant.granterUserId) : undefined;
            state.opened = await ctx.rpc('groupOpenArea', {
                groupId,
                workspaceId: area.workspaceId,
                idSeed: area.idSeed,
                servedVersion: area.workspaceKeyVersion,
                grant: area.grant,
                granterMlDsaPublicKey: granter?.identity?.mlDsaPublicKey ?? null,
                granterHistory: granter?.identity
                    ? { served: granter.identity, links: granter.links }
                    : null,
                selfGrant: area.selfGrant,
            });
            const root = area.root;
            if (root) {
                const listed = await ctx.rpc('driveOpenNodes', {
                    workspaceId: area.workspaceId,
                    nodes: [
                        {
                            id: root.id,
                            // A root is served without a parent: its parent is the area's key.
                            parentId: root.parentId ?? area.workspaceId,
                            parentKeyEpoch: root.parentKeyEpoch,
                            keyEpoch: root.keyEpoch,
                            keyEnvelope: root.keyEnvelope,
                            metadataVersion: root.metadataVersion,
                            metadataEnvelope: root.metadataEnvelope,
                            ...(root.metadataUnopened ? { metadataUnopened: true } : {}),
                            prevKeyEnvelope: root.prevKeyEnvelope,
                            prevKeyEpoch: root.prevKeyEpoch,
                            prevParentKeyEpoch: root.prevParentKeyEpoch,
                        },
                    ],
                });
                // Only a root that opened (its envelope under the area key at that version) counts.
                const opened = listed.nodes[0];
                state.name = opened && !opened.error ? (opened.metadata?.name ?? null) : null;
                state.rootListed =
                    opened !== undefined &&
                    !opened.error &&
                    root.parentKeyEpoch === view.areas[area.workspaceId];
            }
        } catch (error) {
            if (isNotMember(error)) throw error;
            state.error = error instanceof Error ? error.message : 'Please try again.';
        }
        state.write = areaWrite(state);
    }
    return out;
}

/* The self-grants the worker made, stored (route 23): a new member's change feed answers only with one. */
async function putSelfGrants(ctx: GroupContext, groupId: string, areas: readonly AreaState[]) {
    for (const { workspaceId, opened } of areas)
        if (opened?.selfGrantToStore)
            await ctx.api
                .putSelfGrant(groupId, workspaceId, opened.selfGrantToStore)
                // area-moved: the area rotated meanwhile; the next sync wraps the new key.
                .catch((error: unknown) => {
                    if (isNotMember(error)) throw error;
                });
}

/*
 * What an accepted and settled check says of this account, kept on the device: a member or not, no
 * longer suspended, and no leave on its way, since a leave holds the family's write lock from
 * before it is asked to its answer (leaveFamily): any check under that lock began after it. One that
 * may run without it (`unheld`) may have begun before a leave, a removal or a refusal, so it leaves
 * alone what lets nothing show. No check writes over a later one's answer. A folder counts
 * once its key opened here. One the member list says was deleted from the family has its copy here
 * go; one the list never had is no folder of this family's, whoever named it, and keeps what is
 * here. `pinned`: the folders the settings pin names, each opened on one of the account's devices,
 * for a device that kept no state yet. Once it is written, this tab's editors may keep drafts in the
 * folders, at the numbers read before the check asked (`drafts`, draftsBefore).
 */
async function keepState(
    ctx: GroupContext,
    groupId: string,
    view: GroupView,
    areas: readonly AreaState[],
    pinned: readonly string[],
    unheld = false,
    drafts: EndsRead = null,
) {
    const me = ctx.userId.toLowerCase();
    const active = view.members.some((at) => at.userId === me && at.status === 'active');
    // The folders whose drafts this check answers for: proven the family's, never one only listed.
    let proven: string[] = [];
    let doubt = false;
    await ctx.store.putState(ctx.userId, groupId, async (row) => {
        proven = [];
        // Read here, so each retry asks again: a check stores its record before its state, and a
        // family let go of meanwhile has none.
        const record = await ctx.store.chain(ctx.userId, groupId);
        if (record?.rosterVersion !== view.rosterVersion) return null;
        const state = await openState(ctx, groupId, row);
        // Sealed under an earlier account key, or closed while locked: its folders are checked again.
        const known = new Set(
            state ? Object.keys(state.folders) : [...pinned, ...(row?.folders ?? [])],
        );
        const folders: FamilyState['folders'] = {};
        for (const id of known)
            if (view.retiredAreas.includes(id)) folders[id] = 'retired';
            else if (state && id in view.areas) folders[id] = 'open';
        for (const { workspaceId, opened } of areas) if (opened) folders[workspaceId] = 'open';
        // Only the keys this check opened again: another is not one the family's keys stand at now.
        const keys = row?.keys?.filter(({ workspaceId, keyVersion }) =>
            areas.some(
                (area) => area.workspaceId === workspaceId && area.opened?.version === keyVersion,
            ),
        );
        if (active) proven = Object.keys(folders).filter((id) => folders[id] === 'open');
        // Closed by an end the next check finishes first, or by what this one, not held, can't know.
        doubt = row?.ended === 'found' || (unheld && !mayShow(state));
        if (doubt) return null;
        // Also where the drafts' database alone could note the last end (finishEnd).
        const over = !row?.stay || row.ended === 'done' || drafts?.stays.has(row.stay);
        const begins = active && over;
        const membership = active ? 'member' : 'removed';
        const next = { membership, trust: 'ok', leaving: false, folders } as const;
        const sealed = await sealState(ctx, groupId, next, keys);
        return begins ? { ...sealed, stay: crypto.randomUUID(), ended: undefined } : sealed;
    });
    // Not held, an earlier number is, or none: a draft then waits for the next check, and none is lost.
    await ctx.drafts.hold(groupId, proven, doubt ? null : drafts).catch(() => {});
    // Tried again at the next check while any of it is left.
    await forgetRetired(ctx, groupId).catch(() => {});
}
async function forgetRetired(ctx: GroupContext, groupId: string) {
    const { folders = {} } = (await familyState(ctx, groupId)) ?? {};
    const retired = Object.keys(folders).filter((id) => folders[id] === 'retired');
    if (!retired.length) return;
    await ctx.forgetCopies(retired);
    await changeState(ctx, groupId, (state) => ({
        folders: Object.fromEntries(
            Object.entries(state.folders).filter(([id]) => !retired.includes(id)),
        ),
    }));
}
/*
 * The end of a family for this account, which alone deletes the unsaved changes in its folders: the
 * server said it isn't a member (wipeGroup), or its member list forked (`forked`), whoever met it. No
 * answer, a failing server, a refused or unreadable member list and a folder that is only not listed
 * are no end: everything unsaved stays.
 *
 * Its folders are those that opened here under the family's keys, by the state and the marks. A member
 * list can name any folder, one of this account's own among them, and that one's drafts are no family's.
 */
async function openedFolders(ctx: GroupContext, groupId: string) {
    const state = await ctx.store.state(ctx.userId, groupId);
    const pin = await ctx.settings.read().then(
        ({ settings }) => settings.groups?.[groupId],
        () => undefined,
    );
    const guard = await heldGuard(ctx, groupId);
    return [
        ...new Set([
            ...(state?.folders ?? []),
            ...Object.keys(pin?.areas ?? {}),
            ...(guard && guard !== 'unreadable' ? Object.keys(guard.areas) : []),
        ]),
    ];
}
/*
 * Under the lock: the drafts of a stay noted as ended go. The drafts' database keeps the stay with
 * them, so stopping before `done` is written here, or an end met again, takes nothing kept since.
 * `seen`: the end was met just now, and goes ahead though it couldn't be noted. A stay from before they
 * had ids then goes by the family's, once: the next accepted check begins one with an id.
 */
async function finishEnd(ctx: GroupContext, groupId: string, seen = false) {
    const row = await ctx.store.state(ctx.userId, groupId);
    if (!row || row.ended === 'done' || !(row.ended || seen)) return;
    const stay = row.stay ?? `before-ids:${groupId}`;
    await ctx.drafts.end(await openedFolders(ctx, groupId), stay);
    await ctx.store.putState(ctx.userId, groupId, async (row) =>
        row?.ended === 'found' ? { ...row, ended: 'done' } : null,
    );
}
/*
 * Before a check asks the server anything: an end found earlier and stopped part way is finished,
 * whatever the answer will be; then how often each folder's family has ended here (`numbers`), which
 * the check holds if it accepts the family. Read later, it could count an end another tab met
 * meanwhile. Null while either is in doubt: nothing new is kept then, and nothing goes. `stay`: the
 * stay the check began in, for an end met without the lock; undefined where it couldn't be read.
 */
export type DraftsBefore = { numbers: EndsRead; stay?: string };
export async function draftsBefore(
    ctx: GroupContext,
    groupId: string,
    unheld = false,
): Promise<DraftsBefore> {
    let stay: string | undefined;
    try {
        const row = await ctx.store.state(ctx.userId, groupId);
        stay = stayOf(row);
        // Another check may be finishing it.
        if (unheld && row?.ended === 'found') return { numbers: null, stay };
        if (!unheld) await finishEnd(ctx, groupId);
        return { numbers: await ctx.drafts.read(), stay };
    } catch {
        return { numbers: null, stay };
    }
}
/*
 * An end is found: noted with what else is true of the family now (`part`), and its drafts go. What
 * the server said is the answer, whatever became of either: what is left, the next check finishes.
 */
export async function endFound(ctx: GroupContext, groupId: string, part: Partial<FamilyState>) {
    ctx.drafts.letGo(groupId);
    await noteEnd(ctx, groupId, part).catch(() => {});
    await finishEnd(ctx, groupId, true).catch(() => {});
}
/* A forked member list: nothing of the family shows until one is accepted. */
const FORKED = { trust: 'suspended' } as const;
export const forked = (ctx: GroupContext, groupId: string) => endFound(ctx, groupId, FORKED);
/*
 * The same, met by a check that holds no lock (`unheld`). It is noted at once, and only for the stay
 * the check began in: another tab may be through that one's end, and in the family again with new
 * drafts. Under the lock it is told again, in case it couldn't be noted, and `finish` runs there. That
 * is never waited for: the caller may be what the lock's holder waits for.
 */
async function endFoundUnheld(
    ctx: GroupContext,
    groupId: string,
    part: Partial<FamilyState>,
    { stay }: DraftsBefore,
    finish: () => Promise<unknown>,
) {
    // Whose stay it was can't be known: nothing of the family shows, and nothing goes by this answer.
    const noted =
        stay === undefined ? closeState(ctx, groupId, part) : noteEnd(ctx, groupId, part, stay);
    await noted.catch(() => {});
    void ctx
        .lock(groupId, async () => {
            const now = stayOf(await ctx.store.state(ctx.userId, groupId));
            if (now === stay) await endFound(ctx, groupId, part);
            await finish();
        })
        .catch(() => {});
}
const forkedUnheld = (ctx: GroupContext, groupId: string, before: DraftsBefore) =>
    endFoundUnheld(ctx, groupId, FORKED, before, () => draftsBefore(ctx, groupId));
/* Another history than this device checked: nothing of the family shows until one is accepted, after a restart too. */
const suspend = (ctx: GroupContext, groupId: string) =>
    // Said as the refusal it is, whatever became of the note.
    closeState(ctx, groupId, { trust: 'suspended' }).catch(() => {});

/*
 * What follows a committed acceptance: open the areas, then bring the
 * settings pin up to it with the areas just opened. Shared by sync and the
 * join flow's last step. A fork a re-acceptance meets (the settings carried
 * another device's conflicting pin) is the answer, and nothing is saved.
 *
 * The areas and their proofs are the acceptance's own: accepting again opens
 * them again, and only those of the acceptance that settled are kept, sent
 * and handed to the folders' clients.
 */
export async function afterAccept(
    ctx: GroupContext,
    groupId: string,
    accepted: Accepted,
    notices: GroupNotice[] = [],
    /* `drafts`: from before the check asked (draftsBefore); without it no new ones are kept. */
    options: { created?: boolean; unheld?: boolean; drafts?: DraftsBefore } = {},
): Promise<Extract<SyncResult, { status: 'accepted' }> | Fork> {
    const began = ctx.session?.();
    let { view } = accepted;
    let areas = accepted.record ? await openAreas(ctx, groupId, view) : [];
    const proofs = () => areas.flatMap((area) => (area.opened ? [area.opened.pinArea] : []));
    const settled = await settlePin(
        ctx,
        groupId,
        { ...accepted, created: options.created },
        {
            opened: proofs,
            reaccept: async () => {
                const again = await acceptServed(ctx, groupId);
                if (again.status === 'record-unreadable')
                    throw new Error('This device’s saved check of the family could not be opened.');
                if (again.status === 'accepted') {
                    view = again.view;
                    if (again.record) areas = await openAreas(ctx, groupId, view);
                }
                return again;
            },
        },
    );
    if (settled.status === 'fork') {
        if (options.unheld) await forkedUnheld(ctx, groupId, options.drafts ?? { numbers: null });
        else await forked(ctx, groupId);
        return settled;
    }
    if (accepted.record) {
        sameSession(ctx, began);
        const pinned = Object.keys(settled.pin?.areas ?? {});
        const { unheld, drafts } = options;
        await keepState(ctx, groupId, view, areas, pinned, unheld, drafts?.numbers);
        ctx.rotations?.opened?.(groupId, areas);
        await putSelfGrants(ctx, groupId, areas);
    }
    return { status: 'accepted', view, areas, pinSaved: true, notices };
}

/*
 * The worker lets go of a family (docs/optional-verification.md 2.8), store
 * before delete: it drops nothing while the guard this device holds does not
 * cover the highest chain the session accepted, and hands that guard back
 * instead; it is stored here (merged, never lower, under the account's lock)
 * and the worker asked again with what is stored then. The caller deletes
 * nothing of the family unless this says the worker forgot it. A guard that
 * cannot be stored throws (the wipe waits, and the family says it couldn't
 * save on this device); one that could not be read over a floor throws too,
 * and the floor's guard waits for the entry to read again. A held guard that
 * disagrees with the worker's floor (GUARD_CONFLICT) or is past it
 * (GUARD_AHEAD) is the worker's refusal, thrown: nothing of the family goes.
 */
export async function forgetInWorker(ctx: GroupContext, groupId: string): Promise<boolean> {
    const checkedAt = new Date().toISOString();
    for (let attempt = 0; attempt < 4; attempt++) {
        const answer = await ctx.rpc('groupForget', {
            groupId,
            guard: await heldGuard(ctx, groupId),
            checkedAt,
        });
        if (answer.guard === null) return true;
        if (answer.unreadable) throw new GuardUnreadableError();
        await keepGuard(ctx, groupId, answer.guard, answer.history, undefined, { release: false });
    }
    // An acceptance committed in between, every time: the wipe waits for the next answer.
    return false;
}

/*
 * Only after a 404 `not-member` (groups-server 0.9): never on a bare 404, a
 * 501, or anything a Drive route answers. What this device kept of the family
 * goes: the worker's chain, seeds and keys, the record, outbox and pending
 * join, and the family folders' mirrors. **The settings pin stays**: it is
 * sealed, only this person reads it, and if the family comes back (a server
 * that said not-member to erase a fork warning, then lists them again) it is
 * still a mark, so the history it fixes is checked and joining stays refused.
 * So do this device's family guard and its marks of the folders' lists of shares.
 *
 * The unsaved changes in its folders go first (finishEnd), so a removal that can't finish takes them
 * too, and before the folders' clients close, since an editor writes as it closes. Then the clients
 * close, before their uploads and mirrors go, and the record goes last: what can't be deleted now
 * leaves it, so the next pass finds the family held here still and asks again. False when the worker
 * kept the family (forgetInWorker): nothing but the drafts went, and it is not wiped.
 */
export async function wipeGroup(
    ctx: GroupContext,
    groupId: string,
    areas: readonly string[] = [],
): Promise<boolean> {
    ctx.drafts.letGo(groupId);
    // First, so one interrupted anywhere below leaves nothing that would still show.
    await noteEnd(ctx, groupId, { membership: 'removed' }).catch(async (error: unknown) => {
        await finishEnd(ctx, groupId, true).catch(() => {});
        throw error;
    });
    const folders = [
        ...new Set([
            ...((await ctx.store.chain(ctx.userId, groupId))?.areas ?? []),
            ...areas,
            ...(await openedFolders(ctx, groupId)),
        ]),
    ];
    // Left, they stop nothing else here; only the record then stays.
    const left = await finishEnd(ctx, groupId).then(
        () => null,
        (error: unknown) => ({ error }),
    );
    if (!(await forgetInWorker(ctx, groupId))) return false;
    ctx.rotations?.wiped?.(groupId);
    for (const { id } of await ctx.store.outbox(ctx.userId, groupId))
        await ctx.store.deleteOutbox(id);
    await ctx.forgetFolders(folders);
    if (left) throw left.error;
    await ctx.store.forgetGroup(ctx.userId, groupId);
    return true;
}
/* A wipe the worker didn't let through yet: the family is still held here, and asked about again. */
export const NOT_WIPED = 'Some family data is still on this device. HushOS will try again.';
async function wiped(ctx: GroupContext, groupId: string): Promise<{ status: 'wiped' }> {
    if (!(await wipeGroup(ctx, groupId))) throw new Error(NOT_WIPED);
    return { status: 'wiped' };
}

/*
 * Leaves the family (route 20), and wipes it from this device once the server says it is left:
 * `wiped` says whether all of it went. Under the family's write lock from before the leave is
 * asked, with the leave noted on the device first: until an answer settles it nothing of the family
 * shows from the device alone. A definite refusal takes the note back; no answer leaves it to the
 * next check, which begins after this one gave up.
 */
export function leaveFamily(
    ctx: GroupContext,
    groupId: string,
    confirm: Parameters<GroupContext['api']['leave']>[1],
): Promise<{ wiped: boolean }> {
    return ctx.lock(groupId, async () => {
        // A device that can't write it down now may still leave.
        await closeState(ctx, groupId, { leaving: true }).catch(() => {});
        try {
            await ctx.api.leave(groupId, confirm);
        } catch (error) {
            if (isRefusal(error) && !isNotMember(error))
                await changeState(ctx, groupId, () => ({ leaving: false })).catch(() => {});
            // Taken out of it already: the next check wipes the rest.
            else if (isNotMember(error)) await endFound(ctx, groupId, { leaving: true });
            throw error;
        }
        return { wiped: await wipeGroup(ctx, groupId).catch(() => false) };
    });
}

/*
 * One sync, for a caller that already holds the group's write lock. Before
 * anything is accepted, this group's outbox calls go once more as they were
 * signed (`flush`), so a call that landed is known to have before its staged
 * roster turns up among the served ones; the outbox itself passes `flush:
 * false`. `creating` is the creator's staged envelope, passed by the outbox
 * only while nothing marks the family on this device. `own`: a removal's own
 * turn (outbox.ts, SendMode). `unheld`: a caller that can't tell whether the
 * lock is held, so a leave may be on its way (keepState).
 */
export async function syncLocked(
    ctx: GroupContext,
    groupId: string,
    options: {
        creating?: string | null;
        owner?: string | null;
        state?: string;
        flush?: boolean;
        own?: string;
        unheld?: boolean;
    } = {},
): Promise<SyncResult> {
    const notices: GroupNotice[] = [];
    let removed: KeptRemoval[] = [];
    let full = false;
    const drafts = await draftsBefore(ctx, groupId, options.unheld);
    try {
        // Accepted but not admitted: the join flow's (join.ts), never a sync's. Only where this
        // device has no record of the family: with one the join finished here, so it is synced as
        // a member's is, and an old or false list hides no removal. Anything else still held of
        // it is asked about too.
        if (options.state === 'accepted' && (await ctx.store.chain(ctx.userId, groupId)) === null) {
            if ((await heldFamilies(ctx)).has(groupId)) await ctx.api.rosters(groupId, 0);
            return { status: 'waiting' };
        }
        if (options.flush !== false) {
            const flushed = await flushOutbox(ctx, groupId, options.own);
            if (flushed.wiped) return { status: 'wiped' };
            removed = flushed.removed;
            full = flushed.full;
            notices.push(...flushed.notices);
        }
        for (let attempt = 0; attempt < 2; attempt++) {
            const row = await ctx.store.chain(ctx.userId, groupId);
            const { settings } = await ctx.settings.read();
            const pinned = settings.groups?.[groupId] ?? null;
            // A creation interrupted after its guard was stored and before its record (2.8): the
            // guard marks the family now, so it is accepted against that, as after a join's crash
            // at the same point, and the seed vouches for nothing more. (An unreadable guard
            // counts as a mark too: the worker answers it, never the seed.)
            const guarded = options.creating ? (await heldGuard(ctx, groupId)) !== null : false;
            const creating = row || pinned || guarded ? null : (options.creating ?? null);
            if (!row && !pinned && !creating && !guarded) return { status: 'unchecked', notices };
            const accepted = await acceptServed(ctx, groupId, { creating, owner: options.owner });
            if (accepted.status === 'record-unreadable') {
                // Deleted: once more without it, against the settings pin (or unchecked).
                notices.push({ kind: 'record-reset', groupId });
                continue;
            }
            if (accepted.status === 'fork') {
                if (options.unheld) await forkedUnheld(ctx, groupId, drafts);
                else await forked(ctx, groupId);
                return accepted;
            }
            // The creator's own entry (`owner`) finishing: its seed vouched for the family.
            const synced = await afterAccept(ctx, groupId, accepted, notices, {
                created: Boolean(options.owner),
                unheld: options.unheld,
                drafts,
            });
            // Invited again after a removal this device had not heard of: the list says accepted, and
            // the member list, signed and checked here, that this account left. What was kept of its
            // time in the family goes; the pin just settled and the guard stay, and it waits to be let
            // in as anyone does.
            if (
                options.state === 'accepted' &&
                synced.status === 'accepted' &&
                !synced.view.members.some(
                    (member) =>
                        member.userId === ctx.userId.toLowerCase() && member.status === 'active',
                )
            ) {
                await wiped(ctx, groupId);
                return { status: 'waiting' };
            }
            if (synced.status === 'accepted') await sayRemoved(ctx, removed, synced.view);
            if (synced.status === 'accepted' && full) await fillTheRest(ctx, groupId);
            return synced;
        }
        throw new Error('This device’s saved check of the family could not be opened.');
    } catch (error) {
        if (isNotMember(error)) {
            if (!options.unheld) return wiped(ctx, groupId);
            // Its drafts go by this answer; the rest is wiped under the lock, asked about once more there.
            const part = { membership: 'removed' } as const;
            await endFoundUnheld(ctx, groupId, part, drafts, () => askUnlisted(ctx, groupId));
        }
        if (isFamilyRefused(error)) await suspend(ctx, groupId);
        throw error;
    }
}

/* Syncs one family, holding its write lock so no tab's roster call runs meanwhile. */
export function syncGroup(
    ctx: GroupContext,
    groupId: string,
    options: { state?: string; own?: string } = {},
) {
    return ctx.lock(groupId, () => syncLocked(ctx, groupId, options));
}

/*
 * Every family this device holds something of: a record or a pending join, a folder's client open
 * in this tab or the counts of its drafts' ends (another tab's wipe took the record from under
 * either), or a mirror no record names, which the settings pin ties to its family. A pin alone is
 * nothing held: it stays for good, so every family ever left would be asked about at every page
 * load. What can't be read now is left to the next pass.
 */
async function heldFamilies(ctx: GroupContext): Promise<Set<string>> {
    const [kept, pins] = await Promise.all([
        ctx.store.groups(ctx.userId).catch(() => []),
        ctx.settings.read().then(
            ({ settings }) => settings.groups ?? {},
            () => ({}),
        ),
    ]);
    const named = Object.values(pins).flatMap((pin) => Object.keys(pin?.areas ?? {}));
    const onDisk = new Set((await ctx.mirrored?.(named).catch(() => [])) ?? []);
    return new Set([
        ...kept,
        ...(ctx.rotations?.held?.() ?? []),
        ...ctx.drafts.holds(),
        ...Object.entries(pins).flatMap(([groupId, pin]) =>
            Object.keys(pin?.areas ?? {}).some((id) => onDisk.has(id)) ? [groupId] : [],
        ),
    ]);
}

/*
 * One family route 2 leaves out, asked about on its own (route 5), as the phones do
 * (FamilySync.swift checkUnlisted). Only not-member wipes it. One still served changes nothing
 * (null): the list was read between two states, or the server left it out. No answer, and any other
 * refusal, is a check that failed.
 */
async function askUnlisted(
    ctx: GroupContext,
    groupId: string,
): Promise<{ status: 'wiped' } | null> {
    await draftsBefore(ctx, groupId);
    const row = await ctx.store.chain(ctx.userId, groupId);
    try {
        await ctx.api.rosters(groupId, row?.rosterVersion ?? 0);
        return null;
    } catch (error) {
        if (!isNotMember(error)) throw error;
    }
    return wiped(ctx, groupId);
}

/* Route 2. Without an answer, an end found earlier is finished all the same (draftsBefore). */
export async function listFamilies(ctx: GroupContext) {
    try {
        return (await ctx.api.listGroups()).groups;
    } catch (error) {
        for (const groupId of await ctx.store.groups(ctx.userId).catch(() => []))
            await ctx.lock(groupId, () => draftsBefore(ctx, groupId)).catch(() => {});
        throw error;
    }
}

/*
 * Route 2, then every family synced, then every family held here that it leaves out asked about;
 * one family's failure is its own.
 */
export async function syncAll(
    ctx: GroupContext,
    listed?: Awaited<ReturnType<GroupContext['api']['listGroups']>>['groups'],
) {
    const groups = listed ?? (await listFamilies(ctx));
    const out = new Map<string, SyncResult | FailedSync>();
    for (const group of groups)
        out.set(group.id, await syncGroup(ctx, group.id, { state: group.state }).catch(failedSync));
    for (const groupId of await heldFamilies(ctx)) {
        if (out.has(groupId)) continue;
        const gone = await ctx.lock(groupId, () => askUnlisted(ctx, groupId)).catch(failedSync);
        if (gone) out.set(groupId, gone);
    }
    return out;
}

/* The group key's seal to this holder (route 8), opened so the worker can sign the next roster. */
export async function openGroupKey(
    ctx: GroupContext,
    groupId: string,
    /* Read already by the caller, together with whatever else it needed: never asked for twice. */
    read?: {
        seal: Awaited<ReturnType<GroupContext['api']['keySeal']>>;
        identities: Map<string, MemberIdentity>;
    },
) {
    const seal = read?.seal ?? (await ctx.api.keySeal(groupId));
    const identities = read?.identities ?? (await fetchIdentities(ctx, groupId));
    const sealer = identities.get(seal.sealerUserId);
    if (!sealer?.identity) throw new Error('HushOS couldn’t load everyone’s keys. Try again.');
    return ctx.rpc('groupOpenSeal', {
        groupId,
        seal,
        sealerMlDsaPublicKey: sealer.identity.mlDsaPublicKey,
        sealerHistory: { served: sealer.identity, links: sealer.links },
    });
}

export type { OpenedArea };
