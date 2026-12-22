import { bytesToHex } from '@noble/hashes/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { encryptKey } from '../primitives/aead';
import { decode, encode } from '../primitives/keys';
import {
    CONTENT_SUITE,
    contentKeyContext,
    metadataContext,
    rekeyEnvelope,
    sealMetadata,
    sealVersion,
    wrapNodeKey,
    wrapPreviousRootKey,
} from './drive';
import type { KeptInput, KeptItem } from './kept';
import type { LookInput, LookItem, LookVersion } from './look';
import type { ReplacedInput, ReplacedItem, ReplacedPart } from './replaced';

/*
 * A drive whose server keeps what moves and renames replace, by the rules of packages/db/src/kept.ts,
 * for the cases of scripts/kept-cases.ts and the tests: real envelopes, fake people. Only the tree
 * and the envelopes: what the real server refuses is the caller's to leave out.
 */
const digest = (label: string) => sha256(new TextEncoder().encode(`hushos kept ${label}`));
export function idOf(label: string) {
    const hex = bytesToHex(digest(`id ${label}`));
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
export const keyOf = (label: string) => digest(`key ${label}`);
export const garbage = (label: string, length = 72) => {
    const out = new Uint8Array(length);
    for (let at = 0; at < length; at += 32)
        out.set(digest(`garbage ${label} ${at}`).subarray(0, Math.min(32, length - at)), at);
    return encode(out);
};
export const [OWNER, CAROL, DAVE] = ['owner', 'carol', 'dave'].map(idOf) as [
    string,
    string,
    string,
];

type Step = KeptInput['page']['steps'][number];
type Key = KeptItem['keys'][number];
type Name = KeptItem['names'][number];
type Held = {
    id: string;
    parentId: string | null;
    /* The key its maker (or the last key change) gave it, and the key a device that saw the drive as it is has. */
    key: Uint8Array;
    nowKey: Uint8Array;
    keyEpoch: number;
    parentKeyEpoch: number;
    keyEnvelope: string;
    prev: { envelope: string; epoch: number; parentEpoch: number; key: Uint8Array } | null;
    metadataVersion: number;
    metadataEnvelope: string;
    signer: string;
    trashedAt: string | null;
    changeSeq: number;
    suite: number;
    /* `repaired`: put back by the owner. `frozen`: nothing opened it as a key change went by. */
    keys: (Key & { repaired: boolean; frozen?: boolean })[];
    names: Name[];
    /* A key change carried the name as it was, and the writer's own envelope kept beside a name. */
    unopened?: boolean;
    origin?: string;
    versions: LookVersion[];
    /* What the batches of members who don't manage the family replaced. */
    replaced: {
        keys: Omit<Key, 'replacedBy'>[];
        parts: (ReplacedPart & { replacedBy: string[] })[];
    };
};

export async function keptDrive(label: string, options: { family?: boolean } = {}) {
    const workspaceId = idOf(`${label} drive`);
    const workspaceKeys = [{ version: 1, key: keyOf(`${label} drive 1`) }];
    const nodes = new Map<string, Held>();
    const steps = new Map<string, Step>();
    const replacedSteps = new Map<string, Step>();
    let seq = 0;
    let epoch = 0;

    const versionKey = (version: number) =>
        workspaceKeys.find((entry) => entry.version === version)!.key;
    /* A key as it is wrapped at one of its folder's epochs, under the key a device has for that folder. */
    const under = (parent: Held | null, at: number) =>
        parent === null
            ? versionKey(at)
            : at === parent.keyEpoch
              ? parent.nowKey
              : parent.prev!.key;
    const wrap = async (
        node: { id: string; keyEpoch: number },
        key: Uint8Array,
        parent: Held | null,
        at = parent?.keyEpoch ?? workspaceKeys.at(-1)!.version,
        folderKey = under(parent, at),
    ) =>
        encode(
            await wrapNodeKey(key, folderKey, {
                workspaceId,
                nodeId: node.id,
                parentId: parent?.id ?? workspaceId,
                parentKeyEpoch: at,
                keyEpoch: node.keyEpoch,
            }),
        );
    /* A name sealed as every app seals it, or `text` as it is, which another app could have written. */
    const named = async (
        id: string,
        key: Uint8Array,
        metadataVersion: number,
        name: string | { text: string },
    ) => {
        const context = { workspaceId, nodeId: id, metadataVersion };
        if (typeof name === 'string')
            return encode(
                await sealMetadata({ name, mime: null, size: null, modified: null }, key, context),
            );
        const nonce = crypto.getRandomValues(new Uint8Array(24));
        const text = new TextEncoder().encode(name.text.padEnd(64));
        const sealed = await encryptKey(text, key, nonce, metadataContext(context));
        return encode(Uint8Array.of(...nonce, ...sealed));
    };
    const parentOf = (node: Held) => (node.parentId ? nodes.get(node.parentId)! : null);

    async function make(
        name: string,
        parent: Held | null,
        made: { by?: string; envelope?: string } = {},
    ) {
        const id = idOf(`${label} ${name}`);
        const key = keyOf(`${label} ${name}`);
        const keyEpoch = ++epoch;
        const node: Held = {
            id,
            parentId: parent?.id ?? null,
            key,
            nowKey: key,
            keyEpoch,
            parentKeyEpoch: parent?.keyEpoch ?? workspaceKeys.at(-1)!.version,
            keyEnvelope: made.envelope ?? (await wrap({ id, keyEpoch }, key, parent)),
            prev: null,
            metadataVersion: 1,
            metadataEnvelope: await named(id, key, 1, name),
            signer: made.by ?? OWNER,
            trashedAt: null,
            changeSeq: ++seq,
            suite: 1,
            keys: [],
            names: [],
            versions: [],
            replaced: { keys: [], parts: [] },
        };
        nodes.set(id, node);
        return node;
    }
    const keepStep = (step: Step, into: typeof steps) =>
        into.set(
            [
                step.nodeId,
                step.keyEpoch,
                step.keyEnvelope,
                step.parentId,
                step.parentKeyEpoch,
            ].join(),
            step,
        );
    /* keepSteps: every wrap above a kept key, at the epochs its child names. */
    function keepPath(node: Held, into = steps) {
        let epochs = new Set([node.parentKeyEpoch]);
        for (let folder = parentOf(node); folder; folder = parentOf(folder)) {
            const { id: nodeId, parentId } = folder;
            const next = new Set<number>();
            if (epochs.has(folder.keyEpoch)) {
                const { keyEpoch, keyEnvelope, parentKeyEpoch } = folder;
                keepStep(
                    {
                        nodeId,
                        keyEpoch,
                        keyEnvelope,
                        parentId,
                        parentKeyEpoch,
                        previous: false,
                    },
                    into,
                );
                next.add(parentKeyEpoch);
            }
            if (folder.prev && epochs.has(folder.prev.epoch)) {
                const { envelope: keyEnvelope, epoch: keyEpoch, parentEpoch } = folder.prev;
                keepStep(
                    {
                        nodeId,
                        keyEpoch,
                        keyEnvelope,
                        parentId,
                        parentKeyEpoch: parentEpoch,
                        previous: true,
                    },
                    into,
                );
                next.add(parentEpoch);
            }
            for (const key of folder.keys)
                if (epochs.has(key.keyEpoch))
                    keepStep(
                        {
                            nodeId,
                            keyEpoch: key.keyEpoch,
                            keyEnvelope: key.keyEnvelope,
                            parentId: key.parentId,
                            parentKeyEpoch: key.parentKeyEpoch,
                            previous: false,
                        },
                        into,
                    );
            epochs = next;
        }
    }
    /*
     * A move as someone sends it: an honest one wraps the key the drive shows now. `key` wraps
     * another, `envelope` sends those bytes whatever they are. `seen` is the owner's device naming
     * the item's change number.
     */
    async function move(
        node: Held,
        to: Held,
        sent: {
            by?: string;
            key?: Uint8Array;
            envelope?: string;
            seen?: boolean;
            sameKey?: boolean;
        } = {},
    ) {
        const by = sent.by ?? CAROL;
        const theirs = by === OWNER;
        if (!(theirs && sent.seen && !node.keys.some((key) => key.keyEpoch === node.keyEpoch))) {
            keepPath(node);
            node.keys.push({
                keyEpoch: node.keyEpoch,
                keyEnvelope: node.keyEnvelope,
                parentId: node.parentId!,
                parentKeyEpoch: node.parentKeyEpoch,
                replacedBy: { id: by },
                repaired: theirs && !!sent.seen && !sent.sameKey,
            });
        }
        node.nowKey = sent.key ?? node.nowKey;
        node.keyEnvelope = sent.envelope ?? (await wrap(node, node.nowKey, to));
        node.parentId = to.id;
        node.parentKeyEpoch = to.keyEpoch;
        node.changeSeq = ++seq;
    }
    async function rename(
        node: Held,
        sent: { by?: string; name?: string; key?: Uint8Array; envelope?: string; seen?: boolean },
    ) {
        const by = sent.by ?? CAROL;
        const { keyEpoch, metadataVersion, metadataEnvelope } = node;
        if (
            !(by === OWNER && sent.seen) &&
            (node.signer !== by || !node.names.some((name) => name.keyEpoch === keyEpoch))
        )
            node.names.push({
                keyEpoch,
                metadataVersion,
                metadataEnvelope,
                ...(node.unopened ? { unopened: true } : {}),
            });
        delete node.unopened;
        node.metadataVersion++;
        node.metadataEnvelope =
            sent.envelope ??
            (await named(
                node.id,
                sent.key ?? node.nowKey,
                node.metadataVersion,
                sent.name ?? 'new',
            ));
        node.signer = by;
        node.changeSeq = ++seq;
    }
    /* One item of a key change that hasn't finished: new keys for it, its children still under the old. */
    async function rekey(node: Held) {
        const before = node.prev;
        node.prev = {
            envelope: node.keyEnvelope,
            epoch: node.keyEpoch,
            parentEpoch: node.parentKeyEpoch,
            key: node.nowKey,
        };
        if (before) throw new Error('It was re-keyed already.');
        node.keyEpoch = ++epoch;
        node.key = node.nowKey = keyOf(`${label} ${node.id} ${epoch}`);
        const parent = parentOf(node);
        node.parentKeyEpoch = parent?.keyEpoch ?? workspaceKeys.at(-1)!.version;
        node.keyEnvelope = await wrap(node, node.key, parent);
        node.metadataEnvelope = await named(node.id, node.key, node.metadataVersion, 'rekeyed');
        node.names = [];
        node.changeSeq = ++seq;
    }
    /* A family's own key change: a new version of the drive's key, and its top folder re-keyed under it. */
    async function rekeyFamily(top: Held) {
        const version = workspaceKeys.length + 1;
        workspaceKeys.push({ version, key: keyOf(`${label} drive ${version}`) });
        await rekey(top);
        top.prev!.parentEpoch = version;
        top.prev!.envelope = encode(
            await wrapPreviousRootKey(top.prev!.key, versionKey(version), {
                workspaceId,
                nodeId: top.id,
                parentId: workspaceId,
                parentKeyEpoch: version,
                keyEpoch: top.prev!.epoch,
            }),
        );
    }
    /* A key change of an item and all in it, to its end: every key fresh, and nothing kept. */
    async function change(node: Held) {
        node.prev = null;
        await rekey(node);
        Object.assign(node, { prev: null, keys: [] });
        for (const child of nodes.values()) if (child.parentId === node.id) await change(child);
    }
    /* A version of a file, under the item's key or another; or as `envelope` has it. */
    async function version(
        node: Held,
        name: string,
        sealed: { key?: Uint8Array; envelope?: string } = {},
    ) {
        const id = idOf(`${label} ${name} version`);
        const objectId = idOf(`${label} ${name} object`);
        const contentKeyEnvelope =
            sealed.envelope ??
            encode(
                await sealVersion(
                    { contentKey: keyOf(`${label} ${name}`), plaintextSize: 5, thumbnailBytes: 0 },
                    sealed.key ?? node.nowKey,
                    {
                        workspaceId,
                        nodeId: node.id,
                        versionId: id,
                        objectId,
                        suite: CONTENT_SUITE,
                    },
                ),
            );
        const made: LookVersion = { id, objectId, contentSuite: CONTENT_SUITE, contentKeyEnvelope };
        node.versions.push(made);
        return made;
    }
    /*
     * A key change's batch for one item from someone who doesn't manage the family, once the change
     * has finished: what it replaced is kept (keepReplaced in packages/db/src/kept.ts). Every record is
     * sealed again as it was, but for those `sent` gives other bytes, and `key` its wrapped key.
     */
    async function batch(
        node: Held,
        sent: {
            by?: string;
            key?: string;
            name?: string;
            versions?: Record<string, string>;
            /* A manager's own: nothing is kept. */
            manager?: boolean;
        } = {},
    ) {
        const { parts, keys } = node.replaced;
        const before = parts.length;
        const keep = (part: Omit<ReplacedPart, 'replacedBy'>, by: string[]) => {
            const there = parts.find(
                (each) =>
                    each.metadataVersion === part.metadataVersion &&
                    each.versionId === part.versionId,
            );
            if (!there) parts.push({ ...part, replacedBy: by });
            else for (const id of by) if (!there.replacedBy.includes(id)) there.replacedBy.push(id);
        };
        const by = [sent.by ?? CAROL];
        const { keyEpoch } = node;
        if (!sent.manager) {
            keep(
                {
                    metadataVersion: node.metadataVersion,
                    versionId: null,
                    keyEpoch,
                    envelope: node.metadataEnvelope,
                },
                by,
            );
            for (const name of node.names)
                keep(
                    {
                        metadataVersion: name.metadataVersion,
                        versionId: null,
                        keyEpoch,
                        envelope: name.metadataEnvelope,
                    },
                    [],
                );
            for (const version of node.versions)
                keep(
                    {
                        metadataVersion: null,
                        versionId: version.id,
                        keyEpoch,
                        envelope: version.contentKeyEnvelope,
                    },
                    by,
                );
            if (parts.length > before) {
                keepPath(node, replacedSteps);
                const { keyEnvelope, parentId, parentKeyEpoch } = node;
                keys.push({ keyEpoch, keyEnvelope, parentId: parentId!, parentKeyEpoch });
                keys.push(
                    ...node.keys.map(({ keyEpoch, keyEnvelope, parentId, parentKeyEpoch }) => ({
                        keyEpoch,
                        keyEnvelope,
                        parentId,
                        parentKeyEpoch,
                    })),
                );
            }
        }
        const old = node.nowKey;
        node.keyEpoch = ++epoch;
        node.key = node.nowKey = keyOf(`${label} ${node.id} ${epoch}`);
        const parent = parentOf(node);
        node.parentKeyEpoch = parent!.keyEpoch;
        node.keyEnvelope = sent.key ?? (await wrap(node, node.key, parent));
        const at = { workspaceId, nodeId: node.id };
        const again = async (envelope: string, aad: Uint8Array) =>
            encode(await rekeyEnvelope(decode(envelope), old, node.key, aad));
        node.metadataEnvelope =
            sent.name ??
            (await again(
                node.metadataEnvelope,
                metadataContext({ ...at, metadataVersion: node.metadataVersion }),
            ));
        for (const version of node.versions)
            version.contentKeyEnvelope =
                sent.versions?.[version.id] ??
                (await again(
                    version.contentKeyEnvelope,
                    contentKeyContext({
                        ...at,
                        versionId: version.id,
                        objectId: version.objectId,
                        suite: version.contentSuite,
                    }),
                ));
        Object.assign(node, { prev: null, keys: [], names: [], changeSeq: ++seq });
    }
    /* The item's key as it is, wrapped under its folder's present one. */
    async function rewrap(node: Held) {
        node.parentKeyEpoch = parentOf(node)!.keyEpoch;
        node.keyEnvelope = await wrap(node, node.nowKey, parentOf(node));
        node.changeSeq = ++seq;
    }
    /* A version's record with another content key, as good as any to whoever opens it. */
    async function record(node: Held, version: LookVersion, contentKey: Uint8Array) {
        const { id: versionId, objectId, contentSuite: suite } = version;
        return encode(
            await sealVersion({ contentKey, plaintextSize: 5, thumbnailBytes: 0 }, node.nowKey, {
                workspaceId,
                nodeId: node.id,
                versionId,
                objectId,
                suite,
            }),
        );
    }
    /* What those left, as one page (listReplaced), for the device of someone with every key. */
    function replaced(...items: Held[]): ReplacedInput {
        const all = items.length
            ? items
            : [...nodes.values()].filter((node) => node.replaced.parts.length);
        const { page, ...at } = pageOf(all);
        const up = new Set(
            all.flatMap((item) =>
                item.replaced.keys.map((key) => `${key.parentId}:${key.parentKeyEpoch}`),
            ),
        );
        const lead: Step[] = [];
        for (const ref of up)
            for (const step of replacedSteps.values()) {
                if (`${step.nodeId}:${step.keyEpoch}` !== ref) continue;
                lead.push(step);
                if (step.parentId !== null) up.add(`${step.parentId}:${step.parentKeyEpoch}`);
            }
        const whole = (item: Held): ReplacedItem => ({
            ...itemOf(item),
            versions: item.versions,
            replaced: item.replaced,
        });
        return { ...at, page: { ...page, items: all.map(whole), replacedSteps: lead } };
    }
    /* Nothing opened the item as a key change went by: its envelope kept, with the path above. */
    function freeze(node: Held) {
        keepPath(node);
        node.keys.push({
            keyEpoch: node.keyEpoch,
            keyEnvelope: node.keyEnvelope,
            parentId: node.parentId!,
            parentKeyEpoch: node.parentKeyEpoch,
            replacedBy: null,
            repaired: false,
            frozen: true,
        });
        node.changeSeq = ++seq;
    }
    /* The owner's device confirmed the item. */
    function confirm(node: Held) {
        Object.assign(node, { keys: [], names: [] });
    }
    const itemOf = (node: Held): KeptItem => ({
        node: {
            id: node.id,
            parentId: node.parentId,
            keyEpoch: node.keyEpoch,
            parentKeyEpoch: node.parentKeyEpoch,
            keyEnvelope: node.keyEnvelope,
            prevKeyEnvelope: node.prev?.envelope ?? null,
            prevKeyEpoch: node.prev?.epoch ?? null,
            prevParentKeyEpoch: node.prev?.parentEpoch ?? null,
            metadataVersion: node.metadataVersion,
            metadataEnvelope: node.metadataEnvelope,
            metadataSigner: { id: node.signer },
            ...(node.unopened ? { metadataUnopened: true } : {}),
            trashedAt: node.trashedAt,
            changeSeq: node.changeSeq,
            envelopeSuite: node.suite,
        },
        needsNewKeys: node.keys.some(
            (key) => (key.repaired || key.frozen) && key.keyEpoch === node.keyEpoch,
        ),
        keys: node.keys,
        names: node.names,
    });
    /* The whole of what is kept, as one page (listKept), for the device of someone with every key. */
    function read(): KeptInput {
        return pageOf([...nodes.values()].filter((node) => node.keys.length || node.names.length));
    }
    /* The server's look at some items, whatever is kept for them (lookAt in packages/db/src/kept-repair.ts). */
    function look(...items: Held[]): LookInput {
        const {
            page,
            workspaceKeys: keys,
            family,
        } = pageOf(
            items,
            items.flatMap((item) => [
                `${item.parentId}:${item.parentKeyEpoch}`,
                ...(item.prev ? [`${item.parentId}:${item.prev.parentEpoch}`] : []),
            ]),
        );
        const whole = (item: Held): LookItem => {
            const kept = itemOf(item);
            const node = { ...kept.node, ...(item.origin ? { origin: item.origin } : {}) };
            return { ...kept, node, versions: item.versions };
        };
        const at = { workspaceId, workspaceKeys: keys, family };
        return { ...at, page: { ...page, items: items.map(whole) } };
    }
    function pageOf(items: Held[], wrapped: string[] = []): KeptInput {
        const above = new Set<Held>();
        const upFrom = (from: Held | null) => {
            for (let folder = from; folder; folder = parentOf(folder))
                if (!items.includes(folder)) above.add(folder);
        };
        for (const item of items) {
            upFrom(parentOf(item));
            for (const key of item.keys) {
                const folder = nodes.get(key.parentId);
                if (folder?.keyEpoch === key.parentKeyEpoch) upFrom(folder);
            }
        }
        // Of the steps, those the items' kept keys and the folders' lead through.
        const there = new Set([
            ...[...items, ...above]
                .flatMap((node) => node.keys)
                .map((key) => `${key.parentId}:${key.parentKeyEpoch}`),
            ...wrapped,
        ]);
        const ahead = [...there];
        const page: Step[] = [];
        for (let at = ahead.pop(); at; at = ahead.pop())
            for (const step of steps.values()) {
                if (`${step.nodeId}:${step.keyEpoch}` !== at) continue;
                page.push(step);
                const next = `${step.parentId}:${step.parentKeyEpoch}`;
                if (step.parentId === null || there.has(next)) continue;
                there.add(next);
                ahead.push(next);
            }
        const top = [...nodes.values()].find((node) => node.parentId === null);
        return {
            workspaceId,
            workspaceKeys: workspaceKeys.map((entry) => ({ ...entry })),
            family:
                options.family && top
                    ? { version: workspaceKeys.at(-1)!.version, topKey: top.key }
                    : null,
            page: {
                items: items.map(itemOf),
                above: [...above].map(itemOf),
                steps: page,
                cut: false,
            },
        };
    }
    return {
        workspaceId,
        nodes,
        root: await make('top', null),
        make,
        move,
        rename,
        rekey,
        rekeyFamily,
        change,
        batch,
        rewrap,
        record,
        replaced,
        confirm,
        freeze,
        version,
        wrap,
        named,
        read,
        look,
        remove: (node: Held) => nodes.delete(node.id),
    };
}
export type KeptDrive = Awaited<ReturnType<typeof keptDrive>>;
export type KeptDriveNode = Held;
