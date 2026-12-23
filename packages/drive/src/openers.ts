import type { LinkView, ShareView } from './api';
import type { DriveNode } from './client';

/*
 * Who can open what arrives in a folder: the people it or a folder above it is shared with, and the links
 * on them (docs/photos-design.md 3.3). It decides whose names a person is shown before photos go there, so
 * a server that leaves somebody out must not make the list shorter: whoever the device's own sealed lists
 * name is on it too, with no share, which no yes covers and the phone asks about. The family whose folder
 * it is, is the caller's to add.
 *
 * A link that only lets others add files shows them nothing (docs/editable-links-design.md), so it isn't here.
 *
 * What neither side can tell: a share or link that was made and never noted, or one made by somebody whose
 * app hands the keys out another way.
 */
export type Opener = {
    kind: 'person' | 'link';
    id: string;
    /* A person's address, by the server's word; null for somebody only the device's list has. */
    email: string | null;
    /* A person's live shares, as the server names them. */
    shares: string[];
    /* Which side names it: the server, the device's own lists, or both. */
    served: boolean;
    noted: boolean;
};
/* An item and whom the device's own list has it shared with: an account's id, or `link:<id>`. */
export type Noted = { nodeId: string; grantee: string };

/*
 * The folder and all above it, by what the server answers now (`chain`, the drive's top folder first) and by
 * the copy of the tree the device has. Throws where the answer is of another folder, doesn't lead to the
 * top, or doesn't open: a folder that was
 * left out may be the shared one.
 */
export function foldersOver(
    asked: string,
    chain: readonly Pick<DriveNode, 'id' | 'parentId' | 'openError'>[],
    known: readonly Pick<DriveNode, 'id'>[],
): string[] {
    const path = [...chain].reverse();
    const whole =
        path[0]?.id === asked &&
        path.every(
            ({ parentId, openError }, at) => !openError && parentId === (path[at + 1]?.id ?? null),
        );
    if (!whole) throw new Error('Who can open this folder can’t be told.');
    return [...new Set([...path, ...known].map(({ id }) => id))];
}

export async function openersOf(
    folders: readonly string[],
    from: {
        shares(nodeId: string): Promise<Pick<ShareView, 'id' | 'grantee'>[]>;
        links(nodeId: string): Promise<Pick<LinkView, 'id' | 'ended'>[]>;
        /* The device's own list for this drive. It throws when it isn't to be gone by. */
        noted(): Promise<Noted[]>;
    },
): Promise<Opener[]> {
    const [noted, ...served] = await Promise.all([
        from.noted(),
        ...folders.map((id) => Promise.all([from.shares(id), from.links(id)])),
    ]);
    const openers = new Map<string, Opener>();
    const add = (
        by: 'served' | 'noted',
        kind: Opener['kind'],
        id: string,
        email: string | null = null,
        share?: string,
    ) => {
        const key = `${kind}:${id.toLowerCase()}`;
        const opener = openers.get(key) ?? {
            kind,
            id: id.toLowerCase(),
            email,
            shares: [],
            served: false,
            noted: false,
        };
        openers.set(key, opener);
        opener[by] = true;
        if (share) opener.shares.push(share);
    };
    for (const [shares, links] of served) {
        for (const { id, grantee } of shares)
            add('served', 'person', grantee.id, grantee.email, id);
        // One past its end opens nothing, and the server doesn't count it (audienceAt).
        for (const { id, ended } of links) if (!ended) add('served', 'link', id);
    }
    for (const { nodeId, grantee } of noted) {
        if (!folders.includes(nodeId)) continue;
        if (grantee.startsWith('link:')) add('noted', 'link', grantee.slice('link:'.length));
        else add('noted', 'person', grantee);
    }
    return [...openers.values()];
}

/* As the server spells one (audienceAt in packages/db/src/drive.ts). */
export const openerEntry = ({ kind, id }: Pick<Opener, 'kind' | 'id'>) => `${kind}:${id}`;
/*
 * What a request says of who can open a folder: everyone the server names, since that is what it is
 * held against, and the family whose folder it is.
 */
export const audienceSaid = (openers: readonly Opener[], groupId: string | null) => [
    ...openers.filter(({ served }) => served).map(openerEntry),
    ...(groupId ? [`family:${groupId}`] : []),
];
