import type { VersionTimeView } from '@hushos/drive/api';
import type { VersionTime } from '@hushos/drive/protocol';
import { formatDay, formatTime, formatWhen } from '@/lib/drive/drive';

/* What the list of a file's versions and the setting for how long they stay say, in the same words. */

const DAY_MS = 86_400_000;

/*
 * What is kept, by the drive's time as it counts now: null where that can't be told. Without a plan age alone counts,
 * and nothing goes for space.
 */
export function keptWords(time: VersionTimeView | undefined): string | null {
    if (!time?.now) return null;
    const rule = (keep: VersionTime) =>
        `every version is kept for 30 days${keep === '30 days' ? '' : `, then one a month for ${keep}`}`;
    if (time.goesAt) return `From ${formatDay(time.goesAt)}, ${rule('30 days')}.`;
    if (time.changesAt)
        return `From ${formatDay(time.changesAt)}, ${rule(time.chosen)}, while there’s room.`;
    return `E${rule(time.now).slice(1)}${byAgeAlone(time) ? '' : ', while there’s room'}.`;
}
/* Something longer was chosen than counts: there is no plan. */
export const byAgeAlone = ({ now, chosen, changesAt }: VersionTimeView) =>
    now === '30 days' && chosen !== '30 days' && changesAt === null;

type Stays = { until: string; atLeast: boolean } | null | undefined;
/* For a version's details. Null where nobody can say. */
export function staysWords(stays: Stays, time: VersionTimeView | undefined) {
    if (!stays) return null;
    const until = `${stays.atLeast ? 'At least until' : 'Until'} ${formatDay(stays.until)}`;
    return time && byAgeAlone(time) ? until : `${until}, while there’s room`;
}
/* On its row only in its last week, and only where that is the day. */
export function goesWords(stays: Stays, now: number) {
    if (!stays || stays.atLeast) return null;
    return Date.parse(stays.until) - now < 7 * DAY_MS ? `Goes ${formatDay(stays.until)}` : null;
}

const month = new Intl.DateTimeFormat('en-GB', { month: 'long' });
const monthYear = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric' });
/* The day it stands under in the list, or past thirty days its month; and what its row then says of when. */
export function whenListed(iso: string, now: number): { under: string; at: string } {
    const date = new Date(iso);
    const today = new Date(now);
    const midnight = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    if (date.getTime() >= midnight) return { under: 'Today', at: formatTime(iso) };
    if (date.getTime() >= midnight - 30 * DAY_MS) {
        return { under: formatWhen(iso).split(',')[0]!, at: formatTime(iso) };
    }
    const sameYear = date.getFullYear() === today.getFullYear();
    return {
        under: (sameYear ? month : monthYear).format(date),
        at: `${formatDay(iso)}, ${formatTime(iso)}`,
    };
}
/* Always with its time: one day may hold many. "Yesterday, 10:40 AM". */
export function whenExactly(iso: string, options?: { lower: boolean }) {
    const when = formatWhen(iso, options);
    return when.includes(',') ? when : `${when}, ${formatTime(iso)}`;
}
/* "the version from today, 14:08", for what became of one. */
export const versionFrom = (iso: string) => `the version from ${whenExactly(iso, { lower: true })}`;
