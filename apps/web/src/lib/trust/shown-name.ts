/* The longest name a line shows, in characters. */
const MOST = 64;

/*
 * How a person's name and address are shown in a notice or a line about who wrote a file. They are their own words:
 * what is invisible or turns what follows it (Unicode's format characters) is dropped, and controls and runs of
 * spaces are one space. Null where nothing is left to show. The twins of the core's `shown_name` and
 * `shown_address` (notifications.rs), held to crates/hushos-core/fixtures/shown-names.json.
 */
export function shownName(name: string): string | null {
    const line = shownAddress(name);
    const characters = Array.from(line ?? '');
    if (characters.length <= MOST) return line;
    return `${characters
        .slice(0, MOST - 1)
        .join('')
        .trimEnd()}…`;
}

/* Whole, since it is what tells two people apart. */
export function shownAddress(address: string): string | null {
    const line = address
        .replace(/\p{Cf}/gu, '')
        .replace(/[\p{White_Space}\p{Cc}]+/gu, ' ')
        .replace(/^ | $/g, '');
    return line || null;
}
