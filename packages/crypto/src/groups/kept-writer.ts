import { readRecordSignature, rowWriter } from '../drive/record-signature';
import {
    recordCopy,
    recordIntegrity,
    type SignedRecord,
    type SignedVerdict,
} from '../drive/signed-records';
import { CryptoError } from '../primitives/errors';
import { copyOf, decode } from '../primitives/keys';
import type { Writer } from '../primitives/signature-batch';
import { integrityOf, metadataStatements, versionStatements } from '../primitives/signatures';
import { isClaimed, pairsIn, withAnyLarger, type PersonKeys } from '../trust/writer-keys';
import type { Vouched } from './group-trust';

/* Their own signature, whatever it says of the record. */
const GOOD: ReadonlySet<SignedVerdict> = new Set([
    'verified',
    'seen',
    'retired-key',
    'saved-from-link',
    'resealed',
]);

/*
 * Who wrote a record that a key change locks again, as version 2 names them (docs/identity-v3-design.md 4). `signed`
 * is the record as they signed it. Theirs in version 2 says under which key version, or through which link. One in
 * version 1 doesn't, so that is found out here: the one it holds under, or else the one this device knows them by now,
 * or 1 of somebody it knows nothing of. `signerId`: null where no account is named, and then only a link can be. Null
 * where nobody is, or the signature is none this app reads.
 *
 * `held`: theirs is good by keys this device has for them, not by what others alone say. It is a word to whoever reads
 * the record later, and never decides whether the record goes along: a key change ends somebody's access.
 */
export async function keptWriter(
    given: SignedRecord,
    origin: { signerId: string | null; signature: Uint8Array },
    writers: (userId: string) => Promise<Vouched | null>,
): Promise<{ writer: Writer; version: number; held: boolean } | null> {
    const [signed, signature] = [recordCopy(given), copyOf(origin.signature)];
    const userId = origin.signerId?.toLowerCase() ?? null;
    let own;
    try {
        own = readRecordSignature(signature);
    } catch (error) {
        if (error instanceof CryptoError) return null;
        throw error;
    }
    if (own.is === 'newer' || (own.is === 'v2' && own.form === 'rekeyed')) return null;
    // What can't be found out about somebody is nothing known of them.
    const known = userId === null ? null : await writers(userId).catch(() => null);
    const keys = known?.keys ?? null;
    if (own.is === 'v2') {
        const { version } = own;
        const writer = rowWriter(own, userId);
        if (!writer) return null;
        const form = own.form as Exclude<typeof own.form, 'rekeyed'>;
        const pairs =
            keys && writer.kind === 'account' && !isClaimed(keys, version)
                ? pairsIn(writer.userId, withAnyLarger(keys))
                : null;
        const verdict =
            pairs && (await recordIntegrity(signed, { form, writer }, own.signature, pairs));
        return { writer, version, held: !!verdict && GOOD.has(verdict) };
    }
    if (userId === null) return null;
    const as = (keyVersion: number): Writer => ({ kind: 'account', userId, keyVersion });
    if (!known || !keys) return { writer: as(1), version: 1, held: false };
    const at = await versionItHolds(signed, signature, known, keys);
    const version = at ?? keys.current.keyVersion;
    return { writer: as(version), version, held: at !== null && !isClaimed(keys, at) };
}

/*
 * The newest version whose key it holds under: an upgrade keeps the Ed25519 key, and whoever met them after it knows
 * them by the later version alone.
 */
export async function versionItHolds(
    given: SignedRecord,
    by: Uint8Array,
    { signer }: Vouched,
    { current, retired }: PersonKeys,
): Promise<number | null> {
    const [signed, signature] = [recordCopy(given), copyOf(by)];
    const onlyVersion2 = signer.onlyVersion2?.map(copyOf);
    const newestFirst = [...retired].sort((one, other) => other.keyVersion - one.keyVersion);
    const all = [current, ...newestFirst].map(({ keyVersion, signingPublicKey }) => ({
        keyVersion,
        key: { current: decode(signingPublicKey, 32), retired: [], onlyVersion2 },
    }));
    const statements = async () =>
        signed.record === 'metadata'
            ? metadataStatements(signed.statement, signed.envelope)
            : versionStatements(signed.statement, signed.envelope);
    for (const { keyVersion, key } of all)
        if (GOOD.has(await integrityOf(statements, signature, key))) return keyVersion;
    return null;
}
