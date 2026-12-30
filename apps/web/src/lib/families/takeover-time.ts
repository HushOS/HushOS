/*
 * From when a family's stand-in can take over, as the server gives it (`readyAt`): the day on the family's
 * page, the day and hour in a notice, in this browser's own time zone. Never counted here: it can move on.
 */
const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long' });
const hour = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });

export const takeoverDay = (readyAt: string) => day.format(new Date(readyAt));
export const takeoverTime = (readyAt: string) =>
    `${takeoverDay(readyAt)}, ${hour.format(new Date(readyAt))}`;
