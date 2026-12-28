import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, expect, test } from 'vitest';
import { db } from '../../db/src/client';
import { accountIdentities } from '../../db/src/schema';
import { deletesAccount } from '../../db/test/accounts';
import {
    closeDatabase,
    createTestAccount,
    createTestFamily,
    holdOwnWorkspace,
    replacedVersion2,
    resetDatabase,
} from '../../db/test/helpers';
import { file, member, root, type Account } from '../test/fixtures';
import { FORMER_WRITERS_PER_MINUTE, MAX_FORMER_WRITER_RECORDS } from './protocol';
import * as server from './server';

/*
 * The keys of who wrote something and deleted their account, as a client asks for them: by the records, in a drive it
 * can read, so many at a time. Whom a record names and who may ask about it is packages/db's (former-writers.test.ts).
 */

let maya: Account;
let ben: Account;
let ws: string;
let written: { nodeIds: string[]; versionIds: string[] };

beforeEach(async () => {
    await resetDatabase();
    [maya, ben] = [await member(), await member()];
    const { areaIds } = await createTestFamily({
        organizerId: maya.userId,
        members: [{ userId: ben.userId }],
    });
    ws = areaIds[0]!;
    for (const { userId } of [maya, ben]) await holdOwnWorkspace({ userId, workspaceId: ws });
    const top = await root({ ...maya, workspaceId: ws });
    const doc = await file({ ...ben, workspaceId: ws }, top);
    written = { nodeIds: [doc.id], versionIds: [doc.currentVersionId!] };
});
afterAll(closeDatabase);

test('the keys and links are handed over as any person’s are, and only once they are gone', async () => {
    await replacedVersion2(ben.userId);
    const keys = (await db.select().from(accountIdentities)).find(
        ({ userId }) => userId === ben.userId,
    );
    const ask = () => server.formerWriters(maya.userId, ws, written);
    expect(await ask()).toEqual({ people: [] });
    expect(await deletesAccount(ben.userId)).toBe(true);
    const b64 = (bytes: Buffer | null) => bytes!.toString('base64url');
    expect(await ask()).toEqual({
        people: [
            {
                id: ben.userId,
                keyVersion: 2,
                identityVersion: 2,
                encryptionPublicKey: b64(keys!.encryptionPublicKey),
                signingPublicKey: b64(keys!.signingPublicKey),
                mlDsaPublicKey: b64(keys!.mlDsaPublicKey),
                kemPublicKey: b64(keys!.kemPublicKey),
                keysSignature: b64(keys!.keysSignature),
                links: [
                    expect.objectContaining({
                        oldKeyVersion: 1,
                        newKeyVersion: 2,
                        newSigningPublicKey: b64(keys!.signingPublicKey),
                    }),
                ],
            },
        ],
    });
});

test('somebody who can read nothing in the drive is refused; so are none, too many at once and too many a minute', async () => {
    const stranger = await createTestAccount();
    await expect(server.formerWriters(stranger.userId, ws, written)).rejects.toMatchObject({
        status: 404,
    });
    const ids = (count: number) => Array.from({ length: count }, () => randomUUID());
    const half = MAX_FORMER_WRITER_RECORDS / 2;
    const ask = (nodeIds: string[], versionIds: string[]) =>
        server.formerWriters(maya.userId, ws, { nodeIds, versionIds });
    for (const [nodes, versions] of [
        [0, 0],
        [half, half + 1],
    ] as const)
        await expect(ask(ids(nodes), ids(versions))).rejects.toMatchObject({
            code: 'invalid',
            status: 400,
        });
    for (let sent = 0; sent < FORMER_WRITERS_PER_MINUTE; sent += 1) await ask(ids(half), ids(half));
    await expect(ask(ids(1), [])).rejects.toMatchObject({ status: 429 });
}, 60_000);
