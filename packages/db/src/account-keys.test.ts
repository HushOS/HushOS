import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { registered } from '../test/accounts';
import { closeDatabase, resetDatabase } from '../test/helpers';
import { ensureServerSetup, getAccountKey, storeSealedAccountKey } from './account-keys';
import { db } from './client';
import { noteRegistrationStart } from './auth';
import { accountEnrollments, accountKeys, serverSecrets } from './schema';

beforeEach(resetDatabase);
afterAll(closeDatabase);

const keyOf = async (userId: string) =>
    (await db.select().from(accountKeys).where(eq(accountKeys.userId, userId)))[0]!;

test('a sealed key replaces only the row it was made from', async () => {
    const { user } = await registered();
    const other = await registered();
    const read = (await getAccountKey(user.id, 1))!;
    const now = async (row: { encryptedKey?: Buffer; credentialVersion?: number }) => {
        await db.update(accountKeys).set(row).where(eq(accountKeys.userId, user.id));
        const before = await keyOf(user.id);
        expect(await storeSealedAccountKey(read, randomBytes(97))).toBe(false);
        expect(await keyOf(user.id)).toEqual(before);
    };
    // Either on its own: a seal is good for one envelope at one credential version.
    await now({ encryptedKey: randomBytes(48) });
    await now({ encryptedKey: read.encryptedKey, credentialVersion: 2 });
    // A sign-in under the old password has no key to seal any more.
    expect(await getAccountKey(user.id, 1)).toBeNull();

    const sealed = randomBytes(97);
    expect(await storeSealedAccountKey((await getAccountKey(user.id, 2))!, sealed)).toBe(true);
    expect(await keyOf(user.id)).toMatchObject({ encryptedKey: sealed, envelopeVersion: 2 });
    expect((await keyOf(other.user.id)).encryptedKey).toHaveLength(48);
});

test('a sign-up started under two setups is no longer any one’s', async () => {
    const [enrollment] = await db
        .insert(accountEnrollments)
        .values({
            email: 'new@hush.example',
            normalizedEmail: 'new@hush.example',
            verificationTokenHash: randomBytes(32),
            expiresAt: new Date(Date.now() + 60_000),
        })
        .returning();
    const [one, other] = [randomBytes(8), randomBytes(8)];
    const startedUnder = async (id: Buffer) => {
        await noteRegistrationStart(enrollment!.id, id);
        const [row] = await db.select().from(accountEnrollments);
        return row!.sealKeyId;
    };
    expect(await startedUnder(one)).toEqual(one);
    expect(await startedUnder(one)).toEqual(one);
    // From here on nobody knows which of the two made the record a finish brings.
    expect(await startedUnder(other)).toHaveLength(0);
    expect(await startedUnder(other)).toHaveLength(0);
    expect(await startedUnder(one)).toHaveLength(0);
});

describe('the server setup kept in the database', () => {
    test('processes starting at once on an empty database agree on one', async () => {
        let made = 0;
        const values = await Promise.all(
            Array.from({ length: 6 }, () => ensureServerSetup('setup', () => `setup ${++made}`)),
        );
        const [row] = await db.select().from(serverSecrets);
        expect(row!.value).toMatch(/^setup \d$/);
        expect(new Set(values)).toEqual(new Set([row!.value]));
    });

    test('is never made for a database that has accounts and none, however many ask', async () => {
        await registered();
        expect(
            await Promise.all([1, 2, 3].map(() => ensureServerSetup('setup', () => 'new'))),
        ).toEqual([null, null, null]);
        expect(await db.select().from(serverSecrets)).toEqual([]);
    });
});
