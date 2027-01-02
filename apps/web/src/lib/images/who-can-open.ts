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
): Extract<WhoCanOpen, { kind: 'known' }> {
    const people = new Map<string, { id: string; name: string }>();
    let links = 0;
    for (const entry of entries) {
        if (!entry) continue;
        for (const person of entry.people) people.set(person.id, person);
        links += entry.links;
    }
    return { kind: 'known', people: [...people.values()], links };
}

type SharingClient = {
    workspace: { workspaceId: string } | undefined;
    sharingNow(file: FileAt): Promise<{
        above: readonly { id: string; parentId: string | null }[];
        mine: Parameters<typeof accessIndex>[0];
    }>;
};
type FileAt = { id: string; workspaceId: string; parentId: string | null };

/*
 * Who can open the file a save is about to write, as the server says now: itself, its folders and what
 * is shared, all asked for this save, never what a list last heard (another device may have shared it,
 * or moved a folder above it into a shared one). Someone else's share and a family folder are always
 * others'. Null when it can't be told: no answer, or folders that don't lead to the drive's top one.
 * Null is never "only you": the image editor then asks.
 */
export async function audienceNow(client: SharingClient, file: FileAt): Promise<WhoCanOpen | null> {
    if (!client.workspace) return null;
    if (file.workspaceId !== client.workspace.workspaceId) return { kind: 'others' };
    const { above, mine } = await client.sharingNow(file);
    let parent = file.parentId;
    for (const folder of above) {
        if (folder.id !== parent) return null;
        parent = folder.parentId;
    }
    if (parent !== null) return null;
    const index = accessIndex(mine);
    return mergeAccess([file, ...above].map(({ id }) => index.get(id)));
}
