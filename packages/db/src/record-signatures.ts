import { createHash } from 'node:crypto';
import { listSignature } from '@hushos/crypto/history';
import {
    readRecordSignature,
    rowWriter,
    type RecordSignature,
} from '@hushos/crypto/record-signature';
import {
    batchRoot,
    sameWriter,
    verifyBatchRoot,
    type BatchPlace,
} from '@hushos/crypto/signature-batch';
import {
    recordStatement,
    type KeptOrigin,
    type RecordForm,
    type SignedAs,
    type SignedRecord,
    type WriterKeys,
} from '@hushos/crypto/signed-records';
import { SIZES } from '@hushos/crypto/sizes';
import { and, eq, sql } from 'drizzle-orm';
import {
    accountIdentities,
    accountIdentityHistory,
    driveSignatureBatches,
    driveSignatureHalves,
} from './schema';
import type { KeptSignature } from './schema/signatures';
import type { Tx } from './sessions';
import {
    signedForm,
    verifySignature,
    type SignedStatement,
    type StatementForm,
} from './signatures';

/*
 * The one door a record's signature comes through before it is stored: version 1
 * (signatures.ts) from an account on version 2 keys, version 2
 * (docs/identity-v3-design.md 4) from one on version 3, and never the other way
 * round. Version 2 is checked whole: Ed25519 over the statement and ML-DSA-87
 * over the batch it is in, both rebuilt from what is about to be stored.
 * Readers never rest on this. It is here so that a mistake in an app fails at
 * the write, and not when somebody next reads the record.
 */

export type { KeptSignature };
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
/* Under which a record's lattice half is kept: its Ed25519 half's digest. */
const halfIdOf = (ed25519: Uint8Array) => sha256(ed25519);

/* The lattice halves as a request brings them: whole batches, and each record's place in one of them. */
export type SentHalves = {
    batches: { count: number; signature: Buffer }[];
    records: { id: Buffer; batch: number; index: number; path: Buffer }[];
};

/*
 * One request's halves. Whatever it writes, in one transaction or in one for each file, is looked up here,
 * and a batch's signature is checked once however many of its records are written: that is the slow part.
 */
export class RequestHalves {
    readonly #batches: SentHalves['batches'];
    readonly #places = new Map<string, { batch: number; place: BatchPlace }>();
    /* The root a batch's signature was found good over, by whose it is: it is good over no other. */
    readonly #good = new Map<string, string>();
    /* Those it was found wrong over. Another root is still asked: which one is the batch's isn't known then. */
    readonly #wrong = new Set<string>();

    constructor(sent: SentHalves = { batches: [], records: [] }) {
        this.#batches = sent.batches;
        for (const { id, batch, index, path } of sent.records) {
            const count = sent.batches[batch]?.count;
            if (count !== undefined)
                this.#places.set(hex(id), { batch, place: { count, index, path } });
        }
    }

    /* The half of the record signed with `ed25519`, if the batch it came in covers `message` under `by`. */
    async covering(message: Uint8Array, ed25519: Uint8Array, by: WriterKeys) {
        const id = halfIdOf(ed25519);
        const sent = this.#places.get(hex(id));
        if (!sent) return null;
        const root = await batchRoot(message, sent.place);
        if (!root) return null;
        const batch = this.#batches[sent.batch]!;
        const whose = JSON.stringify([sent.batch, by.writer, hex(sha256(by.mlDsaPublicKey))]);
        const good = this.#good.get(whose);
        if (good !== undefined && good !== hex(root)) return null;
        if (good === undefined) {
            const over = `${whose} ${hex(root)}`;
            if (this.#wrong.has(over)) return null;
            if (!verifyBatchRoot(root, batch, by.writer, by.mlDsaPublicKey)) {
                this.#wrong.add(over);
                return null;
            }
            this.#good.set(whose, hex(root));
        }
        return { id, batch, index: sent.place.index, path: sent.place.path };
    }
}
type Half = NonNullable<Awaited<ReturnType<RequestHalves['covering']>>>;

/* A batch and its records' halves. One that is there already keeps its row, whose date is renewed: that keeps the clean-up off it. */
async function storeHalves(tx: Tx, halves: readonly Half[]) {
    if (!halves.length) return;
    const batches = new Map(
        halves.map(({ batch }) => [batch, { id: sha256(batch.signature), ...batch }] as const),
    );
    // In one order everywhere, so that two requests with the same halves never wait on each other.
    const inOrder = <T extends { id: Buffer }>(rows: Iterable<T>) => {
        const byId = new Map(Array.from(rows, (row) => [hex(row.id), row] as const));
        return [...byId].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, row]) => row);
    };
    await tx
        .insert(driveSignatureBatches)
        .values(inOrder(batches.values()))
        .onConflictDoUpdate({ target: driveSignatureBatches.id, set: { storedAt: sql`now()` } });
    await tx
        .insert(driveSignatureHalves)
        .values(
            inOrder(
                halves.map(({ id, batch, index, path }) => ({
                    id,
                    batchId: batches.get(batch)!.id,
                    index,
                    path: Buffer.from(path),
                })),
            ),
        )
        .onConflictDoUpdate({
            target: driveSignatureHalves.id,
            set: {
                batchId: sql`excluded.batch_id`,
                index: sql`excluded.index`,
                path: sql`excluded.path`,
                storedAt: sql`now()`,
            },
        });
}

/* A row's signature of version 2; null for version 1's and for anything this server can't read. */
export function recordSignature(kept: Uint8Array): RecordSignature | null {
    try {
        const read = readRecordSignature(kept);
        return read.is === 'v2' ? read : null;
    } catch {
        return null;
    }
}

/* Whether a link signed it. Version 1 has no words for one, so nobody on version 2 keys can lock its record again. */
export const signedByLink = (kept: Uint8Array | null | undefined) =>
    !!kept && recordSignature(kept)?.writer === 'link';

/* The writer's record a key change kept, as the row stood, and the key the app sent to open it. */
export type RowOrigin = {
    /* As the row keeps it, in version 1 or 2. */
    signature: Uint8Array;
    /* Null where a link signed it, which its signature names. */
    signerId: string | null;
    envelope: Uint8Array;
    keyEpoch: number;
    keyEnvelope: Uint8Array;
};

/* What the statement says of the kept record: its writer at the version the rekeyed one names, which has to be the kept signature's own if that says one. */
function keptOrigin(rekeyed: RecordSignature, origin: RowOrigin): KeptOrigin | null {
    const version = rekeyed.originVersion;
    if (!version) return null;
    const read = readRecordSignature(origin.signature);
    if (read.is === 'newer' || (read.is === 'v2' && read.version !== version)) return null;
    const { signerId, envelope, keyEpoch, keyEnvelope } = origin;
    const writer =
        read.is === 'v2'
            ? rowWriter(read, signerId)
            : signerId && { kind: 'account' as const, userId: signerId, keyVersion: version };
    if (!writer) return null;
    return {
        writer,
        envelope,
        signature: read.signature,
        keyEpoch,
        keyEnvelope,
        held: rekeyed.held,
    };
}

/*
 * In which form `by` signed the record as it is about to be stored, and the half that came with it; null
 * unless both halves hold, under the keys `by` has now. `origin` is what a rekeyed one keeps; for any other
 * form it plays no part.
 */
export async function wholeSignature(
    signed: SignedRecord,
    signature: Uint8Array,
    by: WriterKeys,
    halves: RequestHalves,
    origin: RowOrigin | null = null,
): Promise<{ form: RecordForm; half: Half } | null> {
    const kept = recordSignature(signature);
    const writer = kept && rowWriter(kept, by.writer.kind === 'account' ? by.writer.userId : null);
    if (!kept || !writer || !sameWriter(writer, by.writer)) return null;
    const { form } = kept;
    let as: SignedAs;
    if (form === 'rekeyed') {
        const from = origin && keptOrigin(kept, origin);
        if (!from) return null;
        as = { form, writer, origin: from };
    } else as = { form, writer };
    let message: Uint8Array;
    try {
        message = await recordStatement(signed, as);
    } catch {
        return null; // no statement says that of such a record
    }
    if (!verifySignature(by.signingPublicKey, message, kept.signature)) return null;
    const half = await halves.covering(message, kept.signature, by);
    return half && { form, half };
}

/*
 * A signed write from an account whose identity is still version 1: clients
 * upgrade on unlock before any write (docs/identity-pq-design.md 5), so this is
 * an outdated build. Thrown, not reported as a bad signature, so the API can
 * tell it to update (409) instead of calling its signature forged.
 */
export class OutdatedIdentityError extends Error {
    override name = 'OutdatedIdentityError';
    constructor() {
        super('Update HushOS to save changes.');
    }
}
/*
 * A write signed in version 1 by an account that has version 3 keys: an app that was open while another
 * device upgraded it. Its keys are no longer the account's, so it is refused as any signature under replaced
 * keys is (`bad-signature`, 400), which every released app answers by reading its identity again. The data
 * beside it says why. Never taken quietly, which would hide an app that forgot to change.
 */
export class UpgradedIdentityError extends Error {
    override name = 'UpgradedIdentityError';
    constructor() {
        super('This change was not signed by your keys.');
    }
}

/*
 * A version of bytes that have a root, about to be signed as one's own writing, taken in or restored, by an account
 * still on version 2 keys. Version 1 of a statement has no words for the bytes, so nothing is written: the app moves
 * the account to version 3 keys and asks again. A key change isn't refused (rotations.ts), or a family with such a
 * member couldn't remove anybody.
 */
export class NeedsIdentityV3Error extends Error {
    override name = 'NeedsIdentityV3Error';
    constructor() {
        super('Update HushOS to do this with this file.');
    }
}

/* What the account signs with now, or null without an identity. */
export async function signingIdentity(tx: Tx, userId: string) {
    const [identity] = await tx
        .select({
            version: accountIdentities.version,
            keyVersion: accountIdentities.keyVersion,
            signingPublicKey: accountIdentities.signingPublicKey,
            mlDsaPublicKey: accountIdentities.mlDsaPublicKey,
        })
        .from(accountIdentities)
        .where(eq(accountIdentities.userId, userId));
    if (!identity) return null;
    if (identity.version < 2) throw new OutdatedIdentityError();
    return identity;
}

/* A record about to be stored, as each version signs it, with what the app sent. */
export type SentRecord = SignedStatement & { record: SignedRecord };
/*
 * A signature that was found good. No column takes it as it is here: only keepSignatures makes a row's of it,
 * which stores the half that goes with it.
 */
export type Checked = { checked: Buffer; half: Half | null };
/* A record's: `ordinary` says it is its signer's own writing. */
export type CheckedRecord = Checked & { form: StatementForm };
const inVersion1 = (signature: Uint8Array): Checked => ({
    checked: Buffer.from(signature),
    half: null,
});
/*
 * The signatures of records that are about to be written, as their columns take them, their lattice halves
 * stored in the same transaction. Called where the rows are written, once nothing can refuse the write any
 * more: a refusal that commits would leave the halves of a record there isn't.
 */
export async function keepSignatures<const T extends readonly Checked[]>(tx: Tx, records: T) {
    await storeHalves(
        tx,
        records.flatMap(({ half }) => half ?? []),
    );
    return records.map(({ checked }) => checked as KeptSignature) as {
        [K in keyof T]: KeptSignature;
    };
}
const FORMS = { written: 'ordinary', saved: 'saved', resealed: 'resealed' } as const;

/*
 * Whether the keys the account has now are its upgrade's, which kept the Ed25519 key: what it signed in
 * version 1 just before is by that key. Never of keys replaced by hand, nor of an account that began on version 3.
 */
async function justUpgraded(
    tx: Tx,
    userId: string,
    { keyVersion, signingPublicKey }: { keyVersion: number; signingPublicKey: Buffer },
    listKey: Buffer,
) {
    const [before] = await tx
        .select({
            version: accountIdentityHistory.version,
            signingPublicKey: accountIdentityHistory.signingPublicKey,
            mlDsaPublicKey: accountIdentityHistory.mlDsaPublicKey,
        })
        .from(accountIdentityHistory)
        .where(
            and(
                eq(accountIdentityHistory.userId, userId),
                eq(accountIdentityHistory.replacedByKeyVersion, keyVersion),
            ),
        );
    return (
        before?.version === 2 &&
        before.signingPublicKey.equals(signingPublicKey) &&
        before.mlDsaPublicKey?.equals(listKey) === true
    );
}

/* An account as it signs now: `whole` with both halves' keys, or null where it signs in version 1. */
export type SigningAccount = {
    userId: string;
    keyVersion: number;
    signingPublicKey: Buffer;
    whole: WriterKeys | null;
    halves: RequestHalves;
};
/*
 * Who `userId` signs as, for a write that brings `signatures`; null without keys to sign with. One of them in
 * version 1 from an account on version 3 is refused here, whatever else the write has.
 *
 * `listKey`: the ML-DSA key the family's member list in the same request is signed with, which goes again as the
 * very same bytes, also after an upgrade. What goes with a list signed by the pair the upgrade replaced may be in
 * version 1 still, and nothing else may (checkRoster in packages/groups takes such a list).
 */
export async function signingAccount(
    tx: Tx,
    userId: string,
    signatures: readonly Uint8Array[],
    halves: RequestHalves = new RequestHalves(),
    listKey?: Buffer,
): Promise<SigningAccount | null> {
    const identity = await signingIdentity(tx, userId);
    if (!identity) return null;
    const { signingPublicKey, mlDsaPublicKey, keyVersion } = identity;
    const own = { userId: userId.toLowerCase(), keyVersion, signingPublicKey, halves };
    if (identity.version === 2) return { ...own, whole: null };
    if (signatures.some((signature) => signature.length === SIZES.writerSignature[1])) {
        if (listKey && (await justUpgraded(tx, userId, identity, listKey)))
            return { ...own, whole: null };
        throw new UpgradedIdentityError();
    }
    if (!mlDsaPublicKey) return null;
    const writer = { kind: 'account' as const, userId: own.userId, keyVersion };
    return { ...own, whole: { writer, signingPublicKey, mlDsaPublicKey } };
}
/* The version of the list of a past key `userId` signs (historyListStatement): what its device is told the lines of. */
export async function listVersionOf(tx: Tx, userId: string): Promise<1 | 2> {
    const [identity] = await tx
        .select({ version: accountIdentities.version })
        .from(accountIdentities)
        .where(eq(accountIdentities.userId, userId));
    return identity?.version === 3 ? 2 : 1;
}

/* One record `by` signed as its own writing, as taken in or as locked again, in the version its keys sign. */
export async function checkedRecord(
    by: SigningAccount,
    sent: SentRecord,
): Promise<CheckedRecord | null> {
    if (!by.whole) {
        const form = signedForm(by.signingPublicKey, sent);
        return form && { form, ...inVersion1(sent.signature) };
    }
    const whole = await wholeSignature(sent.record, sent.signature, by.whole, by.halves);
    // Only a key change locks a record again and keeps its writer's beside it (checkedRekey).
    if (!whole || whole.form === 'rekeyed') return null;
    return { form: FORMS[whole.form], checked: Buffer.from(sent.signature), half: whole.half };
}
/* One a key change locked again over `origin`, its writer's own record; `statement` is what version 1 says of that. */
export async function checkedRekey(
    by: SigningAccount,
    record: SignedRecord,
    statement: () => Buffer,
    signature: Buffer,
    origin: RowOrigin,
): Promise<Checked | null> {
    if (!by.whole)
        return verifySignature(by.signingPublicKey, statement(), signature)
            ? inVersion1(signature)
            : null;
    const whole = await wholeSignature(record, signature, by.whole, by.halves, origin);
    return whole?.form === 'rekeyed' ? { checked: signature, half: whole.half } : null;
}
/* The list that ends a file's past key, in the version its signer's keys sign. */
export async function checkedList(
    by: SigningAccount,
    statement: (version: 1 | 2) => Buffer,
    signature: Buffer,
): Promise<Checked | null> {
    if (!by.whole)
        return verifySignature(by.signingPublicKey, statement(1), signature)
            ? inVersion1(signature)
            : null;
    // One with a good head, or none: listSignature throws for a wrong one, and takes one without as version 1's.
    const read = recordSignature(signature) && listSignature(signature, by.keyVersion);
    if (!read) return null;
    const message = statement(2);
    if (!verifySignature(by.signingPublicKey, message, read.signature)) return null;
    const half = await by.halves.covering(message, read.signature, by.whole);
    return half && { checked: signature, half };
}

/*
 * Whether `userId` signed every one of `records`, with the keys the account has now and in the version those
 * keys sign: null if not. Checked inside the writing transaction, before any row changes, so a write either
 * lands signed or not at all. Nothing is stored here (keepSignatures). `listKey` as in signingAccount.
 */
export async function checkRecords(
    tx: Tx,
    userId: string,
    records: readonly SentRecord[],
    halves?: RequestHalves,
    listKey?: Buffer,
): Promise<CheckedRecord[] | null> {
    const signatures = records.map(({ signature }) => signature);
    const by = await signingAccount(tx, userId, signatures, halves, listKey);
    if (!by) return null;
    if (!by.whole && records.some(({ record }) => 'bytes' in record && record.bytes !== 'unread'))
        throw new NeedsIdentityV3Error();
    const checked: CheckedRecord[] = [];
    for (const record of records) {
        const found = await checkedRecord(by, record);
        if (!found) return null;
        checked.push(found);
    }
    return checked;
}
