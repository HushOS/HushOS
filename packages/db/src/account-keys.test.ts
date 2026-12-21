import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { registered } from '../test/accounts';
import { closeDatabase, resetDatabase } from '../test/helpers';
import { ensureServerSetup, sealPlainAccountKeys } from './account-keys';
import { db } from './client';
import { accountKeys, serverSecrets } from './schema';

beforeEach(resetDatabase);
afterAll(closeDatabase);

const keyOf = async (userId: string) =>
    (await db.select().from(accountKeys).where(eq(accountKeys.userId, userId)))[0]!;

describe('sealing plain rows', () => {
    test('stops and goes on where it stopped, and writes nothing twice', async () => {
        const all = [];
        for (let made = 0; made < 5; made++) all.push((await registered()).user.id);
        const sealed = new Map<string, Buffer>();
        const seal = async (row: { userId: string }) => {
            expect(sealed.has(row.userId)).toBe(false);
            sealed.set(row.userId, randomBytes(97));
            return sealed.get(row.userId)!;
        };
        expect(await sealPlainAccountKeys(2, seal)).toEqual({ moved: 2, read: 2 });
        expect(await sealPlainAccountKeys(2, seal)).toEqual({ moved: 2, read: 2 });
        expect(await sealPlainAccountKeys(2, seal)).toEqual({ moved: 1, read: 1 });
        expect(await sealPlainAccountKeys(2, seal)).toEqual({ moved: 0, read: 0 });
        for (const id of all) expect((await keyOf(id)).encryptedKey).toEqual(sealed.get(id));
    });

    test('a password changed between the read and the write keeps its new envelope', async () => {
        const { user } = await registered();
        const changed = randomBytes(48);
        const result = await sealPlainAccountKeys(10, async () => {
            // On another connection, committed before the seal is written.
            await db
                .update(accountKeys)
                .set({ encryptedKey: changed, credentialVersion: 2 })
                .where(eq(accountKeys.userId, user.id));
            return randomBytes(97);
        });
        expect(result).toEqual({ moved: 0, read: 1 });
        expect(await keyOf(user.id)).toMatchObject({ encryptedKey: changed, envelopeVersion: 1 });
    });

    test('a page that fails leaves every row plain', async () => {
        const first = await registered();
        const second = await registered();
        let sealed = 0;
        await expect(
            sealPlainAccountKeys(10, async () => {
                if (sealed++) throw new Error('stopped');
                return randomBytes(97);
            }),
        ).rejects.toThrow();
        for (const { user } of [first, second])
            expect((await keyOf(user.id)).encryptedKey).toHaveLength(48);
    });

    test('leaves the rows alone while another process seals', async () => {
        const { user } = await registered();
        const other = new Client({ connectionString: process.env.DATABASE_URL });
        await other.connect();
        try {
            await other.query('select pg_advisory_lock($1::bigint)', [0x616b65]);
            expect(await sealPlainAccountKeys(10, async () => randomBytes(97))).toBeNull();
            expect((await keyOf(user.id)).encryptedKey).toHaveLength(48);
        } finally {
            await other.end();
        }
        expect(await sealPlainAccountKeys(10, async () => randomBytes(97))).toMatchObject({
            moved: 1,
        });
    });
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
