/*
 * A date-only string parses as UTC midnight, so it must be formatted in UTC too:
 * in the visitor's zone it would read as the previous day west of Greenwich,
 * and the browser's text would no longer match the server's.
 */
export function formatDate(value: string) {
    return new Date(value).toLocaleDateString('en-GB', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        timeZone: 'UTC',
    });
}
