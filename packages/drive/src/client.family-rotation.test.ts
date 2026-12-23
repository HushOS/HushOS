import { randomBytes } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { createCryptoSession, type CryptoResults } from '@hushos/crypto';
import { createDeviceKey, rememberAccountKey } from '@hushos/crypto/device';
import { generateKey } from '../../crypto/src/drive/drive';
import { createWorkspaceGrant } from '../../crypto/src/drive/workspace';
import {
    createIdentity,
    openIdentityMlDsaKey,
    openIdentitySigningKey,
    publicIdentity,
} from '../../crypto/src/account/identity';
import { sealShareKey } from '../../crypto/src/drive/shares';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    holdOwnWorkspace,
    insertLegacyShare,
    resetDatabase,
} from '../../db/test/helpers';
import { rowOf } from '../../db/test/kept-device';
import { family, type Family } from '../test/family';
import { root } from '../test/fixtures';
import type { DriveApi, NodeView } from './api';
import { createDriveClient, RotationUnopenedError, type Rpc } from './client';
import * as server from './server';
import { WriteRefused } from './write-gate';

/*
 * A key change in a family folder, walked by its manager's client with the real worker over the
 * server's own functions, after a member sent what she likes: she may, while she is one. What she
 * leaves can be a key that opens for nobody, and things wrapped under it. None of it may hold the
 * change open, which holds up every other, and nothing that opens may be lost.
 */

vi.mock('./storage', () => ({ objectKey: () => '', primaryStore: () => ({}) }));

type Item = { id: string };
let f: Family;
/* A folder of the manager's, with another in it that no batch of hers reaches. */
let plans: NodeView;
let old: NodeView;
beforeEach(async () => {
    await resetDatabase();
    f = await family();
    plans = await f.folder(f.top, 'Plans');
    old = await f.folder(plans, 'Old');
});
afterAll(closeDatabase);

async function start(node: Item) {
    const { rotation } = await server.startRotation(f.manager.userId, f.ws, node.id);
    return rotation.targetEpoch;
}
type Browser = Awaited<ReturnType<Family['browser']>>;
/* The change that runs, walked: what stopped the walk, if anything did. */
async function walk(browser?: Browser) {
    // A device that never saw any of it: what it needs has to be the server's.
    const { client } = browser ?? (await f.browser(await f.device()));
    return client.walkRotation((await f.running())!).then(
        () => null,
        (error: Error) => error,
    );
}
async function closes() {
    expect(await walk()).toBeNull();
    expect(await f.running()).toBeNull();
}
async function frozen({ id }: Item) {
    const { parentId } = await rowOf(id);
    const { children } = await server.listChildren(f.manager.userId, f.ws, parentId!);
    return children.find((child) => child.id === id)?.frozen === true;
}
const epochOf = async ({ id }: Item) => (await rowOf(id)).keyEpoch;
/* A batch of hers that gives a folder a key that opens, and that key. */
async function gives({ id }: Item, under: Uint8Array) {
    const key = generateKey();
    await f.theirs.rotates(id, { key, under });
    return key;
}
const topKey = () => f.keyOf(f.top.id);
/* What she makes under a key of hers at a fresh epoch, above the change's target. */
async function makesNow(parent: Item, under: Uint8Array) {
    const { from } = await server.allocateEpochs(f.member.userId, f.ws, 1);
    return f.theirs.makes(parent.id, under, from);
}

describe('a folder a member’s batch gave a dead key', () => {
    test('what the same batch wrapped under that key gets another too, from the one it had', async () => {
        const drafts = await f.folder(plans, 'Drafts');
        const deep = await f.folder(drafts, 'Deep');
        const target = await start(plans);
        await f.theirs.rotates(plans.id);
        // A key of its own, wrapped under the one nobody else has.
        await gives(drafts, generateKey());

        await closes();
        const all = [plans, drafts, old, deep];
        expect(await f.reads(...all)).toEqual(['Plans', 'Drafts', 'Old', 'Deep']);
        for (const each of all) expect(await epochOf(each)).toBeGreaterThanOrEqual(target);
    });

    test('and once more, after a batch held back until the feed was read', async () => {
        const drafts = await f.folder(plans, 'Drafts');
        const target = await start(plans);
        await f.theirs.rotates(plans.id);
        await gives(drafts, generateKey());

        const browser = await f.browser();
        const held: string[][] = [];
        browser.hooks.beforeBatch = (ids) => {
            // The one that gives the folder its key again, which the server lists as no work.
            if (held.length || !ids.includes(plans.id)) return;
            held.push(ids);
            throw new WriteRefused();
        };
        expect(await walk(browser)).toBeNull();
        expect(held).toHaveLength(1);
        expect(await f.running()).toBeNull();
        expect(await f.reads(plans, drafts, old)).toEqual(['Plans', 'Drafts', 'Old']);
        expect(await epochOf(plans)).toBeGreaterThan(target);
    });

    test('and once more, after the server refused it with nothing else left to do', async () => {
        const target = await start(plans);
        await f.theirs.rotates(plans.id);

        const browser = await f.browser();
        const refused: string[][] = [];
        browser.hooks.beforeBatch = async (ids) => {
            if (refused.length || !ids.includes(plans.id)) return;
            refused.push(ids);
            // The folder changes as the batch comes, and nothing is left in it.
            const at = [f.manager.userId, f.ws] as const;
            for (const { id } of [old, plans]) await server.trashNode(...at, id);
            await server.purgeNode(...at, old.id);
            await server.restoreNodes(...at, [plans.id]);
        };
        expect(await walk(browser)).toBeNull();
        expect(refused).toHaveLength(1);
        expect(await f.running()).toBeNull();
        expect(await f.reads(plans)).toEqual(['Plans']);
        expect(await epochOf(plans)).toBeGreaterThan(target);
    });

    /* A link to the folder, and the folder given a dead key: a device without the family's sharing at hand can't send another. */
    async function linkedAndDead() {
        await f.letsShare();
        const { client: manager } = await f.browser(await f.device(), { shares: true });
        const { children } = await manager.listFolder(f.top.id);
        const { link } = await manager.createLink(
            children.find(({ id }) => id === plans.id)!,
            {
                password: null,
                expiresAt: null,
            },
        );
        await start(plans);
        const sealed = { linkEnvelope: randomBytes(72), secretEnvelope: randomBytes(104) };
        await f.theirs.rotates(plans.id, { links: [{ id: link.id, ...sealed }] });
        return manager;
    }
    const at = () => [f.manager.userId, f.ws] as const;
    /* What is in it goes, by someone else, once the walk found that it opens for nobody. */
    function emptied(
        { requests, hooks }: Browser,
        found: (request: { what: string; ids: string[] }) => boolean,
    ) {
        let gone = false;
        hooks.beforeWork = async () => {
            if (gone || !requests.some(found)) return;
            gone = true;
            await server.trashNode(...at(), old.id);
            await server.purgeNode(...at(), old.id);
        };
    }
    const asked = ({ requests }: Browser, ...kinds: string[]) =>
        requests.filter(({ what }) => kinds.includes(what)).map(({ what }) => what);

    test('is set aside with the one it had, where it can’t have another, and the change ends', async () => {
        await linkedAndDead();
        const browser = await f.browser(await f.device());
        emptied(browser, ({ what }) => what === 'epochs');
        expect(await walk(browser)).toBeNull();
        expect(await f.running()).toBeNull();
        // Tried once more before it is.
        expect(asked(browser, 'epochs', 'freeze')).toEqual(['epochs', 'epochs', 'freeze']);

        // Not said to open for nobody, so nothing offers to delete it: it opens at a later look.
        const { children } = await browser.client.listFolder(f.top.id);
        const row = children.find(({ id }) => id === plans.id)!;
        expect([row.frozen, browser.client.opensNowhere(row)]).toEqual([true, false]);
        const { client } = await f.browser(await f.device(), { shares: true });
        await client.listFolder(f.top.id);
        expect(await client.tryAgain(row)).toBe('opened');
        expect(await frozen(plans)).toBe(false);
        expect(await f.reads(plans)).toEqual(['Plans']);
        // Pressed in another tab too, behind that one: it isn't given new keys once more.
        const given = await epochOf(plans);
        const { client: second } = await f.browser(await f.device(), { shares: true });
        await second.listFolder(f.top.id);
        expect(await second.tryAgain(row)).toBe('opened');
        expect(await epochOf(plans)).toBe(given);
    });

    test('is given another at the last try, where it can have one by then', async () => {
        await start(plans);
        await f.theirs.rotates(plans.id);
        const browser = await f.browser();
        emptied(browser, ({ what }) => what === 'epochs');
        let sent = 0;
        const rotateNodes = browser.api.rotateNodes.bind(browser.api);
        browser.api.rotateNodes = async (...input) => {
            if (!input[2].some(({ id }) => id === plans.id) || sent++) return rotateNodes(...input);
            return { results: input[2].map(({ id }) => ({ id, status: 'stale' as const })) };
        };
        expect(await walk(browser)).toBeNull();
        expect(asked(browser, 'epochs', 'freeze')).toEqual(['epochs', 'epochs']);
        expect(await f.running()).toBeNull();
        expect(await f.reads(plans)).toEqual(['Plans']);
    });

    test('keeps the change open where the server doesn’t set it aside', async () => {
        await linkedAndDead();
        const browser = await f.browser();
        emptied(browser, ({ what }) => what === 'epochs');
        browser.hooks.beforeFreeze = async () => {
            // Changed since the look, each time.
            await server.trashNode(...at(), plans.id);
            await server.restoreNodes(...at(), [plans.id]);
        };
        const stopped = await walk(browser);
        expect(stopped).toBeInstanceOf(RotationUnopenedError);
        expect((stopped as RotationUnopenedError).items.map(({ id }) => id)).toEqual([plans.id]);
        expect(asked(browser, 'freeze')).toHaveLength(2);
        expect(await f.running()).not.toBeNull();

        await closes();
    });

    /* The same in a folder with another item, which goes on: its last one is gone once a look is asked for. */
    async function deadInside() {
        const side = await f.folder(plans, 'Side');
        const inner = await f.folder(plans, 'Inner');
        const deep = await f.folder(inner, 'Deep');
        await start(plans);
        await gives(plans, await topKey());
        await f.theirs.rotates(inner.id);
        const browser = await f.browser(await f.device());
        let gone = false;
        browser.hooks.beforeLook = async () => {
            if (gone) return;
            gone = true;
            await server.trashNode(...at(), deep.id);
            await server.purgeNode(...at(), deep.id);
        };
        return { side, inner, browser };
    }
    async function staysOpen(browser: Browser, side: NodeView, inner: NodeView) {
        const stopped = await walk(browser);
        expect(stopped).toBeInstanceOf(RotationUnopenedError);
        expect((stopped as RotationUnopenedError).items.map(({ id }) => id)).toEqual([inner.id]);
        expect(asked(browser, 'freeze')).toEqual([]);
        expect(await f.running()).not.toBeNull();
        expect(await epochOf(side)).toBe(await epochOf(plans));
    }

    test('keeps the change open where no look can say, and isn’t set aside', async () => {
        const { side, inner, browser } = await deadInside();
        browser.hooks.answered = (operation, answer) => {
            if (operation === 'driveJudgeReplaced') return [];
            if (operation !== 'driveLookNodes') return answer;
            const judged = answer as CryptoResults['driveLookNodes'];
            const looks = judged.looks.map(({ id, changeSeq }) => ({ id, changeSeq, do: 'wait' }));
            return { ...judged, looks };
        };
        await staysOpen(browser, side, inner);
    });

    test('keeps the change open for someone who may set it aside', async () => {
        const { side, inner, browser } = await deadInside();
        browser.hooks.holder = false;
        await staysOpen(browser, side, inner);
    });

    test('is sent once more after a look for its links alone', async () => {
        await linkedAndDead();
        const browser = await f.browser(await f.device(), { shares: true });
        let first = true;
        browser.hooks.answered = (operation, answer) => {
            if (operation !== 'driveLookNodes' || !first) return answer;
            first = false;
            // The look stopped short: what else is kept for the link is still to be tried.
            const judged = answer as CryptoResults['driveLookNodes'];
            return { ...judged, cut: judged.looks.map(({ id }) => id) };
        };
        expect(await walk(browser)).toBeNull();
        expect(await f.running()).toBeNull();
        expect(asked(browser, 'freeze')).toEqual([]);
        expect(await f.reads(plans, old)).toEqual(['Plans', 'Old']);
    });

    test('is left by a device that may not send it, and not tried without end', async () => {
        await linkedAndDead();
        const browser = await f.browser();
        expect(await walk(browser)).toBeInstanceOf(Error);
        expect(await f.running()).not.toBeNull();
        expect(browser.requests.filter(({ what }) => what === 'epochs')).toHaveLength(1);
    });

    test('and taken up by another device, once only the folder has its new one', async () => {
        const drafts = await f.folder(plans, 'Drafts');
        const deep = await f.folder(drafts, 'Deep');
        await start(plans);
        await f.theirs.rotates(plans.id);
        await gives(drafts, generateKey());

        const first = await f.browser();
        first.hooks.beforeBatch = (ids) => {
            if (!ids.includes(plans.id)) throw new TypeError('The network is gone.');
        };
        expect(await walk(first)).toBeInstanceOf(TypeError);
        expect(await epochOf(plans)).toBeGreaterThan(await epochOf(drafts));

        // One of a member who doesn't manage the family says what is left, for someone who does.
        const theirs = await f.browser(await f.device());
        theirs.hooks.holder = false;
        const stopped = await walk(theirs);
        expect(stopped).toBeInstanceOf(RotationUnopenedError);
        expect((stopped as RotationUnopenedError).items.map(({ id }) => id)).toEqual([drafts.id]);

        await closes();
        expect(await f.reads(plans, drafts, old, deep)).toEqual(['Plans', 'Drafts', 'Old', 'Deep']);
    });

    test('one in another in another: each from the one it had', async () => {
        const drafts = await f.folder(plans, 'Drafts');
        const deep = await f.folder(drafts, 'Deep');
        const last = await f.folder(deep, 'Last');
        await start(plans);
        for (const { id } of [plans, drafts, deep]) await f.theirs.rotates(id);

        await closes();
        expect(await f.reads(plans, drafts, deep, last)).toEqual([
            'Plans',
            'Drafts',
            'Deep',
            'Last',
        ]);
    });

    test('what she then makes in it is set aside, and nobody is told it is lost for certain', async () => {
        await start(plans);
        await f.theirs.rotates(plans.id);
        const noise = await f.theirs.makes(plans.id);
        const hers = await f.theirs.makes(plans.id, generateKey());

        const browser = await f.browser(await f.device());
        expect(await walk(browser)).toBeNull();
        expect(await f.running()).toBeNull();
        expect(await f.reads(plans, old)).toEqual(['Plans', 'Old']);
        for (const { id } of [noise, hers]) {
            expect(await frozen({ id })).toBe(true);
            const { children } = await browser.client.listFolder(plans.id);
            const row = children.find((child) => child.id === id)!;
            // Whether Delete forever is offered: only what this device tried everything for.
            expect(browser.client.opensNowhere(row)).toBe(false);
        }
    });

    test('an older item she then moves into it, with noise for its key, gets new keys', async () => {
        const other = await f.folder(f.top, 'Other');
        const inside = await f.folder(other, 'Inside');
        const target = await start(plans);
        await f.theirs.rotates(plans.id);
        await f.theirs.moves(other.id, plans.id);

        await closes();
        expect(await f.reads(plans, other, inside)).toEqual(['Plans', 'Other', 'Inside']);
        expect(await epochOf(other)).toBeGreaterThanOrEqual(target);
    });

    test('an item made since the change began, moved there with noise, gets another key', async () => {
        const good = await f.folder(plans, 'Good');
        const dead = await f.folder(plans, 'Dead');
        const last = await f.folder(dead, 'Last');
        await start(plans);
        const goodKey = await gives(good, await gives(plans, await topKey()));
        await f.theirs.rotates(dead.id);
        const fresh = await makesNow(good, goodKey);
        await f.theirs.moves(fresh.id, dead.id);

        await closes();
        expect(await f.reads(dead, last, fresh)).toEqual(['Dead', 'Last', 'Made by her']);
        expect(await epochOf(fresh)).toBeGreaterThan(fresh.keyEpoch);
    });

    test('takes its name from the record her batch replaced, its writer’s own being older', async () => {
        await start(plans);
        await closes();
        // From before that change, and under the key it had then.
        const was = await rowOf(plans.id);
        expect(was.metadataOriginSignerId).toBe(f.manager.userId);
        await start(plans);
        await f.theirs.rotates(plans.id);

        await closes();
        expect(await f.reads(plans, old)).toEqual(['Plans', 'Old']);
        const now = await rowOf(plans.id);
        expect(now.metadataUnopened).toBe(false);
        // Still its writer's, and the record it was sealed from is let go of.
        expect(now.metadataOriginEnvelope).toEqual(was.metadataOriginEnvelope);
        expect(now.metadataOriginSignerId).toBe(f.manager.userId);
        expect(now.prevMetadataEnvelope).toBeNull();
    });
});

describe('a folder shared outside the family, set aside after a member’s batch', () => {
    const raw = (text: string) => Buffer.from(text, 'base64url');
    /* An account with an identity of its own: what it signs with, and its browser. */
    async function person() {
        const account = await createTestAccount();
        const { userId, workspaceId } = account;
        const secret = crypto.getRandomValues(new Uint8Array(32));
        const identity = await createIdentity(secret, userId);
        await holdOwnWorkspace(account);
        await createTestIdentity(userId);
        await root(account);
        const grant = await createWorkspaceGrant(secret, userId, workspaceId, 1);
        const signs = {
            signingKey: await openIdentitySigningKey(secret, userId, identity),
            mlDsaSecretKey: (await openIdentityMlDsaKey(secret, userId, identity))!.secretKey,
        };
        /* `trusts`: whose shares it opens. */
        async function browser(trusts: ReturnType<typeof publicIdentity>) {
            const deviceKey = await createDeviceKey();
            const bundle = await rememberAccountKey(secret, deviceKey, {
                userId,
                keyVersion: 1,
                credentialVersion: 1,
                deviceKeyId: crypto.randomUUID(),
            });
            const session = createCryptoSession();
            let id = 0;
            const rpc = ((operation: string, input: unknown) =>
                session.handle({ id: ++id, operation, input } as never)) as unknown as Rpc;
            await rpc('restore', { deviceKey, bundle });
            await rpc('identityOpen', { userId, identity, history: [] });
            const api = {
                workspace: async () => ({ ...(await server.getWorkspace(userId)), grant }),
                sharedWithMe: () => server.listSharedWithMe(userId),
                children: (ws: string, at: string, after?: string) =>
                    server.listChildren(userId, ws, at, after),
            } as unknown as DriveApi;
            const client = createDriveClient(rpc, api, {
                signers: async () => ({}),
                trustGranters: async (asked) =>
                    asked.map(() => ({
                        keys: {
                            keyVersion: trusts.keyVersion,
                            signingPublicKey: trusts.signingPublicKey,
                            mlDsaPublicKey: trusts.mlDsaPublicKey,
                        },
                    })),
            });
            await client.open(userId);
            return client;
        }
        return { userId, keys: publicIdentity(identity), signs, browser };
    }

    test('is still read by who it is shared with, on a device that never opened it', async () => {
        const [guest, hers] = [await person(), await person()];
        const grantee = {
            encryptionPublicKey: raw(guest.keys.encryptionPublicKey),
            kemPublicKey: raw(guest.keys.kemPublicKey),
        };
        const sealed = async (key: Uint8Array, keyEpoch: number) =>
            Buffer.from(
                await sealShareKey(key, grantee, hers.signs, {
                    workspaceId: f.ws,
                    nodeId: plans.id,
                    keyEpoch,
                    granteeUserId: guest.userId,
                    granterUserId: f.member.userId,
                }),
            );
        const key = await f.keyOf(plans.id);
        const share = await insertLegacyShare({
            workspaceId: f.ws,
            nodeId: plans.id,
            granterUserId: f.member.userId,
            granteeUserId: guest.userId,
            role: 'viewer',
            keyEpoch: plans.keyEpoch,
            shareEnvelope: await sealed(key, plans.keyEpoch),
        });
        const names = async () => {
            const client = await guest.browser(hers.keys);
            const mounts = await client.mountShares();
            const { folder, children } = await client.listFolder(plans.id);
            return [
                ...mounts.map(({ error }) => error),
                folder.name,
                ...children.map((n) => n.name),
            ];
        };
        expect(await names()).toEqual([null, 'Plans', 'Old']);

        // Her batch seals the share under a key the folder's envelope doesn't hold.
        const target = await start(plans);
        const shareEnvelope = await sealed(generateKey(), target);
        await f.theirs.rotates(plans.id, { shares: [{ id: share.id, shareEnvelope }] });
        const { changeSeq } = await rowOf(plans.id);
        const { results } = await server.freezeNodes(f.manager.userId, f.ws, plans.id, [
            { id: plans.id, changeSeq: changeSeq! },
        ]);
        expect(results[0]!.status).toBe('ok');
        await closes();
        expect(await epochOf(plans)).toBe(plans.keyEpoch);
        expect(await names()).toEqual([null, 'Plans', 'Old']);

        await server.revokeShare(f.manager.userId, f.ws, share.id);
        const later = await guest.browser(hers.keys);
        expect(await later.mountShares()).toEqual([]);
        await expect(later.listFolder(plans.id)).rejects.toThrow('no longer exists');
    });
});

describe('a folder a member’s batch gave a key that opens', () => {
    test('and that opened for nobody before: what is in it is set aside', async () => {
        const hers = await f.theirs.makes(plans.id);
        const inside = await f.theirs.makes(hers.id, generateKey());
        await start(plans);
        await gives(hers, await gives(plans, await topKey()));

        await closes();
        expect(await frozen(inside)).toBe(true);
        expect(await frozen(hers)).toBe(false);
    });

    test('and something made in it, moved out with noise before it is deleted, takes older items', async () => {
        const gone = await f.folder(plans, 'Gone');
        const older = await f.folder(f.top, 'Older');
        const target = await start(plans);
        const goneKey = await gives(gone, await gives(plans, await topKey()));
        const fresh = await makesNow(gone, goneKey);
        await f.theirs.moves(older.id, fresh.id, await f.keyOf(fresh.id));
        await f.theirs.moves(fresh.id, plans.id);
        await server.trashNode(f.member.userId, f.ws, gone.id);
        await server.purgeNode(f.manager.userId, f.ws, gone.id);

        await closes();
        expect(await f.reads(fresh, older)).toEqual(['Made by her', 'Older']);
        expect(await epochOf(older)).toBe(target);
    });
});

/* What the manager's app does as it opens about what is kept: puts keys back, and gives new ones. */
async function mend() {
    const { client } = await f.browser(await f.device());
    await client.listFolder(f.top.id);
    await client.settleKept(f.ws, { changeKeys: client.changeKeptKeys });
}

describe('a folder above the change’s own item', () => {
    test('that opens for nobody: the item is set aside, and the change closes', async () => {
        const dead = await f.theirs.makes(f.top.id);
        const inside = await f.theirs.makes(dead.id, generateKey());
        await start(inside);
        await closes();
        expect(await frozen(inside)).toBe(true);
    });

    test('that opens for nobody, a good item moved into it: set aside, then out of there with new keys', async () => {
        const dead = await f.theirs.makes(f.top.id);
        await f.theirs.moves(plans.id, dead.id);
        const target = await start(plans);
        await closes();

        await mend();
        expect(await f.running()).toBeNull();
        expect((await rowOf(plans.id)).parentId).toBe(f.top.id);
        expect(await epochOf(plans)).toBeGreaterThan(target);
        expect(await frozen(plans)).toBe(false);
        expect(await f.reads(plans, old)).toEqual(['Plans', 'Old']);
    });

    test('whose key only a folder re-keyed since leads to: set aside, and then both get new keys', async () => {
        const project = await f.folder(plans, 'Project');
        const task = await f.folder(project, 'Task');
        await f.theirs.moves(project.id, f.top.id);
        await start(plans);
        await closes();
        // No ordinary move puts that key back, as whoever had the folder's old one may know it: it
        // needs a change of its own, which waits for this one.
        const target = await start(task);
        await closes();

        await mend();
        await mend();
        expect(await f.running()).toBeNull();
        expect(await f.reads(project, task)).toEqual(['Project', 'Task']);
        expect([await frozen(project), await frozen(task)]).toEqual([false, false]);
        expect(await epochOf(task)).toBeGreaterThan(target);
    });

    test('whose key goes back by an ordinary move: left to that, and nothing is set aside', async () => {
        await f.theirs.moves(plans.id, f.top.id);
        const target = await start(old);
        expect(await walk()).not.toBeNull();
        expect(await frozen(old)).toBe(false);

        await mend();
        await closes();
        expect(await f.reads(plans, old)).toEqual(['Plans', 'Old']);
        expect(await epochOf(old)).toBe(target);
    });

    test('stays where it is while the change runs, but for a manager', async () => {
        const other = await f.folder(f.top, 'Other');
        await start(old);
        for (const to of [other, f.top])
            await expect(f.theirs.moves(plans.id, to.id)).rejects.toMatchObject({
                code: 'rotating',
            });
        const { client } = await f.browser();
        const { folder: into } = await client.listFolder(other.id);
        await client.move((await client.listFolder(plans.id)).folder, into);

        await closes();
        expect(await f.reads(plans, old)).toEqual(['Plans', 'Old']);
    });
});

describe('a link made on a device that had a swapped key', () => {
    /*
     * She puts another key in the place of the item's and back again. A device of the manager's that
     * opened the item in between made a link there: its secret opens with nothing but her key, which is
     * kept, and the item is healthy again.
     */
    async function linked(node: NodeView) {
        const right = await f.keyOf(node.id);
        const { parentId } = await rowOf(node.id);
        const under = await f.keyOf(parentId!);
        await f.theirs.moves(node.id, parentId!, under, generateKey());
        const { client } = await f.browser(await f.device(), { shares: true });
        const { children } = await client.listFolder(parentId!);
        const row = children.find(({ id }) => id === node.id)!;
        // Listed after her move, whose name for it opens with the right key alone.
        const { link, secret, token, listed } = await client.createLink(row, {
            password: null,
            expiresAt: null,
        });
        expect(listed).toBe(true);
        await f.theirs.moves(node.id, parentId!, under, right);
        return { id: link.id, url: `https://hushos.test/s/${token}#${secret}` };
    }
    /* The addresses of an item's links, as a device that never saw any of it opens them. */
    async function urls(node: NodeView) {
        const { client } = await f.browser(await f.device(), { shares: true });
        const { parentId } = await rowOf(node.id);
        const { children } = await client.listFolder(parentId!);
        const row = children.find(({ id }) => id === node.id)!;
        const links = await client.nodeLinks(row);
        return Promise.all(links.map((link) => client.linkUrl(row, link, 'https://hushos.test')));
    }

    test('stands after a key change, on the item and in it', async () => {
        await f.letsShare();
        const deep = await f.folder(old, 'Deep');
        const [first, second] = [await linked(old), await linked(deep)];
        const target = await start(plans);

        const browser = await f.browser(await f.device(), { shares: true });
        expect(await walk(browser)).toBeNull();
        expect(await f.running()).toBeNull();
        expect(await urls(old)).toEqual([first.url]);
        expect(await urls(deep)).toEqual([second.url]);
        for (const each of [plans, old, deep]) expect(await epochOf(each)).toBe(target);
        expect(await f.reads(plans, old, deep)).toEqual(['Plans', 'Old', 'Deep']);
    });
});

describe('a change’s own item in the Trash', () => {
    test.each([
        ['by itself', ['item']],
        ['and the folder it is in too', ['item', 'folder']],
        ['with the folder it is in', ['folder']],
    ])('%s, given a dead key or not: the change closes', async (_, trashed) => {
        for (const dead of [true, false]) {
            const project = await f.folder(plans, `Project ${dead}`);
            const task = await f.folder(project, 'Task');
            await start(project);
            if (dead) await f.theirs.rotates(project.id);
            const put = trashed.map((each) => (each === 'item' ? project : plans));
            for (const { id } of put) await server.trashNode(f.member.userId, f.ws, id);

            await closes();
            for (const { id } of put.reverse())
                await server.restoreNode(f.manager.userId, f.ws, id);
            expect(await f.reads(project, task)).toEqual([`Project ${dead}`, 'Task']);
        }
    });

    test('a folder in it given a dead key and put in the Trash: the change closes', async () => {
        const drafts = await f.folder(plans, 'Drafts');
        const deep = await f.folder(drafts, 'Deep');
        const noise = await f.theirs.makes(f.top.id);
        await start(plans);
        await gives(plans, await topKey());
        await f.theirs.rotates(drafts.id);
        // Looked at first while the folder has its dead key still, which decides nothing of it.
        await f.theirs.moves(noise.id, drafts.id);
        await server.trashNode(f.member.userId, f.ws, drafts.id);

        await closes();
        await server.restoreNode(f.manager.userId, f.ws, drafts.id);
        expect(await f.reads(drafts, deep)).toEqual(['Drafts', 'Deep']);
        expect(await frozen(noise)).toBe(true);
    });
});
