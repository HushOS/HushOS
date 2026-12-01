/*
 * Who could already have opened or kept a file (docs/editing-design.md, section 2, "Redaction"):
 * the people and links the app knows of on it and the folders above it, or others it can't name
 * (someone else's share, a family folder). Imports nothing, so the lists that know it can say it
 * without fetching the image editor.
 */
export type WhoCanOpen =
    | { kind: 'known'; people: { id: string; name: string }[]; links: number }
    | { kind: 'others' };

/* The people on a file and every folder above it, once each, and the links on any of them. */
export function mergeAccess(
    entries: readonly ({ people: { id: string; name: string }[]; links: number } | undefined)[],
): WhoCanOpen {
    const people = new Map<string, { id: string; name: string }>();
    let links = 0;
    for (const entry of entries) {
        if (!entry) continue;
        for (const person of entry.people) people.set(person.id, person);
        links += entry.links;
    }
    return { kind: 'known', people: [...people.values()], links };
}
