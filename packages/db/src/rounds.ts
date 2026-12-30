import { eq } from 'drizzle-orm';
import { db } from './client';
import { driveRounds } from './schema';

/*
 * A round over all drives, or whatever else goes by a uuid, that may take the worker more than one run. A run begins
 * after the last one that had its turn, whichever worker that was, and ends where it began or when its time is up.
 * One whose turn takes all of the time has had it: it never stands before the others.
 *
 * Written down is only where a run stopped, after a full page or for want of time. One that gets round writes nothing.
 */
const FIRST = '00000000-0000-0000-0000-000000000000';
const LAST = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

export async function goRound(
    name: string,
    over: () => boolean,
    /* Those after `from` as far as `upTo`, in the order of their ids: some of them, and none only where there is none. */
    page: (from: string, upTo: string) => Promise<{ id: string; turn: () => Promise<void> }[]>,
) {
    const [row] = await db.select().from(driveRounds).where(eq(driveRounds.name, name));
    const began = row?.after ?? FIRST;
    let written = began;
    const stopAt = async (after: string) => {
        if (after === written) return;
        written = after;
        await db
            .insert(driveRounds)
            .values({ name, after })
            .onConflictDoUpdate({ target: driveRounds.name, set: { after } });
    };
    let last = began;
    for (const upTo of [LAST, began]) {
        if (upTo === began) last = FIRST;
        while (last < upTo) {
            if (over()) return stopAt(last);
            const some = await page(last, upTo);
            if (!some.length) break;
            // Whatever becomes of this run, the next one needn't look again at what had its turn.
            await stopAt(last);
            for (const { id, turn } of some) {
                if (over()) return stopAt(last);
                last = id;
                try {
                    await turn();
                } catch (error) {
                    // The run ends here, and the next one doesn't begin with what ended this one.
                    await stopAt(last);
                    throw error;
                }
            }
        }
    }
}
