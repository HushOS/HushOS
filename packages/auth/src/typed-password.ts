/*
 * A password as someone typed it, for an account it may have been made on two ways. Until December
 * 2026 the web's boxes held 128 characters, so a longer password pasted there was cut without a
 * word and the first 128 became the account's; the phones took the whole. Whoever types it now
 * can't know which, so it is tried as typed, and once more as the browser would have cut it.
 *
 * Only when the password itself is wrong, which the worker finds before the server is asked to
 * finish: a limit reached, a lost connection or a second step says nothing about the password.
 */

/* What the boxes held, and what every client cuts at: never the limit for a new password, which may move. */
const BOX_LENGTH = 128;

/* As a browser's `maxLength` cuts: by UTF-16 units, a character of two that doesn't fit left out whole. */
export function asBoxesHeld(password: string) {
    const last = password.charCodeAt(BOX_LENGTH - 1);
    const splits = last >= 0xd800 && last <= 0xdbff;
    return password.slice(0, splits ? BOX_LENGTH - 1 : BOX_LENGTH);
}

/*
 * Runs `exchange` (a start, the server's answer, a finish) with the password that opens the account,
 * and says which that was: everything after it in the same step uses `opened`, never what was typed.
 *
 * `heldFirst`, for an account already known to open with the cut one: each try that goes nowhere
 * counts with the server as a guess, so an owner who confirms often would be warned about themselves.
 */
export async function withTypedPassword<T>(
    typed: string,
    exchange: (password: string) => Promise<T>,
    heldFirst = false,
): Promise<{ opened: string; result: T }> {
    if (typed.length <= BOX_LENGTH) return { opened: typed, result: await exchange(typed) };
    const held = asBoxesHeld(typed);
    const [first, second] = heldFirst ? [held, typed] : [typed, held];
    try {
        return { opened: first, result: await exchange(first) };
    } catch (error) {
        if ((error as { wrongPassword?: unknown } | null)?.wrongPassword !== true) throw error;
        return { opened: second, result: await exchange(second) };
    }
}
