import {
    SEALED_ACCOUNT_KEY_BYTES,
    WRAPPED_ACCOUNT_KEY_BYTES,
} from '@hushos/crypto/account-key-seal/server';
import { SIZES } from '@hushos/crypto/sizes';
import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { db } from './client';

/*
 * What a migrated database refuses by length, read back from its own constraints, against the table
 * the clients seal by. The schema's text comes from that table, but only a migration changes a
 * database: a size moved without one is a server that refuses every write of the new length, and an
 * old suite left out of the list is one whose stored rows no longer pass.
 */
const ed25519 = [SIZES.ed25519.signature];
const hybrid = [SIZES.identity[2].hybridSignature];
const kem = SIZES.mlKem[768];
const mlDsa = SIZES.mlDsa[65];
/* A person's keys, of version 2 and of version 3. */
const kems = [kem.publicKey, SIZES.mlKem[1024].publicKey];
const mlDsas = [mlDsa.publicKey, SIZES.mlDsa[87].publicKey];
const hybrids = [...hybrid, SIZES.identity[3].hybridSignature];
const mlDsaSignatures = [mlDsa.signature, SIZES.mlDsa[87].signature];
const ascending = (sizes: number[]) => sizes.sort((a, b) => a - b);
/* A family's seals: between two people on version 2, and with one or both on 3. */
const pairs = (smaller: number, larger: Record<string, number>) =>
    ascending([smaller, ...Object.values(larger)]);
const versions = [SIZES.versionEnvelope[1], SIZES.versionEnvelope[3], SIZES.versionEnvelopeV4];
const shares = ascending([...Object.values(SIZES.share), ...Object.values(SIZES.shareV5)]);
/* A signature over a record: an account's in version 1 or 2, and a link's, which only ever writes a record itself. */
const signed = [SIZES.writerSignature[1], SIZES.writerSignature[2]];
const writer = [...signed, SIZES.linkWriterSignature];
const key = [SIZES.keyEnvelope];

const EXPECTED: Record<string, readonly number[]> = {
    'account_identities.kem_public_key': kems,
    'account_identities.encrypted_kem_seed': [kem.wrappedSeed],
    'account_identities.kem_signature': ed25519,
    'account_identities.ml_dsa_public_key': mlDsas,
    'account_identities.encrypted_ml_dsa_seed': [mlDsa.wrappedSeed],
    'account_identities.keys_signature': hybrids,
    // The server's own seal over the client's envelope, which no client sees.
    'account_keys.encrypted_key': [WRAPPED_ACCOUNT_KEY_BYTES, SEALED_ACCOUNT_KEY_BYTES],
    'account_identity_history.kem_public_key': kems,
    'account_identity_history.encrypted_kem_seed': [kem.wrappedSeed],
    'account_identity_history.kem_signature': ed25519,
    'account_identity_history.ml_dsa_public_key': mlDsas,
    'account_identity_history.encrypted_ml_dsa_seed': [mlDsa.wrappedSeed],
    'account_identity_history.keys_signature': hybrids,
    'account_identity_history.new_kem_public_key': kems,
    'account_identity_history.new_ml_dsa_public_key': mlDsas,
    'account_identity_history.succession_signature': [
        ...ed25519,
        ...hybrid,
        SIZES.identity[3].upgrade,
        SIZES.identity[3].replacement,
    ],
    'account_identity_history.succession_consent': [SIZES.identity[2].successionConsent],
    'area_grants.envelope': pairs(SIZES.group[1].areaGrant, SIZES.groupV2.areaGrant),
    'group_key_seals.envelope': pairs(SIZES.group[1].keySeal, SIZES.groupV2.keySeal),
    'group_invitations.signature': hybrids,
    'group_key_successions.ed25519_signature': ed25519,
    'group_key_successions.ml_dsa_signature': mlDsaSignatures,
    'group_key_successions.new_ml_dsa_public_key': mlDsas,
    'group_key_successions.signer_ml_dsa_public_key': mlDsas,
    'group_key_successions.signer_signature': hybrids,
    'group_rosters.ed25519_signature': ed25519,
    'group_rosters.ml_dsa_signature': mlDsaSignatures,
    'group_rosters.signer_ml_dsa_public_key': mlDsas,
    'group_rosters.signer_signature': hybrids,
    'groups.first_ml_dsa_public_key': mlDsas,
    'drive_add_links.box': [SIZES.addFiles.box],
    // Under an ended link also as it was before addresses had a pin.
    'drive_add_links.maker_record': [SIZES.addFiles.makerRecordBefore, SIZES.addFiles.makerRecord],
    'drive_add_links.title': [SIZES.addFiles.title],
    'drive_sent_files.key_envelope': [SIZES.addFiles.dropKey],
    'drive_history_keys.key_envelope': [SIZES.historyEntry],
    'drive_history_keys.prev_key_envelope': [SIZES.historyEntry],
    'drive_history_keys.signature': signed,
    'drive_history_keys.prev_signature': signed,
    'drive_kept_keys.key_envelope': key,
    'drive_kept_steps.key_envelope': key,
    'drive_link_generations.ml_dsa_public_key': [SIZES.mlDsa[87].publicKey],
    'drive_link_generations.record_ml_dsa_key': mlDsas,
    'drive_link_generations.record_signature': hybrids,
    'drive_link_generations.word': [SIZES.linkWriter.word],
    'drive_links.link_envelope': key,
    'drive_links.note_envelope': [SIZES.linkNote],
    'drive_links.record_ml_dsa_key': mlDsas,
    'drive_links.record_signature': hybrids,
    'drive_nodes.key_envelope': key,
    'drive_nodes.prev_key_envelope': key,
    'drive_nodes.metadata_signature': writer,
    'drive_nodes.metadata_origin_key_envelope': key,
    'drive_nodes.metadata_origin_signature': writer,
    'drive_nodes.metadata_rekey_signature': signed,
    'drive_origin_drops.origin_key_envelope': key,
    'drive_origin_drops.origin_signature': writer,
    'drive_origin_drops.previous_envelope': versions,
    'drive_origin_drops.previous_rekey_signature': signed,
    'drive_report_items.key_envelope': key,
    'drive_replaced_history.key_envelope': [SIZES.historyEntry],
    'drive_replaced_keys.key_envelope': [72],
    'drive_replaced_steps.key_envelope': [72],
    'drive_report_items.content_key_envelope': versions,
    'drive_report_items.metadata_signature': writer,
    'drive_report_items.version_signature': writer,
    'drive_report_items.metadata_origin_key_envelope': key,
    'drive_report_items.metadata_origin_signature': writer,
    'drive_report_items.metadata_rekey_signature': signed,
    'drive_report_items.version_origin_envelope': versions,
    'drive_report_items.version_origin_key_envelope': key,
    'drive_report_items.version_origin_signature': writer,
    'drive_report_items.version_rekey_signature': signed,
    'drive_reports.page_title': [SIZES.addFiles.title],
    'drive_report_keys.key_envelope': [...Object.values(SIZES.report), SIZES.reportV3],
    'drive_shares.share_envelope': shares,
    'drive_shares.prev_share_envelope': shares,
    'drive_shares.record_ml_dsa_key': mlDsas,
    'drive_shares.record_signature': hybrids,
    'drive_signature_batches.signature': [SIZES.mlDsa[87].signature],
    'drive_uploads.name_signature': writer,
    'file_versions.content_key_envelope': versions,
    'file_versions.signature': writer,
    'file_versions.origin_envelope': versions,
    'file_versions.origin_key_envelope': key,
    'file_versions.origin_signature': writer,
    'file_versions.rekey_signature': signed,
};

/*
 * Lengths no suite changes: a content nonce, an XChaCha20 nonce, a digest or a 32-byte public key, a
 * wrapped 32-byte secret, a link's secret in its two forms. A new length of any other size fails
 * here until it is in the table, or in this list.
 */
const FIXED = new Set([16, 24, 32, 48, 104, 136]);

it('holds a migrated database to the table', async () => {
    const { rows } = await db.execute<{ name: string; definition: string }>(sql`
        select c.conrelid::regclass::text as name, pg_get_constraintdef(c.oid) as definition
        from pg_constraint c
        where c.contype = 'c' and c.connamespace = 'public'::regnamespace
            -- Sign-in's second step has no suites: its codes and proofs are its own.
            and c.conrelid::regclass::text not like 'two\\_step%'
    `);
    const found: Record<string, Set<number>> = {};
    for (const { name, definition } of rows)
        for (const match of definition.matchAll(
            /octet_length\((\w+)\) = (?:(\d+)|ANY \(ARRAY\[([\d, ]+)\]\))/g,
        ))
            for (const length of (match[2] ?? match[3]!).split(', ').map(Number)) {
                const column = `${name}.${match[1]}`;
                if (FIXED.has(length) && !(column in EXPECTED)) continue;
                (found[column] ??= new Set()).add(length);
            }
    expect(
        Object.fromEntries(
            Object.entries(found).map(([column, lengths]) => [
                column,
                [...lengths].sort((a, b) => a - b),
            ]),
        ),
    ).toEqual(EXPECTED);
});
