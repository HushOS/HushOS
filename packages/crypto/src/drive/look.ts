import { CryptoError } from '../primitives/errors';
import { decode } from '../primitives/keys';
import {
    KEY_ENVELOPE_BYTES,
    LEGACY_CONTENT_SUITE,
    openNodeKey,
    READABLE_CONTENT_SUITES,
    VERSION_ENVELOPE_BYTES,
    contentKeyContext,
    openEnvelopeBytes,
} from './drive';
import {
    judgeKept,
    keptRef,
    readName,
    type KeptInput,
    type KeptItem,
    type KeptNode,
    type KeptOpened,
} from './kept';

/*
 * What a key change does with items that failed in it (docs/drive-design.md, "Items that don't open in
 * a key change"). Pure, as judgeKept, whose opening it is: the server's look at those items and the
 * drive's key in, a verdict for each out.
 *
 * An item whose key opens gets new keys, each of its parts sealed again from the first of its keys that
 * opens it, else the newest kept name in its name's place, else the part carried as it is. One whose
 * key opens under nothing is frozen. The rules the twin is held to are beside the cases:
 * crates/hushos-core/fixtures/look-cases.md.
 */
type Envelope = string;
export type LookVersion = {
    id: string;
    objectId: string;
    contentSuite: number;
    contentKeyEnvelope: Envelope;
    /* A key change carried it: no key is tried. */
    unopened?: boolean;
    /* The writer's own envelope, where an earlier key change kept it. */
    origin?: Envelope | null;
};
export type LookItem = Omit<KeptItem, 'node'> & {
    node: KeptNode & { origin?: Envelope | null };
    versions: readonly LookVersion[];
    /* The name a member's batch replaced in this change, as it was: what a key given again seals. */
    nameBefore?: { metadataVersion: number; metadataEnvelope: Envelope } | null;
};
export type LookInput = Omit<KeptInput, 'page' | 'known'> & {
    page: Omit<KeptInput['page'], 'items'> & { items: readonly LookItem[] };
    /* Folders' keys from an earlier look in the same walk, and whether nothing was left out of it. */
    known?: readonly {
        nodeId: string;
        keyEpoch: number;
        keys: readonly Uint8Array[];
        whole: boolean;
    }[];
};
export type LookVerdict = { id: string; changeSeq: number } & (
    | {
          do: 'rekey';
          /*
           * Its present envelope opens for nobody and the one before it, kept while a key change runs,
           * does: it was given a dead key by that change, and gets another from its previous one.
           */
          again: boolean;
          /* `own`: sealed again. A number: the kept name of that version goes in its place. */
          name: 'own' | 'carried' | number;
          /* The versions that go along as they are. */
          carried: string[];
          /* One of those may open with a key that was left out: what is kept for the item stays. */
          partial: boolean;
      }
    /* `sure` unless something was left out that might have opened it. */
    | { do: 'freeze'; sure: boolean }
    /*
     * Not decided here: a later format, a version of the drive's key this device doesn't have, or no
     * key of its folder at the epoch it names.
     */
    | { do: 'wait'; for: 'format' | 'key' | 'folder' }
);
export type Looked = KeptOpened & {
    looks: LookVerdict[];
    /* The keys of each folder the items are or were wrapped under: for the next look (`known`). */
    folders: { nodeId: string; keyEpoch: number; keys: Uint8Array[]; whole: boolean }[];
    /* The items something was left out for, whatever was decided: a key they had may not be among those found. */
    cut: string[];
};
const SUITE = 1;

/* Whether a version's record opens under a key. */
async function versionOpens(
    at: { workspaceId: string; nodeId: string },
    version: LookVersion,
    envelope: Envelope,
    key: Uint8Array,
) {
    try {
        const bytes = decode(
            envelope,
            version.contentSuite === LEGACY_CONTENT_SUITE
                ? KEY_ENVELOPE_BYTES
                : VERSION_ENVELOPE_BYTES,
        );
        const context = contentKeyContext({
            ...at,
            versionId: version.id,
            objectId: version.objectId,
            suite: version.contentSuite,
        });
        (await openEnvelopeBytes(bytes, key, context)).fill(0);
        return true;
    } catch (error) {
        if (error instanceof CryptoError) return false;
        throw error;
    }
}

/*
 * The folders, each at one key epoch, that a wrap leads to from a version of the drive's key this
 * device doesn't have (an older one, of a family's): a key of them may be missing here. Not through a
 * top folder that opened some other way: its member list gives it one key for an epoch.
 */
function waitingForKeys({ workspaceKeys, page }: LookInput, opened: (at: string) => boolean) {
    const here = new Set(workspaceKeys.map(({ version }) => version));
    const inside = new Map<string, string[]>();
    const waits = new Set<string>();
    function wrap(at: string, parentId: string | null, parentKeyEpoch: number) {
        if (parentId === null) {
            if (!here.has(parentKeyEpoch) && !opened(at)) waits.add(at);
            return;
        }
        const under = keptRef(parentId, parentKeyEpoch);
        inside.set(under, [...(inside.get(under) ?? []), at]);
    }
    for (const { node, keys } of [...page.above, ...page.items]) {
        wrap(keptRef(node.id, node.keyEpoch), node.parentId, node.parentKeyEpoch);
        if (node.prevKeyEpoch && node.prevParentKeyEpoch)
            wrap(keptRef(node.id, node.prevKeyEpoch), node.parentId, node.prevParentKeyEpoch);
        for (const key of keys)
            wrap(keptRef(node.id, key.keyEpoch), key.parentId, key.parentKeyEpoch);
    }
    for (const step of page.steps)
        wrap(keptRef(step.nodeId, step.keyEpoch), step.parentId, step.parentKeyEpoch);
    // A set's walk takes in what is added on the way.
    for (const at of waits) for (const each of inside.get(at) ?? []) waits.add(each);
    return waits;
}

/* Throws as judgeKept does for a page nothing may be decided from. */
export async function judgeLook(input: LookInput): Promise<Looked> {
    const { workspaceId, page, known = [] } = input;
    const opened = await judgeKept({ ...input, known });
    const nodes = new Map([...page.above, ...page.items].map((item) => [item.node.id, item.node]));
    const keysOf = (nodeId: string, keyEpoch: number) =>
        (opened.keys.get(keptRef(nodeId, keyEpoch)) ?? []).map(({ key }) => key);
    const waits = waitingForKeys(input, (at) => (opened.keys.get(at) ?? []).length > 0);
    /*
     * Whether nothing was left out of what leads to a folder's keys, here or on the earlier look it came
     * from. What was found then still counts. But what is kept for a folder comes again once something at
     * or above it changed, so one that is on this page is no more whole than what was tried here.
     */
    const before = new Map(known.map((each) => [keptRef(each.nodeId, each.keyEpoch), each.whole]));
    const wholeAt = (nodeId: string, keyEpoch: number) =>
        (before.get(keptRef(nodeId, keyEpoch)) ?? opened.whole) &&
        (opened.whole || !nodes.has(nodeId));
    const wrapsOf = ({ node, keys }: LookItem) => [
        { nodeId: node.parentId, keyEpoch: node.parentKeyEpoch },
        ...(node.prevParentKeyEpoch
            ? [{ nodeId: node.parentId, keyEpoch: node.prevParentKeyEpoch }]
            : []),
        ...keys.map((key) => ({ nodeId: key.parentId, keyEpoch: key.parentKeyEpoch })),
    ];
    /* Those, and its folder's present key, which a released app wrapped under with another's label. */
    function placesOf(item: LookItem) {
        const folder = item.node.parentId === null ? undefined : nodes.get(item.node.parentId);
        return folder && folder.keyEpoch !== item.node.parentKeyEpoch
            ? [...wrapsOf(item), { nodeId: folder.id, keyEpoch: folder.keyEpoch }]
            : wrapsOf(item);
    }
    function newerAbove(node: KeptNode) {
        const seen = new Set<string>();
        for (let at: KeptNode | undefined = node; at && !seen.has(at.id);) {
            if (at.envelopeSuite !== SUITE) return true;
            seen.add(at.id);
            at = at.parentId === null ? undefined : nodes.get(at.parentId);
        }
        return false;
    }

    /* The item's key from its present envelope, opened with its folder's present key at the label it names. */
    async function relabeledKey(node: KeptNode, folder: KeptNode | undefined) {
        if (!folder || folder.keyEpoch === node.parentKeyEpoch) return null;
        for (const key of keysOf(folder.id, folder.keyEpoch))
            try {
                return await openNodeKey(decode(node.keyEnvelope, KEY_ENVELOPE_BYTES), key, {
                    workspaceId,
                    nodeId: node.id,
                    parentId: folder.id,
                    parentKeyEpoch: node.parentKeyEpoch,
                    keyEpoch: node.keyEpoch,
                });
            } catch (error) {
                if (!(error instanceof CryptoError)) throw error;
            }
        return null;
    }
    /* Whether a key opens an item's name and every version: nothing is carried for one found that way. */
    async function opensWhole({ node, versions }: LookItem, key: Uint8Array) {
        if (node.metadataUnopened) return false;
        const at = { workspaceId, nodeId: node.id, metadataVersion: node.metadataVersion };
        if (!(await readName(at, node.metadataEnvelope, key))) return false;
        for (const version of versions)
            if (
                version.unopened ||
                !(await versionOpens(
                    { workspaceId, nodeId: node.id },
                    version,
                    version.contentKeyEnvelope,
                    key,
                ))
            )
                return false;
        return true;
    }
    const cut: string[] = [];
    async function look(item: LookItem): Promise<LookVerdict> {
        const { node } = item;
        const id = { id: node.id, changeSeq: node.changeSeq ?? 0 };
        if (
            newerAbove(node) ||
            item.versions.some((each) => !READABLE_CONTENT_SUITES.includes(each.contentSuite))
        )
            return { ...id, do: 'wait', for: 'format' };
        const whole =
            opened.whole &&
            placesOf(item).every(
                ({ nodeId, keyEpoch }) => nodeId === null || wholeAt(nodeId, keyEpoch),
            );
        if (!whole) cut.push(node.id);
        const present = keysOf(node.id, node.keyEpoch);
        // Only a family has anyone but the owner send a batch.
        const dead =
            !present.length && node.prevKeyEpoch !== null ? keysOf(node.id, node.prevKeyEpoch) : [];
        const again = dead.length > 0;
        if (again && !input.family) return { ...id, do: 'wait', for: 'key' };
        let keys = again ? dead : present;
        // Wrapped under its folder's present key with the label of the one before, as a released app
        // once did: it counts only if its name and every version open with what that gives (rule 9).
        let [relabeled, recoverable] = [false, false];
        if (!keys.length && node.parentId !== null) {
            const found = await relabeledKey(node, nodes.get(node.parentId));
            recoverable = found !== null;
            if (found && (await opensWhole(item, found))) {
                keys = [found];
                relabeled = true;
            }
        }
        if (!keys.length) {
            if (
                wrapsOf(item).some(({ nodeId, keyEpoch }) =>
                    nodeId === null
                        ? !input.workspaceKeys.some(({ version }) => version === keyEpoch)
                        : waits.has(keptRef(nodeId, keyEpoch)),
                )
            )
                return { ...id, do: 'wait', for: 'key' };
            if (node.parentId === null) return { ...id, do: 'wait', for: 'folder' };
            const folder = nodes.get(node.parentId);
            // Certain only once its folder's present key was tried as well, whatever epoch it names, and
            // didn't open it: with its key there, a name or version that doesn't open is all that is wrong.
            const tried = folder !== undefined && keysOf(folder.id, folder.keyEpoch).length > 0;
            if (keysOf(node.parentId, node.parentKeyEpoch).length)
                return { ...id, do: 'freeze', sure: whole && tried && !recoverable };
            // A folder of it with no key at that epoch says nothing of what is wrapped under it, but
            // where that key is past finding: the folder opens, at a later epoch, and all there ever
            // was to that one is here and was tried.
            const past = whole && tried && folder!.keyEpoch > node.parentKeyEpoch;
            return past
                ? { ...id, do: 'freeze', sure: false }
                : { ...id, do: 'wait', for: 'folder' };
        }

        const at = { workspaceId, nodeId: node.id };
        const named = async (envelope: Envelope, metadataVersion: number) => {
            for (const key of keys)
                if (await readName({ ...at, metadataVersion }, envelope, key)) return true;
            return false;
        };
        let name: 'own' | 'carried' | number = 'carried';
        if (
            !node.metadataUnopened &&
            ((await named(node.metadataEnvelope, node.metadataVersion)) ||
                (again && node.origin && (await named(node.origin, node.metadataVersion))) ||
                (again &&
                    item.nameBefore?.metadataVersion === node.metadataVersion &&
                    (await named(item.nameBefore.metadataEnvelope, node.metadataVersion))))
        )
            name = 'own';
        else
            for (const kept of [...item.names]
                .filter((each) => each.keyEpoch === node.keyEpoch && !each.unopened)
                .sort((a, b) => b.metadataVersion - a.metadataVersion))
                if (await named(kept.metadataEnvelope, kept.metadataVersion)) {
                    name = kept.metadataVersion;
                    break;
                }
        const carried: string[] = [];
        for (const version of item.versions) {
            const envelopes = [
                version.contentKeyEnvelope,
                ...(again && version.origin ? [version.origin] : []),
            ];
            let opens = false;
            if (!version.unopened)
                for (const envelope of envelopes)
                    for (const key of keys)
                        opens ||= await versionOpens(at, version, envelope, key);
            if (!opens) carried.push(version.id);
        }
        const partial = !whole && (name === 'carried' || carried.length > 0);
        if (relabeled)
            return { ...id, do: 'rekey', again: false, name: 'own', carried: [], partial: false };
        return { ...id, do: 'rekey', again, name, carried, partial };
    }
    const looks: LookVerdict[] = [];
    for (const item of page.items) looks.push(await look(item));
    const folders = new Map(
        page.items.flatMap((item) =>
            placesOf(item).flatMap(({ nodeId, keyEpoch }) =>
                // Without a key, or with another that may be missing, it is looked at each time.
                nodeId === null ||
                !keysOf(nodeId, keyEpoch).length ||
                waits.has(keptRef(nodeId, keyEpoch))
                    ? []
                    : [
                          [
                              keptRef(nodeId, keyEpoch),
                              {
                                  nodeId,
                                  keyEpoch,
                                  keys: keysOf(nodeId, keyEpoch),
                                  whole: wholeAt(nodeId, keyEpoch),
                              },
                          ] as const,
                      ],
            ),
        ),
    );
    return { ...opened, looks, folders: [...folders.values()], cut };
}
