import { CryptoError } from '../primitives/errors';
import { decode } from '../primitives/keys';
import { openMetadata, openNodeKey, openPreviousRootKey, type NodeMetadata } from './drive';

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
    names: readonly { keyEpoch: number; metadataVersion: number; metadataEnvelope: Envelope }[];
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
        /* Every folder above the items as it is now, each with what is kept for it. */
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
    /* The most wrapped keys tried for one page: past it, what is left untried is treated as cut. */
    tries?: number;
};
export type KeptVerdict = { id: string; changeSeq: number } & (
    | { do: 'confirm' }
    | {
          do: 'repair';
          /*
           * Its present key isn't the right one. `back`: the right one is put back, by a move. False
           * in a family folder, when a key that was taken away leads to it: then only the key change
           * opens with it. `from`: the folders it was kept from. `out`: the folder it is in now will
           * never open, so it goes back to one of those, or to the top one.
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
     * or it is sealed in a format this client doesn't read.
     */
    | { do: 'wait'; for: 'folder' | 'key-change' | 'trash' | 'format' }
    /* Nothing here says which key is right, or no name opens. */
    | { do: 'stuck'; what: 'key' | 'name' }
);
/* A key of an item or a folder, as opened. `writes`: in a family folder, whether it may be put back. */
export type KeptKey = { key: Uint8Array; writes: boolean };
export type KeptOpened = {
    verdicts: KeptVerdict[];
    /* The right key of each item whose key goes back, and the name of each whose name does. */
    right: Map<string, KeptKey>;
    names: Map<string, NodeMetadata>;
    /* Every key any of the items and folders above them has had, by `keptRef`: a key change tries each. */
    keys: Map<string, KeptKey[]>;
};

/* About a second of work on a phone. A page of honest moves takes one for each wrapped key on it. */
export const KEPT_TRIES = 20_000;
const SUITE = 1;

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

export async function judgeKept(input: KeptInput): Promise<KeptOpened> {
    const { workspaceId, family, page } = input;
    const keys = new Map<string, KeptKey[]>();
    const wraps: Wrap[] = [];
    const under = new Map<string, Wrap[]>();
    const of = new Map<string, Wrap[]>();
    let left = input.tries ?? KEPT_TRIES;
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
            const envelope = decode(each.envelope, 72);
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
                throw new CryptoError('This folder’s keys changed. Reload to continue.');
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
     * Which keys a write may use in a family folder: those that lead up to its member list's top key,
     * through no key that a key change took away. Someone removed, with the server's help, could
     * plant anything under one of those.
     */
    if (!family) for (const held of keys.values()) for (const key of held) key.writes = true;
    else {
        const below = new Map<KeptKey, KeptKey[]>();
        for (const each of wraps)
            if (!each.previous)
                for (const { under: parent, to } of each.opened)
                    below.set(parent, [...(below.get(parent) ?? []), to]);
        const replaced = new Set<KeptKey>();
        for (const each of wraps) {
            const now = nodes.get(each.nodeId)?.node;
            if (now && now.keyEpoch !== each.keyEpoch)
                for (const { to } of each.opened) replaced.add(to);
        }
        const top = keys.get(keptRef(workspaceId, family.version))?.[0];
        const rising = top ? [top] : [];
        for (let next = rising.pop(); next; next = rising.pop()) {
            next.writes = true;
            for (const key of below.get(next) ?? [])
                if (
                    !key.writes &&
                    !replaced.has(key) &&
                    (next !== top || same(key.key, family.topKey))
                )
                    rising.push(key);
        }
    }

    /*
     * Where a key that isn't here may be missing, so that nothing under it can be called garbage: a
     * folder with no key at all, or with a wrap that didn't open under such a folder.
     */
    const closed = new Set<string>();
    for (const at of new Set([...under.keys(), ...of.keys()]))
        if (!keys.get(at) || (cut && of.get(at)?.some((each) => !each.opened.length)))
            closed.add(at);
    for (let before = -1; before !== closed.size;) {
        before = closed.size;
        for (const each of wraps)
            if (!each.opened.length && closed.has(keptRef(each.parentId, each.parentKeyEpoch)))
                closed.add(keptRef(each.nodeId, each.keyEpoch));
    }

    const read = async (node: KeptNode, envelope: Envelope, version: number, key: KeptKey) => {
        try {
            return await openMetadata(decode(envelope), key.key, {
                workspaceId,
                nodeId: node.id,
                metadataVersion: version,
            });
        } catch (error) {
            // Nothing this client reads, whatever the reason: a later format has a suite of its own.
            if (error instanceof CryptoError) return null;
            throw error;
        }
    };
    /* An item's names under its present epoch, its own last, each with the key that opens it. */
    type Name = { version: number; under: KeptKey; metadata: NodeMetadata };
    const namesRead = new Map<string, Name[]>();
    async function namesOf({ node, names: former }: KeptItem) {
        const done = namesRead.get(node.id);
        if (done) return done;
        const opened: Name[] = [];
        const rows = [node, ...former.filter((name) => name.keyEpoch === node.keyEpoch)].sort(
            (a, b) => a.metadataVersion - b.metadataVersion,
        );
        for (const row of rows)
            for (const key of keys.get(keptRef(node.id, node.keyEpoch)) ?? []) {
                const version = row.metadataVersion;
                const metadata = await read(node, row.metadataEnvelope, version, key);
                if (!metadata) continue;
                opened.push({ version, under: key, metadata });
                break;
            }
        namesRead.set(node.id, opened);
        return opened;
    }
    /*
     * Which of an item's keys is the one it was made with, or last given by a key change: the one its
     * oldest name is under. The first name replaced at an epoch is always kept, so whoever swapped
     * the key and renamed the item left that one behind. With no name to go by, the only key there is.
     */
    async function rightKey(item: KeptItem) {
        const held = keys.get(keptRef(item.node.id, item.node.keyEpoch)) ?? [];
        return (await namesOf(item))[0]?.under ?? (held.length === 1 ? held[0]! : null);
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
                // The top folder has nowhere to move anything out to.
                if (right ? key !== right : !key)
                    now = right || !item.node.parentId ? 'repaired-first' : 'never-opens';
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
        const unknown = own.some(
            ({ wrap: row }) =>
                !row.opened.length &&
                (cut || closed.has(keptRef(row.parentId, row.parentKeyEpoch))),
        );
        const opened = await namesOf(item);
        const goes = opened.at(-1);
        const named = goes?.version === node.metadataVersion;
        // The present key opens, every kept one that opens is the same key, and so does the name.
        if (now && held.length === 1 && !unknown && !item.needsNewKeys && named)
            return { ...id, do: 'confirm' };

        const folder = await standing(node.parentId);
        if (folder === 'format') return { ...id, do: 'wait', for: 'format' };
        if (folder === 'repaired-first') return { ...id, do: 'wait', for: 'folder' };
        if (folder === 'trash' || node.trashedAt) return { ...id, do: 'wait', for: 'trash' };
        const good = await rightKey(item);
        if (!good) return { ...id, do: 'stuck', what: 'key' };
        const out = folder === 'never-opens';
        const wrong = out || now !== good;
        if (out && !good.writes) return { ...id, do: 'stuck', what: 'key' };
        if (!goes && (!wrong || !good.writes)) return { ...id, do: 'stuck', what: 'name' };
        const renamed = goes && !(named && goes.under === good) ? goes : null;
        if (wrong) right.set(node.id, good);
        if (renamed) names.set(node.id, renamed.metadata);
        const otherKeys = held.length > 1 || unknown || item.needsNewKeys;
        const people = new Set(
            wrong || otherKeys ? own.map(({ by }) => by) : [node.metadataSigner?.id ?? null],
        );
        return {
            ...id,
            do: 'repair',
            key: wrong
                ? {
                      back: good.writes,
                      from: [
                          ...new Set(
                              own
                                  .filter(({ wrap: row }) =>
                                      row.opened.some(({ to }) => to === good),
                                  )
                                  .map(({ wrap: row }) => row.parentId),
                          ),
                      ].sort(),
                      out,
                  }
                : null,
            name: renamed?.version ?? null,
            newKeys: wrong || otherKeys,
            by: people.size === 1 ? [...people][0]! : null,
        };
    }
    const verdicts: KeptVerdict[] = [];
    for (const item of page.items) verdicts.push(await judge(item));
    return { verdicts, right, names, keys };
}
