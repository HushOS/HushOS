/*
 * One tick of the family folders' background feed (lib/families/spaces.ts followAreas): every
 * folder with a built catalogue pulls its change feed into it. A folder whose feed answers that
 * it is not there (retired by a manager, or this person removed) is not a passing failure to
 * retry every tick while its old catalogue stays searchable: its family is checked again, once
 * per tick, and that answer prunes it (onFamilySynced). Kept free of the families layer so it is
 * tested on its own.
 */

type Followed = {
    userId: string;
    groupId: string;
    client: {
        catalogueState: { phase: string };
        catchUp(): Promise<void>;
    };
};

/* The feed's answers for a workspace this person no longer reaches. */
export function isMissingWorkspace(error: unknown) {
    const status = (error as { status?: unknown } | null)?.status;
    return status === 403 || status === 404 || status === 410;
}

export async function followOnce(
    areas: Iterable<Followed>,
    recheck: (userId: string, groupId: string) => Promise<void>,
    /* Whether to go on: false once the following stopped (a lock, a sign-out). */
    going: () => boolean = () => true,
) {
    const checked = new Set<string>();
    for (const area of areas) {
        if (!going()) return;
        if (area.client.catalogueState.phase !== 'ready') continue;
        try {
            await area.client.catchUp();
        } catch (error) {
            // Anything else is tried again on the next tick.
            if (!isMissingWorkspace(error) || checked.has(area.groupId)) continue;
            checked.add(area.groupId);
            await recheck(area.userId, area.groupId).catch(() => {});
        }
    }
}
