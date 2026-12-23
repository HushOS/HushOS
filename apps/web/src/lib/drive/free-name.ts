import { NAME_MAX_CODE_POINTS } from '@hushos/drive/protocol';

/*
 * `name` with `mark(n)` before its ending, for the first n that isn't among `taken`: the name itself
 * is cut where the two would be longer than a name may be.
 */
function marked(name: string, taken: Set<string>, first: number, mark: (n: number) => string) {
    const lower = new Set(Array.from(taken, (entry) => entry.toLowerCase()));
    if (!lower.has(name.toLowerCase())) return name;
    const dot = name.lastIndexOf('.');
    // An ending so long that little would be left of the name is none.
    const ends = dot > 0 && Array.from(name.slice(dot)).length < NAME_MAX_CODE_POINTS / 2;
    const [base, ext] = ends ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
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
/* The name a second upload takes beside an existing one: "name (2).ext", "name (3).ext", and so on. */
export const nextName = (name: string, taken: Set<string>) =>
    marked(name, taken, 2, (n) => ` (${n})`);
