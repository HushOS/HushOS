/*
 * The code in what someone typed or pasted at sign-up: a code as it is, or the one inside an
 * invite (/r/<code>), a creator's page (/go/<slug>) or a sign-up link (?ref=<code>), on its own
 * or with the message around it. Null when there is none. Letter case is the server's to ignore.
 */
export function inviteCodeIn(text: string): string | null {
    const typed = text.trim();
    if (/^[\w-]{1,64}$/.test(typed)) return typed;
    const link = /(?:\/(?:r|go)\/|[?&]ref=)([\w-]{1,64})(?![\w-])/i.exec(typed);
    return link?.[1] ?? null;
}
