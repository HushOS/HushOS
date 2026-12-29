import { randomBytes } from 'node:crypto';
import type * as StorageEnv from '@hushos/env/storage';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { db } from '../../db/src/client';
import { closeDatabase, createTestFamily, resetDatabase } from '../../db/test/helpers';
import { member, type Account } from '../test/fixtures';
import * as server from './server';

/*
 * The server keeps only the document kinds shipped clients write: a member
 * cannot plant one other clients do not know, which every rotation of a group
 * area would then have to carry without anyone able to read it.
 */

const set = vi.hoisted(() => ({ DRIVE_ADD_LINKS_ENABLED: false }));
vi.mock('@hushos/env/storage', async (original) => {
    const real = await original<typeof StorageEnv>();
    const storageEnv = new Proxy(real.storageEnv, {
        get: (env, name) => (name in set ? Reflect.get(set, name) : Reflect.get(env, name)),
    });
    return { ...real, storageEnv };
});

const sealed = () => randomBytes(24 + 1024 + 16).toString('base64url');

let owner: Account;
beforeEach(async () => {
    await resetDatabase();
    set.DRIVE_ADD_LINKS_ENABLED = false;
    owner = await member();
});
afterAll(closeDatabase);

/* A family of theirs, and what a member's device writes into its folder for the first time. */
async function familyFolder() {
    const { areaIds } = await createTestFamily({ organizerId: owner.userId });
    const area = areaIds[0]!;
    await db.$client.query(
        `insert into workspace_keys
             (workspace_id, user_id, key_version, wrapping_salt, wrapping_nonce, encrypted_key)
         select $1, user_id, key_version, wrapping_salt, wrapping_nonce, encrypted_key
         from workspace_keys`,
        [area],
    );
    const inFamily = (kind: string) =>
        server.putWorkspaceDocument(owner.userId, area, kind, {
            version: 0,
            envelope: sealed(),
            keyVersion: 1,
        });
    return { area, inFamily };
}

describe('document kinds', () => {
    test('the tags registry is kept; a kind no shipped client writes is refused and not stored', async () => {
        const tags = await server.putWorkspaceDocument(owner.userId, owner.workspaceId, 'tags', {
            version: 0,
            envelope: sealed(),
        });
        expect(tags.document.version).toBe(1);
        await expect(
            server.putWorkspaceDocument(owner.userId, owner.workspaceId, 'pins', {
                version: 0,
                envelope: sealed(),
            }),
        ).rejects.toMatchObject({ code: 'invalid', status: 400 });
        expect(await server.workspaceDocument(owner.userId, owner.workspaceId, 'pins')).toEqual({
            document: null,
        });
    });

    test('what a person’s phones back up is kept in their own drive, and never in a family’s folder', async () => {
        const own = await server.putWorkspaceDocument(owner.userId, owner.workspaceId, 'backup', {
            version: 0,
            envelope: sealed(),
        });
        expect(own.document.version).toBe(1);
        const { area, inFamily } = await familyFolder();
        expect((await inFamily('tags')).document.version).toBe(1);
        await expect(inFamily('backup')).rejects.toMatchObject({ code: 'invalid', status: 400 });
        expect(await server.workspaceDocument(owner.userId, area, 'backup')).toEqual({
            document: null,
        });
        // Nor by a key change's request, which would then have to carry it from then on.
        expect(() =>
            server.rotatedDocumentInput({ kind: 'backup', version: 1, envelope: sealed() }),
        ).toThrow(expect.objectContaining({ code: 'invalid' }));
    });

    test('what opens a family’s links for adding files is kept in its folder, once the server has them on', async () => {
        const { area, inFamily } = await familyFolder();
        const refused = { code: 'invalid', status: 400 };
        // An app from before them couldn't carry it through a key change, so none may be there sooner.
        await expect(inFamily('add-links')).rejects.toMatchObject(refused);
        set.DRIVE_ADD_LINKS_ENABLED = true;
        expect((await inFamily('add-links')).document.version).toBe(1);
        await expect(
            server.putWorkspaceDocument(owner.userId, owner.workspaceId, 'add-links', {
                version: 0,
                envelope: sealed(),
            }),
        ).rejects.toMatchObject(refused);
        // Off again, the one that is there is read and carried along, or no key change would go through.
        set.DRIVE_ADD_LINKS_ENABLED = false;
        const { document } = await server.workspaceDocument(owner.userId, area, 'add-links');
        expect(document?.version).toBe(1);
        const carried = { kind: 'add-links', version: 1, envelope: sealed() };
        expect(server.rotatedDocumentInput(carried).kind).toBe('add-links');
    });

    test('a rotation may not carry a kind no shipped client writes', () => {
        expect(() =>
            server.rotatedDocumentInput({ kind: 'pins', version: 1, envelope: sealed() }),
        ).toThrow(expect.objectContaining({ code: 'invalid' }));
        expect(
            server.rotatedDocumentInput({ kind: 'tags', version: 1, envelope: sealed() }).kind,
        ).toBe('tags');
    });
});
