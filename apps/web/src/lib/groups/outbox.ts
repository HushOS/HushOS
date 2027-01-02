import { ADD_LINKS_DOCUMENT } from '@hushos/crypto/add-links-document';
import {
    admittedKeys,
    outboxStep,
    readOutboxEntry,
    type CreateGroupBody,
    type CryptoRequests,
    type CryptoResults,
    type GroupStageOp,
    type GroupRole,
    type GroupView,
    type GroupWriter,
    type RosterCallBody,
} from '@hushos/crypto';
import { parseRoster } from '@hushos/crypto/groups';
import { entryCommitment, keyCommitment, pinKeysOfServed, type PinKeys } from '@hushos/crypto/pins';
import { MAX_GRANTS_PER_CALL } from '@hushos/groups/protocol';
import {
    GroupApiError,
    isNotMember,
    isRefusal,
    NO_ANSWER,
    type AddLinkAnswers,
    type ChainHead,
} from './api';
import { sameSession, type GroupContext, type GroupNotice } from './context';
import {
    beingRemoved,
    dropRemovalOf,
    keepRemoval,
    keptRemovals,
    waits,
    loadRemovals,
    RemovalFirst,
    sayRemoved,
    stoppedWords,
    type KeptRemoval,
} from './kept-removals';
import type { OutboxRow } from './store';
import {
    fetchIdentities,
    openGroupKey,
    syncGroup,
    syncLocked,
    NOT_WIPED,
    wiped,
    wipeGroup,
    type SyncResult,
} from './sync';

/*
 * The outbox (F7; docs/groups-design.md 2.4 "Staged chains", the 1c plan
 * section 4, docs/groups-server.md 6). A roster call is signed once, in the
 * worker, on top of a staged chain; its exact body and the staged secrets are
 * sealed into the outbox **before** the first send, and every retry sends
 * those same bytes. Only a definite answer moves the entry on:
 *
 * - landed (201/200, or a resend answered as a replay): the staged chain is
 *   dropped and the family re-synced, so the cache and pins come only from
 *   what the server serves;
 * - a refusal (a 4xx with a code) drops the entry and its staged chain,
 *   except where the table says to fix something and resend the same roster
 *   bytes (`grants-due`, `rotating`, `epoch-stale`, `root-moved`,
 *   `document-stale`);
 * - anything else (no answer, a 5xx, a 4xx without a code, a 401) leaves the
 *   outcome unknown: the entry stays and the same bytes go again, later if
 *   need be; the server answers a resend of what it stored as a replay.
 *
 * `members-changed` and `left-due` are never resent: the membership moved,
 * and the change is rebuilt on top of the new one or not at all. `not-member`
 * is the only answer that wipes the family from this device.
 *
 * An admission is signed and sent when a manager presses "Let them in"
 * (letIn), over this account's contact pin of the newcomer, first-seen or
 * verified (docs/optional-verification.md 3.2). An entry `awaiting-check`
 * is an earlier version's admission held back until its join code was typed:
 * nothing sends one, ever; the family page drops it (nothing of it reached the
 * server) and says so, and the admin lets the person in again. One tab at a time writes a
 * family's member list (the Web Lock in context.ts).
 */

export type ChainRoute =
    | { kind: 'create' }
    | { kind: 'rosters' }
    | { kind: 'admit'; userId: string }
    | { kind: 'member'; userId: string }
    /*
     * Sent with the call (route 19): `endsLapsed`, the lapsed plans it ends, confirmed by id; `addLinks`,
     * what becomes of the links for adding files they made.
     */
    | { kind: 'remove'; userId: string; endsLapsed?: string[]; addLinks?: AddLinkAnswers }
    | { kind: 'areas' }
    | { kind: 'rotation'; workspaceId: string }
    /* Deleting a family folder (groups design 2.10). */
    | { kind: 'delete'; workspaceId: string }
    /* The family's stand-in takes it over (3.7): the one call of somebody who doesn't manage it, until it lands. */
    | { kind: 'takeover' };

/* Route 33's call, as the worker signed it. */
export type TakeoverBody = CryptoResults['groupTakeover'] & { expectedRevision: number };

export type OutboxEntry = {
    v: 1;
    /* The worker's outbox id: the staged secrets are bound to it. */
    id: string;
    groupId: string;
    route: ChainRoute;
    body: CreateGroupBody | RosterCallBody | TakeoverBody;
    stagedEnvelope: string;
    /*
     * `committed`: a creation the server stored whose first acceptance has
     * not yet written this device's record and the settings pin. The seed in
     * `stagedEnvelope` is what lets that acceptance vouch for the first keys,
     * so the entry stays until both are written (design 2.4, "Creation").
     * `awaiting-check`: an earlier version's unsent admission, never sent and
     * dropped by the family page (dropHeldBack).
     */
    state: 'awaiting-check' | 'ready' | 'committed';
    attempts: number;
    /*
     * An admission's join code over the staged roster. Never shown: the admin's
     * screen works the code out from the committed chain once the call landed.
     */
    joinCode: { rosterVersion: number; code: string[] } | null;
    /* What the person should hear once the call lands (documents that went on empty). */
    notices?: GroupNotice[];
    /*
     * An admission's newcomer keys as the admin held them: `keys`, the key
     * commitment (keyCommitment in @hushos/crypto/pins) of the contact pin the
     * entry was built from. A kept admission is resent only while the admin's
     * pin still holds those keys. Entries from before it was kept carry
     * `fingerprint` instead (the pin's fingerprint then), read by
     * admittedKeys; absent on entries older still.
     */
    admits?: { userId: string; keys: string } | { userId: string; fingerprint: string };
    /* A take-over's family, as its words call it: they may be said at an opening before the list of families is read. */
    family?: string;
    /* The head the call was built on and its own roster, by digest (the core's outbox entry has them too). */
    previousRosterDigest?: string;
    rosterDigest?: string;
};

export type SendOutcome =
    /* Stored (or a replay of what was): the family was re-synced from what the server serves. */
    | {
          status: 'landed';
          head: ChainHead | null;
          sync: SyncResult | null;
          notices: GroupNotice[];
      }
    /* Another roster won at that version: dropped and re-synced; rebuild only if the intent still holds. */
    | { status: 'stale'; data: unknown }
    /* `members-changed` or `left-due`: dropped, never resent; re-read and rebuild. */
    | { status: 'membership-moved'; code: 'members-changed' | 'left-due'; data: unknown }
    /* Final for these bytes: dropped. `message` is the server's sentence for the person. */
    | { status: 'refused'; code: string; message: string; data: unknown }
    /* Unknown outcome, or a fix this device cannot make now: kept, the same bytes go again later. */
    | { status: 'pending'; reason: string }
    /* An earlier version's held-back admission: never sent. */
    | { status: 'awaiting-check' }
    /*
     * An admission sealed to other keys than the admin's contact pin of the
     * person names now (or kept before its keys were recorded): held, never
     * sent from any path; "Let them in" offers to drop it.
     */
    | { status: 'other-keys' }
    /* `not-member`: the family is gone from this device. */
    | { status: 'wiped' };

/* Resends of an unknown outcome within one send, before the entry waits for the next open. */
export const RESEND_DELAYS_MS = [1_000, 4_000, 15_000];
/* Fixes (grants, rebuilt rotations) within one send before it waits: a target rewriting tags can loop it. */
const MAX_FIXES = 4;

/* ------------------------------------------------------------------------ */
/* The sealed entry                                                          */
/* ------------------------------------------------------------------------ */

async function persist(ctx: GroupContext, entry: OutboxEntry) {
    const began = ctx.session?.();
    const { envelope } = await ctx.rpc('groupStoreSeal', {
        userId: ctx.userId,
        groupId: entry.groupId,
        store: 'outbox',
        value: entry,
    });
    sameSession(ctx, began);
    await ctx.store.putOutbox({
        id: entry.id,
        userId: ctx.userId,
        groupId: entry.groupId,
        envelope,
    });
}

/* An entry as the shared reader takes it (@hushos/crypto's readOutboxEntry, the core's outbox_open), kept under its own id. */
function isEntry(value: unknown, id: string, groupId: string): value is OutboxEntry {
    return readOutboxEntry(value, groupId, null) !== null && (value as OutboxEntry).id === id;
}

/*
 * One row's entry. One the worker cannot open (sealed under an earlier account
 * root, after a master-key rotation) can never be resent: it is deleted, and
 * null here, so the caller tells the person. A worker that fails for another
 * reason (locked) leaves the row.
 */
async function openRow(ctx: GroupContext, row: OutboxRow): Promise<OutboxEntry | null> {
    const opened = await ctx.rpc('groupStoreOpen', {
        userId: ctx.userId,
        groupId: row.groupId,
        store: 'outbox',
        envelope: row.envelope,
    });
    if ('value' in opened && isEntry(opened.value, row.id, row.groupId)) return opened.value;
    await dropRemovalOf(ctx, row.groupId, row.id);
    await ctx.store.deleteOutbox(row.id);
    return null;
}

/* Every entry of this account (of one group), opened; those that didn't open are counted lost. */
export async function loadOutbox(ctx: GroupContext, groupId?: string) {
    const entries: OutboxEntry[] = [];
    const lost = new Map<string, number>();
    for (const row of await ctx.store.outbox(ctx.userId, groupId)) {
        const entry = await openRow(ctx, row);
        if (entry) entries.push(entry);
        else lost.set(row.groupId, (lost.get(row.groupId) ?? 0) + 1);
    }
    const notices: GroupNotice[] = [...lost].map(([lostGroup, count]) => ({
        kind: 'changes-lost',
        groupId: lostGroup,
        count,
    }));
    return { entries, notices };
}

/*
 * An entry read before the family's lock was taken, as the outbox holds it now, for a caller holding
 * that lock: whoever held it meanwhile may have dropped the change (refused, or let go of knowingly)
 * or rebuilt it. Null when it's gone or its call is another: the copy read before is never saved or
 * sent again. `notices` says when it no longer opens.
 */
async function stillKept(
    ctx: GroupContext,
    { id, groupId, body }: OutboxEntry,
): Promise<{ entry: OutboxEntry | null; notices: GroupNotice[] }> {
    const row = await ctx.store.outboxRow(ctx.userId, groupId, id);
    if (!row) return { entry: null, notices: [] };
    const entry = await openRow(ctx, row);
    if (!entry) return { entry, notices: [{ kind: 'changes-lost', groupId, count: 1 }] };
    return { entry: canonical(entry.body) === canonical(body) ? entry : null, notices: [] };
}

/* Canonical JSON (keys sorted at every level), so two bodies compare by content, not key order. */
function canonical(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object')
        return `{${Object.keys(value)
            .sort()
            .map(
                (key) =>
                    `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`,
            )
            .join(',')}}`;
    return JSON.stringify(value) ?? 'undefined';
}

/* Drops an entry for good: its staged chain and secrets in the worker, then the record. */
async function discard(ctx: GroupContext, entry: OutboxEntry) {
    await ctx.rpc('groupDrop', { outboxId: entry.id });
    await ctx.store.deleteOutbox(entry.id);
}

/*
 * The removal this call belongs to, once the call ended for good: let go of before the entry is, so
 * nothing removes anyone again behind what the person is told. Its removal call ends it however that
 * came out, but for an answer it only waits on (`waits`); a step before it (the demotion, a
 * departure marked left) only when refused. Said here when it stopped. When they're out (by that call,
 * or by a list marking them left, where they left by themselves) it is kept as `landed` and handed
 * back, for whoever reads the member list next to say (sayRemoved). In the removal's own turn (`own`)
 * nothing is touched: it goes on, and says how it ended itself.
 */
async function endRemoval(
    ctx: GroupContext,
    entry: OutboxEntry,
    end: { landed: true } | { landed?: false; code: string; data: unknown; said?: string },
    { own }: SendMode,
): Promise<KeptRemoval | undefined> {
    const { route } = entry;
    if (route.kind !== 'remove' && route.kind !== 'member' && route.kind !== 'rosters') return;
    const removal = (await loadRemovals(ctx, entry.groupId)).removals.find(
        (kept) =>
            !kept.out &&
            (kept.outboxId === entry.id ||
                (route.kind === 'remove' && kept.userId === route.userId)),
    );
    if (!removal || removal.userId === own) return;
    if (end.landed && route.kind !== 'remove' && !marksLeft(entry, removal.userId)) return;
    if (!end.landed && waits(end.code)) return;
    if (end.landed) {
        // Told with the call: nothing is left to do for their links.
        const told =
            route.kind === 'remove' &&
            JSON.stringify(route.addLinks) === JSON.stringify(removal.addLinks);
        const { addLinks, ...rest } = removal;
        const landed = told || !addLinks ? rest : { ...rest, addLinks };
        await keepRemoval(ctx, entry.groupId, { ...landed, landed: true });
        return landed;
    }
    await ctx.store.deleteRemoval(removal.id);
    ctx.removalEnded?.(stoppedWords(removal, end.code, end.data, end.said), false);
}

/* Whether a kept call's own signed member list has them as no active member; false when it can't be read. */
function marksLeft(entry: OutboxEntry, userId: string) {
    try {
        const { members } = parseRoster(
            fromBase64url((entry.body as RosterCallBody).roster.statement),
        );
        return members.find((at) => at.userId === userId)?.status === 'left';
    } catch {
        return false;
    }
}

/* ------------------------------------------------------------------------ */
/* Sending                                                                   */
/* ------------------------------------------------------------------------ */

function send(ctx: GroupContext, entry: OutboxEntry): Promise<ChainHead | null> {
    const { groupId, route } = entry;
    const call = entry.body as RosterCallBody;
    switch (route.kind) {
        case 'create':
            return ctx.api.createGroup(entry.body as CreateGroupBody).then(() => null);
        case 'rosters':
            return ctx.api.postRoster(groupId, call);
        case 'admit':
            return ctx.api.admit(groupId, route.userId, call);
        case 'member':
            return ctx.api.patchMember(groupId, route.userId, call);
        case 'remove':
            return ctx.api.removeMember(groupId, route.userId, {
                ...call,
                ...(route.endsLapsed ? { endsLapsed: route.endsLapsed } : {}),
                ...(route.addLinks ? { addLinks: route.addLinks } : {}),
            });
        case 'areas':
            return ctx.api.createArea(groupId, call);
        case 'rotation':
            return ctx.api.rotateArea(groupId, route.workspaceId, call);
        case 'delete':
            return ctx.api.deleteArea(groupId, route.workspaceId, call);
        case 'takeover':
            return ctx.api.finishTakeover(groupId, entry.body as TakeoverBody);
    }
}

/*
 * Grants owed on route 22, from the committed chain: a 409 grants-due's
 * `missing` (then the same bytes go again), or route 3's `due.grants`.
 */
export async function fillGrants(
    ctx: GroupContext,
    groupId: string,
    data: unknown,
    read?: Awaited<ReturnType<typeof fetchIdentities>>,
) {
    const missing = (data as { missing?: { workspaceId: string; userId: string }[] } | null)
        ?.missing;
    if (!Array.isArray(missing) || missing.length === 0)
        throw new Error('The server asked for grants without naming them.');
    const identities = read ?? (await fetchIdentities(ctx, groupId));
    const owed = missing.map((at) => {
        const kemPublicKey = identities.get(at.userId)?.identity?.kemPublicKey;
        if (!kemPublicKey) throw new Error('HushOS couldn’t load everyone’s keys. Try again.');
        return { ...at, kemPublicKey };
    });
    const { grants } = await withCommitted(ctx, groupId, () =>
        ctx.rpc('groupGrants', { groupId, missing: owed }),
    );
    const byArea = new Map<string, typeof grants>();
    for (const grant of grants)
        byArea.set(grant.workspaceId, [...(byArea.get(grant.workspaceId) ?? []), grant]);
    for (const [workspaceId, list] of byArea)
        for (let at = 0; at < list.length; at += MAX_GRANTS_PER_CALL)
            await ctx.api.postGrants(
                groupId,
                workspaceId,
                list.slice(at, at + MAX_GRANTS_PER_CALL),
            );
}

/*
 * The folder keys route 3 says are owed, under the family's lock: all together, or, where this device can't seal
 * one of them, person by person: a member who doesn't manage isn't told whose new keys the list doesn't name yet.
 * Fails where one failed.
 */
export async function fillEach(
    ctx: GroupContext,
    groupId: string,
    missing: { workspaceId: string; userId: string }[],
) {
    const identities = await fetchIdentities(ctx, groupId);
    const fill = (some: typeof missing) => fillGrants(ctx, groupId, { missing: some }, identities);
    const people = new Set(missing.map((grant) => grant.userId));
    let failed: unknown;
    try {
        return await fill(missing);
    } catch (error) {
        if (error instanceof GroupApiError || people.size < 2) throw error;
    }
    for (const userId of people)
        try {
            await fill(missing.filter((grant) => grant.userId === userId));
        } catch (error) {
            if (error instanceof GroupApiError) throw error;
            failed = error;
        }
    if (failed) throw failed;
}

/* Whether a call that landed may have left folder keys that didn't fit into it (the worker cuts them at a call's most). */
const leftSome = (entry: OutboxEntry) =>
    ((entry.body as Partial<RosterCallBody>).grants?.length ?? 0) >= MAX_GRANTS_PER_CALL;

/*
 * Those, as route 3 names them, right after the family was synced over that call, whoever sent it and whenever it
 * landed. Best effort: what can't be given now stays due, for the family's own work. Only the end of the session
 * or of this account's place in the family is thrown: never what the change came to.
 */
export async function fillTheRest(ctx: GroupContext, groupId: string) {
    try {
        const { due } = await ctx.api.group(groupId);
        if (due?.grants?.length) await fillEach(ctx, groupId, due.grants);
    } catch (error) {
        if (sessionOver(error)) throw error;
    }
}

/*
 * Runs a worker step that needs the committed chain (and opened areas); after
 * a reload the worker has none until a sync, so it syncs once and tries again.
 */
async function withCommitted<T>(ctx: GroupContext, groupId: string, work: () => Promise<T>) {
    try {
        return await work();
    } catch (error) {
        if (error instanceof GroupApiError) throw error;
        const synced = await syncLocked(ctx, groupId, { flush: false });
        if (synced.status !== 'accepted') throw error;
        return work();
    }
}

/* The areas a call rotates, from its body. */
function rotatedAreas(body: RosterCallBody) {
    return [...(body.rotations ?? []), ...(body.rotation ? [body.rotation] : [])].map(
        (rotation) => rotation.workspaceId,
    );
}

/* Everything a rebuild may not change: the call but its rotations. */
function signedPart(call: RosterCallBody) {
    const { rotation: _rotation, rotations: _rotations, ...rest } = call;
    return canonical(rest);
}

/*
 * Documents the worker could not open went on empty. The server may have
 * served junk to this device alone, so they are read again once and the
 * rotations rebuilt; whatever still does not open goes on empty, and the
 * person is told.
 */
async function refetchReplaced(
    ctx: GroupContext,
    groupId: string,
    stagedEnvelope: string,
    restaged: { body: RosterCallBody; replaced: { workspaceId: string; kind: string }[] },
) {
    if (restaged.replaced.length === 0 || !ctx.rotations) return restaged;
    const byArea = new Map<string, Set<string>>();
    for (const { workspaceId, kind } of restaged.replaced)
        byArea.set(workspaceId, (byArea.get(workspaceId) ?? new Set()).add(kind));
    const areas = [...byArea].map(([workspaceId, kinds]) => ({ workspaceId, kinds: [...kinds] }));
    const rotations = await ctx.rotations.read(groupId, areas);
    const writers = await ctx.rotations.writers(groupId);
    const again = await withCommitted(ctx, groupId, () =>
        build(ctx, 'groupRestage', {
            groupId,
            stagedEnvelope,
            body: restaged.body,
            rebuild: { rotations, writers },
        }),
    );
    return again;
}

/*
 * Builds a change in the worker. A folder's list of links that opened for it counts as read on this device
 * too, whether or not the change could be made, and whether or not it lands.
 */
async function build<K extends 'groupStage' | 'groupRestage'>(
    ctx: GroupContext,
    operation: K,
    input: CryptoRequests[K],
): Promise<CryptoResults[K]> {
    try {
        return await ctx.rpc(operation, input);
    } finally {
        const { rotations } = ctx;
        if (rotations?.linksRead) {
            // Locked meanwhile, the worker has forgotten them, and the next reading says it again.
            const { lists } = await ctx.rpc('driveAddLinksSeen', {}).catch(() => ({ lists: [] }));
            for (const { workspaceId, version } of lists) rotations.linksRead(workspaceId, version);
        }
    }
}

/* The list of a folder's links comes back by itself (`tidyAddLinks`): nobody has anything to do. */
const cleared = (replaced: { workspaceId: string; kind: string }[]): GroupNotice[] =>
    replaced
        .filter(({ kind }) => kind !== ADD_LINKS_DOCUMENT)
        .map(({ workspaceId, kind }) => ({
            kind: 'documents-cleared',
            workspaceId,
            document: kind,
        }));

/*
 * Rebuilds the rotation parts of an entry (same roster, same area and root
 * keys, read again from Drive) and keeps the new body before it is sent.
 * Everything else in the call must come back byte for byte the same, or
 * nothing is kept and nothing sent. Returns false when this device cannot
 * (no rotation source yet).
 */
async function rebuild(
    ctx: GroupContext,
    entry: OutboxEntry,
    areas: { workspaceId: string; kinds: string[] }[],
): Promise<boolean> {
    if (!ctx.rotations || entry.route.kind === 'create') return false;
    // A removal's hold lasts 15 minutes and a walk can outlast it: placed again (which extends it)
    // before the folders are read again, so the person can't draw an epoch above the new target.
    await renewOrStop(ctx, entry);
    const body = entry.body as RosterCallBody;
    const rotations = await ctx.rotations.read(entry.groupId, areas);
    const writers: GroupWriter[] = await ctx.rotations.writers(entry.groupId);
    const first = await withCommitted(ctx, entry.groupId, () =>
        build(ctx, 'groupRestage', {
            groupId: entry.groupId,
            stagedEnvelope: entry.stagedEnvelope,
            body,
            rebuild: { rotations, writers },
        }),
    );
    const restaged = await refetchReplaced(ctx, entry.groupId, entry.stagedEnvelope, first);
    // The roster, the succession, the seals, the grants and the rest are the signed call.
    if (signedPart(restaged.body) !== signedPart(body))
        throw new Error('A rebuilt change must keep its member list.');
    entry.body = restaged.body;
    // A folder read again is sealed again whole: what an earlier try left empty in it no longer counts.
    const again = new Set(areas.map((area) => area.workspaceId));
    const before = (entry.notices ?? []).filter(
        (notice) => notice.kind !== 'documents-cleared' || !again.has(notice.workspaceId),
    );
    entry.notices = [...before, ...cleared(restaged.replaced)];
    await persist(ctx, entry);
    return true;
}

/*
 * Places a removal's hold again (route 27 extends a live one), before the
 * folders are read for the call. A refusal is returned for the caller to say
 * (a removal stops on it: this manager was paused, or the person is gone);
 * not-member throws, as everywhere.
 */
export async function renewHold(
    ctx: GroupContext,
    groupId: string,
    userId: string,
): Promise<GroupApiError | null> {
    try {
        await ctx.api.hold(groupId, userId);
        return null;
    } catch (error) {
        if (isNotMember(error) || !(error instanceof GroupApiError)) throw error;
        return error;
    }
}

/* A removal's hold placed again, or the reason it could not be, thrown for the caller to say. */
async function renewOrStop(ctx: GroupContext, entry: OutboxEntry) {
    if (entry.route.kind !== 'remove') return;
    const refused = await renewHold(ctx, entry.groupId, entry.route.userId);
    if (refused) throw refused;
}

/* The staged-stale data of 409 document-stale, by area: every kind it named. */
function staleDocuments(data: unknown) {
    const stale = (data as { stale?: { workspaceId: string; kind: string }[] } | null)?.stale;
    const first = data as { workspaceId?: string; kind?: string } | null;
    const list =
        Array.isArray(stale) && stale.length > 0
            ? stale
            : first?.workspaceId && first.kind
              ? [{ workspaceId: first.workspaceId, kind: first.kind }]
              : [];
    const byArea = new Map<string, Set<string>>();
    for (const { workspaceId, kind } of list)
        byArea.set(workspaceId, (byArea.get(workspaceId) ?? new Set()).add(kind));
    return [...byArea].map(([workspaceId, kinds]) => ({ workspaceId, kinds: [...kinds].sort() }));
}

/* What a landed call leaves: the staged chain dropped first, then the family synced from what is served. */
async function landed(
    ctx: GroupContext,
    entry: OutboxEntry,
    head: ChainHead | null,
    mode: SendMode,
): Promise<SendOutcome> {
    if (entry.route.kind === 'create') {
        entry.state = 'committed';
        await persist(ctx, entry);
        await ctx.rpc('groupDrop', { outboxId: entry.id });
        return finishCreation(ctx, entry);
    }
    const removed = await endRemoval(ctx, entry, { landed: true }, mode);
    await discard(ctx, entry);
    const notices = entry.notices ?? [];
    // The entry is gone, and nobody but the caller hears of it: said here, whoever sent it and whenever it landed.
    if (notices.length > 0) ctx.documentsCleared?.(entry.groupId, notices);
    if (mode.inSync) return { status: 'landed', head, sync: null, notices };
    const synced = () => syncLocked(ctx, entry.groupId, { flush: false }).catch(() => null);
    let sync = await synced();
    if (removed && sync?.status === 'accepted')
        await sayRemoved(ctx, entry.groupId, [removed], sync.view);
    if (sync?.status === 'accepted' && leftSome(entry))
        await fillTheRest(ctx, entry.groupId).catch(async () => {
            // Signed out, or out of the family since: the sync says which, and lets go of it.
            sync = await synced();
        });
    return { status: 'landed', head, sync, notices };
}

/*
 * A creation the server stored: the first committed acceptance, vouched for
 * by this device's own seed while nothing else marks the family, writes the
 * record and the settings pin; only then does the entry, and the seed in it,
 * go. Interrupted anywhere, the entry stays `committed` and the next open
 * finishes it.
 */
async function finishCreation(ctx: GroupContext, entry: OutboxEntry): Promise<SendOutcome> {
    let sync: SyncResult;
    try {
        sync = await syncLocked(ctx, entry.groupId, {
            creating: entry.stagedEnvelope,
            owner: entry.id,
            flush: false,
        });
    } catch (error) {
        return {
            status: 'pending',
            reason: error instanceof Error ? error.message : 'Please try again.',
        };
    }
    if (sync.status === 'wiped') return { status: 'wiped' };
    if (sync.status !== 'accepted' || !sync.pinSaved)
        return { status: 'pending', reason: 'The family isn’t checked on this device yet.' };
    await ctx.store.deleteOutbox(entry.id);
    return { status: 'landed', head: null, sync, notices: entry.notices ?? [] };
}

/*
 * `inSync`: sent once from a sync, which accepts right after: no resends, no sync of its own.
 * `walking`: told when a `rotating` answer makes this call finish a folder's walk first (true)
 * and when that walk is done (false), so a caller showing steps can say so. `own`: whose removal's
 * own turn sends it (removal.ts), which goes on after this call and says how it ended itself.
 * `pressed`: a take-over whose end the press that sends it says (taking-over.ts), not `takeoverEnded`.
 */
type SendMode = {
    inSync?: boolean;
    walking?: (running: boolean) => void;
    own?: string;
    pressed?: true;
};

/*
 * The admin's pin of an admission's person as the shared reader takes it: their user id and
 * the key commitment of the settings pin read now, never its fingerprint (every first-seen
 * pin's is ""). Null for any other entry, or with no pin of them.
 */
async function admissionPin(ctx: GroupContext, entry: OutboxEntry) {
    if (entry.route.kind !== 'admit' || entry.state === 'awaiting-check') return null;
    const { settings } = await ctx.settings.read({ fresh: true });
    const contact = settings.contacts?.[entry.route.userId];
    return contact ? { userId: entry.route.userId, keys: await keyCommitment(contact) } : null;
}

/* Whether an admission must be held now: the pin read again no longer holds the keys it was staged over. */
async function heldBack(ctx: GroupContext, entry: OutboxEntry) {
    if (entry.route.kind !== 'admit') return false;
    const read = readOutboxEntry(entry, entry.groupId, await admissionPin(ctx, entry));
    return read?.status === 'hold' && read.reason === 'other-keys';
}

/* One entry sent, for a caller holding the family's lock. */
export async function sendLocked(
    ctx: GroupContext,
    entry: OutboxEntry,
    mode: SendMode = {},
): Promise<SendOutcome> {
    const began = ctx.session?.();
    const outcome = await sendOrHold(ctx, entry, mode, began);
    if (entry.route.kind !== 'takeover' || mode.pressed) return outcome;
    const manages = outcome.status === 'landed' && (await managesNow(ctx, entry.groupId));
    // Said to who was here as it was sent, not to somebody who opened the browser since.
    const say = (end: SendOutcome) => {
        if (ctx.session?.() === began) ctx.takeoverEnded?.(entry, end, manages === true);
    };
    if (manages !== null) {
        say(outcome);
        return outcome;
    }
    try {
        // In the family's own sync, one that can't all be let go of ends the sync, as its own answer does.
        return mode.inSync
            ? await wiped(ctx, entry.groupId, began)
            : await letGo(ctx, entry.groupId, began);
    } finally {
        // Over for them either way: the call's entry is gone, and nothing says it later.
        say({ status: 'wiped' });
    }
}

/*
 * By the server, whoever changed the list since; without an answer, not known to. Null: they aren't in the family
 * any more.
 */
async function managesNow(ctx: GroupContext, groupId: string): Promise<boolean | null> {
    try {
        const { members } = await ctx.api.group(groupId);
        return members.some(
            (at) =>
                at.userId === ctx.userId && at.state === 'active' && at.roles.includes('members'),
        );
    } catch (error) {
        return isNotMember(error) ? null : false;
    }
}

/* Not in the family any more. Kept by the worker for now: the next sync asks again. */
const letGo = async (
    ctx: GroupContext,
    groupId: string,
    began: number | undefined,
): Promise<SendOutcome> =>
    (await wipeGroup(ctx, groupId, [], began))
        ? { status: 'wiped' }
        : { status: 'pending', reason: NOT_WIPED };

async function sendOrHold(
    ctx: GroupContext,
    entry: OutboxEntry,
    mode: SendMode,
    began: number | undefined,
): Promise<SendOutcome> {
    // An admission goes only to the keys the admin's pin of the person holds now: resent after
    // their account changed and was checked again, it would grant the family's folders to the
    // old keys. Checked here, so a page open, a sync and "Let them in" all obey it, and again
    // before every later attempt (heldBack).
    const read = readOutboxEntry(entry, entry.groupId, await admissionPin(ctx, entry));
    // Not an entry the shared reader takes: never sent (fail closed), dropped and counted lost.
    if (!read) {
        await endRemoval(ctx, entry, { code: 'lost', data: null }, mode);
        await discard(ctx, entry);
        return {
            status: 'refused',
            code: 'lost',
            message: 'This saved change can’t be read on this device.',
            data: null,
        };
    }
    if (read.status === 'hold' && read.reason === 'awaiting-check')
        return { status: 'awaiting-check' };
    if (read.status === 'hold' && read.reason === 'other-keys') return { status: 'other-keys' };
    // Kept before anything leaves this device: a send that dies midway is resent, never re-signed.
    await persist(ctx, entry);
    if (entry.state === 'committed') return finishCreation(ctx, entry);
    let resends = 0;
    let fixes = 0;
    for (;;) {
        // The pin may have moved during a wait or a fix (a Continue in another tab): held, never
        // sent to the keys it was staged over.
        if (await heldBack(ctx, entry)) return { status: 'other-keys' };
        let head: ChainHead | null;
        try {
            head = await send(ctx, entry);
        } catch (error) {
            if (!(error instanceof GroupApiError)) throw error;
            const step = outboxStep(error.status, error.code);
            // Kept by the worker for now: so is the entry.
            if (step === 'wiped') return letGo(ctx, entry.groupId, began);
            if (step === 'resend' || !isRefusal(error)) {
                // Unknown: the same bytes again, a few times now, then at the next open.
                entry.attempts++;
                await persist(ctx, entry);
                const delay = mode.inSync ? undefined : RESEND_DELAYS_MS[resends++];
                if (delay === undefined) return { status: 'pending', reason: error.message };
                await ctx.sleep(delay);
                continue;
            }
            // A fix (grants, a rebuild) leads to sending again: only while the pin still holds
            // those keys. Final, stale and membership answers drop the entry as ever.
            if ((step === 'send-grants' || step === 'rebuild') && (await heldBack(ctx, entry)))
                return { status: 'other-keys' };
            const answer = await refused(ctx, entry, error, fixes++, mode);
            if (answer) return answer;
            continue;
        }
        return landed(ctx, entry, head, mode);
    }
}

/*
 * One refusal: either a fix and another round with the same roster bytes
 * (null), or the outcome. Every outcome but `pending` has dropped the entry.
 */
async function refused(
    ctx: GroupContext,
    entry: OutboxEntry,
    error: GroupApiError & { code: string },
    fixes: number,
    mode: SendMode,
): Promise<SendOutcome | null> {
    const { groupId } = entry;
    const resync = () =>
        mode.inSync ? null : syncLocked(ctx, groupId, { flush: false }).catch(() => null);
    // A creation resent after an unknown outcome may already be stored: a server that checks the
    // resend before it sees the replay refuses it. Finish it first if it landed, before the seed goes.
    if (entry.route.kind === 'create' && entry.attempts > 0) {
        // As a landed creation: the staged chain goes first, the seed stays in the entry.
        await ctx.rpc('groupDrop', { outboxId: entry.id });
        const finished = await finishCreation(ctx, entry);
        if (finished.status === 'landed' || finished.status === 'pending') return finished;
    }
    const ended = { code: error.code, data: error.data, said: error.message };
    const final = async (): Promise<SendOutcome> => {
        await endRemoval(ctx, entry, ended, mode);
        await discard(ctx, entry);
        return { status: 'refused', code: error.code, message: error.message, data: error.data };
    };
    const tooMany = fixes >= MAX_FIXES;
    const step = outboxStep(error.status, error.code);
    if (step === 'send-grants') {
        if (tooMany) return { status: 'pending', reason: error.message };
        await fillGrants(ctx, groupId, error.data);
        return null;
    }
    if (step === 'stale') {
        await endRemoval(ctx, entry, { ...ended, code: 'stale' }, mode);
        await discard(ctx, entry);
        await resync();
        return { status: 'stale', data: error.data };
    }
    if (step === 'membership-moved') {
        await endRemoval(ctx, entry, ended, mode);
        await discard(ctx, entry);
        await resync();
        return {
            status: 'membership-moved',
            code: error.code as 'members-changed' | 'left-due',
            data: error.data,
        };
    }
    if (step !== 'rebuild') {
        const outcome = await final();
        if (error.code === 'forbidden') await resync();
        return outcome;
    }
    switch (error.code) {
        case 'rotating': {
            if (tooMany || !ctx.rotations) return { status: 'pending', reason: error.message };
            const data = error.data as {
                workspaceId: string;
                rotationId: string;
                nodeId: string;
                targetEpoch: number;
            } | null;
            // Walking re-signs records as the walker: only a rotation of a folder this call rotates.
            if (!data || !rotatedAreas(entry.body as RosterCallBody).includes(data.workspaceId))
                return {
                    status: 'pending',
                    reason: 'The server named a folder this change does not rotate.',
                };
            // The hold is placed again first. The walk keeps every writer's record re-keyed, so
            // nobody this call marks left has their records re-signed as this manager's own.
            await renewOrStop(ctx, entry);
            mode.walking?.(true);
            await ctx.rotations.finish(groupId, data);
            mode.walking?.(false);
            return (await rebuild(ctx, entry, [{ workspaceId: data.workspaceId, kinds: [] }]))
                ? null
                : { status: 'pending', reason: error.message };
        }
        case 'epoch-stale':
        case 'root-moved': {
            if (tooMany) return { status: 'pending', reason: error.message };
            const areas = rotatedAreas(entry.body as RosterCallBody).map((workspaceId) => ({
                workspaceId,
                kinds: [],
            }));
            return (await rebuild(ctx, entry, areas))
                ? null
                : { status: 'pending', reason: error.message };
        }
        case 'document-stale': {
            if (tooMany) return { status: 'pending', reason: error.message };
            const named = staleDocuments(error.data);
            if (named.length === 0) return final();
            const rotated = rotatedAreas(entry.body as RosterCallBody);
            if (named.some((area) => !rotated.includes(area.workspaceId)))
                return {
                    status: 'pending',
                    reason: 'The server named a folder this change does not rotate.',
                };
            return (await rebuild(ctx, entry, named))
                ? null
                : { status: 'pending', reason: error.message };
        }
        default:
            // A rebuild step outboxStep names that this switch does not: final for these bytes.
            return final();
    }
}

/*
 * Sends one outbox entry under the group's write lock, acting on every
 * answer as the table above says. An earlier version's admission awaiting
 * its check is never sent. For an entry its caller has just made: one read
 * from the outbox is read again under the lock first (resumeOutbox).
 */
export function sendChainCall(ctx: GroupContext, entry: OutboxEntry): Promise<SendOutcome> {
    return ctx.lock(entry.groupId, () => sendLocked(ctx, entry));
}

/*
 * At every open: whatever the outbox holds is sent again as it is, read under
 * the family's lock (stillKept), and a creation committed but not yet pinned is
 * finished. An earlier version's admission awaiting its check is never sent; the
 * family page drops it.
 */
export async function resumeOutbox(ctx: GroupContext) {
    const outcomes = new Map<string, SendOutcome>();
    const { entries, notices } = await loadOutbox(ctx);
    for (const entry of entries) {
        if (entry.state === 'awaiting-check') continue;
        await ctx.lock(entry.groupId, async () => {
            const kept = await stillKept(ctx, entry);
            notices.push(...kept.notices);
            if (kept.entry) outcomes.set(entry.id, await sendLocked(ctx, kept.entry));
        });
    }
    return { outcomes, notices };
}

/*
 * The family page, at each open: an earlier version's admissions held back
 * until their join code was typed are dropped, never sent (nothing of them
 * reached the server), each with a notice naming the person, who is let in
 * again. Only here, so the page that can name them is the one that says so.
 */
export async function dropHeldBack(ctx: GroupContext, groupId: string): Promise<GroupNotice[]> {
    const notices: GroupNotice[] = [];
    for (const entry of (await loadOutbox(ctx, groupId)).entries) {
        if (entry.state !== 'awaiting-check' || entry.route.kind !== 'admit') continue;
        const { userId } = entry.route;
        await ctx.lock(groupId, async () => {
            // Dropped meanwhile by "Let them in", which signed a new one: nothing to say.
            const kept = await stillKept(ctx, entry);
            notices.push(...kept.notices);
            if (!kept.entry) return;
            await discard(ctx, entry);
            notices.push({ kind: 'admission-dropped', groupId, userId });
        });
    }
    return notices;
}

/*
 * From a sync, under its lock and before it accepts: this group's ready calls
 * go once more as they were signed. A call another tab or an earlier attempt
 * landed answers as a replay and is dropped here, staged chain and all, so
 * acceptance never meets this device's own staged roster among the served
 * ones it has not let go of. Creations are left to resumeOutbox, and an
 * earlier version's held-back admission is never sent. `removed`: removals that
 * ended with one, now or before a list that couldn't be read, said once the
 * sync has the member list. `full`: one landed that may owe more folder keys (fillTheRest).
 * `own`: SendMode's.
 */
export async function flushOutbox(ctx: GroupContext, groupId: string, own?: string) {
    const { entries, notices } = await loadOutbox(ctx, groupId);
    let full = false;
    for (const entry of entries) {
        if (entry.state !== 'ready' || entry.route.kind === 'create') continue;
        const outcome = await sendLocked(ctx, entry, { inSync: true, own });
        if (outcome.status === 'wiped') return { wiped: true, notices, removed: [], full: false };
        if (outcome.status !== 'landed') continue;
        notices.push(...outcome.notices);
        full ||= leftSome(entry);
    }
    const removed = (await keptRemovals(ctx, groupId)).filter((removal) => removal.landed);
    return { wiped: false, notices, removed, full };
}

/* ------------------------------------------------------------------------ */
/* Making calls                                                              */
/* ------------------------------------------------------------------------ */

const ROUTES: Record<GroupStageOp['kind'], (op: GroupStageOp) => ChainRoute> = {
    admit: (op) => ({ kind: 'admit', userId: (op as { userId: string }).userId }),
    remove: (op) => {
        const { userId, endsLapsed, addLinks } = op as Extract<GroupStageOp, { kind: 'remove' }>;
        return {
            kind: 'remove',
            userId,
            ...(endsLapsed?.length ? { endsLapsed } : {}),
            ...(addLinks ? { addLinks } : {}),
        };
    },
    roles: (op) => ({ kind: 'member', userId: (op as { userId: string }).userId }),
    markLeft: () => ({ kind: 'rosters' }),
    foldIn: () => ({ kind: 'rosters' }),
    // A family's settings (docs/family-sharing-design.md 1): a roster with no entry changed.
    policies: () => ({ kind: 'rosters' }),
    area: () => ({ kind: 'areas' }),
    rotate: (op) => ({
        kind: 'rotation',
        workspaceId: (op as Extract<GroupStageOp, { kind: 'rotate' }>).rotation.workspaceId,
    }),
    retire: (op) => ({
        kind: 'delete',
        workspaceId: (op as Extract<GroupStageOp, { kind: 'retire' }>).workspaceId,
    }),
};

/* A new family: staged in the worker, kept, then sent (route 1). */
export async function createFamily(ctx: GroupContext, name: string, areaName?: string) {
    // The settings first: settings that hold no family pin (none opened here) stop it before
    // anything is made, rather than leave a family on the server this device can't check.
    await ctx.settings.read({ fresh: true });
    const identities = await ctx.identities();
    const created = await ctx.rpc('groupCreate', {
        userId: ctx.userId,
        name,
        ...(areaName ? { areaName } : {}),
        identities,
    });
    const entry: OutboxEntry = {
        v: 1,
        id: created.outboxId,
        groupId: created.groupId,
        route: { kind: 'create' },
        body: created.body,
        stagedEnvelope: created.stagedEnvelope,
        state: 'ready',
        attempts: 0,
        joinCode: null,
    };
    return { groupId: created.groupId, outcome: await sendChainCall(ctx, entry) };
}

export type StageOutcome =
    | { status: 'sent'; entry: OutboxEntry; outcome: SendOutcome; needsCheck: string[] }
    /*
     * A kept admission (sent before, no answer yet) sealed to other keys than
     * the admin's pin of the person names now (they changed, and were checked
     * again): never resent from here. dropKeptAdmission, then letIn again.
     */
    | { status: 'kept-other-keys'; entry: OutboxEntry }
    /* Nothing to sign (a fold-in where no chain reaches the served keys), over the member list `view`. */
    /* `blocked`: somebody it waits for comes back only with Continue, and no call after it can land before. */
    | { status: 'nothing'; needsCheck: string[]; view: GroupView; blocked?: true }
    /*
     * An admission whose invitation now gives other roles than the ones the person was
     * shown (`expectRoles`): dropped before anything was kept or sent. `roles`: what it gives.
     */
    | { status: 'roles-changed'; roles: GroupRole[] }
    | { status: 'not-synced'; sync: SyncResult };

/*
 * A call that is a step of `userId`'s removal: `over` sees the very member list it is signed over
 * (and stops it by throwing), and `link` notes its outbox id with the removal before it is kept.
 */
export type RemovalStage = {
    userId: string;
    over: (view: GroupView) => Promise<void>;
    link: (outboxId: string) => Promise<void>;
};

/*
 * A change made from the member list it is signed over and the one answer of route 6 it is sealed to:
 * whose keys are new, those keys and what is sealed to them are all of the same moment. Null: nothing to do.
 */
export type StageBuild = (
    view: GroupView,
    identities: Awaited<ReturnType<typeof fetchIdentities>>,
) => Promise<GroupStageOp | null>;

/*
 * Stages one change on the committed chain, keeps it, then sends it. The
 * family is synced first under the same lock, so the call builds on the head
 * the server has. `due`: what a family is owed (runDue), never signed beside
 * a removal's call that has no answer yet (`RemovalFirst`, thrown). `waiting`: with a folder's
 * deletion, what its manager was told waits there; kept in the body, so it is what every resend says.
 * `needed`: asked of the very list it is signed over, before anything is; false makes no call, and it throws
 * to refuse one.
 */
export function stageChange(
    ctx: GroupContext,
    groupId: string,
    op: GroupStageOp | StageBuild,
    options: {
        writers?: GroupWriter[];
        walking?: SendMode['walking'];
        removal?: RemovalStage;
        due?: boolean;
        waiting?: RosterCallBody['waiting'];
        needed?: (view: GroupView) => boolean;
    } = {},
): Promise<StageOutcome> {
    return ctx.lock(groupId, () => stageLocked(ctx, groupId, op, options));
}

async function stageLocked(
    ctx: GroupContext,
    groupId: string,
    change: GroupStageOp | StageBuild,
    options: {
        writers?: GroupWriter[];
        walking?: SendMode['walking'];
        /* An admission's roles as the person was shown them: anything else is never sent. */
        expectRoles?: readonly GroupRole[];
        removal?: RemovalStage;
        /* Members' new keys were put on the list for this change already: it goes over the list as it is. */
        listed?: boolean;
        /* How often another change got ahead of that list: it is made again, but not for ever. */
        overtaken?: number;
        due?: boolean;
        waiting?: RosterCallBody['waiting'];
        needed?: (view: GroupView) => boolean;
    },
): Promise<StageOutcome> {
    const { removal } = options;
    const sync = await syncLocked(ctx, groupId, { own: removal?.userId });
    if (sync.status !== 'accepted') return { status: 'not-synced', sync };
    if (options.needed?.(sync.view) === false)
        return { status: 'nothing', needsCheck: [], view: sync.view };
    if (options.due) {
        const waiting = await unanswered(ctx, groupId);
        if (waiting.size > 0) throw new RemovalFirst(waiting);
    }
    // The head, the members' keys and the family key's seal, asked for together: none needs another's
    // answer, and each round trip one after another is what a person waits on. The head decides first.
    const identitiesRead = fetchIdentities(ctx, groupId);
    const sealRead = ctx.api.keySeal(groupId);
    identitiesRead.catch(() => {});
    sealRead.catch(() => {});
    const detail = await ctx.api.group(groupId);
    // The family key's own change moves it without a member list.
    if (
        detail.head.version !== sync.view.rosterVersion ||
        detail.head.groupKeyVersion !== sync.view.groupKeyVersion
    )
        return { status: 'not-synced', sync };
    const identities = await identitiesRead;
    // Those built from the list (a fold-in, a departure, a removal) take members' new keys in themselves.
    if (!options.listed && typeof change !== 'function' && change.kind !== 'markLeft') {
        const except = new Set(removal ? [removal.userId] : []);
        const changed = await changedMembers(sync.view, identities, except);
        // Theirs come with every folder's key: a folder that doesn't open here can still be deleted. Not
        // before somebody who is owed another folder's key, whose new keys the server waits for.
        const first =
            change.kind === 'retire'
                ? new Set([ctx.userId, ...stillOwed(detail, {}, change)])
                : null;
        if (changed.some(({ userId }) => first === null || first.has(userId))) {
            const owed = owedKeys(detail);
            const ahead = await listNewKeys(ctx, groupId, sync.view, identities, except, owed);
            const overtaken = (options.overtaken ?? 0) + (ahead ? 1 : 0);
            const listed = !ahead || overtaken >= LISTINGS;
            return stageLocked(ctx, groupId, change, { ...options, listed, overtaken });
        }
    }
    await openGroupKey(ctx, groupId, { seal: await sealRead, identities });
    await removal?.over(sync.view);
    const op = typeof change === 'function' ? await change(sync.view, identities) : change;
    if (op === null) return { status: 'nothing', needsCheck: [], view: sync.view };
    const kems: Record<string, string> = {};
    for (const [userId, member] of identities)
        if (member.identity) kems[userId] = member.identity.kemPublicKey;
    // An invitation's expiry is judged by the clock as it is now, when the admission is signed,
    // not when Let them in was pressed (the sync and key reads above take their time).
    const signing: GroupStageOp =
        op.kind === 'admit' && op.invitation
            ? {
                  ...op,
                  invitation: { ...op.invitation, now: Math.floor(ctx.now().getTime() / 1000) },
              }
            : op;
    let staged: CryptoResults['groupStage'];
    try {
        staged = await build(ctx, 'groupStage', {
            groupId,
            expectedRevision: detail.head.revision,
            op: signing,
            kems,
            ...(options.writers ? { writers: options.writers } : {}),
        });
    } catch (error) {
        // It seals to somebody whose new keys the list doesn't name, and can't before Continue.
        if (error instanceof Error && error.message === NOT_LISTED) {
            const other = new Set(removal ? [removal.userId] : []);
            await noneBeingRemoved(
                ctx,
                groupId,
                await changedMembers(sync.view, identities, other),
            );
            const seen = { view: sync.view, identities };
            const { unlinked } = await offerContinue(ctx, groupId, seen, removal?.userId);
            if (unlinked.length > 0) throw new ContinueFirst();
        }
        throw error;
    }
    if (staged.outboxId === null) {
        const { needsCheck } = staged;
        // Too many for one call (allNewKeys): none of them goes on the list before Continue.
        const all =
            op.kind === 'foldIn' && op.rotations && !op.continued?.length && !op.left?.length;
        const blocked = all && needsCheck.length > 0 ? { blocked: true as const } : {};
        return { status: 'nothing', needsCheck, view: sync.view, ...blocked };
    }
    const owed = stillOwed(detail, staged.body, op);
    if (owed.size > 0) {
        const taken =
            op.kind === 'foldIn'
                ? op.members.filter(({ userId }) => !staged.needsCheck.includes(userId))
                : [];
        const others = new Set(taken.map((member) => member.userId));
        const behind = await changedMembers(sync.view, identities, others);
        const blocked = behind.filter(({ userId }) => owed.has(userId));
        if (blocked.length > 0) {
            await ctx.rpc('groupDrop', { outboxId: staged.outboxId });
            if (op.kind !== 'foldIn') {
                await noneBeingRemoved(ctx, groupId, blocked);
                await offerContinue(ctx, groupId, { view: sync.view, identities });
                throw new ContinueFirst();
            }
            const { needsCheck } = staged;
            return { status: 'nothing', needsCheck, view: sync.view, blocked: true };
        }
    }
    if (
        op.kind === 'admit' &&
        options.expectRoles &&
        !sameRoles(staged.invited, options.expectRoles)
    ) {
        await ctx.rpc('groupDrop', { outboxId: staged.outboxId });
        return { status: 'roles-changed', roles: staged.invited };
    }
    const checked = await refetchReplaced(ctx, groupId, staged.stagedEnvelope, staged);
    if (signedPart(checked.body) !== signedPart(staged.body))
        throw new Error('A rebuilt change must keep its member list.');
    // Looked at once more: signing takes a moment, and a removal confirmed meanwhile goes first too.
    if (op.kind === 'foldIn' || op.kind === 'remove') {
        try {
            await noneBeingRemoved(ctx, groupId, op.members ?? []);
        } catch (error) {
            await ctx.rpc('groupDrop', { outboxId: staged.outboxId });
            throw error;
        }
    }
    const entry: OutboxEntry = {
        v: 1,
        id: staged.outboxId,
        groupId,
        route: ROUTES[op.kind](op),
        body: options.waiting ? { ...checked.body, waiting: options.waiting } : checked.body,
        stagedEnvelope: staged.stagedEnvelope,
        state: 'ready',
        attempts: 0,
        joinCode: staged.joinCode,
        notices: cleared(checked.replaced),
        // The worker built an admission from the contact pin in the settings it opened.
        ...(staged.admits ? { admits: staged.admits } : {}),
        previousRosterDigest: staged.previousRosterDigest,
        rosterDigest: staged.rosterDigest,
    };
    try {
        await removal?.link(entry.id);
    } catch (error) {
        await ctx.rpc('groupDrop', { outboxId: entry.id });
        throw error;
    }
    const mode = { walking: options.walking, own: removal?.userId };
    const outcome = await sendLocked(ctx, entry, mode);
    return { status: 'sent', entry, outcome, needsCheck: staged.needsCheck };
}

export function fromBase64url(value: string) {
    return Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) =>
        char.charCodeAt(0),
    );
}
/* The roles a kept admission's own signed member list gives them; null when it can't be read. */
function admittedRoles(entry: OutboxEntry, userId: string): readonly GroupRole[] | null {
    try {
        const roster = parseRoster(fromBase64url((entry.body as RosterCallBody).roster.statement));
        return roster.members.find((at) => at.userId === userId)?.roles ?? null;
    } catch {
        return null;
    }
}
const sameRoles = (a: readonly GroupRole[], b: readonly GroupRole[]) =>
    [...a].sort().join() === [...b].sort().join();

/*
 * "Let them in", over the manager's contact pin of the newcomer: an
 * admission this device already keeps for them (sent before, with no answer
 * yet) goes again as it was signed, as every kept call does; otherwise one is
 * staged on the committed chain and sent, unless it was sealed to other keys
 * than the admin's pin of them names now (`kept-other-keys`). One signed with other roles than
 * the person is shown now is settled first: dropped while they still wait, since it never landed,
 * else sent again only to hear that it did. An earlier
 * version's held-back admission for them is dropped first, never sent. A `stale` answer has
 * dropped the call and synced: the caller lets them in again, over the new
 * head.
 */
export function letIn(
    ctx: GroupContext,
    groupId: string,
    op: Extract<GroupStageOp, { kind: 'admit' }>,
    /* The admin's contact pin of them now, to tell a kept admission's keys by their commitment. */
    pin: PinKeys,
    /* The roles the person was shown: an admission giving others is never sent. */
    expectRoles?: readonly GroupRole[],
): Promise<StageOutcome> {
    return ctx.lock(groupId, async () => {
        const keys = await keyCommitment(pin);
        const kept = (await loadOutbox(ctx, groupId)).entries.filter(
            (entry) => entry.route.kind === 'admit' && entry.route.userId === op.userId,
        );
        for (const entry of kept) {
            if (entry.state === 'awaiting-check') {
                await discard(ctx, entry);
                continue;
            }
            // Sealed to keys the admin no longer holds as checked: resending would grant the
            // family's folders to them. The admin drops it first, knowingly.
            if (keys === null || admittedKeys(entry.admits) !== keys)
                return { status: 'kept-other-keys' as const, entry };
            const signed = admittedRoles(entry, op.userId);
            if (
                expectRoles &&
                !(signed && sameRoles(signed, expectRoles)) &&
                (await ctx.api.pending(groupId)).pending.some((at) => at.userId === op.userId)
            ) {
                await discard(ctx, entry);
                continue;
            }
            return {
                status: 'sent' as const,
                entry,
                outcome: await sendLocked(ctx, entry),
                needsCheck: [],
            };
        }
        return stageLocked(ctx, groupId, op, expectRoles ? { expectRoles } : {});
    });
}

/*
 * A kept admission the admin chose to drop (`kept-other-keys`), read again
 * under the lock so only that very entry goes. The caller makes sure the
 * person is still waiting to join (route 4 lists them), so it never landed:
 * a call the server stored would have let them in.
 */
export function dropKeptAdmission(ctx: GroupContext, entry: OutboxEntry) {
    return ctx.lock(entry.groupId, async () => {
        const current = (await loadOutbox(ctx, entry.groupId)).entries.find(
            (at) => at.id === entry.id,
        );
        if (current?.route.kind === 'admit') await discard(ctx, current);
    });
}

/*
 * 409 left-due, or route 3's `due.markLeft`: the departed are marked left on
 * route 7 first, rotating every family folder (a family roster that marks
 * anyone left must), and with the succession when one held `members`. The
 * change that met left-due is then rebuilt by its own flow, never resent.
 *
 * Members whose keys moved on from their entry are folded in on the same
 * roster, so everyone who stays gets the folders' new keys under the keys they
 * have. Someone no signed chain reaches is let back in with Continue first
 * (`nothing`, in `needsCheck`). So is someone a removal kept here is about removed
 * (`RemovalFirst`, thrown).
 */
export async function markDepartedLeft(
    ctx: GroupContext,
    groupId: string,
    userIds: string[],
    removal?: RemovalStage,
) {
    if (!ctx.rotations) throw new Error('Open the family’s folders first, then try again.');
    const sync = await syncGroup(ctx, groupId, { own: removal?.userId });
    if (sync.status !== 'accepted') return { status: 'not-synced' as const, sync };
    const areas = Object.keys(sync.view.areas).map((workspaceId) => ({ workspaceId, kinds: [] }));
    const rotations = await ctx.rotations.read(groupId, areas);
    const writers = await ctx.rotations.writers(groupId);
    let members: FoldInMember[] = [];
    const staged = await stageChange(
        ctx,
        groupId,
        async (view, identities) => {
            members = await changedMembers(view, identities, new Set(userIds));
            if (members.length === 0) return { kind: 'markLeft', userIds, rotations };
            return {
                kind: 'foldIn',
                members,
                left: userIds,
                rotations,
                ...(await takingKeys(ctx, groupId, members)),
            };
        },
        { writers, removal, due: !removal },
    );
    await resealFolded(ctx, staged, members);
    return staged;
}

/*
 * Members' new keys on the list before another change goes over it, under its lock: a folder's key
 * and the family key are sealed to the keys an entry names, and this account signs with those. As
 * the family's own work does at every open (foldIn, removal.ts), this account first. Whoever no
 * signed link reaches stays as they are, and so does somebody a removal kept here is about. A call
 * that doesn't land, or a removal's without an answer yet, leaves the change to fail or go through
 * over the list there is. `true` where another change got ahead of it: whose keys are new is looked
 * at again.
 */
async function listNewKeys(
    ctx: GroupContext,
    groupId: string,
    view: GroupView,
    identities: Awaited<ReturnType<typeof fetchIdentities>>,
    except: ReadonlySet<string>,
    owed: ReadonlySet<string>,
): Promise<boolean> {
    const left = new Set([...except, ...(await beingRemoved(ctx, groupId)).keys()]);
    const changed = await changedMembers(view, identities, left);
    for (const people of foldInCalls(ctx, changed, (member) => member.userId, owed)) {
        const some = new Set(people.map((member) => member.userId));
        let members: FoldInMember[] = [];
        let staged: StageOutcome;
        // What the call was made from: keys may have been replaced again since the caller's own read.
        let made = { view, identities };
        try {
            staged = await stageLocked(
                ctx,
                groupId,
                async (now, served) => {
                    made = { view: now, identities: served };
                    members = (await changedMembers(now, served, left)).filter((member) =>
                        some.has(member.userId),
                    );
                    if (members.length === 0) return null;
                    const all = await allNewKeys(ctx, groupId, now, served, members);
                    if (all) members = all.members;
                    const keys = await takingKeys(ctx, groupId, members);
                    return { kind: 'foldIn', members, ...all, ...keys };
                },
                { due: true, ...(await writersFor(ctx, groupId, people.length)) },
            );
        } catch (error) {
            if (error instanceof RemovalFirst) return false;
            throw error;
        }
        if (staged.status === 'nothing' && !staged.blocked) continue;
        // This account signs with the keys the list names, and they go on it only with those people's.
        if (staged.status === 'nothing' && some.has(ctx.userId)) {
            const behind = await changedMembers(made.view, made.identities, new Set([ctx.userId]));
            await noneBeingRemoved(
                ctx,
                groupId,
                behind.filter(({ userId }) => owed.has(userId)),
            );
            await offerContinue(ctx, groupId, made);
            throw new ContinueFirst();
        }
        if (staged.status !== 'sent') return false;
        if (staged.outcome.status !== 'landed') return staged.outcome.status === 'stale';
        await resealFolded(ctx, staged, members);
    }
    return false;
}

/* Signed out, or not in the family any more: never an answer about one step alone. */
export const sessionOver = (error: unknown) =>
    error instanceof GroupApiError && (error.status === 401 || error.code === 'not-member');

/*
 * The one place that says whom Continue is for. It takes back everybody whose new keys no signed link leads
 * to, or nobody (continueFoldIn), so whoever finds that a change waits for it asks here, whichever of them it
 * met: all of them are looked for, and the family's page has them before the words are said. Not somebody a
 * removal kept here is about, which goes first, but for the one that ends with this (`ending`). `seen`: the
 * list and the keys what waits was made from; without it both are read now. A read that fails is thrown, and leaves
 * whoever was offered it before; `wiped`: the read found this account out of the family.
 */
export async function offerContinue(
    ctx: GroupContext,
    groupId: string,
    seen: { view: GroupView; identities: Awaited<ReturnType<typeof fetchIdentities>> } | null,
    ending?: string,
): Promise<{ unlinked: string[]; wiped?: true }> {
    const read = seen ?? (await listAndKeys(ctx, groupId));
    if (!read) return { unlinked: [], wiped: true };
    const { view, identities } = read;
    const removing = new Set((await beingRemoved(ctx, groupId)).keys());
    if (ending) removing.delete(ending);
    const { foldInEntry } = await import('@hushos/crypto/group-trust');
    const unlinked: string[] = [];
    for (const { userId, served, links } of await changedMembers(view, identities, removing)) {
        const entry = view.members.find((member) => member.userId === userId)!;
        if ((await foldInEntry(entry, served, links, 1)).needsCheck) unlinked.push(userId);
    }
    ctx.waitsForContinue?.(groupId, unlinked);
    return { unlinked };
}
async function listAndKeys(ctx: GroupContext, groupId: string) {
    const synced = await syncGroup(ctx, groupId);
    if (synced.status === 'wiped') return null;
    if (synced.status !== 'accepted') throw new Error('HushOS couldn’t check this right now.');
    return { view: synced.view, identities: await fetchIdentities(ctx, groupId) };
}

/* The worker's refusal to seal to keys other than the ones an entry names (NOT_LISTED in packages/crypto's groups.ts). */
const NOT_LISTED = 'This person’s keys are not the ones on the group’s member list.';

/*
 * This account's own new keys on the family's list, with whoever has to go with them (foldInCalls),
 * for what only counts under the keys its entry names (an invitation): nothing where they are there
 * already.
 */
export function listOwnKeys(ctx: GroupContext, groupId: string) {
    return ctx.lock(groupId, async () => {
        for (let listing = 0; listing < LISTINGS; listing++) {
            const sync = await syncLocked(ctx, groupId);
            if (sync.status !== 'accepted') return;
            const identities = await fetchIdentities(ctx, groupId);
            const owed = owedKeys(await ctx.api.group(groupId));
            const others = sync.view.members
                .map((member) => member.userId)
                .filter((userId) => userId !== ctx.userId);
            const own = await changedMembers(sync.view, identities, new Set(others));
            if (own.length === 0) return;
            const except = new Set(others.filter((userId) => !owed.has(userId)));
            if (!(await listNewKeys(ctx, groupId, sync.view, identities, except, owed))) return;
        }
    });
}

/* How often a list of new keys is made again after another change got ahead of it. */
const LISTINGS = 3;

/* Who is owed a folder's key, as route 3 says. */
export function owedKeys(detail: { due?: { grants: { userId: string }[] } | null }) {
    return new Set(detail.due?.grants.map((grant) => grant.userId));
}

/*
 * Whoever is owed the key of a folder that `body` neither replaces the key of nor deletes. With new
 * keys the list doesn't name, nobody can be given it before they are listed: the server never takes the
 * call, and kept, it would hold up every change after it.
 */
function stillOwed(
    detail: { due?: { grants: { workspaceId: string; userId: string }[] } | null },
    body: Partial<RosterCallBody>,
    op: GroupStageOp,
) {
    const settled = new Set([
        ...(body.rotations ?? []).map((rotation) => rotation.workspaceId),
        ...(body.rotation ? [body.rotation.workspaceId] : []),
        ...(op.kind === 'retire' ? [op.workspaceId] : []),
    ]);
    const owed = (detail.due?.grants ?? []).filter(({ workspaceId }) => !settled.has(workspaceId));
    return new Set(owed.map((grant) => grant.userId));
}

/* The family's page offers Continue for whoever it waits for: until then the server takes no other list. */
export class ContinueFirst extends Error {
    override name = 'ContinueFirst';
    constructor() {
        super('Someone’s account changed. Press Continue first, then try again.');
    }
}

/* floor(256 grants a call / 50 folders at most): everyone's folded-in keys fit, and five seals do. */
export const FOLD_IN_PER_CALL = 5;

/*
 * Who goes in which call: this account in the first, since a later one is signed with the keys its
 * fold-in names, and with it whoever is `owed` a folder's key. The server takes no member list
 * while one is owed to somebody the call has none for, and it can be sealed to the listed keys alone.
 */
export function foldInCalls<T>(
    ctx: GroupContext,
    people: readonly T[],
    id: (person: T) => string,
    owed: ReadonlySet<string>,
) {
    const own = people.filter((person) => id(person) === ctx.userId);
    const others = people.filter((person) => id(person) !== ctx.userId);
    const first = [...own, ...others.filter((person) => owed.has(id(person)))];
    const rest = others.filter((person) => !owed.has(id(person)));
    const beside = Math.max(0, FOLD_IN_PER_CALL - first.length);
    const calls = [[...first, ...rest.slice(0, beside)]];
    for (let at = beside; at < rest.length; at += FOLD_IN_PER_CALL)
        calls.push(rest.slice(at, at + FOLD_IN_PER_CALL));
    return calls.filter((call) => call.length > 0);
}

/*
 * More new keys than a call has grants for (`members`, each owed every folder's present key): the list takes
 * everyone's at once and gives every folder a new key, as Continue does. The grants of a new key that
 * don't fit go after it, which a present one's can't. Null where they fit.
 */
export async function allNewKeys(
    ctx: GroupContext,
    groupId: string,
    view: GroupView,
    identities: Awaited<ReturnType<typeof fetchIdentities>>,
    members: readonly FoldInMember[],
) {
    if (!ctx.rotations || !tooManyKeys(view, members.length)) return null;
    const areas = Object.keys(view.areas).map((workspaceId) => ({ workspaceId, kinds: [] }));
    return {
        members: await changedMembers(view, identities, new Set()),
        rotations: await ctx.rotations.read(groupId, areas),
    };
}
/* Whether one call has too few grants for the present keys of every folder, to this many people. */
export const tooManyKeys = (view: GroupView, people: number) =>
    people * Object.keys(view.areas).length > MAX_GRANTS_PER_CALL;
/* Whose records those folders' new keys carry, asked before the call: only where it may come to that. */
export async function writersFor(ctx: GroupContext, groupId: string, people: number) {
    if (!ctx.rotations || people <= FOLD_IN_PER_CALL) return {};
    return { writers: await ctx.rotations.writers(groupId) };
}

export type FoldInMember = Extract<GroupStageOp, { kind: 'foldIn' }>['members'][number];

/* The active members, `except` left out, whose served keys are other ones than their entry names. */
export async function changedMembers(
    view: GroupView,
    identities: Awaited<ReturnType<typeof fetchIdentities>>,
    except: ReadonlySet<string>,
) {
    const changed: FoldInMember[] = [];
    for (const entry of view.members) {
        const member = identities.get(entry.userId);
        if (entry.status !== 'active' || except.has(entry.userId) || !member?.identity) continue;
        const [listed, now] = await Promise.all([
            entryCommitment(entry),
            pinKeysOfServed(member.identity, 'seen').then(keyCommitment, () => null),
        ]);
        if (listed !== null && now !== null && listed !== now)
            changed.push({ userId: entry.userId, served: member.identity, links: member.links });
    }
    return changed;
}

/*
 * Before a list takes in the new keys of `members`: none of them is somebody a removal kept here is
 * about (`RemovalFirst`). This account's own are signed for with the keys its old entry names, from
 * the history, by the identity those new ones are: opened here first, since another device may have
 * replaced it. Another one by now is no answer, so whatever asked waits.
 */
export async function takingKeys(
    ctx: GroupContext,
    groupId: string,
    members: readonly FoldInMember[],
) {
    const own = members.find((member) => member.userId === ctx.userId);
    if (own && (await ctx.openIdentity()).kemPublicKey !== own.served.kemPublicKey)
        throw new GroupApiError(NO_ANSWER, 0, null, null);
    const keys = own ? { history: (await ctx.identities()).history } : {};
    // Looked at last: one may be confirmed and kept, in any tab, while the keys are read.
    await noneBeingRemoved(ctx, groupId, members);
    return keys;
}

/* None of `members` is somebody a removal kept here is about (`RemovalFirst`, thrown). */
export async function noneBeingRemoved(
    ctx: GroupContext,
    groupId: string,
    members: readonly { userId: string }[],
) {
    const removing = await beingRemoved(ctx, groupId);
    const first = members.flatMap(({ userId }) => {
        const name = removing.get(userId);
        return name === undefined ? [] : [[userId, name] as const];
    });
    if (first.length > 0) throw new RemovalFirst(new Map(first));
}

/* Whose removal, kept here, has a signed call with no answer yet, by first name: that call goes again as it is. */
async function unanswered(ctx: GroupContext, groupId: string) {
    const removals = await keptRemovals(ctx, groupId);
    if (removals.length === 0) return new Map<string, string>();
    const { entries } = await loadOutbox(ctx, groupId);
    const waiting = removals.filter(({ userId, outboxId }) =>
        entries.some(
            ({ id, route }) =>
                id === outboxId || (route.kind === 'remove' && route.userId === userId),
        ),
    );
    return new Map(waiting.map(({ userId, first }) => [userId, first]));
}

/*
 * After a fold-in landed: the family key sealed again (route 9) to those of
 * `members` who still manage the family on the roster it made, under their
 * new keys. A manager let back in on a Continue over keys nobody checked has
 * lost the role on that roster (the worker's foldIn), so is sealed nothing.
 * Nor is anyone after a succession: the call itself carried its key's seals. Whose new keys
 * nobody vouched for (`needsCheck`) kept their entry, so is left out. Best effort: the fold-in
 * landed whatever stops this, and a manager it doesn't reach opens the seal they had.
 */
export async function resealFolded(
    ctx: GroupContext,
    staged: StageOutcome,
    members: readonly { userId: string; served: { kemPublicKey: string } }[],
) {
    if (staged.status !== 'sent' || staged.outcome.status !== 'landed') return;
    const { sync } = staged.outcome;
    if (sync?.status !== 'accepted') return;
    const { groupId, body } = staged.entry;
    if ((body as RosterCallBody).succession) return;
    const holders = members.filter(
        (member) =>
            member.userId !== ctx.userId &&
            !staged.needsCheck.includes(member.userId) &&
            sync.view.members.some(
                (entry) =>
                    entry.userId === member.userId &&
                    entry.status === 'active' &&
                    entry.roles.includes('members'),
            ),
    );
    if (holders.length === 0) return;
    try {
        const { seals } = await ctx.rpc('groupReseal', {
            groupId,
            holders: holders.map(({ userId, served }) => ({
                userId,
                kemPublicKey: served.kemPublicKey,
            })),
        });
        await ctx.api.putKeySeals(groupId, seals);
    } catch {
        // It stays landed.
    }
}
