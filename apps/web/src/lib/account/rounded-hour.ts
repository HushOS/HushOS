const HOUR_MS = 60 * 60_000;

/*
 * The latest moment a time the server rounded down to the hour can mean: the hour's end, or now. The
 * hour is UTC's, so where the clocks are half an hour off it (India) it can begin before midnight and
 * hold a moment after it, and the day it is shown as is then never one too early. Only for a rounded
 * time (when a device was last seen or added, when a method of two-step sign-in was last used): an
 * exact one would be moved.
 */
export function latestInHour(iso: string, now = new Date()) {
    const hour = Date.parse(iso);
    if (Number.isNaN(hour)) return iso;
    return new Date(Math.min(hour + HOUR_MS - 1, now.getTime())).toISOString();
}
