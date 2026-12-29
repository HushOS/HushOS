import { createHash, randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { signLinkWord, type LinkWord } from '@hushos/crypto/link-writer';
import type { HybridSigningKey } from '@hushos/crypto/signatures';
import { SIZES } from '@hushos/crypto/sizes';
import { mlDsa87Keypair } from '../../crypto/src/primitives/pq-v3';
import { db } from '../src/client';
import { accountIdentities, driveLinkGenerations, driveLinks } from '../src/schema';
import { latticeOf, onVersion3, signingKeyFromSeed } from './helpers';

const bytes = (of: Uint8Array) => new Uint8Array(of);

/* Ed25519 and ML-DSA-87 from one label, as a person on version 3 and a link's generation have them. */
export function hybridKeys(label: string) {
    const seed = createHash('sha256').update(label).digest();
    const ed = signingKeyFromSeed(seed);
    const lattice = mlDsa87Keypair(bytes(seed));
    return {
        signer: {
            signingKey: bytes(ed.secretKey),
            mlDsaSecretKey: lattice.secretKey,
        } satisfies HybridSigningKey,
        publicKeys: {
            signingPublicKey: ed.publicKey,
            mlDsaPublicKey: Buffer.from(lattice.publicKey),
        },
    };
}
export type HybridKeys = ReturnType<typeof hybridKeys>;

/* An account createTestIdentity gave its keys, on version 3 with the ones it signs its records with. */
export async function signsLinks(userId: string) {
    const { signer, publicKeys } = hybridKeys(`hushos-test-signing:${userId}`);
    const lattice = latticeOf(userId);
    const keys = {
        signer: { ...signer, mlDsaSecretKey: lattice.secretKey },
        publicKeys: { ...publicKeys, mlDsaPublicKey: Buffer.from(lattice.publicKey) },
    };
    await onVersion3(userId);
    const [now] = await db
        .update(accountIdentities)
        .set(keys.publicKeys)
        .where(eq(accountIdentities.userId, userId))
        .returning({ keyVersion: accountIdentities.keyVersion });
    return { userId, keyVersion: now!.keyVersion, ...keys };
}

/* What a maker signs over a generation's keys in My files. */
export const wordFor = async (
    said: Omit<LinkWord, 'granterUserId' | 'granterKeyVersion'>,
    maker: { userId: string; keyVersion: number; signer: HybridSigningKey },
    of: { publicKeys: { signingPublicKey: Buffer; mlDsaPublicKey: Buffer } },
) =>
    Buffer.from(
        await signLinkWord(
            { ...said, granterUserId: maker.userId, granterKeyVersion: maker.keyVersion },
            {
                signingPublicKey: bytes(of.publicKeys.signingPublicKey),
                mlDsaPublicKey: bytes(of.publicKeys.mlDsaPublicKey),
            },
            maker.signer,
        ),
    );

/*
 * A view link's row as one that lets people edit, for a test of what other writes do to it: the columns
 * and the generation it would have. Its keys are hybridKeys(id), so a maker's word for it can be said
 * again; the rest is random bytes nothing opens. One made by its own keys is createEditLink's
 * (edit-links.ts).
 */
export async function letEdit(id: string, more: Partial<typeof driveLinks.$inferInsert> = {}) {
    const [link] = await db.select().from(driveLinks).where(eq(driveLinks.id, id));
    const { workspaceId, nodeId, granterUserId, record, recordSignature, recordMlDsaKey } = link!;
    await db.insert(driveLinkGenerations).values({
        linkId: id,
        generation: 1,
        workspaceId,
        nodeId,
        granterUserId,
        ...hybridKeys(id).publicKeys,
        ...(record
            ? { record, recordSignature, recordMlDsaKey }
            : {
                  word: randomBytes(SIZES.linkWriter.word),
                  wordKeyEpoch: link!.keyEpoch,
                  wordKeyVersion: 1,
              }),
    });
    const [row] = await db
        .update(driveLinks)
        .set({
            role: 'editor',
            generation: 1,
            secretEnvelope: null,
            writerRecord: randomBytes(SIZES.linkWriter.record),
            writerRecordKeyVersion: record ? 1 : null,
            expiresAt: link!.expiresAt ?? new Date(Date.now() + 86_400_000),
            ...more,
        })
        .where(eq(driveLinks.id, id))
        .returning();
    return row!;
}
