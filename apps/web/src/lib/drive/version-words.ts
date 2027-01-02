import type { ShorterTimeView, VersionTimeView } from '@hushos/drive/api';
import type { VersionTime } from '@hushos/drive/protocol';
import { formatBytes, formatDay, formatTime, formatWhen } from '@/lib/drive/drive';

/* What the list of a file's versions and the setting for how long they stay say, in the same words. */

const DAY_MS = 86_400_000;

/* How long they may be kept, from the shortest. */
export const VERSION_TIMES: readonly VersionTime[] = ['30 days', '1 year', '10 years'];
/* What is kept now. */
export const countsNow = (time: Pick<VersionTimeView, 'chosen' | 'now'>) => time.now ?? time.chosen;
/* Whether `keep` deletes any, and so is asked about. One chosen a moment ago doesn't count yet: what is kept now would be lost. */
export const losesVersions = (time: Pick<VersionTimeView, 'chosen' | 'now'>, keep: VersionTime) =>
    VERSION_TIMES.indexOf(keep) < VERSION_TIMES.indexOf(countsNow(time));

/* What is kept, by the drive's time as it counts now: null where that can't be told. */
export function keptWords(time: VersionTimeView | undefined): string | null {
    if (!time?.now) return null;
    const rule = (keep: VersionTime) =>
        `ersions are kept for 30 days${keep === '30 days' ? '' : `, then one a month for ${keep}`}, while there’s room.`;
    if (time.goesAt) return `From ${formatDay(time.goesAt)}, v${rule('30 days')}`;
    if (time.changesAt) return `From ${formatDay(time.changesAt)}, v${rule(time.chosen)}`;
    return `V${rule(time.now)}`;
}

/* What a shorter time costs, before it is chosen. Without a figure where the server had none in time. */
export function shorterWords(keep: VersionTime, goes: ShorterTimeView['goes']) {
    const what = goes
        ? `${goes.versions.toLocaleString('en-US')} ${goes.versions === 1 ? 'version' : 'versions'}`
        : 'Versions';
    const size = goes && goes.bytes !== '0' ? `, ${formatBytes(goes.bytes)},` : '';
    return `${what} older than ${keep}${size} ${goes?.versions === 1 ? 'goes' : 'go'} from tomorrow. This can’t be undone.`;
}

/* The question before every earlier version of a file goes. */
export const deleteAllWords = (versions: number) =>
    versions === 1
        ? 'Delete the earlier version?'
        : `Delete ${versions.toLocaleString('en-US')} earlier versions?`;

type Stays = { until: string; atLeast: boolean } | null | undefined;
/* For a version's details. Null where nobody can say. */
export const staysWords = (stays: Stays) =>
    stays
        ? `Until ${formatDay(stays.until)}${stays.atLeast ? ' or longer' : ''}, while there’s room`
        : null;
const dayMonth = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
/* On its row only in its last week, and only where that is the day. */
export function goesWords(stays: Stays, now: number) {
    if (!stays || stays.atLeast) return null;
    const until = new Date(stays.until);
    return until.getTime() - now < 7 * DAY_MS ? `Goes ${dayMonth.format(until)}` : null;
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
/* The day alone, as a row says what it was restored from; its details say the time. "today", "30 Oct", "30 Oct 2025". */
export const dayListed = (iso: string) => formatWhen(iso, { lower: true }).split(',')[0]!;
/* "the version from today, 14:08", for what became of one. */
export const versionFrom = (iso: string) => `the version from ${whenExactly(iso, { lower: true })}`;
