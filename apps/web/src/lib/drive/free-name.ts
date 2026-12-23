import { NAME_MAX_CODE_POINTS } from '@hushos/drive/protocol';

/* A name before its ending, and the ending with its dot. */
export function splitName(name: string): [string, string] {
    const dot = name.lastIndexOf('.');
    // An ending so long that little would be left of the name is none.
    const ends = dot > 0 && Array.from(name.slice(dot)).length < NAME_MAX_CODE_POINTS / 2;
    return ends ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
}

/*
 * `name` with `mark(n)` before its ending, for the first n that isn't among `taken`: the name itself
 * is cut where the two would be longer than a name may be.
 */
function marked(name: string, taken: Set<string>, first: number, mark: (n: number) => string) {
    const lower = new Set(Array.from(taken, (entry) => entry.toLowerCase()));
    if (!lower.has(name.toLowerCase())) return name;
    const [base, ext] = splitName(name);
    for (let n = first; ; n++) {
        const end = `${mark(n)}${ext}`;
        const room = NAME_MAX_CODE_POINTS - Array.from(end).length;
        const candidate = `${Array.from(base).slice(0, room).join('')}${end}`;
        if (!lower.has(candidate.toLowerCase())) return candidate;
    }
}
/* The name a copy takes among `taken`: the original, else "name (copy)", "name (copy 2)", and so on. */
export const copyName = (name: string, taken: Set<string>) =>
    marked(name, taken, 1, (n) => (n > 1 ? ` (copy ${n})` : ' (copy)'));
/*
 * The names copies of these take, in that order. Neighbours that differ in their ending alone (a Live
 * Photo's picture and video) go on doing so: their name is how a folder tells whose video it is.
 */
export function copyNames(names: readonly string[], taken: ReadonlySet<string>) {
    const all = new Set(taken);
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
        // A name that is taken with one of the endings is with all of them.
        const held = new Set(all);
        if (endings.length > 1)
            for (const name of all) {
                const [stem, end] = splitName(name.toLowerCase());
                if (endings.includes(end)) for (const other of endings) held.add(stem + other);
            }
        const run = names.slice(given.length, given.length + endings.length);
        for (const name of run.map((one) => copyName(one, held))) {
            given.push(name);
            all.add(name);
        }
    }
    return given;
}
/* The name a second upload takes beside an existing one: "name (2).ext", "name (3).ext", and so on. */
export const nextName = (name: string, taken: Set<string>) =>
    marked(name, taken, 2, (n) => ` (${n})`);
