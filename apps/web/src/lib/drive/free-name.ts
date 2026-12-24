import { NAME_MAX_CODE_POINTS, nameKey } from '@hushos/drive/protocol';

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

const keys = (names: Iterable<string>) => {
    const held = new Set<string>();
    for (const name of names) held.add(nameKey(name));
    return held;
};

/* How long a name with its mark may be, before the longest of these endings. */
const roomFor = (endings: string[]) =>
    NAME_MAX_CODE_POINTS -
    endings.reduce((most, ending) => Math.max(most, Array.from(ending).length), 0);
/* `base` with the mark for `n`, cut to fit. 0 stands for the name as it is. */
function marked(base: string, mark: Mark, n: number, room: number) {
    if (!n) return base;
    const end = mark.of(n);
    return `${Array.from(base)
        .slice(0, room - end.length)
        .join('')}${end}`;
}
/*
 * The first number from `from` on whose name is free. `held`: the keys of what is taken. Taken with one of
 * `endings` is taken with all of them.
 */
function free(base: string, endings: string[], held: ReadonlySet<string>, mark: Mark, from = 0) {
    const room = roomFor(endings);
    for (let n = from; ; n = Math.max(n + 1, mark.first)) {
        const stem = marked(base, mark, n, room);
        if (!endings.some((ending) => held.has(nameKey(stem + ending)))) return n;
    }
}

/*
 * The names copies of these take, in that order: the original, else "name (copy)", "name (copy 2)", and so
 * on. Neighbours that differ in their ending alone (a Live Photo's picture and video) go on doing so: their
 * name is how a folder tells whose video it is. Tens of thousands may be named in one go, so what is taken
 * is gone through once, and a number that was taken isn't tried again.
 */
export function copyNames(names: readonly string[], taken: Iterable<string>) {
    const held = keys(taken);
    const reached = new Map<string, number>();
    const given: string[] = [];
    while (given.length < names.length) {
        const base = nameKey(splitName(names[given.length]!)[0]);
        const seen = new Set<string>();
        const run: [string, string][] = [];
        for (let at = given.length; at < names.length; at++) {
            const [stem, ending] = splitName(names[at]!);
            if (nameKey(stem) !== base || seen.has(nameKey(ending))) break;
            seen.add(nameKey(ending));
            run.push([stem, ending]);
        }
        const endings = run.map(([, ending]) => ending);
        // One number, and one cut, for all of them.
        const key = nameKey([base, ...endings].join('/'));
        const n = free(run[0]![0], endings, held, COPY, reached.get(key));
        reached.set(key, n);
        const room = roomFor(endings);
        for (const [stem, ending] of run) {
            const name = marked(stem, COPY, n, room) + ending;
            given.push(name);
            held.add(nameKey(name));
        }
    }
    return given;
}
/*
 * The names in a folder that things go into one after another, each beside what is there: "name (2).ext",
 * "name (3).ext", and so on. What is taken is gone through once, however many come.
 */
export function freeNames(taken: Iterable<string>) {
    const held = keys(taken);
    const reached = new Map<string, number>();
    return {
        next(name: string) {
            const [base, ending] = splitName(name);
            const n = free(base, [ending], held, NEXT, reached.get(nameKey(name)));
            reached.set(nameKey(name), n);
            const given = marked(base, NEXT, n, roomFor([ending])) + ending;
            held.add(nameKey(given));
            return given;
        },
        hold(name: string) {
            held.add(nameKey(name));
        },
    };
}
/* The same for one alone. */
export const nextName = (name: string, taken: Iterable<string>) => freeNames(taken).next(name);
