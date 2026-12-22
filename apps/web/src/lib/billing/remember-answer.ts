/*
 * A yes or no read from somewhere slow, for every page to ask: the first askers wait for it, at
 * most `waitMs`; everyone after gets the last answer at once, while a new one is read behind them.
 * Unknown is no, and a read that fails leaves the answer as it was.
 */
export function rememberAnswer(read: () => Promise<boolean>, waitMs: number) {
    let answer = false;
    let first: Promise<unknown> | undefined;
    const refresh = async () => {
        try {
            answer = await read();
        } catch {
            // The last answer stands.
        }
    };
    return async () => {
        const reading = refresh();
        first ??= Promise.race([reading, new Promise((resolve) => setTimeout(resolve, waitMs))]);
        await first;
        return answer;
    };
}
