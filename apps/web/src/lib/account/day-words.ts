import { formatDay } from '@/lib/drive/drive';

/* The day something happened, for the end of a line: "today", "yesterday", then "13 Nov". */
export function dayWords(iso: string) {
    const now = new Date();
    const date = new Date(iso);
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    if (date.toDateString() === now.toDateString()) return 'today';
    if (date.toDateString() === yesterday.toDateString()) return 'yesterday';
    return formatDay(iso);
}
