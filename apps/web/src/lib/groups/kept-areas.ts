import { sameSession, type GroupContext } from './context';
import type { AreaState } from './sync';

/*
 * The family folders' keys this device keeps, so the folders can be read at the next launch before
 * the server is asked (docs/family-fast-open-design.md 3.1). Written after a check was accepted and
 * settled, never before: what is kept is read back against the family guard and the member list, and
 * a key ahead of either opens nothing. The worker seals each under the account's key; what goes with
 * a removal, a leave or a deleted folder goes with the family's state (store.ts).
 */

/* What was sealed for each folder this session: the same key and name are not sealed again. */
const sealed = new Map<string, string>();

export async function keepAreas(
    ctx: Pick<GroupContext, 'userId' | 'rpc' | 'store' | 'session'>,
    groupId: string,
    /* The family's name, shown beside its folders before the server says it. */
    family: string,
    areas: readonly AreaState[],
) {
    const began = ctx.session?.();
    for (const { workspaceId, opened } of areas) {
        if (!opened) continue;
        const what = `${began}:${groupId}:${opened.version}:${family}`;
        const held = await ctx.store.keptKey(ctx.userId, workspaceId);
        if (held?.keyVersion === opened.version && sealed.get(workspaceId) === what) continue;
        const { envelope, keyVersion } = await ctx.rpc('groupKeepArea', {
            userId: ctx.userId,
            groupId,
            workspaceId,
            family,
        });
        sameSession(ctx, began);
        await ctx.store.putKey({
            userId: ctx.userId,
            groupId,
            workspaceId,
            keyVersion,
            envelope,
        });
        sealed.set(workspaceId, what);
    }
}
