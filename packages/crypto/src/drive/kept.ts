import { CryptoError, UnopenedError } from '../primitives/errors';
import { decode } from '../primitives/keys';
import {
    CHUNK_TAG_BYTES,
    ENVELOPE_NONCE_BYTES,
    KEY_ENVELOPE_BYTES,
    METADATA_ENVELOPE_MAX_BYTES,
    openMetadata,
    openNodeKey,
    openPreviousRootKey,
    type NodeMetadata,
} from './drive';

/*
 * What the owner's device (a manager's, in a family folder) makes of the keys and names the server
 * kept when someone else's move or rename replaced them (docs/drive-design.md, "Envelopes kept after a
 * move or a rename"; KeptPage in packages/drive/src/api.ts). Pure: a page and the workspace's key in,
 * a verdict for each item out, and nothing is asked or sent. The session runs it where the keys are.
 *
 * The format and the rules are written down for the phones' twin beside the cases both are held to:
 * crates/hushos-core/fixtures/kept-cases.md and kept-cases.json.
 */

type Envelope = string;
type Person = { id: string } | null;
export type KeptNode = {
    id: string;
    parentId: string | null;
    keyEpoch: number;
    parentKeyEpoch: number;
    keyEnvelope: Envelope;
    prevKeyEnvelope: Envelope | null;
    prevKeyEpoch: number | null;
    prevParentKeyEpoch: number | null;
    metadataVersion: number;
    metadataEnvelope: Envelope;
    metadataSigner?: Person;
    /* A key change carried this name as it was: no key is tried on it (rule 9, kept-cases.md). */
    metadataUnopened?: boolean;
    trashedAt: string | null;
    changeSeq: number | null;
    envelopeSuite: number;
};
export type KeptItem = {
    node: KeptNode;
    needsNewKeys: boolean;
    keys: readonly {
        keyEpoch: number;
        keyEnvelope: Envelope;
        parentId: string;
        parentKeyEpoch: number;
        replacedBy: Person;
    }[];
    names: readonly {
        keyEpoch: number;
        metadataVersion: number;
        metadataEnvelope: Envelope;
        /* As `metadataUnopened`, for a name kept since. */
        unopened?: boolean;
    }[];
};
export type KeptInput = {
    workspaceId: string;
    /* Every version of the workspace's key this device has. */
    workspaceKeys: readonly { version: number; key: Uint8Array }[];
    /*
     * A family folder: the version it is written under, and its top folder's key as the family's
     * member list names it. Null for a personal drive.
     */
    family: { version: number; topKey: Uint8Array } | null;
    page: {
        items: readonly KeptItem[];
        /*
         * Every folder above the items as it is now, each with what is kept for it; and those the
         * items' kept keys are under, where they still have the key they had, with the ones above.
         */
        above: readonly KeptItem[];
        steps: readonly {
            nodeId: string;
            keyEpoch: number;
            keyEnvelope: Envelope;
            parentId: string | null;
            parentKeyEpoch: number;
            previous: boolean;
        }[];
        /* The server left steps out: there were too many. */
        cut: boolean;
    };
    /* Keys of folders found on an earlier page, tried as those found on this one (look.ts). */
    known?: readonly { nodeId: string; keyEpoch: number; keys: readonly Uint8Array[] }[];
    /* The most wrapped keys tried for one page: past it, what is left untried is treated as cut. */
    tries?: number;
};
export type KeptVerdict = { id: string; changeSeq: number } & (
    | { do: 'confirm' }
    | {
          do: 'repair';
          /*
           * Its present key isn't the right one, or doesn't open. `back`: the right one is put back,
           * by a move. False when nothing says which is right, or, in a family folder, when only a key
           * that was taken away leads to it: the key change opens what is there with each. `out`: the
           * folder it is in now will never open, so it goes to the top one. `from`: the folders it was
           * kept from, which may be shared with other people by now.
           */
          key: { back: boolean; from: string[]; out: boolean } | null;
          /* The metadata version of the name to seal again, when the present one doesn't open. */
          name: number | null;
          /* New keys after that; without them the item is confirmed once its name is back. */
          newKeys: boolean;
          /* The one person whose write replaced what goes back; null when it names several, or nobody. */
          by: string | null;
      }
    /*
     * Not now: a folder above it is repaired first; a key change has to finish; it is in the Trash;
     * it is sealed in a format this client doesn't read; or the page was too much, and the item has
     * to be asked for by itself.
     */
    | { do: 'wait'; for: 'folder' | 'key-change' | 'trash' | 'format' | 'alone' }
    /* Nothing here opens it, or its name. What is kept stays. */
    | { do: 'stuck'; what: 'key' | 'name' }
);
/* A key of an item or a folder, as opened. `writes`: in a family folder, whether it may be put back. */
export type KeptKey = { key: Uint8Array; writes: boolean };
export type KeptOpened = {
    verdicts: KeptVerdict[];
    /* The key to wrap or seal a name with for each repair that does either, and each name to seal. */
    right: Map<string, KeptKey>;
    names: Map<string, NodeMetadata>;
    /* Every key any of the items and folders above them has had, by `keptRef`: a key change tries each. */
    keys: Map<string, KeptKey[]>;
    /* Each one's present key, where it opens through the drive as it is now. */
    present: Map<string, KeptKey>;
    /* Nothing was left out of the page, and every wrap on it was tried. */
    whole: boolean;
    /*
     * Folders and items, by `keptRef`, that a key may be missing for here, so that nothing under one of
     * them is garbage for certain.
     */
    closed: ReadonlySet<string>;
};

/*
 * About a second of work on a phone; ten for an item asked for by itself. A page of honest moves takes
 * one for each wrapped key on it.
 */
export const KEPT_TRIES = 20_000;
export const KEPT_TRIES_ALONE = 200_000;
const SUITE = 1;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const keptRef = (nodeId: string, keyEpoch: number) => `${nodeId}:${keyEpoch}`;

type Wrap = {
    nodeId: string;
    keyEpoch: number;
    envelope: Envelope;
    /* The folder it is under, or the workspace for the top one, and the key's epoch there. */
    parentId: string;
    parentKeyEpoch: number;
    previous: boolean;
    /* Each key it opened to, and the key that opened it. */
    opened: { under: KeptKey; to: KeptKey }[];
    tried: Set<KeptKey>;
};

const same = (a: Uint8Array, b: Uint8Array) =>
    a.length === b.length && a.every((byte, at) => byte === b[at]);

/* A page refused whole: nothing is decided from it. */
export const refusePage = () => new CryptoError('This folder’s keys changed. Reload to continue.');

/*
 * What no honest server sends, and what nothing may be decided from: two rows for one item would have
 * the key of one confirmed at the change number of the other. Ids are compared as they are written,
 * so each has to be the lower-case UUID its envelopes are bound to.
 */
function checkPage({ workspaceId, page }: KeptInput) {
    const refuse = (when: boolean) => {
        if (when) throw refusePage();
    };
    const ids = (...values: (string | null)[]) =>
        refuse(values.some((value) => value !== null && !UUID.test(value)));
    const numbers = (...values: (number | null)[]) =>
        refuse(values.some((value) => !Number.isSafeInteger(value) || value! < 1));
    ids(workspaceId);
    const seen = new Set([workspaceId]);
    let tops = 0;
    for (const { node, keys, names } of [...page.items, ...page.above]) {
        ids(node.id, node.parentId);
        numbers(node.keyEpoch, node.parentKeyEpoch, node.metadataVersion, node.changeSeq);
        refuse(seen.has(node.id));
        seen.add(node.id);
        if (node.parentId === null) refuse(++tops > 1);
        for (const key of keys) {
            ids(key.parentId);
            numbers(key.keyEpoch, key.parentKeyEpoch);
            refuse(key.keyEpoch > node.keyEpoch);
        }
        const versions = new Set([node.metadataVersion]);
        for (const name of names) {
            numbers(name.keyEpoch, name.metadataVersion);
            refuse(name.metadataVersion > node.metadataVersion);
            refuse(versions.has(name.metadataVersion));
            versions.add(name.metadataVersion);
        }
    }
    for (const step of page.steps) {
        ids(step.nodeId, step.parentId);
        numbers(step.keyEpoch, step.parentKeyEpoch);
        refuse(step.nodeId === workspaceId);
    }
}

/*
 * A name as rule 9 has it open: the name, `unread` for one this app refuses for nothing but a later
 * app's attributes, or null for one that doesn't open, under another key or no name at all.
 */
export async function readName(
    at: { workspaceId: string; nodeId: string; metadataVersion: number },
    envelope: Envelope,
    key: Uint8Array,
): Promise<NodeMetadata | 'unread' | null> {
    let bytes: Uint8Array;
    try {
        bytes = decode(envelope);
    } catch {
        return null;
    }
    // No key opens what can't be an envelope of this suite at all.
    if (
        bytes.length <= ENVELOPE_NONCE_BYTES + CHUNK_TAG_BYTES ||
        bytes.length > METADATA_ENVELOPE_MAX_BYTES
    )
        return null;
    try {
        return await openMetadata(bytes, key, at);
    } catch (error) {
        // Under another key, or bytes that are no name at all. Anything else this client refuses
        // is a name it can't read (attributes of a later app's): there, and never written over.
        if (error instanceof UnopenedError) return null;
        if (error instanceof CryptoError) return 'unread';
        throw error;
    }
}

/* Throws a CryptoError for a page nothing may be decided from (`checkPage`, or another top folder's key). */
export async function judgeKept(input: KeptInput): Promise<KeptOpened> {
    checkPage(input);
    const { workspaceId, family, page } = input;
    const keys = new Map<string, KeptKey[]>();
    const wraps: Wrap[] = [];
    const under = new Map<string, Wrap[]>();
    const of = new Map<string, Wrap[]>();
    let left = input.tries ?? (page.items.length > 1 ? KEPT_TRIES : KEPT_TRIES_ALONE);
    let cut = page.cut;

    function wrap(
        nodeId: string,
        row: {
            keyEpoch: number;
            keyEnvelope: Envelope;
            parentId: string | null;
            parentKeyEpoch: number;
            previous?: boolean;
        },
    ) {
        const made: Wrap = {
            nodeId,
            keyEpoch: row.keyEpoch,
            envelope: row.keyEnvelope,
            parentId: row.parentId ?? workspaceId,
            parentKeyEpoch: row.parentKeyEpoch,
            previous: row.previous ?? false,
            opened: [],
            tried: new Set(),
        };
        wraps.push(made);
        for (const [index, at] of [
            [under, keptRef(made.parentId, made.parentKeyEpoch)],
            [of, keptRef(nodeId, made.keyEpoch)],
        ] as const) {
            const there = index.get(at);
            if (there) there.push(made);
            else index.set(at, [made]);
        }
        return made;
    }
    const nodes = new Map([...page.above, ...page.items].map((item) => [item.node.id, item]));
    const present = new Map<string, { now: Wrap; before: Wrap | null }>();
    const kept = new Map<string, { wrap: Wrap; by: string | null }[]>();
    for (const { node, keys: rows } of nodes.values()) {
        if (node.envelopeSuite !== SUITE) continue;
        present.set(node.id, {
            now: wrap(node.id, node),
            before:
                node.prevKeyEnvelope && node.prevKeyEpoch && node.prevParentKeyEpoch
                    ? wrap(node.id, {
                          keyEpoch: node.prevKeyEpoch,
                          keyEnvelope: node.prevKeyEnvelope,
                          parentId: node.parentId,
                          parentKeyEpoch: node.prevParentKeyEpoch,
                          previous: true,
                      })
                    : null,
        });
        kept.set(
            node.id,
            rows.map((row) => ({ wrap: wrap(node.id, row), by: row.replacedBy?.id ?? null })),
        );
    }
    for (const step of page.steps) wrap(step.nodeId, step);

    const found: { at: string; key: KeptKey }[] = [];
    /* The key as one object however many wraps open to it, so keys are compared as opened. */
    function hold(at: string, key: Uint8Array) {
        const held = keys.get(at) ?? [];
        const already = held.find((entry) => same(entry.key, key));
        if (already) {
            key.fill(0);
            return already;
        }
        const made = { key, writes: false };
        keys.set(at, [...held, made]);
        found.push({ at, key: made });
        return made;
    }
    async function open(each: Wrap, parent: KeptKey) {
        const already = each.opened.find((entry) => entry.under === parent);
        if (already) return already.to;
        if (each.tried.has(parent)) return null;
        if (left === 0) {
            cut = true;
            return null;
        }
        left--;
        each.tried.add(parent);
        const context = {
            workspaceId,
            nodeId: each.nodeId,
            parentId: each.parentId,
            parentKeyEpoch: each.parentKeyEpoch,
            keyEpoch: each.keyEpoch,
        };
        const opened = await (async () => {
            const envelope = decode(each.envelope, KEY_ENVELOPE_BYTES);
            // A family's top folder may seal its previous key under a label of its own.
            if (family && each.previous && each.parentId === workspaceId)
                return openPreviousRootKey(envelope, parent.key, context).catch(() =>
                    openNodeKey(envelope, parent.key, context),
                );
            return openNodeKey(envelope, parent.key, context);
        })().catch((error: unknown) => {
            if (error instanceof CryptoError) return null;
            throw error;
        });
        if (!opened) return null;
        const to = hold(keptRef(each.nodeId, each.keyEpoch), opened);
        each.opened.push({ under: parent, to });
        return to;
    }

    for (const { version, key } of input.workspaceKeys)
        hold(keptRef(workspaceId, version), key.slice());
    for (const { nodeId, keyEpoch, keys: before } of input.known ?? [])
        for (const key of before) hold(keptRef(nodeId, keyEpoch), key.slice());

    /*
     * First the drive as it is now, from the top down: each folder's present key, and during a key
     * change its previous one, opened by nothing but the present and previous keys above it.
     */
    const live = new Map<string, Map<number, KeptKey>>([
        [
            workspaceId,
            new Map(
                input.workspaceKeys.map(({ version }) => [
                    version,
                    keys.get(keptRef(workspaceId, version))![0]!,
                ]),
            ),
        ],
    ]);
    async function openNow(nodeId: string): Promise<Map<number, KeptKey>> {
        const done = live.get(nodeId);
        if (done) return done;
        const own = new Map<number, KeptKey>();
        // Before its parents: a page whose folders lead round opens nothing, rather than never ending.
        live.set(nodeId, own);
        const wrapped = present.get(nodeId);
        if (!wrapped) return own;
        const above = await openNow(wrapped.now.parentId);
        for (const each of [wrapped.before, wrapped.now]) {
            const parent = each && above.get(each.parentKeyEpoch);
            const key = parent && (await open(each, parent));
            if (!key) continue;
            // The family's member list decides its top folder's key, never an envelope.
            if (
                family &&
                each === wrapped.now &&
                each.parentId === workspaceId &&
                !same(key.key, family.topKey)
            )
                throw refusePage();
            own.set(each.keyEpoch, key);
        }
        return own;
    }
    for (const id of nodes.keys()) await openNow(id);

    /*
     * Then all of it, again from the top: every wrap under every key its folder has had, once each, so
     * folders that lead round in a circle are opened from outside it or not at all.
     */
    for (let next = found.shift(); next; next = found.shift())
        for (const each of under.get(next.at) ?? []) await open(each, next.key);

    /*
     * Which keys a write may use in a family folder. A folder's, only as it is now: its present wrap,
     * at its folder's present epoch, up to the key its member list names for the top one. An item's
     * own, present or kept, only when it opened under such a key. Nothing a step alone says counts:
     * someone whose access ended knows the key a folder had then, and with the server's help could
     * have made up what was kept under it.
     */
    if (!family) for (const held of keys.values()) for (const key of held) key.writes = true;
    else {
        const folderKeys = new Map<string, KeptKey | null>();
        const folderKey = (id: string): KeptKey | null => {
            const done = folderKeys.get(id);
            if (done !== undefined) return done;
            folderKeys.set(id, null);
            const node = nodes.get(id)?.node;
            const wrapped = node && present.get(id)?.now;
            if (!wrapped) return null;
            const parent =
                node.parentId === null
                    ? (keys.get(keptRef(workspaceId, family.version))?.[0] ?? null)
                    : folderKey(node.parentId);
            const epoch =
                node.parentId === null ? family.version : nodes.get(node.parentId)?.node.keyEpoch;
            const to =
                parent && epoch === node.parentKeyEpoch
                    ? wrapped.opened.find(({ under: by }) => by === parent)?.to
                    : undefined;
            if (to) folderKeys.set(id, to);
            return to ?? null;
        };
        for (const { node } of nodes.values()) {
            const own = folderKey(node.id);
            if (own) own.writes = true;
        }
        // A key is found at one epoch of its folder, so one opened under the present is at that epoch.
        for (const each of wraps) {
            const parent = nodes.has(each.parentId) ? folderKey(each.parentId) : null;
            if (!parent) continue;
            for (const { under: by, to } of each.opened) if (by === parent) to.writes = true;
        }
    }

    /*
     * Where a key that isn't here may be missing, so that nothing under it can be called garbage: a
     * folder with no key at all, or with a wrap that didn't open under such a folder.
     */
    const closed = new Set<string>();
    for (const at of new Set([...under.keys(), ...of.keys()])) if (!keys.get(at)) closed.add(at);
    for (let before = -1; before !== closed.size;) {
        before = closed.size;
        for (const each of wraps)
            if (!each.opened.length && closed.has(keptRef(each.parentId, each.parentKeyEpoch)))
                closed.add(keptRef(each.nodeId, each.keyEpoch));
    }

    /* An item's names under its present epoch, its own last, each with the key that opens it. */
    type Name = { version: number; under: KeptKey; metadata: NodeMetadata | 'unread' };
    const namesRead = new Map<string, Name[]>();
    async function namesOf({ node, names: former }: KeptItem) {
        const done = namesRead.get(node.id);
        if (done) return done;
        const opened: Name[] = [];
        const rows = [
            { ...node, unopened: node.metadataUnopened },
            ...former.filter((name) => name.keyEpoch === node.keyEpoch),
        ].sort((a, b) => a.metadataVersion - b.metadataVersion);
        for (const row of rows)
            for (const key of keys.get(keptRef(node.id, node.keyEpoch)) ?? []) {
                // Whoever sealed it may have had its key put in the item's place since.
                if (row.unopened) break;
                const version = row.metadataVersion;
                const at = { workspaceId, nodeId: node.id, metadataVersion: version };
                const metadata = await readName(at, row.metadataEnvelope, key.key);
                if (!metadata) continue;
                opened.push({ version, under: key, metadata });
                break;
            }
        namesRead.set(node.id, opened);
        return opened;
    }
    /*
     * Which of an item's keys is the one it was made with, or last given by a key change: the one its
     * oldest name at this epoch is under. Nobody but the owner can choose that one. Whoever made the
     * item, or changed its keys, sealed the name and the key together, and the first rename after that
     * leaves it kept, whoever sends it: the owner's device is let off only while the item has no
     * kept key, and then its key is the one it always had.
     *
     * Where that name doesn't open, no later one is asked: whoever swapped the key may have written
     * it. One key is then the only one there is, and of several none is called right. Nor is the one
     * there is, when the page was cut: the right one may be among what was left out.
     */
    async function rightKey(item: KeptItem) {
        const held = keys.get(keptRef(item.node.id, item.node.keyEpoch)) ?? [];
        const oldest = Math.min(
            item.node.metadataVersion,
            ...item.names
                .filter((name) => name.keyEpoch === item.node.keyEpoch)
                .map((name) => name.metadataVersion),
        );
        const witness = (await namesOf(item)).find(({ version }) => version === oldest);
        return witness?.under ?? (held.length === 1 && !cut ? held[0]! : null);
    }

    /* How it stands with the folder an item is in, from the top: the first one that isn't as it should be. */
    type Standing = 'good' | 'repaired-first' | 'never-opens' | 'trash' | 'format';
    const standings = new Map<string, Standing>();
    async function standing(nodeId: string | null): Promise<Standing> {
        if (nodeId === null) return 'good';
        const done = standings.get(nodeId);
        if (done) return done;
        const item = nodes.get(nodeId);
        // Not on the page, or in a circle: nothing is moved out of a folder nothing is known of.
        if (!item) return 'repaired-first';
        standings.set(nodeId, 'repaired-first');
        let now = await standing(item.node.parentId);
        if (now === 'good')
            if (item.node.envelopeSuite !== SUITE) now = 'format';
            else {
                const key = live.get(nodeId)!.get(item.node.keyEpoch);
                const right = await rightKey(item);
                // It has no key to be repaired with, for certain. And the top folder has nowhere to
                // move anything out to.
                const never =
                    !keys.get(keptRef(nodeId, item.node.keyEpoch)) &&
                    !cut &&
                    item.node.parentId !== null;
                if (right ? key !== right : !key) now = never ? 'never-opens' : 'repaired-first';
                else if (item.node.trashedAt) now = 'trash';
            }
        standings.set(nodeId, now);
        return now;
    }

    const right = new Map<string, KeptKey>();
    const names = new Map<string, NodeMetadata>();
    async function judge(item: KeptItem): Promise<KeptVerdict> {
        const { node } = item;
        const id = { id: node.id, changeSeq: node.changeSeq ?? 0 };
        if (node.envelopeSuite !== SUITE) return { ...id, do: 'wait', for: 'format' };
        const rows = kept.get(node.id)!;
        if (node.prevKeyEnvelope && rows.length) return { ...id, do: 'wait', for: 'key-change' };
        // A key from before a key change says nothing of the one it has now.
        const own = rows.filter(({ wrap: row }) => row.keyEpoch === node.keyEpoch);
        const held = keys.get(keptRef(node.id, node.keyEpoch)) ?? [];
        const now = live.get(node.id)!.get(node.keyEpoch);
        const unknown =
            cut ||
            own.some(
                ({ wrap: row }) =>
                    !row.opened.length && closed.has(keptRef(row.parentId, row.parentKeyEpoch)),
            );
        const opened = await namesOf(item);
        const newest = opened.at(-1);
        const unread = newest?.metadata === 'unread';
        const goes = unread ? undefined : newest;
        const named = goes?.version === node.metadataVersion;
        // A key change carried the name, and there is none to put in its place: nothing more to do.
        const carried = newest === undefined && node.metadataUnopened === true;
        // The present key opens, every kept one that opens is the same key, and so does the name.
        if (now && held.length === 1 && !unknown && !item.needsNewKeys && (named || carried))
            return { ...id, do: 'confirm' };

        const folder = await standing(node.parentId);
        if (folder === 'format') return { ...id, do: 'wait', for: 'format' };
        if (folder === 'repaired-first') return { ...id, do: 'wait', for: 'folder' };
        if (folder === 'trash' || node.trashedAt) return { ...id, do: 'wait', for: 'trash' };
        if (!held.length) return { ...id, do: 'stuck', what: 'key' };
        const good = await rightKey(item);
        const out = folder === 'never-opens';
        const back = good !== null && good.writes && (out || now !== good);
        // Out of there it needs a key to take along, and nothing says which.
        if (out && !back) return { ...id, do: 'stuck', what: 'key' };
        // What a name is sealed under: the item's key as it will be, or is.
        const under = back ? good : now;
        // A present name under another of its keys is opened by the key change, its writer kept.
        const renamed = named && (!back || goes.under === good) ? null : goes;
        if (renamed === undefined && !back && unread) return { ...id, do: 'wait', for: 'format' };
        // Its key, or a name, may be among what was left out: nothing is settled without them.
        if (renamed === undefined ? !back && cut : renamed && !under)
            return { ...id, do: 'stuck', what: 'name' };
        if (under) right.set(node.id, under);
        if (renamed) names.set(node.id, renamed.metadata as NodeMetadata);
        const otherKeys = held.length > 1 || unknown || item.needsNewKeys;
        const wrong = back || !now || (good !== null && now !== good);
        const people = new Set(
            wrong || otherKeys ? own.map(({ by }) => by) : [node.metadataSigner?.id ?? null],
        );
        return {
            ...id,
            do: 'repair',
            key: wrong
                ? {
                      back,
                      from: [
                          ...new Set(
                              own
                                  .filter(({ wrap: row }) =>
                                      row.opened.some(({ to }) => !good || to === good),
                                  )
                                  .map(({ wrap: row }) => row.parentId),
                          ),
                      ].sort(),
                      out,
                  }
                : null,
            name: renamed?.version ?? null,
            // With no name that opens, the key change carries the present one as it is. Left out of one,
            // an item whose key was swapped as well would keep whichever it has.
            newKeys: goes === undefined ? !unread : wrong || otherKeys,
            by: people.size === 1 ? [...people][0]! : null,
        };
    }
    const verdicts: KeptVerdict[] = [];
    // Nothing is confirmed, or repaired, from part of what is kept: each item is asked for by itself.
    for (const item of page.items)
        verdicts.push(
            cut && page.items.length > 1
                ? {
                      id: item.node.id,
                      changeSeq: item.node.changeSeq ?? 0,
                      do: 'wait',
                      for: 'alone',
                  }
                : await judge(item),
        );
    return {
        verdicts,
        right,
        names,
        keys,
        present: new Map(
            [...nodes.values()].flatMap(({ node }) => {
                const key = live.get(node.id)?.get(node.keyEpoch);
                return key ? [[node.id, key] as const] : [];
            }),
        ),
        whole: !cut,
        closed,
    };
}
