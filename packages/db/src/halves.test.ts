import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { packRecordSignature } from '@hushos/crypto/record-signature';
import { getColumnTable, getTableName, sql, TransactionRollbackError } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { registered, signedIn } from '../test/accounts';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    holdOwnWorkspace,
    lockObserver,
    resetDatabase,
} from '../test/helpers';
import { onSigningVersion3, penV2 } from '../test/writing';
import * as auth from './auth';
import { db } from './client';
import * as drive from './drive';
import { cleanupHalves, signatureHalves, SIGNATURE_COLUMNS } from './halves';
import {
    accountIdentities,
    driveFormerSealers,
    driveSignatureBatches,
    driveSignatureHalves,
} from './schema';
import type { Tx } from './sessions';

beforeEach(resetDatabase);
afterAll(closeDatabase);

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();
const nameOf = ({ signature }: (typeof SIGNATURE_COLUMNS)[number]) =>
    `${getTableName(getColumnTable(signature))}.${signature.name}`;
/* Signatures of other things: of people's keys, shares, links, families, devices and sign-in. */
const OF_NO_RECORD =
    /^(account_|accounts_|group|two_step|drive_shares\.record_signature|drive_links\.record_signature|drive_link_generations\.record_signature|drive_former_sealers\.keys_signature|drive_signature_batches\.signature|drive_add_links\.)/;

test('every column with a record’s signature is one the clean-up reads', async () => {
    const { rows } = await db.execute<{ name: string }>(sql`
        select table_name || '.' || column_name as name from information_schema.columns
        where table_schema = 'public' and data_type = 'bytea' and column_name like '%signature%'`);
    const ofRecords = rows.map(({ name }) => name).filter((name) => !OF_NO_RECORD.test(name));
    expect(SIGNATURE_COLUMNS.map(nameOf).sort()).toEqual(ofRecords.sort());
    // And of each it knows who signed, but for a name still being sent.
    expect(SIGNATURE_COLUMNS.filter(({ signer }) => !signer).map(nameOf)).toEqual([
        'drive_uploads.name_signature',
    ]);
    // Each by the column that names them: who wrote it, or who locked it again.
    for (const { signature, signer } of SIGNATURE_COLUMNS)
        if (signer)
            expect(signer.name).toBe(
                signature.name === 'previous_rekey_signature'
                    ? 'previous_rekeyer'
                    : signature.name.replace(/(rekey_)?signature$/, 'signer'),
            );
});

/* A drive on version 3 keys with a root; `folder` makes one in it and gives its signature's half. */
async function driveOnVersion3() {
    const owner = await createTestAccount();
    await createTestIdentity(owner.userId);
    await holdOwnWorkspace(owner);
    await onSigningVersion3(owner.userId);
    const at = { workspaceId: owner.workspaceId, userId: owner.userId };
    const epoch = async () => (await drive.allocateKeyEpochs(at.workspaceId, 1))!.from;
    const envelope = async (by: ReturnType<typeof penV2>, id: string, parentKeyEpoch: number) => {
        const metadataEnvelope = randomBytes(100);
        const statement = { workspaceId: at.workspaceId, nodeId: id, kind: 'folder' as const };
        return {
            keyEpoch: await epoch(),
            parentKeyEpoch,
            keyEnvelope: randomBytes(72),
            metadataEnvelope,
            metadataSignature: await by.name(
                { ...statement, metadataVersion: 1 },
                metadataEnvelope,
            ),
        };
    };
    const by = penV2(at.userId);
    const id = randomUUID();
    const envelopes = await envelope(by, id, 1);
    const made = await drive.createRoot({ ...at, id, envelopes, halves: await by.halves() });
    if (made.status !== 'created') throw new Error(made.status);
    const { root } = made;
    async function folders(count: number) {
        const pen = penV2(at.userId);
        const asked = [];
        for (let n = 0; n < count; n++) {
            const folder = randomUUID();
            asked.push({
                id: folder,
                parentId: root.id,
                envelopes: await envelope(pen, folder, root.keyEpoch),
            });
        }
        const done = await drive.createFolders({
            ...at,
            folders: asked,
            halves: await pen.halves(),
        });
        if (done.status !== 'created') throw new Error(done.status);
        return {
            ids: asked.map((folder) => folder.id),
            halves: pen.signed.map(({ ed25519 }) => sha256(ed25519)),
        };
    }
    return { ...at, root, folders, half: sha256(by.signed[0]!.ed25519) };
}
/* A signature with its head, by nobody in particular, and its half in a batch of its own, stored long ago. */
async function strayHalf(storedAt = new Date(0)) {
    const [batch, ed25519] = [randomBytes(4627), randomBytes(64)];
    const id = sha256(ed25519);
    await db
        .insert(driveSignatureBatches)
        .values({ id: sha256(batch), signature: batch, count: 1, storedAt });
    await db
        .insert(driveSignatureHalves)
        .values({ id, batchId: sha256(batch), index: 0, path: Buffer.alloc(0), storedAt });
    const signature = Buffer.from(
        packRecordSignature({
            form: 'written',
            writer: 'account',
            version: 1,
            linkId: null,
            originVersion: null,
            held: false,
            signature: ed25519,
        }),
    );
    return { id, batchId: sha256(batch), signature };
}
/* An account that is gone, whose keys were kept because a record may name it. */
async function formerSigner() {
    const userId = randomUUID();
    await db.insert(driveFormerSealers).values({
        userId,
        version: 3,
        keyVersion: 1,
        encryptionPublicKey: randomBytes(32),
        signingPublicKey: randomBytes(32),
        mlDsaPublicKey: randomBytes(2592),
        kemPublicKey: randomBytes(1568),
        keysSignature: randomBytes(4691),
        links: [],
        signed: true,
        createdAt: new Date(0),
    });
    return userId;
}
async function rolledBack(work: (tx: Tx) => Promise<void>) {
    const undone = db.transaction(async (tx) => {
        await work(tx);
        tx.rollback();
    });
    await expect(undone).rejects.toBeInstanceOf(TransactionRollbackError);
}
const old = () =>
    db.execute(
        sql`with b as (update drive_signature_batches set stored_at = 'epoch') update drive_signature_halves set stored_at = 'epoch'`,
    );
const kept = async () =>
    (await db.select({ id: driveSignatureHalves.id }).from(driveSignatureHalves))
        .map(({ id }) => id.toString('hex'))
        .sort();
const hex = (ids: Buffer[]) => ids.map((id) => id.toString('hex')).sort();

describe('the clean-up', () => {
    test('takes a half no record names once it is a week old, and its batch with the last of them', async () => {
        const day = 24 * 3600_000;
        const gone = await strayHalf(new Date(Date.now() - 8 * day));
        const young = await strayHalf(new Date(Date.now() - 6 * day));
        expect(await cleanupHalves()).toMatchObject({ halves: 1, batches: 1 });
        expect(await kept()).toEqual(hex([young.id]));
        const batches = await db.select().from(driveSignatureBatches);
        expect(batches.map(({ id }) => id)).toEqual([young.batchId]);
        expect(gone.id).not.toEqual(young.id);
    });

    test('leaves those of every record there is, and a batch that one of them is still in', async () => {
        const own = await driveOnVersion3();
        const { ids, halves } = await own.folders(3);
        await old();
        await db.execute(sql`delete from drive_nodes where id = ${ids[1]}`);
        expect(await cleanupHalves()).toMatchObject({ halves: 1, batches: 0 });
        expect(await kept()).toEqual(hex([own.half, halves[0]!, halves[2]!]));
    });

    /*
     * One column at a time, in a row that has nothing else: the table's rules are about its other columns, so
     * they are dropped, in a transaction that is rolled back.
     */
    test.each(SIGNATURE_COLUMNS.map((column) => [nameOf(column), column] as const))(
        'leaves one that only %s names, and the keys of a deleted account it says signed',
        async (_, { signature, signer }) => {
            const stray = await strayHalf();
            const userId = await formerSigner();
            const table = getTableName(getColumnTable(signature));
            await rolledBack(async (tx) => {
                const { rows } = await tx.execute<{ name: string }>(
                    sql`select conname as name from pg_constraint where conrelid = ${table}::regclass and contype <> 'f' order by contype = 'n'`,
                );
                for (const { name } of rows)
                    await tx.execute(
                        sql`alter table ${getColumnTable(signature)} drop constraint if exists ${sql.identifier(name)} cascade`,
                    );
                // Nor has the row a drive, or its signer an account.
                await tx.execute(
                    sql`alter table ${getColumnTable(signature)} disable trigger user`,
                );
                const named = signer ? sql`, ${sql.identifier(signer.name)}` : sql``;
                const whose = signer ? sql`, ${userId}` : sql``;
                await tx.execute(
                    sql`insert into ${getColumnTable(signature)} (${sql.identifier(signature.name)}${named}) values (${stray.signature}${whose})`,
                );
                expect(await cleanupHalves(tx)).toEqual({
                    halves: 0,
                    batches: 0,
                    // An upload's name says nothing of who signed it: its version does.
                    keys: signer ? 0 : 1,
                });
            });
            // And without that row it goes.
            expect(await cleanupHalves()).toEqual({ halves: 1, batches: 1, keys: 1 });
        },
    );

    test('waits for a write that brings an old half again, and leaves it', async () => {
        const stray = await strayHalf();
        const observer = lockObserver();
        try {
            let cleaning!: ReturnType<typeof cleanupHalves>;
            await db.transaction(async (tx) => {
                await tx.update(driveSignatureBatches).set({ storedAt: sql`now()` });
                await tx.update(driveSignatureHalves).set({ storedAt: sql`now()` });
                cleaning = cleanupHalves();
                // Its first words: the server shows no more than the first kilobyte of a statement.
                await expect
                    .poll(() => observer.waitingOn('with named as materialized'), { timeout: 5000 })
                    .toBe(true);
            });
            expect(await cleaning).toMatchObject({ halves: 0, batches: 0 });
            expect(await kept()).toEqual(hex([stray.id]));
        } finally {
            await observer.end();
        }
    });
});

describe('the keys of a deleted account', () => {
    /* Someone on version `version` keys with an account that can be deleted. */
    async function leaving(version: 2 | 3) {
        const { user } = await registered();
        await db.delete(accountIdentities).where(sql`user_id = ${user.id}`);
        await createTestIdentity(user.id);
        if (version === 3) await onSigningVersion3(user.id);
        const sessionTokenHash = await signedIn(user.id);
        const [identity] = await db
            .select()
            .from(accountIdentities)
            .where(sql`user_id = ${user.id}`);
        const gone = { userId: user.id, credentialVersion: 1, sessionTokenHash };
        return { identity: identity!, remove: () => auth.deleteAccount(gone) };
    }

    test('stay, with the version they are of, until the weekly job finds nothing that names them', async () => {
        const { identity, remove } = await leaving(3);
        expect(await remove()).toBe(true);
        const [former] = await db.select().from(driveFormerSealers);
        expect(former).toMatchObject({
            userId: identity.userId,
            version: 3,
            keyVersion: 2,
            signingPublicKey: identity.signingPublicKey,
            mlDsaPublicKey: identity.mlDsaPublicKey,
            signed: true,
        });
        // The clean-up of accounts comes every few minutes, and doesn't know.
        await auth.cleanupExpired();
        expect(await db.$count(driveFormerSealers)).toBe(1);
        // Nor does the weekly job take them on the day the account went.
        expect(await cleanupHalves()).toMatchObject({ keys: 0 });
        await db.update(driveFormerSealers).set({ createdAt: new Date(0) });
        expect(await cleanupHalves()).toMatchObject({ keys: 1 });
        await auth.cleanupExpired();
        expect(await db.$count(driveFormerSealers)).toBe(0);
    });

    test('of one that never had version 3 keys, nor replaced those they had, go at once', async () => {
        expect(await (await leaving(2)).remove()).toBe(true);
        expect(await db.$count(driveFormerSealers)).toBe(0);
    });
});

test('halves are handed out by the digest of their signature; one that isn’t there is left out', async () => {
    const own = await driveOnVersion3();
    const { halves } = await own.folders(3);
    const stray = await strayHalf();
    const found = await signatureHalves([halves[2]!, sha256(randomBytes(64)), own.half]);
    expect(found.map(({ id }) => id.toString('hex')).sort()).toEqual(hex([halves[2]!, own.half]));
    const third = found.find(({ id }) => id.equals(halves[2]!))!;
    // The odd one of three: one hash beside it, and the batch's own signature with its size.
    expect(third).toMatchObject({ index: 2, count: 3 });
    expect(third.path).toHaveLength(32);
    expect(third.batchId).toEqual(sha256(third.signature));
    expect(found.some(({ id }) => id.equals(stray.id))).toBe(false);
    expect(await signatureHalves([])).toEqual([]);
});
