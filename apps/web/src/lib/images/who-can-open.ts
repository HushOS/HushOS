/*
 * Who could already have opened or kept a file (docs/editing-design.md, section 2, "Redaction"):
 * the people and links the app knows of on it and the folders above it, or others it can't name
 * (someone else's share, a family folder). Imports nothing, so the lists that know it can say it
 * without fetching the image editor.
 */
export type WhoCanOpen =
    | { kind: 'known'; people: { id: string; name: string }[]; links: number }
    | { kind: 'others' };

/* Each shared item of one's own, from everything this person shares: who has it and how many links open it. */
export function accessIndex(mine: {
    shares: readonly { node: { id: string }; grantee: { id: string; name: string } }[];
    links: readonly { node: { id: string } }[];
}) {
    const index = new Map<string, { people: { id: string; name: string }[]; links: number }>();
    const entry = (id: string) => {
        let found = index.get(id);
        if (!found) index.set(id, (found = { people: [], links: 0 }));
        return found;
    };
    for (const share of mine.shares)
        entry(share.node.id).people.push({ id: share.grantee.id, name: share.grantee.name });
    for (const link of mine.links) entry(link.node.id).links++;
    return index;
}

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

/*
 * Who can open a file as a list knows it, or null when the list can't tell: the sharing index not
 * loaded (still on its way, or failed), or the folders above the file not all known. Null is never
 * "only you": the image editor then treats the file as possibly shared and asks.
 */
export function audience(known: {
    /* The sharing index answered. */
    ready: boolean;
    /* Every folder from the file up to the top is in `entries`' chain. */
    complete: boolean;
    /* What the index holds for the file and each folder above it. */
    entries: readonly ({ people: { id: string; name: string }[]; links: number } | undefined)[];
}): WhoCanOpen | null {
    if (!known.ready || !known.complete) return null;
    return mergeAccess(known.entries);
}
