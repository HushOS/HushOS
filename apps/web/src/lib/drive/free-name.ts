import { NAME_MAX_CODE_POINTS } from '@hushos/drive/protocol';

/* A name before its ending, and the ending with its dot. */
export function splitName(name: string): [string, string] {
    const dot = name.lastIndexOf('.');
    // An ending so long that little would be left of the name is none.
    const ends = dot > 0 && Array.from(name.slice(dot)).length < NAME_MAX_CODE_POINTS / 2;
    return ends ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
}

type Mark = { first: number; of: (n: number) => string };
const COPY: Mark = { first: 1, of: (n) => (n > 1 ? ` (copy ${n})` : ' (copy)') };
const NEXT: Mark = { first: 2, of: (n) => ` (${n})` };
const lowered = (taken: Iterable<string>) => {
    const held = new Set<string>();
    for (const name of taken) held.add(name.toLowerCase());
    return held;
};

/*
 * `name` with a mark before its ending, for the first number from `from` on that is free: the name itself
 * is cut where the two would be longer than a name may be. `held`: what is taken, in lower case. Taken with
 * one of `endings` is taken with all of them. 0 stands for the name as it is.
 */
function free(name: string, held: ReadonlySet<string>, endings: string[], mark: Mark, from = 0) {
    const [base, ending] = splitName(name);
    const letters = Array.from(base);
    const room = NAME_MAX_CODE_POINTS - Array.from(ending).length;
    for (let n = from; ; n = Math.max(n + 1, mark.first)) {
        const end = n ? mark.of(n) : '';
        const stem = n ? `${letters.slice(0, room - end.length).join('')}${end}` : base;
        const lower = stem.toLowerCase();
        if (!endings.some((other) => held.has(lower + other))) return { name: stem + ending, n };
    }
}

/*
 * The names copies of these take, in that order: the original, else "name (copy)", "name (copy 2)", and so
 * on. Neighbours that differ in their ending alone (a Live Photo's picture and video) go on doing so: their
 * name is how a folder tells whose video it is. Tens of thousands may be named in one go, so what is taken
 * is gone through once, and a number that was taken isn't tried again.
 */
export function copyNames(names: readonly string[], taken: Iterable<string>) {
    const held = lowered(taken);
    const reached = new Map<string, number>();
    const given: string[] = [];
    while (given.length < names.length) {
        const [base, ending] = splitName(names[given.length]!.toLowerCase());
        const endings = [ending];
        for (;;) {
            const next = names[given.length + endings.length];
            const [stem, end] = next === undefined ? [] : splitName(next.toLowerCase());
            if (stem !== base || endings.includes(end!)) break;
            endings.push(end!);
        }
        // Each by what was taken before them all.
        const run = names.slice(given.length, given.length + endings.length).map((name) => {
            const key = [name.toLowerCase(), ...endings].join('/');
            const found = free(name, held, endings, COPY, reached.get(key));
            reached.set(key, found.n);
            return found.name;
        });
        for (const name of run) {
            given.push(name);
            held.add(name.toLowerCase());
        }
    }
    return given;
}
/* The name a second upload takes beside an existing one: "name (2).ext", "name (3).ext", and so on. */
export const nextName = (name: string, taken: Iterable<string>) =>
    free(name, lowered(taken), [splitName(name)[1].toLowerCase()], NEXT).name;
