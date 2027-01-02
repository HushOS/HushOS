import { CryptoError } from '../primitives/errors';
import { decode } from '../primitives/keys';
import {
    contentKeyContext,
    ENVELOPE_NONCE_BYTES,
    metadataContext,
    openEnvelopeBytes,
    READABLE_CONTENT_SUITES,
} from './drive';
import {
    judgeKept,
    keptRef,
    readName,
    refusePage,
    UUID,
    type KeptInput,
    type KeptItem,
} from './kept';
import {
    judgePast,
    letGo,
    openPast,
    type OpenedPast,
    type PastInput,
    type PastRepair,
    type ServedPast,
} from './replaced-history';
import { MOST_WITH_A_FILE } from './ring';

/*
 * What a manager's device makes of what a key change's batch replaced in a family folder, sent by
 * someone who doesn't manage the family (docs/drive-design.md, "What a member's batch replaced"). Pure:
 * the server's page and the folder's keys in (judgeReplaced), then for each item that isn't settled by
 * them the answers it asked for (settleReplaced). The twin is held to the cases in
 * crates/hushos-core/fixtures/replaced-cases.json.
 *
 * A key change seals each record again as it was, byte for byte, so the comparison is of the bytes:
 *
 * 1. The item's present key opens, and each record opens under it and is what was kept: confirmed.
 * 2. A file version's record that doesn't open now, or isn't what was kept: the stored file decides.
 *    The record whose content key opens the file is right, whoever signed it, the present one asked
 *    first. One that doesn't open it is never written. The file needn't be asked only where the present
 *    record opens with none of the item's keys, all of them being here, and the kept one is signed by
 *    someone who is in the family.
 * 3. A name that doesn't open now goes back. One that opens and isn't what was kept stays if its writer's
 *    signature holds on it; else the kept one goes back if its own does.
 * 4. A name given since stands if it opens. Where it opens with none of the item's keys, all of them
 *    being here, the one before it goes back as a new name.
 * 5. What is kept opens under nothing, and no key on the way to it is missing here: there is nothing to
 *    put back, and it stands in nobody's way. With one missing the item waits, however long.
 * 6. A file's past keys, and the names a batch gave its earlier versions' keys: replaced-history.ts. An earlier version
 *    of a file with any may be under one of those, and is compared under that one.
 */
type Envelope = string;
export type ReplacedPart = {
    /* A name, by its version, or a file version's record, by its id. */
    metadataVersion: number | null;
    versionId: string | null;
    keyEpoch: number;
    envelope: Envelope;
    replacedBy: readonly string[];
};
export type ReplacedItem = KeptItem & {
    /* The records of the item's versions as they are now. */
    versions: readonly {
        id: string;
        objectId: string;
        contentSuite: number;
        contentKeyEnvelope: Envelope;
        unopened?: boolean;
        /* Not the file's present one. */
        earlier?: true;
        /* Who signed it, for its line on the list that closes its key. */
        signer?: string | null;
        signature?: string | null;
        rekey?: { signature: string } | null;
    }[];
    replaced: {
        keys: readonly {
            keyEpoch: number;
            keyEnvelope: Envelope;
            parentId: string;
            parentKeyEpoch: number;
        }[];
        parts: readonly ReplacedPart[];
    };
    /* A file's past keys, where it has any. */
    past?: ServedPast | null;
};
export type ReplacedInput = Omit<KeptInput, 'page' | 'known'> & {
    page: Omit<KeptInput['page'], 'items'> & {
        items: readonly ReplacedItem[];
        replacedSteps: KeptInput['page']['steps'];
    };
    /* In a key change that is under way, which gives what is in the Trash new keys as well. */
    changing?: boolean;
    /* The digest of a past key's list, by whoever may sign it (PastInput). Asked only where an item has a past. */
    checked?: (
        nodeId: string,
        ...entry: Parameters<PastInput['checked']>
    ) => ReturnType<PastInput['checked']>;
    here?: PastInput['here'];
    signs?: PastInput['signs'];
};
/*
 * A kept part that opened, whose batch replaced it, and what of the present one: whether a key of the
 * item opens it, and if none does whether that is certain, every key it had being here (`shut`).
 */
type Kept = { opens: boolean; shut: boolean; by: readonly string[] };
export type ReplacedAsk = {
    id: string;
    changeSeq: number;
    /* Its present key doesn't open: the one it had goes back. */
    key: boolean;
    /* The kept name, by its version, where the present one isn't the same. */
    name: (Kept & { version: number; current: boolean }) | null;
    /* The versions whose records aren't the same: the stored file is asked. */
    versions: (Kept & { id: string })[];
    /* Something of its past keys goes back, by one of those who replaced anything of it. */
    past?: { by: readonly string[] };
    /* Something else is kept that nothing can be said of yet. */
    unsettled: 'key' | 'name' | 'list' | 'unnamed' | null;
    /* The highest folder above it that has no key here now: it is put right first. */
    within: string | null;
};
export type ReplacedAnswers = {
    /*
     * Of an asked name. `attested`: the present one is what its writer signed, and that signature
     * holds. `holds`: the kept one's does. `unsure`: that can't be told now of the one it hangs on.
     */
    name?: { attested: boolean; holds: boolean; unsure?: boolean };
    /*
     * Of each asked version: whose content key opens the stored file, the present one tried first.
     * `signed`: the file wasn't asked, and the kept record's signature holds, by an active member.
     */
    versions: Readonly<Record<string, 'present' | 'kept' | 'neither' | 'unreachable' | 'signed'>>;
};
export type ReplacedVerdict = { id: string; changeSeq: number } & (
    | { do: 'confirm' }
    | {
          do: 'put-back';
          key: boolean;
          /* The kept name of that version: re-keyed at the item's present one, else as a new name. */
          name: number | null;
          versions: string[];
          /* What its key change puts right of its past keys. */
          past?: true;
          within: string | null;
          /* The one person whose batch replaced what goes back; null when it was several, or nobody. */
          by: string | null;
      }
    /*
     * `file`: neither record opens the stored file. `fetch`: it couldn't be asked just now. `alone`:
     * the page was too much, and the item has to be asked for by itself. `name`: a name given since
     * doesn't open, and the one before it is kept. `list`: who signed a past key's list can't be told now.
     * `unnamed`: no key here opens an earlier version whose key a batch named, or couldn't; or the file
     * has more past keys, or versions to compare, than one key change takes. `unchecked`: who wrote one of its
     * names couldn't be checked just now, and it is asked again at the next look.
     */
    | {
          do: 'wait';
          for:
              | 'folder'
              | 'key'
              | 'trash'
              | 'format'
              | 'alone'
              | 'name'
              | 'signature'
              | 'unchecked'
              | 'file'
              | 'fetch'
              | 'list'
              | 'unnamed';
      }
);
/* What opened of an item: the caller's copies, to let go of. */
export type ReplacedHeld = {
    /* The key it had, where the present one doesn't open. */
    key: Uint8Array | null;
    /* Those it has now: the present one, or those kept of it since by a move. */
    present: Uint8Array[];
    name: { part: ReplacedPart; key: Uint8Array } | null;
    /* `own`: the key that opens the record as it is now, if one does. */
    versions: Map<string, { part: ReplacedPart; key: Uint8Array; own: Uint8Array | null }>;
    past: PastRepair | null;
};
export type ReplacedOpened = {
    verdicts: ReplacedVerdict[];
    asks: ReplacedAsk[];
    /* For each ask, by the item's id. */
    held: Map<string, ReplacedHeld>;
};
const SUITE = 1;

const same = (a: Uint8Array, b: Uint8Array) =>
    a.length === b.length && a.every((byte, at) => byte === b[at]);

/*
 * Of what a page has beside a kept one, what no honest server sends: judgeKept refuses the rest. Two
 * records for one name or version would have one of them dropped unseen.
 */
function checkItem({ node, versions, replaced }: ReplacedItem) {
    const refuse = (when: boolean) => {
        if (when) throw refusePage();
    };
    const whole = (value: number) => Number.isSafeInteger(value) && value > 0;
    const seen = new Set<string | number>();
    const once = (id: string | number) => {
        refuse(seen.has(id));
        seen.add(id);
    };
    for (const { id, objectId } of versions) {
        refuse(!UUID.test(id) || !UUID.test(objectId));
        once(id);
    }
    seen.clear();
    for (const { metadataVersion, versionId, keyEpoch } of replaced.parts) {
        refuse(!whole(keyEpoch) || (metadataVersion === null) === (versionId === null));
        if (versionId !== null) refuse(!UUID.test(versionId));
        else refuse(!whole(metadataVersion!) || metadataVersion! > node.metadataVersion);
        once(versionId ?? metadataVersion!);
    }
}

/* Throws as judgeKept does for a page nothing may be decided from. */
export async function judgeReplaced(input: ReplacedInput): Promise<ReplacedOpened> {
    const { workspaceId, page } = input;
    page.items.forEach(checkItem);
    const opened = await judgeKept({
        ...input,
        page: {
            above: page.above,
            cut: page.cut,
            steps: [...page.steps, ...page.replacedSteps],
            items: page.items.map((item) => ({
                node: item.node,
                needsNewKeys: item.needsNewKeys,
                keys: [
                    ...item.keys,
                    ...item.replaced.keys.map((key) => ({ ...key, replacedBy: null })),
                ],
                names: item.names,
            })),
        },
    });
    const nodes = new Map([...page.above, ...page.items].map(({ node }) => [node.id, node]));
    const held: ReplacedOpened['held'] = new Map();

    /* A record's bytes under the first of `keys` that opens it. */
    async function read(envelope: Envelope, keys: readonly Uint8Array[], aad: Uint8Array) {
        let bytes: Uint8Array;
        try {
            bytes = decode(envelope);
        } catch {
            return null;
        }
        if (bytes.length <= ENVELOPE_NONCE_BYTES) return null;
        for (const key of keys)
            try {
                return { key, record: await openEnvelopeBytes(bytes, key, aad) };
            } catch (error) {
                if (!(error instanceof CryptoError)) throw error;
            }
        return null;
    }
    /* From the item up, itself first. A page whose folders lead round ends where it began. */
    function chainOf(id: string) {
        const chain: KeptItem['node'][] = [];
        for (let at = nodes.get(id); at && !chain.includes(at);) {
            chain.push(at);
            at = at.parentId === null ? undefined : nodes.get(at.parentId);
        }
        return chain;
    }

    const pasts: OpenedPast[] = [];
    async function judge(item: ReplacedItem): Promise<ReplacedVerdict | ReplacedAsk> {
        const { node, replaced } = item;
        const id = { id: node.id, changeSeq: node.changeSeq ?? 0 };
        const chain = chainOf(node.id);
        if (
            chain.some(({ envelopeSuite }) => envelopeSuite !== SUITE) ||
            item.versions.some((each) => !READABLE_CONTENT_SUITES.includes(each.contentSuite))
        )
            return { ...id, do: 'wait', for: 'format' };
        // Not all of the way up is here: nothing is known of the folder it is in.
        if (chain.at(-1)!.parentId !== null) return { ...id, do: 'wait', for: 'folder' };
        // More than a key change takes with one file: nothing of it could go back, so nothing is compared.
        if (
            item.past &&
            [item.past.entries, item.past.kept, item.past.versions].some(
                ({ length }) => length > MOST_WITH_A_FILE,
            )
        )
            return { ...id, do: 'wait', for: 'unnamed' };
        const keysAt = (epoch: number) =>
            (opened.keys.get(keptRef(node.id, epoch)) ?? []).map(({ key }) => key);
        const now = opened.present.get(node.id)?.key ?? null;
        const present = keysAt(node.keyEpoch);
        // Of the key it has now, and of any a move left waiting, whether one may be missing here.
        const all =
            opened.whole &&
            [
                { parentId: node.parentId, parentKeyEpoch: node.parentKeyEpoch },
                ...item.keys.filter((key) => key.keyEpoch === node.keyEpoch),
            ].every(
                ({ parentId, parentKeyEpoch }) =>
                    parentId === null || !opened.closed.has(keptRef(parentId, parentKeyEpoch)),
            );
        /* Whether a key the item had at that epoch may be missing here. */
        const missing = (epoch: number) => {
            const wraps = replaced.keys.filter((key) => key.keyEpoch === epoch);
            return (
                !wraps.length ||
                wraps.some((key) => opened.closed.has(keptRef(key.parentId, key.parentKeyEpoch)))
            );
        };
        // Nothing is certain of an item some of whose page was left out.
        let unsettled: ReplacedAsk['unsettled'] = opened.whole ? null : 'key';
        const mine: ReplacedHeld = {
            key: null,
            present,
            name: null,
            versions: new Map(),
            past: null,
        };

        /* Which of `keys` opens a name, if it is one. */
        async function nameKey(envelope: Envelope, metadataVersion: number, keys: Uint8Array[]) {
            for (const key of keys)
                if (
                    await readName({ workspaceId, nodeId: node.id, metadataVersion }, envelope, key)
                )
                    return key;
            return null;
        }
        const named = node.metadataUnopened
            ? null
            : await nameKey(node.metadataEnvelope, node.metadataVersion, present);
        let name: ReplacedAsk['name'] = null;
        const names = replaced.parts
            .filter((part) => part.metadataVersion !== null)
            .sort((a, b) => b.metadataVersion! - a.metadataVersion!);
        for (const part of names) {
            const version = part.metadataVersion!;
            const current = version === node.metadataVersion;
            // One given since that opens is somebody's later word, and stands.
            if (named && !current) break;
            const keys = keysAt(part.keyEpoch);
            const key = await nameKey(part.envelope, version, keys);
            if (!key) {
                if (missing(part.keyEpoch)) unsettled ??= 'key';
                continue;
            }
            mine.key ??= key;
            if (!current && !all) {
                unsettled ??= 'name';
                break;
            }
            const aad = metadataContext({ workspaceId, nodeId: node.id, metadataVersion: version });
            const own = named ? await read(node.metadataEnvelope, [named], aad) : null;
            if (own && same((await read(part.envelope, [key], aad))!.record, own.record)) break;
            name = {
                version,
                current,
                opens: named !== null,
                shut: named === null && all,
                by: part.replacedBy,
            };
            mine.name = { part, key };
            break;
        }
        const pastInput = item.past && {
            workspaceId,
            nodeId: node.id,
            past: item.past,
            present,
            had: [...new Set(replaced.keys.map(({ keyEpoch }) => keyEpoch))].flatMap((epoch) =>
                keysAt(epoch).map((key) => ({ key, epoch })),
            ),
            missing: !all || replaced.keys.some(({ keyEpoch }) => missing(keyEpoch)),
        };
        const ring = pastInput ? await openPast(pastInput) : null;
        if (ring) pasts.push(ring);
        const pastKeys = [...(ring?.known.values() ?? [])].map(({ key }) => key);
        const versions: ReplacedAsk['versions'] = [];
        for (const part of replaced.parts) {
            const version = item.versions.find((each) => each.id === part.versionId);
            if (part.versionId === null || !version) continue;
            const aad = contentKeyContext({
                workspaceId,
                nodeId: node.id,
                versionId: version.id,
                objectId: version.objectId,
                suite: version.contentSuite,
            });
            const kept = await read(part.envelope, keysAt(part.keyEpoch), aad);
            if (!kept) {
                if (missing(part.keyEpoch)) unsettled ??= 'key';
                continue;
            }
            mine.key ??= kept.key;
            // The present version is under the present key. An earlier one may be under a past one, marked or not.
            const under = version.earlier ? [...present, ...pastKeys] : present;
            const own =
                version.unopened && !(version.earlier && ring)
                    ? null
                    : await read(version.contentKeyEnvelope, under, aad);
            const equal = own !== null && same(kept.record, own.record);
            kept.record.fill(0);
            own?.record.fill(0);
            if (equal) continue;
            versions.push({
                id: version.id,
                opens: own !== null,
                shut: own === null && all && !(version.earlier && ring?.missing),
                by: part.replacedBy,
            });
            mine.versions.set(version.id, { part, key: kept.key, own: own?.key ?? null });
        }

        if (pastInput && ring) {
            const { repair, wait } = await judgePast(
                {
                    ...pastInput,
                    checked: async (entry) =>
                        input.checked ? input.checked(node.id, entry) : 'unchecked',
                    here: (userId) => input.here?.(userId) ?? false,
                    signs: input.signs,
                    records: item.versions
                        .filter(({ earlier }) => earlier)
                        .map(({ signer = null, signature = null, ...version }) => ({
                            ...version,
                            plaintextSize: null,
                            signer,
                            signature,
                        })),
                },
                ring,
            );
            mine.past = repair;
            unsettled ??= wait;
        }

        // With a key a move left waiting, that is what puts it right (kept.ts), and this look comes after.
        if (now === null && present.length) unsettled ??= 'key';
        const key = now === null && !present.length && mine.key !== null;
        if (!key) mine.key = null;
        if (!key && !name && !versions.length && !mine.past) {
            // While a folder above it has no key, nothing was compared.
            if (chain.slice(1).some((folder) => !opened.present.has(folder.id)))
                return { ...id, do: 'wait', for: 'folder' };
            return unsettled ? { ...id, do: 'wait', for: unsettled } : { ...id, do: 'confirm' };
        }
        if (!input.changing && chain.some(({ trashedAt }) => trashedAt)) {
            letGo(mine.past);
            return { ...id, do: 'wait', for: 'trash' };
        }
        held.set(node.id, mine);
        const within =
            chain
                .slice(1)
                .filter((folder) => !opened.present.has(folder.id))
                .at(-1)?.id ?? null;
        const past = mine.past
            ? { past: { by: replaced.parts.flatMap(({ replacedBy }) => replacedBy) } }
            : {};
        return { ...id, key, name, versions, ...past, unsettled, within };
    }
    const verdicts: ReplacedVerdict[] = [];
    const asks: ReplacedAsk[] = [];
    for (const item of page.items) {
        // Each by itself, where not all of the page could be tried.
        const judged: ReplacedVerdict | ReplacedAsk =
            !opened.whole && page.items.length > 1
                ? {
                      id: item.node.id,
                      changeSeq: item.node.changeSeq ?? 0,
                      do: 'wait',
                      for: 'alone',
                  }
                : await judge(item);
        if ('do' in judged) verdicts.push(judged);
        else asks.push(judged);
    }
    // Every key is held more than once here: copies go out, and all that was opened is let go of.
    const copies = new Map<Uint8Array, Uint8Array>();
    const copy = (key: Uint8Array) => {
        if (!copies.has(key)) copies.set(key, key.slice());
        return copies.get(key)!;
    };
    for (const each of held.values()) {
        each.key = each.key && copy(each.key);
        each.present = each.present.map(copy);
        if (each.name) each.name.key = copy(each.name.key);
        for (const version of each.versions.values()) {
            version.key = copy(version.key);
            version.own = version.own && copy(version.own);
        }
    }
    for (const keys of opened.keys.values()) for (const { key } of keys) key.fill(0);
    for (const past of pasts) past.close();
    return { verdicts, asks, held };
}

/* What becomes of an item, once its questions are answered. */
export function settleReplaced(ask: ReplacedAsk, answers: ReplacedAnswers): ReplacedVerdict {
    const id = { id: ask.id, changeSeq: ask.changeSeq };
    const file = ({ id: version, shut }: ReplacedAsk['versions'][number]) => {
        const answer = answers.versions[version] ?? 'unreachable';
        return answer !== 'signed' ? answer : shut ? 'kept' : 'unreachable';
    };
    // A file that can't be asked says nothing, so nothing of the item is decided.
    if (ask.versions.some((version) => file(version) === 'unreachable'))
        return { ...id, do: 'wait', for: 'fetch' };
    const back: Kept[] = [];
    let unsettled: ReplacedAsk['unsettled'] | 'signature' | 'unchecked' | 'file' = ask.unsettled;
    let name = false;
    if (ask.name && answers.name?.unsure) unsettled = 'unchecked';
    else if (ask.name && !answers.name?.attested) {
        // One before a name given since is asked about only where nothing opens that, for certain.
        name = !ask.name.opens || answers.name?.holds === true;
        if (name) back.push(ask.name);
        else unsettled ??= 'signature';
    }
    const versions = ask.versions.filter((version) => file(version) === 'kept');
    back.push(...versions);
    if (ask.versions.some((version) => file(version) === 'neither')) unsettled ??= 'file';
    if (!ask.key && !back.length && !ask.past)
        return unsettled ? { ...id, do: 'wait', for: unsettled } : { ...id, do: 'confirm' };
    const people = new Set([...back, ...(ask.past ? [ask.past] : [])].flatMap((part) => part.by));
    return {
        ...id,
        do: 'put-back',
        key: ask.key,
        name: name ? ask.name!.version : null,
        versions: versions.map((version) => version.id),
        ...(ask.past ? { past: true as const } : {}),
        within: ask.within,
        by: people.size === 1 ? [...people][0]! : null,
    };
}
