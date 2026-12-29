import type { GroupContext } from './context';
import { sameSession } from './context';
import type { FamilyState, KeptKey, StateRow } from './store';
import type { AreaState } from './sync';

/*
 * What this device keeps of where the account stands with a family, opened and sealed by the worker
 * (store.ts StateRow), and the folders' keys beside it, for drawing a folder at the next launch
 * before the server is asked (docs/family-fast-open-design.md 3.1). The keys are there only while
 * the state lets the family show: each change that ends that writes none.
 */
type Sealing = Pick<GroupContext, 'userId' | 'rpc'>;
type Keeping = Sealing & Pick<GroupContext, 'store'>;

export const mayShow = (state: FamilyState | null) =>
    state?.membership === 'member' && state.trust === 'ok' && !state.leaving;

/* What the kept state says; null when there is none, or none this account sealed for this family: nothing shows then. */
export async function openState(ctx: Sealing, groupId: string, row: StateRow | null) {
    if (!row?.envelope) return null;
    const opened = await ctx.rpc('groupStoreOpen', {
        userId: ctx.userId,
        groupId,
        store: 'states',
        envelope: row.envelope,
    });
    return 'unreadable' in opened ? null : (opened.value as FamilyState);
}
/* `state` sealed, with those of `keys` whose folder it lets show. */
export async function sealState(
    ctx: Sealing,
    groupId: string,
    state: FamilyState,
    keys: readonly KeptKey[] = [],
) {
    const { envelope } = await ctx.rpc('groupStoreSeal', {
        userId: ctx.userId,
        groupId,
        store: 'states',
        value: state,
    });
    return {
        folders: Object.keys(state.folders),
        envelope,
        keys: mayShow(state)
            ? keys.filter(({ workspaceId }) => state.folders[workspaceId] === 'open')
            : [],
    };
}
export const familyState = async (ctx: Keeping, groupId: string): Promise<FamilyState | null> =>
    openState(ctx, groupId, await ctx.store.state(ctx.userId, groupId));
/*
 * How a family accepted in this tab stands by what this device keeps, for a check that got no answer:
 * another tab may have had one since. Null while nothing here says it is over, or that can't be read.
 */
export async function closedHere(
    ctx: Keeping,
    groupId: string,
): Promise<'ended' | 'refused' | null> {
    const row = await ctx.store.state(ctx.userId, groupId);
    // An accepted check leaves a record and a state: with neither, another tab wiped the family.
    if (!row) return (await ctx.store.chain(ctx.userId, groupId)) ? null : 'ended';
    // Closed while its state couldn't be sealed (closeState): an end and a fork look alike.
    if (!row.envelope) return 'refused';
    const state = await openState(ctx, groupId, row).catch((error: unknown) => {
        if (row.ended) return null;
        throw error;
    });
    if (state?.trust === 'suspended') return 'refused';
    // Noted whoever met it, a leave that found this account out of it already included (noteEnd). A
    // leave nobody answered notes none.
    return row.ended || state?.membership === 'removed' ? 'ended' : null;
}
/* A part of the family's state changed, where one is kept: a family never checked here has none. */
export function changeState(
    ctx: Keeping,
    groupId: string,
    part: (state: FamilyState) => Partial<FamilyState>,
) {
    return ctx.store.putState(ctx.userId, groupId, async (row) => {
        const state = await openState(ctx, groupId, row);
        return state && sealState(ctx, groupId, { ...state, ...part(state) }, row?.keys);
    });
}
/*
 * A change after which nothing of the family may show. Where it can't be sealed (the account was
 * locked meanwhile), what was sealed goes instead: that shows nothing either, and the next
 * accepted check writes the state anew.
 */
export function closeState(ctx: Keeping, groupId: string, part: Partial<FamilyState>) {
    return ctx.store.putState(ctx.userId, groupId, (row) => closed(ctx, groupId, part, row));
}
async function closed(
    ctx: Keeping,
    groupId: string,
    part: Partial<FamilyState>,
    row: StateRow | null,
): Promise<Pick<StateRow, 'folders' | 'envelope' | 'keys'> | null> {
    if (!row?.envelope) return null;
    try {
        const state = await openState(ctx, groupId, row);
        return state && (await sealState(ctx, groupId, { ...state, ...part }));
    } catch {
        return { folders: row.folders, envelope: null };
    }
}
/*
 * The stay in the family a row is of: `none` without a row. One from before stays had ids goes by the
 * family's, whether its end could be noted or not, so that end is one however often it is met.
 */
export const stayOf = (groupId: string, row: StateRow | null) =>
    row ? (row.stay ?? `before-ids:${groupId}`) : 'none';
/*
 * The same for a family that ended for this account, noted once a stay, whatever can be sealed. Where
 * nothing is held of a stay (it was wiped whole), nothing is noted. `only`: while it is still that stay,
 * for an end found by a check that may have begun before the last end and a return.
 */
export function noteEnd(ctx: Keeping, groupId: string, part: Partial<FamilyState>, only?: string) {
    return ctx.store.putState(ctx.userId, groupId, async (row) => {
        if (only !== undefined && stayOf(groupId, row) !== only) return null;
        if (!row && !(await ctx.store.chain(ctx.userId, groupId))) return null;
        const next = (await closed(ctx, groupId, part, row)) ?? row;
        return {
            folders: next?.folders ?? [],
            envelope: next?.envelope ?? null,
            keys: next?.keys ?? [],
            stay: row ? stayOf(groupId, row) : crypto.randomUUID(),
            ended: row?.ended ?? 'found',
        };
    });
}

/* The key each folder's was last sealed from here, and under which name: the same is not sealed again. */
const sealed = new Map<string, string>();
/*
 * The keys an accepted and settled check opened, kept for the next launch, with the family's name,
 * which the folders show before the server says it. Never before the check's state is written
 * (sync.ts keepState): a folder that state doesn't let show keeps none.
 */
export async function keepAreas(
    ctx: Keeping & Pick<GroupContext, 'session'>,
    groupId: string,
    family: string,
    areas: readonly AreaState[],
) {
    const began = ctx.session?.();
    const opened = areas.flatMap(({ workspaceId, opened: area }) =>
        area ? [{ workspaceId, version: area.version }] : [],
    );
    const named = (version: number) => `${began}:${groupId}:${version}:${family}`;
    return ctx.store.putState(ctx.userId, groupId, async (row) => {
        const kept = new Map(row?.keys?.map((key) => [key.workspaceId, key]));
        // Never over a later key, which another tab's check kept meanwhile.
        const due = opened.filter(({ workspaceId, version }) => {
            const held = kept.get(workspaceId)?.keyVersion ?? 0;
            return (
                held < version || (held === version && sealed.get(workspaceId) !== named(version))
            );
        });
        if (!row || !due.length) return null;
        const state = await openState(ctx, groupId, row);
        if (!state || !mayShow(state)) return null;
        for (const { workspaceId } of due) {
            if (state.folders[workspaceId] !== 'open') continue;
            const key = await ctx.rpc('groupKeepArea', {
                userId: ctx.userId,
                groupId,
                workspaceId,
                family,
            });
            kept.set(workspaceId, { workspaceId, ...key });
            sealed.set(workspaceId, named(key.keyVersion));
        }
        sameSession(ctx, began);
        return { folders: row.folders, envelope: row.envelope, keys: [...kept.values()] };
    });
}

/*
 * The families a launch may draw before the server is asked, by what this device kept: each one's
 * record and its folders' keys. A state that can't be read, whatever the reason (a lock came
 * between), lets nothing show.
 */
export async function drawable(ctx: Keeping) {
    const families = await Promise.all(
        (await ctx.store.kept(ctx.userId)).map(async ({ state: row, record }) => {
            const { groupId, keys = [] } = row;
            const state = await openState(ctx, groupId, row).catch(() => null);
            const areas = keys.filter(({ workspaceId }) => state?.folders[workspaceId] === 'open');
            return mayShow(state) && areas.length ? [{ groupId, record, areas }] : [];
        }),
    );
    return families.flat();
}
