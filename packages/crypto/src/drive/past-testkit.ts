import { decode, encode } from '../primitives/keys';
import type { DriveSignedVersion } from '../session';
import {
    historyListBy,
    openHistoryEntry,
    type HistoryEntry,
    type HistoryList,
    type ListSigner,
} from './history';
import { underPastKey, type PastKey } from './past-versions';
import { judgePast, letGo, type PastRepair, type ServedPast } from './replaced-history';
import { listedBytes, rekeyRing, type ServedHistory, type UnnamedVersion } from './ring';

/*
 * The shared cases of a file's past keys (crates/hushos-core/fixtures/past-cases.md) as this twin takes them, and its
 * answers as the cases have them: for past-cases.test.ts and the fuzz targets, as the core's drive/past_cases.rs.
 */
type At = { workspaceId: string; nodeId: string };
type Signer = { userId: string } & ({ unchecked: true } | { keys: string[]; linksLoaded: boolean });
type Holds = Record<'key' | 'list' | 'upgrade' | 'reserved', string | null>;
type Named = { id: string; epoch: number } | null;
type Held = { key: string; epoch: number };
type Repair = {
    keys: Record<string, Held>;
    entries: Record<string, Holds & { key: string }>;
    sign: Record<string, { count: number; digest: string }>;
    names: Record<string, Named>;
};
export type RingCase = At & {
    kind: 'folder' | 'file';
    history: ServedHistory | null;
    keys: Held[];
    keyEpoch: number;
    fresh: string;
    targetEpoch: number;
    back: (Repair & { versions: UnnamedVersion[] }) | null;
    leave: UnnamedVersion[];
    signer: { userId: string; keyVersion: number; signingSeed: string };
    signers: Signer[];
    goesBack: boolean;
};
export type JudgedCase = At & {
    past: ServedPast;
    present: string[];
    had: Held[];
    missing: boolean;
    signers: Signer[];
    here: string[];
};
export type VersionCase = At & {
    presentKey: string | null;
    version: DriveSignedVersion & { pastKey: PastKey };
    signers: Signer[];
};

/* A page's past keys as the server has them, which names the versions, with the records beside them. */
export const withRows = <Row extends { id: string }>(
    past: ServedPast,
    rows: readonly Row[],
): ServedPast => ({
    ...past,
    versions: past.versions.flatMap(({ id, keyId }) => {
        const row = rows.find((each) => each.id === id);
        return row ? [{ ...(row as Row & UnnamedVersion), keyId }] : [];
    }),
});

export const signersOf =
    (signers: readonly Signer[]) =>
    (userId: string): ListSigner => {
        const found = signers.find((each) => each.userId === userId);
        if (!found) return null;
        if ('unchecked' in found && found.unchecked) return 'unchecked';
        const { keys, linksLoaded } = found as Extract<Signer, { linksLoaded: boolean }>;
        return { keys: keys.map((key) => decode(key)), linksLoaded };
    };
/* What an entry's list says, by those signers (PastInput's `checked`). */
export const checkedBy =
    (at: At, signers: readonly Signer[]) => (entry: ServedPast['entries'][number]) => {
        const list: HistoryList = {
            version: 1,
            workspaceId: at.workspaceId,
            nodeId: at.nodeId,
            closes: { key: decode(entry.keyId) },
            signer: { userId: entry.signerId, keyVersion: entry.signerKeyVersion },
        };
        const signer = signersOf(signers)(entry.signerId);
        return historyListBy(list, listedBytes(entry.listed), decode(entry.signature), signer);
    };
const keyOf = ({ key, epoch }: Held) => ({ key: decode(key), epoch });
const written = (entry: HistoryEntry): Holds => {
    const text = (part: Uint8Array | null) => part && encode(part);
    const { key, list, upgrade, reserved } = entry;
    return { key: encode(key), list: text(list), upgrade: text(upgrade), reserved: text(reserved) };
};
const mapped = <A, B>(of: Record<string, A>, as: (each: A, id: string) => B) =>
    new Map(Object.entries(of).map(([id, each]) => [id, as(each, id)]));

/* A key change's signing key, as libsodium has it: the seed and the public key after it. */
async function signingKeyOf(signingSeed: string) {
    const { default: sodium } = await import('libsodium-wrappers');
    await sodium.ready;
    return sodium.crypto_sign_seed_keypair(decode(signingSeed)).privateKey;
}

export async function ringCase({ signer, signers, ...input }: RingCase) {
    const { workspaceId, nodeId, targetEpoch } = input;
    const fresh = decode(input.fresh);
    const part = (text: string | null) => (text ? decode(text) : null);
    const back: PastRepair | null = input.back && {
        keys: mapped(input.back.keys, keyOf),
        entries: mapped(input.back.entries, (each) => ({
            key: decode(each.key),
            list: part(each.list),
            upgrade: part(each.upgrade),
            reserved: part(each.reserved),
        })),
        sign: mapped(input.back.sign, ({ count, digest }) => ({ count, digest: decode(digest) })),
        names: mapped(input.back.names, (key, id) => ({
            version: input.back!.versions.find((each) => each.id === id)!,
            key,
        })),
    };
    const { entries, ...ring } = await rekeyRing({
        ...input,
        keys: input.keys.map(keyOf),
        fresh,
        back,
        signer: { ...signer, signingKey: await signingKeyOf(signer.signingSeed) },
        closer: signersOf(signers),
    });
    const opened = await Promise.all(
        entries.map(async ({ keyId, keyEnvelope }) => {
            const context = { workspaceId, nodeId, keyId: decode(keyId), keyEpoch: targetEpoch };
            return {
                keyId,
                holds:
                    keyEnvelope &&
                    written(await openHistoryEntry(context, fresh, decode(keyEnvelope))),
            };
        }),
    );
    return { ...ring, entries: opened };
}

export async function judgedCase({ signers, here, ...input }: JudgedCase) {
    const { repair, wait } = await judgePast({
        ...input,
        present: input.present.map((key) => decode(key)),
        had: input.had.map(keyOf),
        checked: checkedBy(input, signers),
        here: (userId) => here.includes(userId),
    });
    const text = <A, B>(of: Map<string, A>, as: (each: A) => B) =>
        Object.fromEntries([...of].map(([id, each]) => [id, as(each)]));
    const out = {
        repair: repair && {
            keys: text(repair.keys, ({ key, epoch }) => ({ key: encode(key), epoch })),
            entries: text(repair.entries, written),
            sign: text(repair.sign, ({ count, digest }) => ({ count, digest: encode(digest) })),
            names: text(repair.names, ({ key }) => key),
        },
        wait,
    };
    letGo(repair);
    return out;
}

export async function versionCase(input: VersionCase) {
    const { workspaceId, nodeId, version, signers, presentKey } = input;
    const present = presentKey ? decode(presentKey) : null;
    const at = { workspaceId, nodeId };
    const found = await underPastKey(at, present, version, signersOf(signers));
    return found && { ...found, key: found.key && encode(found.key) };
}
