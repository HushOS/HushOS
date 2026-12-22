const CODE = /^[\w-]{1,64}$/;

/* A code's shape: the only one sign-up takes along. */
export const isInviteCode = (value: unknown): value is string =>
    typeof value === 'string' && CODE.test(value);

/*
 * The code in what someone typed or pasted at sign-up: a code as it is, or the one inside an
 * invite (/r/<code>), a creator's page (/go/<slug>) or a sign-up link (?ref=<code>), on its own
 * or with the message around it. Null when there is none. Letter case is the server's to ignore.
 */
export function inviteCodeIn(text: string): string | null {
    const typed = text.trim();
    if (CODE.test(typed)) return typed;
    const addresses = [...(typed.match(/https?:\/\/\S+/gi) ?? []), ...typed.split(/\s+/)];
    for (const address of addresses) {
        const code = codeInAddress(address.replace(/[^\w/-]+$/, ''));
        if (isInviteCode(code)) return code;
    }
    return null;
}

/* `address` may lack its scheme or its host: people copy it as the browser shows it. */
function codeInAddress(address: string): string | null {
    try {
        const url = new URL(address, 'https://hushos.invalid');
        const page = /\/(?:r|go)\/([^/]+)\/?$/i.exec(url.pathname);
        if (page) return decodeURIComponent(page[1]!);
        const ref = url.searchParams.get('ref');
        // The router writes a code of digits alone in quotes, to tell it from a number.
        return ref && /^".*"$/.test(ref) ? String(JSON.parse(ref)) : ref;
    } catch {
        return null;
    }
}
