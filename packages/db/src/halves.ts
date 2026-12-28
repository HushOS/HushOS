import { and, eq, getColumnTable, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { SIZES } from '@hushos/crypto/sizes';
import { db } from './client';
import {
    driveFormerSealers,
    driveHistoryKeys,
    driveKeptNames,
    driveNodes,
    driveOriginDrops,
    driveReplacedParts,
    driveReportItems,
    driveSignatureBatches,
    driveSignatureHalves,
    driveUploads,
    fileVersions,
} from './schema';
import type { KeptSignature } from './schema/signatures';
import type { Tx } from './sessions';

/*
 * The lattice halves of version 2 signatures, handed out and cleared up (docs/identity-v3-design.md 4). They are
 * stored with their records (record-signatures.ts).
 */

type Kept = {
    signature: AnyPgColumn<{ data: KeptSignature }>;
    /* Whose id stays there once their account is deleted. None: the column is emptied with the account. */
    signer: AnyPgColumn | null;
};
/*
 * Every column that holds a record's signature: what no longer stands in any of them, nobody can ask a half
 * for. One that is missing here loses its halves after a week, so halves.test.ts holds the list to the
 * database's own columns.
 */
export const SIGNATURE_COLUMNS: readonly Kept[] = [
    { signature: driveNodes.metadataSignature, signer: null },
    { signature: driveNodes.metadataRekeySignature, signer: null },
    { signature: driveNodes.metadataOriginSignature, signer: driveNodes.metadataOriginSignerId },
    { signature: driveNodes.prevMetadataSignature, signer: driveNodes.prevMetadataSignerId },
    { signature: driveNodes.prevMetadataRekeySignature, signer: driveNodes.prevMetadataSignerId },
    {
        signature: driveNodes.prevMetadataOriginSignature,
        signer: driveNodes.prevMetadataOriginSignerId,
    },
    { signature: fileVersions.signature, signer: null },
    { signature: fileVersions.rekeySignature, signer: null },
    { signature: fileVersions.originSignature, signer: fileVersions.originSignerId },
    { signature: driveHistoryKeys.signature, signer: driveHistoryKeys.signerId },
    { signature: driveHistoryKeys.prevSignature, signer: driveHistoryKeys.prevSignerId },
    { signature: driveOriginDrops.originSignature, signer: driveOriginDrops.originSignerId },
    {
        signature: driveOriginDrops.previousRekeySignature,
        signer: driveOriginDrops.previousRekeyerId,
    },
    { signature: driveUploads.nameSignature, signer: null },
    { signature: driveKeptNames.metadataSignature, signer: driveKeptNames.metadataSignerId },
    { signature: driveKeptNames.metadataRekeySignature, signer: driveKeptNames.metadataSignerId },
    {
        signature: driveKeptNames.metadataOriginSignature,
        signer: driveKeptNames.metadataOriginSignerId,
    },
    { signature: driveReplacedParts.signature, signer: driveReplacedParts.signerId },
    { signature: driveReplacedParts.rekeySignature, signer: driveReplacedParts.signerId },
    { signature: driveReplacedParts.originSignature, signer: driveReplacedParts.originSignerId },
    { signature: driveReportItems.metadataSignature, signer: driveReportItems.metadataSignerId },
    { signature: driveReportItems.versionSignature, signer: driveReportItems.versionSignerId },
    {
        signature: driveReportItems.metadataRekeySignature,
        signer: driveReportItems.metadataSignerId,
    },
    { signature: driveReportItems.versionRekeySignature, signer: driveReportItems.versionSignerId },
    {
        signature: driveReportItems.metadataOriginSignature,
        signer: driveReportItems.metadataOriginSignerId,
    },
    {
        signature: driveReportItems.versionOriginSignature,
        signer: driveReportItems.versionOriginSignerId,
    },
];

/* The most asked for at a time. */
export const HALVES_AT_ONCE = 64;

/*
 * The halves kept under `ids`, each the digest of a record's Ed25519 half, and the batches they are in. One that
 * isn't there is left out: a reader can't check it now, which is neither good nor bad. Nothing says whose any is,
 * and nobody is to take this server's word for it.
 */
export async function signatureHalves(ids: readonly Buffer[]) {
    if (!ids.length) return [];
    return db
        .select({
            id: driveSignatureHalves.id,
            index: driveSignatureHalves.index,
            path: driveSignatureHalves.path,
            batchId: driveSignatureBatches.id,
            count: driveSignatureBatches.count,
            signature: driveSignatureBatches.signature,
        })
        .from(driveSignatureHalves)
        .innerJoin(
            driveSignatureBatches,
            eq(driveSignatureBatches.id, driveSignatureHalves.batchId),
        )
        .where(inArray(driveSignatureHalves.id, ids.slice(0, HALVES_AT_ONCE)))
        .orderBy(driveSignatureHalves.id);
}

/* How long a half that no record names is left alone. Longer than any request or any upload's last try. */
const UNNAMED_FOR = sql`interval '7 days'`;
const isWhole = (signature: AnyPgColumn) =>
    sql`octet_length(${signature}) >= ${sql.raw(String(SIZES.writerSignature[2]))}`;
const everywhere = (each: (kept: Kept) => SQL | null) =>
    sql.join(
        SIGNATURE_COLUMNS.flatMap((kept) => each(kept) ?? []),
        sql` union all `,
    );

/*
 * Deletes the halves no record names any more, then the batches left with none, and forgets the public keys of
 * deleted accounts that no record names. Once a week: it reads every table with signatures from end to end, and
 * doesn't start on that before there is something old enough to go.
 *
 * Each of the three is one statement, so it sees every record at one moment, also one that is moving from one
 * column to another. A half is stored again whenever its record is, in the record's own transaction, which renews
 * its date: this waits for that row and then looks at the date again, so what a request stores beside it stays.
 */
export async function cleanupHalves(on: Tx | typeof db = db) {
    const old = (stored: AnyPgColumn) => sql`${stored} < now() - ${UNNAMED_FOR}`;
    const count = (result: { rowCount: number | null }) => result.rowCount ?? 0;
    const [due] = await on
        .select({ id: driveSignatureHalves.id })
        .from(driveSignatureHalves)
        .where(old(driveSignatureHalves.storedAt))
        .limit(1);
    const halves = due
        ? count(
              await on.execute<{ id: string }>(sql`
        with named as materialized (${everywhere(
            ({ signature }) =>
                sql`select sha256(substring(${signature} from octet_length(${signature}) - ${SIZES.ed25519.signature - 1}::int)) as id from ${getColumnTable(signature)} where ${isWhole(signature)}`,
        )})
        delete from ${driveSignatureHalves}
        where ${old(driveSignatureHalves.storedAt)}
            and not exists (select 1 from named where named.id = ${driveSignatureHalves.id})`),
          )
        : 0;
    const batches = count(
        await on.execute<{ id: string }>(sql`
        delete from ${driveSignatureBatches}
        where ${old(driveSignatureBatches.storedAt)}
            and not exists (select 1 from ${driveSignatureHalves} where ${driveSignatureHalves.batchId} = ${driveSignatureBatches.id})`),
    );
    const [former] = await on
        .select({ id: driveFormerSealers.userId })
        .from(driveFormerSealers)
        .where(eq(driveFormerSealers.signed, true))
        .limit(1);
    // The row itself goes with the next clean-up of accounts, unless a share still opens under those keys.
    const keys = former
        ? count(
              await on
                  .update(driveFormerSealers)
                  .set({ signed: false })
                  .where(
                      and(
                          eq(driveFormerSealers.signed, true),
                          sql`not exists (select 1 from (${everywhere(
                              ({ signature, signer }) =>
                                  signer &&
                                  sql`select ${signer} as id from ${getColumnTable(signature)} where ${isWhole(signature)} and ${isNotNull(signer)}`,
                          )}) as named where named.id = ${driveFormerSealers.userId})`,
                      ),
                  ),
          )
        : 0;
    return { halves, batches, keys };
}
