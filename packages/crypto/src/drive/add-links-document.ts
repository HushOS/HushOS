import { bytesOf, uuid } from '../primitives/canonical';
import { CryptoError } from '../primitives/errors';
import { ambiguousJson } from './drive';

/*
 * What opens the files sent through a family's links, kept in the family's folder
 * (docs/editable-links-design.md 19): a sealed document of its own beside the folder's tags, so that
 * any member's device takes the files in, whoever made the link.
 *
 * `{"format":1,"links":{"<link>":["<folder>","<seed>","<blind>","<token>","<pin>"]}}`
 *
 * It is read and written inside the worker alone: a page hands the sealed row in and gets the next
 * one, an opened file or an address, never a seed. The Rust core has the same
 * (drive/add_links_document.rs), held to one set of cases (add-links-document-cases.json).
 */

export const ADD_LINKS_DOCUMENT = 'add-links';
/* A folder's: past it no link is made. What is above is for new addresses, which a manager may need. */
export const ADD_LINKS_MAX = 900;
export const ADD_LINKS_MAX_BYTES = 256 * 1024;

export const LINKS_LATER = 'Update HushOS to use this folder’s links.';
const TOO_MANY = 'Turn off a link first.';
const NO_ROOM = 'Add the waiting files first.';
const ALREADY_HERE = 'This link is already in the family’s folder.';

/* One link's: the folder it is on, and 32 bytes of each in base64url. */
export type AddLinkEntry = {
    nodeId: string;
    seed: string;
    blind: string;
    token: string;
    pin: string;
};
const FIELDS = ['nodeId', 'seed', 'blind', 'token', 'pin'] as const;
const same = (one: AddLinkEntry, other: AddLinkEntry) =>
    FIELDS.every((field) => one[field] === other[field]);
export type AddLinks = ReadonlyMap<string, AddLinkEntry>;
export type AddLinksDocument = {
    format: 1;
    links: Record<string, [string, string, string, string, string]>;
};
export const emptyAddLinks = (): AddLinksDocument => ({ format: 1, links: {} });

/*
 * The document's text as it opened. `later`: a newer app's, which is left as it is. Null for anything
 * else that isn't one: it opens nothing for anybody, and the next write replaces it. An entry that
 * isn't one is as if it weren't there, and keeps none beside it from opening.
 */
export function readAddLinks(text: string): AddLinks | 'later' | null {
    let said: unknown;
    try {
        said = JSON.parse(text);
    } catch {
        return null;
    }
    // What the core would read differently is refused alike.
    if (!isObject(said) || ambiguousJson(text)) return null;
    const { format, links } = said;
    if (Number.isSafeInteger(format) && (format as number) > 1) return 'later';
    if (format !== 1 || !isObject(links)) return null;
    const read = new Map<string, AddLinkEntry>();
    for (const [linkId, entry] of Object.entries(links)) {
        const checked = entryOf(entry);
        if (checked && isId(linkId)) read.set(linkId, checked);
    }
    return read;
}
const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
function holds(check: () => unknown) {
    try {
        check();
        return true;
    } catch {
        return false;
    }
}
const isId = (value: unknown) => holds(() => uuid(value, 'id'));
function entryOf(value: unknown): AddLinkEntry | null {
    if (!Array.isArray(value) || value.length !== FIELDS.length || !isId(value[0])) return null;
    const [nodeId, ...keys] = value as string[];
    if (!holds(() => keys.forEach((key) => bytesOf(key, 32, 'link key')))) return null;
    const [seed, blind, token, pin] = keys as [string, string, string, string];
    return { nodeId: nodeId!, seed, blind, token, pin };
}

/* As it is written, the links in the order of their ids: two devices write the same document. */
export function writeAddLinks(links: AddLinks): AddLinksDocument {
    const document = emptyAddLinks();
    for (const linkId of [...links.keys()].sort()) {
        const { nodeId, seed, blind, token, pin } = links.get(linkId)!;
        document.links[linkId] = [nodeId, seed, blind, token, pin];
    }
    return document;
}
/* All of it is ASCII, so its characters are its bytes. */
const bytesFor = (links: AddLinks) => JSON.stringify(writeAddLinks(links)).length;

/*
 * With a new link. The one held under an id stays what it is: refused when another is given for it.
 * `newAddress`: it takes the place of a link that is ended with it, whose files may still wait, so
 * only the room counts.
 */
export function addLink(
    links: AddLinks,
    linkId: string,
    entry: AddLinkEntry,
    newAddress = false,
): AddLinks {
    const held = links.get(linkId);
    if (held && same(held, entry)) return links;
    if (held) throw new CryptoError(ALREADY_HERE);
    if (!newAddress && links.size >= ADD_LINKS_MAX) throw new CryptoError(TOO_MANY);
    const next = new Map(links).set(linkId, entry);
    if (bytesFor(next) > ADD_LINKS_MAX_BYTES) throw new CryptoError(NO_ROOM);
    return next;
}

/* Without links that need it no more, as the server lists them. Never refused: it only gets shorter. */
export function pruneLinks(links: AddLinks, over: readonly string[]): AddLinks {
    const gone = new Set(over);
    const next = new Map([...links].filter(([linkId]) => !gone.has(linkId)));
    return next.size === links.size ? links : next;
}

/*
 * With what its maker's own record says of a link: missing here, or not what it was. Only that record
 * may change an entry. One the document has no room for stays out, and is put back once it has.
 */
export function putLinkBack(links: AddLinks, linkId: string, entry: AddLinkEntry): AddLinks {
    const held = links.get(linkId);
    if (held && same(held, entry)) return links;
    const next = new Map(links).set(linkId, entry);
    return !held && bytesFor(next) > ADD_LINKS_MAX_BYTES ? links : next;
}

/*
 * Both at once, as whoever tidies the list does: what goes leaves its room to what comes back, and
 * nothing that goes comes back.
 */
export function tidyLinks(
    links: AddLinks,
    over: readonly string[],
    back: readonly (readonly [string, AddLinkEntry])[],
): AddLinks {
    const gone = new Set(over);
    return back
        .filter(([linkId]) => !gone.has(linkId))
        .reduce(
            (next, [linkId, entry]) => putLinkBack(next, linkId, entry),
            pruneLinks(links, over),
        );
}
