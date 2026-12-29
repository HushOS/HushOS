import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { linkKeysDigest } from '@hushos/crypto/link-writer';
import { SIZES } from '@hushos/crypto/sizes';
import type { Person } from '../../crypto/src/groups/group-testkit';
import { hybridKeys, letEdit, signsLinks, wordFor, type HybridKeys } from '../test/edit-link';
import {
    closeDatabase,
    createTestAccount,
    createTestIdentity,
    deleteTestAccount,
    holdOwnWorkspace,
    resetDatabase,
} from '../test/helpers';
import { familyOf, type Family } from '../test/sharing-family';
import * as signed from '../test/signed';
import { setUserSuspended } from './auth';
import { db } from './client';
import * as drive from './drive';
import * as links from './edit-links';
import { listRekeysDue } from './family-shares';
import { leaveGroup } from './groups';
import {
    accountIdentities,
    driveLinkGenerations,
    driveLinks,
    driveKeptKeys,
    driveNodes,
    familyRekeysDue,
    groupHolds,
    workspaceDocuments,
    workspaces,
} from './schema';

/*
 * Links that let whoever has them edit (docs/editable-links-design.md 4 to 6, 11 and 18): who makes and
 * changes one and with what, what each generation leaves behind, and what a token opens. The keys, the
 * words and the records are real ones; what is sealed is random bytes of the right length.
 */

beforeEach(resetDatabase);
afterAll(closeDatabase);

type Node = { id: string; keyEpoch: number };
const MARKS_OLD = readFileSync(
    new URL('../drizzle/20261228230100_link_choices/migration.sql', import.meta.url),
    'utf8',
)
    .split('--> statement-breakpoint')
    .find((statement) => statement.trim().startsWith('UPDATE'))!;
const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY);
const limits = { kinds: 8, bytes: 4 << 20 };

const linkRow = async (id: string) =>
    (await db.select().from(driveLinks).where(eq(driveLinks.id, id)))[0]!;
const generationsOf = (id: string) =>
    db
        .select()
        .from(driveLinkGenerations)
        .where(eq(driveLinkGenerations.linkId, id))
        .orderBy(driveLinkGenerations.generation);
const owed = async (workspaceId: string) =>
    (
        await db
            .select({ nodeId: familyRekeysDue.nodeId })
            .from(familyRekeysDue)
            .where(eq(familyRekeysDue.workspaceId, workspaceId))
    ).map((row) => row.nodeId);
const pastItsDate = (id: string) =>
    db
        .update(driveLinks)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(driveLinks.id, id));
/* What is sealed for a generation, whoever vouches for it. */
const sealed = (of: HybridKeys) => ({
    keys: of.publicKeys,
    writerRecord: randomBytes(SIZES.linkWriter.record),
    linkEnvelope: randomBytes(72),
    linkSalt: randomBytes(16),
    hasPassword: false,
});
type Result = { status: string };
const ok = <T extends Result>(result: T) => {
    if (result.status !== 'ok') throw new Error(result.status);
    return result as Extract<T, { status: 'ok' }>;
};

/* ------------------------------------------------------------------------- */

/* An owner on version 3 keys, with a folder in their drive. */
async function mine() {
    const owner = await createTestAccount();
    await createTestIdentity(owner.userId);
    await holdOwnWorkspace(owner);
    const range = (await drive.allocateKeyEpochs(owner.workspaceId, 2))!;
    const envelopes = (keyEpoch: number, parentKeyEpoch: number) => ({
        keyEpoch,
        parentKeyEpoch,
        keyEnvelope: randomBytes(72),
        metadataEnvelope: randomBytes(100),
    });
    const { workspaceId, userId } = owner;
    const root = await signed.createRoot({
        workspaceId,
        userId,
        id: randomUUID(),
        envelopes: envelopes(range.from, 1),
    });
    if (root.status !== 'created') throw new Error(root.status);
    const made = await signed.createFolders({
        workspaceId,
        userId,
        folders: [
            {
                id: randomUUID(),
                parentId: root.root.id,
                envelopes: envelopes(range.from + 1, range.from),
            },
        ],
    });
    if (made.status !== 'created') throw new Error(made.status);
    const folder = made.nodes[0]!;
    // After the folders, which signed.ts signs in version 1.
    const maker = await signsLinks(owner.userId);
    /* A generation with the owner's word for it, over whatever `said` says instead. */
    const generation = async (
        linkId: string,
        number: number,
        said: Partial<Parameters<typeof wordFor>[0]> = {},
        by: Parameters<typeof wordFor>[1] = maker,
    ) => {
        const of = hybridKeys(randomUUID());
        const at = { workspaceId, nodeId: folder.id, keyEpoch: folder.keyEpoch, linkId };
        return {
            ...sealed(of),
            voucher: {
                by: 'maker' as const,
                word: await wordFor({ ...at, generation: number, ...said }, by, of),
            },
        };
    };
    const input = async (over: Partial<links.CreateEditLink> = {}) => {
        const id = over.id ?? randomUUID();
        return {
            ...(await generation(id, 1)),
            id,
            workspaceId,
            nodeId: folder.id,
            granterUserId: userId,
            tokenHash: randomBytes(32),
            keyEpoch: folder.keyEpoch,
            expiresAt: inDays(30),
            spaceLimit: null,
            ...over,
        };
    };
    const make = async (over: Partial<links.CreateEditLink> = {}) => {
        const asked = await input(over);
        return { ...ok(await links.createEditLink(asked)), asked };
    };
    const change = async (linkId: string, from: number, over: Partial<links.ChangeEditLink> = {}) =>
        links.changeEditLink({
            ...(await generation(linkId, from + 1)),
            workspaceId,
            linkId,
            userId,
            from: from ? 'editor' : 'viewer',
            generation: from,
            keyEpoch: folder.keyEpoch,
            tokenHash: null,
            ...over,
        });
    const viewLink = async (expiresAt: Date | null = null) => {
        const link = await drive.createLink({
            id: randomUUID(),
            workspaceId,
            nodeId: folder.id,
            granterUserId: userId,
            tokenHash: randomBytes(32),
            keyEpoch: folder.keyEpoch,
            linkEnvelope: randomBytes(72),
            linkSalt: randomBytes(16),
            secretEnvelope: randomBytes(104),
            hasPassword: false,
            expiresAt,
            record: null,
        });
        return ok(link).link;
    };
    const show = (linkId: string, from: number) =>
        links.makeViewLink({
            workspaceId,
            linkId,
            userId,
            generation: from,
            keyEpoch: folder.keyEpoch,
            secretEnvelope: randomBytes(136),
            family: null,
        });
    return {
        owner,
        maker,
        root: root.root,
        folder,
        generation,
        input,
        make,
        change,
        show,
        viewLink,
    };
}

describe('in My files', () => {
    test('one is made with keys its maker vouched for, and its token opens it with them', async () => {
        const f = await mine();
        const { link, asked } = await f.make({ spaceLimit: 5_000_000n });
        expect(link).toMatchObject({
            role: 'editor',
            generation: 1,
            secretEnvelope: null,
            writerRecord: asked.writerRecord,
            writerRecordKeyVersion: null,
            spaceLimit: 5_000_000n,
            expiresAt: asked.expiresAt,
        });
        expect(await links.resolveEditLink({ tokenHash: asked.tokenHash })).toEqual({
            id: link.id,
            workspaceId: f.owner.workspaceId,
            nodeId: f.folder.id,
            generation: 1,
            keyEpoch: f.folder.keyEpoch,
            spaceLimit: 5_000_000n,
            edits: true,
            ...asked.keys,
        });
        expect(await generationsOf(link.id)).toMatchObject([
            {
                granterUserId: f.owner.userId,
                word: asked.voucher.by === 'maker' && asked.voucher.word,
                wordKeyEpoch: f.folder.keyEpoch,
                wordKeyVersion: f.maker.keyVersion,
                endedAt: null,
            },
        ]);
        // Making one owes nobody new keys.
        expect(await owed(f.owner.workspaceId)).toEqual([]);
    });

    test('not with a word for anything else, by anybody else, or by nobody on version 3', async () => {
        const f = await mine();
        const other = await createTestAccount();
        await createTestIdentity(other.userId);
        const stranger = await signsLinks(other.userId);
        const id = randomUUID();
        const right = await f.input({ id });
        for (const said of [
            { keyEpoch: f.folder.keyEpoch + 1 },
            { nodeId: f.root.id },
            { linkId: randomUUID() },
            { generation: 2 },
            { workspaceId: other.workspaceId },
        ])
            expect(
                await links.createEditLink({ ...right, ...(await f.generation(id, 1, said)) }),
                JSON.stringify(Object.keys(said)),
            ).toEqual({ status: 'invalid' });
        // Somebody else's, somebody else's in the maker's name, and one for other keys than were sent.
        for (const by of [stranger, { ...f.maker, signer: stranger.signer }])
            expect(
                await links.createEditLink({ ...right, ...(await f.generation(id, 1, {}, by)) }),
            ).toEqual({ status: 'invalid' });
        expect(
            await links.createEditLink({ ...right, keys: hybridKeys('another').publicKeys }),
        ).toEqual({ status: 'invalid' });
        // A person whose keys are the smaller ones can't say it: the word asks for the larger.
        const older = await createTestAccount();
        await createTestIdentity(older.userId);
        await holdOwnWorkspace(older);
        expect(
            await links.createEditLink({
                ...right,
                workspaceId: older.workspaceId,
                granterUserId: older.userId,
            }),
        ).toEqual({ status: 'invalid' });
        expect(await db.$count(driveLinks)).toBe(0);
        expect(await db.$count(driveLinkGenerations)).toBe(0);
        expect((await links.createEditLink(right)).status).toBe('ok');
    });

    test('not on an item that changed since it was seen, or in the Trash', async () => {
        const f = await mine();
        const [now] = await db.select().from(driveNodes).where(eq(driveNodes.id, f.folder.id));
        // The word is for the key the caller names, so only the item says that it is another now.
        const later = f.folder.keyEpoch + 1;
        const id = randomUUID();
        expect(
            await links.createEditLink(
                await f.input({
                    id,
                    keyEpoch: later,
                    ...(await f.generation(id, 1, { keyEpoch: later })),
                }),
            ),
        ).toEqual({ status: 'stale' });
        expect(
            await links.createEditLink(await f.input({ changeSeq: now!.changeSeq! - 1 })),
        ).toEqual({ status: 'stale' });
        await drive.trashNode({ workspaceId: f.owner.workspaceId, nodeId: f.folder.id });
        expect(await links.createEditLink(await f.input())).toEqual({ status: 'trashed' });
        expect(await db.$count(driveLinks)).toBe(0);
    });

    test('an item takes a hundred of them, counted when one is made and when one starts to edit', async () => {
        const f = await mine();
        const view = await f.viewLink();
        for (let i = 0; i < links.MAX_EDIT_LINKS_PER_NODE; i++)
            await letEdit((await f.viewLink()).id);
        expect(await links.createEditLink(await f.input())).toEqual({ status: 'too-many-links' });
        expect(await f.change(view.id, 0, { expiresAt: inDays(1) })).toEqual({
            status: 'too-many-links',
        });
        // One turned off makes room, and one that is there already takes no other's place.
        const [one, another] = await db
            .select({ id: driveLinks.id })
            .from(driveLinks)
            .where(eq(driveLinks.role, 'editor'));
        expect((await f.change(another!.id, 1)).status).toBe('ok');
        await drive.revokeLink(f.owner.workspaceId, one!.id, f.owner.userId);
        expect((await links.createEditLink(await f.input())).status).toBe('ok');
    });

    test('another password is another generation: the old keys open nothing, and the item is owed new keys', async () => {
        const f = await mine();
        const { link, asked } = await f.make();
        const changed = ok(await f.change(link.id, 1, { hasPassword: true }));
        expect(changed.link).toMatchObject({ generation: 2, hasPassword: true, role: 'editor' });
        const [first, second] = await generationsOf(link.id);
        expect(first).toMatchObject({ lastKeyEpoch: f.folder.keyEpoch, ...asked.keys });
        expect(first!.endedAt).toBeInstanceOf(Date);
        expect(second).toMatchObject({ endedAt: null, lastKeyEpoch: null });
        expect(await links.resolveEditLink({ linkId: link.id, generation: 1 })).toBeNull();
        // The address stays, and opens with the new keys.
        expect(await links.resolveEditLink({ tokenHash: asked.tokenHash })).toMatchObject({
            generation: 2,
            signingPublicKey: second!.signingPublicKey,
        });
        expect(await owed(f.owner.workspaceId)).toEqual([f.folder.id]);
        // The space it may take is as it was, unless said.
        expect(changed.link.spaceLimit).toBeNull();
        expect(ok(await f.change(link.id, 2, { spaceLimit: 7n })).link.spaceLimit).toBe(7n);
    });

    test('a change from another generation or key than the present is refused, and so is one sent twice', async () => {
        const f = await mine();
        const { link } = await f.make();
        expect(await f.change(link.id, 2)).toEqual({ status: 'stale' });
        expect(await f.change(link.id, 0)).toEqual({ status: 'stale' });
        expect(await f.change(link.id, 1, { keyEpoch: f.folder.keyEpoch + 1 })).toEqual({
            status: 'stale',
        });
        const again = {
            ...(await f.generation(link.id, 2)),
            workspaceId: f.owner.workspaceId,
            linkId: link.id,
            userId: f.owner.userId,
            from: 'editor' as const,
            generation: 1,
            keyEpoch: f.folder.keyEpoch,
            tokenHash: null,
        };
        ok(await links.changeEditLink(again));
        const now = await linkRow(link.id);
        expect(await links.changeEditLink(again)).toEqual({ status: 'stale' });
        expect(await linkRow(link.id)).toEqual(now);
        expect(await f.show(link.id, 1)).toEqual({ status: 'stale' });
        expect(await generationsOf(link.id)).toHaveLength(2);
    });

    test('of two changes at once, one goes through', async () => {
        const f = await mine();
        const { link } = await f.make();
        const both = await Promise.all([f.change(link.id, 1), f.change(link.id, 1)]);
        expect(both.map((one) => one.status).sort()).toEqual(['ok', 'stale']);
        expect(await generationsOf(link.id)).toHaveLength(2);
    });

    test('there is no new address, which a new link does as well', async () => {
        const f = await mine();
        const { link } = await f.make();
        expect(await f.change(link.id, 1, { tokenHash: randomBytes(32) })).toEqual({
            status: 'invalid',
        });
    });

    test('a view link that starts to edit keeps its address and owes no new keys, but needs an end date', async () => {
        const f = await mine();
        const view = await f.viewLink();
        const { tokenHash } = await linkRow(view.id);
        expect(await links.resolveEditLink({ tokenHash: tokenHash! })).toBeNull();
        expect(await f.change(view.id, 0)).toEqual({ status: 'no-end' });
        expect(await f.change(view.id, 0, { expiresAt: new Date() })).toEqual({ status: 'no-end' });
        const { link } = ok(await f.change(view.id, 0, { expiresAt: inDays(3) }));
        // Its secret was under the item's key, for whoever has that.
        expect(link).toMatchObject({ role: 'editor', generation: 1, secretEnvelope: null });
        expect((await links.resolveEditLink({ tokenHash: tokenHash! }))?.id).toBe(view.id);
        expect(await owed(f.owner.workspaceId)).toEqual([]);
        // One with an end date of its own keeps it.
        const ends = inDays(9);
        const dated = await f.viewLink(ends);
        expect(ok(await f.change(dated.id, 0)).link.expiresAt).toEqual(ends);
    });

    test('one that only shows again keeps its address, and never goes back to a generation it had', async () => {
        const f = await mine();
        const { link, asked } = await f.make({ spaceLimit: 9n });
        const shown = ok(await f.show(link.id, 1)).link;
        expect(shown).toMatchObject({
            role: 'viewer',
            generation: 1,
            writerRecord: null,
            spaceLimit: null,
            expiresAt: asked.expiresAt,
        });
        expect(shown.secretEnvelope).toHaveLength(136);
        expect(await links.resolveEditLink({ tokenHash: asked.tokenHash })).toBeNull();
        expect(await drive.resolveLink(asked.tokenHash)).not.toBeNull();
        expect((await generationsOf(link.id))[0]!.endedAt).toBeInstanceOf(Date);
        expect(await owed(f.owner.workspaceId)).toEqual([f.folder.id]);
        expect(await f.show(link.id, 1)).toEqual({ status: 'stale' });
        expect(await f.change(link.id, 0)).toEqual({ status: 'stale' });
        expect(ok(await f.change(link.id, 1, { from: 'viewer' })).link.generation).toBe(2);
    });

    test('a new password made for one that edits is none for one that only shows by now, nor the other way round', async () => {
        const f = await mine();
        const { link } = await f.make();
        // Seen as a view link, which it isn't.
        expect(await f.change(link.id, 1, { from: 'viewer' })).toEqual({ status: 'stale' });
        ok(await f.show(link.id, 1));
        const shows = await linkRow(link.id);
        expect(await f.change(link.id, 1)).toEqual({ status: 'stale' });
        expect(await linkRow(link.id)).toEqual(shows);
        // The password first: what was to only show is another generation by now.
        const other = await f.make();
        ok(await f.change(other.link.id, 1));
        expect(await f.show(other.link.id, 1)).toEqual({ status: 'stale' });
        expect(await linkRow(other.link.id)).toMatchObject({ role: 'editor', generation: 2 });
    });

    test('its end date ends it at once, and the worker for good, as of that date', async () => {
        const f = await mine();
        const { link, asked } = await f.make();
        const other = await f.make();
        const view = await f.viewLink(inDays(1));
        await pastItsDate(link.id);
        await pastItsDate(view.id);
        const { expiresAt } = await linkRow(link.id);
        // Before the worker has been by.
        expect(await links.resolveEditLink({ tokenHash: asked.tokenHash })).toBeNull();
        expect(await links.resolveEditLink({ linkId: link.id, generation: 1 })).toBeNull();
        expect(await f.change(link.id, 1, { expiresAt: inDays(5) })).toEqual({
            status: 'not-found',
        });
        expect(await f.show(link.id, 1)).toEqual({ status: 'not-found' });
        const later = {
            workspaceId: f.owner.workspaceId,
            linkId: link.id,
            keyEpoch: f.folder.keyEpoch,
            userId: f.owner.userId,
            expiresAt: inDays(5),
        };
        expect(await drive.updateLink(later)).toEqual({ status: 'not-found' });

        expect(await links.endExpiredEditLinks()).toEqual({ ended: 1, busy: 0 });
        expect((await linkRow(link.id)).revokedAt).toEqual(expiresAt);
        expect((await generationsOf(link.id))[0]).toMatchObject({
            endedAt: expiresAt,
            lastKeyEpoch: f.folder.keyEpoch,
        });
        expect(await owed(f.owner.workspaceId)).toEqual([f.folder.id]);
        // One with time left goes on, and a view link past its date can be given another as ever.
        expect((await linkRow(other.link.id)).revokedAt).toBeNull();
        expect((await drive.updateLink({ ...later, linkId: view.id })).status).toBe('ok');
        expect(await links.endExpiredEditLinks()).toEqual({ ended: 0, busy: 0 });
    });

    test('the worker ends all that are past their date, whatever drive is busy, until it is told to stop', async () => {
        const [busy, f] = [await mine(), await mine()];
        // The busy drive's are the first in line, and fill the first batch.
        const held = [await busy.make(), await busy.make()].map((made) => made.link.id);
        const others = [await f.make(), await f.make(), await f.make()].map((made) => made.link.id);
        for (const id of [...held, ...others]) await pastItsDate(id);
        const live = async (ids: string[]) =>
            (await Promise.all(ids.map(linkRow))).filter((row) => !row.revokedAt).length;

        await db.transaction(async (tx) => {
            await tx
                .select()
                .from(workspaces)
                .where(eq(workspaces.id, busy.owner.workspaceId))
                .for('update');
            // Told so while it waits for the busy one, with another in the same batch and more after it.
            const stop = new AbortController();
            const run = links.endExpiredEditLinks({ batch: 3, signal: stop.signal });
            setTimeout(() => stop.abort(), 500);
            expect(await run).toEqual({ ended: 0, busy: 1 });
            expect(await links.endExpiredEditLinks({ batch: 2 })).toEqual({ ended: 3, busy: 1 });
        });
        expect([await live(held), await live(others)]).toEqual([2, 0]);
        expect(await links.endExpiredEditLinks({ batch: 1 })).toEqual({ ended: 2, busy: 0 });
    });

    test('turned off, it owes its item new keys', async () => {
        const f = await mine();
        const { link, asked } = await f.make();
        const view = await f.viewLink();
        await drive.revokeLink(f.owner.workspaceId, view.id, f.owner.userId);
        expect(await owed(f.owner.workspaceId)).toEqual([]);
        await drive.revokeLink(f.owner.workspaceId, link.id, f.owner.userId);
        expect(await owed(f.owner.workspaceId)).toEqual([f.folder.id]);
        expect(await links.resolveEditLink({ tokenHash: asked.tokenHash })).toBeNull();
        expect(await f.change(link.id, 1)).toEqual({ status: 'not-found' });
    });

    test('its settings change without new keys, but never to no end date or a password alone', async () => {
        const f = await mine();
        const { link } = await f.make({ spaceLimit: 9n });
        const view = await f.viewLink();
        const update = (linkId: string, over: Partial<Parameters<typeof drive.updateLink>[0]>) =>
            drive.updateLink({
                workspaceId: f.owner.workspaceId,
                linkId,
                keyEpoch: f.folder.keyEpoch,
                userId: f.owner.userId,
                ...over,
            });
        const seal = {
            linkEnvelope: randomBytes(72),
            linkSalt: randomBytes(16),
            hasPassword: true,
            secretEnvelope: randomBytes(136),
        };
        const before = await linkRow(link.id);
        expect(await update(link.id, { seal })).toEqual({ status: 'other-kind' });
        expect(await update(link.id, { expiresAt: null })).toEqual({ status: 'other-kind' });
        expect(await update(view.id, { spaceLimit: 5n })).toEqual({ status: 'other-kind' });
        expect(await linkRow(link.id)).toEqual(before);
        const expiresAt = inDays(60);
        expect(ok(await update(link.id, { expiresAt })).link).toMatchObject({
            expiresAt,
            spaceLimit: 9n,
            generation: 1,
        });
        expect(ok(await update(link.id, { spaceLimit: null })).link.spaceLimit).toBeNull();
        expect(await owed(f.owner.workspaceId)).toEqual([]);
    });

    test('it only shows while its owner is suspended, and opens nothing with its item in the Trash', async () => {
        const f = await mine();
        const { asked, link } = await f.make();
        const at = { tokenHash: asked.tokenHash };
        await setUserSuspended(f.owner.userId, true);
        expect(await links.resolveEditLink(at)).toMatchObject({ id: link.id, edits: false });
        await setUserSuspended(f.owner.userId, false);
        expect(await links.resolveEditLink(at)).toMatchObject({ id: link.id, edits: true });
        await drive.trashNode({ workspaceId: f.owner.workspaceId, nodeId: f.folder.id });
        expect(await links.resolveEditLink(at)).toBeNull();
    });

    test('a write goes through on the ticket’s generation alone, and not while the link only shows', async () => {
        const f = await mine();
        const { link } = await f.make();
        const asks = (generation: number) =>
            db.transaction((tx) => links.editLinkOpen(tx, { linkId: link.id, generation }));
        expect(await asks(1)).toMatchObject({ id: link.id, generation: 1 });
        ok(await f.change(link.id, 1));
        expect(await asks(1)).toBeNull();
        expect(await asks(2)).toMatchObject({ id: link.id, generation: 2 });
        await setUserSuspended(f.owner.userId, true);
        expect(await asks(2)).toBeNull();
        await setUserSuspended(f.owner.userId, false);
        expect(await asks(2)).toMatchObject({ id: link.id });
        await drive.revokeLink(f.owner.workspaceId, link.id, f.owner.userId);
        expect(await asks(2)).toBeNull();
    });

    test('its public keys stay after it and its item are gone, until the drive itself goes', async () => {
        const f = await mine();
        const { link, asked } = await f.make();
        ok(await f.change(link.id, 1));
        const read = () =>
            links.linkKeysFor(f.owner.workspaceId, [
                { linkId: link.id, generation: 1 },
                { linkId: link.id, generation: 2 },
                { linkId: link.id, generation: 3 },
                { linkId: randomUUID(), generation: 1 },
            ]);
        // The last key a generation went with: so far, for the one that goes on.
        await db.update(driveLinks).set({ keyEpoch: 41 }).where(eq(driveLinks.id, link.id));
        const both = (await read()).sort((a, b) => a.generation - b.generation);
        expect(both.map((one) => [one.generation, one.lastKeyEpoch])).toEqual([
            [1, f.folder.keyEpoch],
            [2, 41],
        ]);
        expect(both[0]).toMatchObject({ ...asked.keys, granterUserId: f.owner.userId });
        await db.delete(driveNodes).where(eq(driveNodes.id, f.folder.id));
        expect(await db.$count(driveLinks)).toBe(0);
        expect(await read()).toHaveLength(2);
        const elsewhere = await createTestAccount();
        expect(
            await links.linkKeysFor(elsewhere.workspaceId, [{ linkId: link.id, generation: 1 }]),
        ).toEqual([]);
        await deleteTestAccount(f.owner.userId);
        await db.delete(workspaces).where(eq(workspaces.id, f.owner.workspaceId));
        expect(await db.$count(driveLinkGenerations)).toBe(0);
    });

    /*
     * A link whose item got new keys without it, the epoch it is at now, and what the maker's device
     * sends to have it opened again: for the item's new key, whatever `said` says instead.
     */
    async function leftBehind(f: Awaited<ReturnType<typeof mine>>) {
        const { link, asked } = await f.make();
        const keyEpoch = f.folder.keyEpoch + 1;
        await db.update(driveNodes).set({ keyEpoch }).where(eq(driveNodes.id, f.folder.id));
        const word = (said: object = {}, by: Parameters<typeof wordFor>[1] = f.maker) =>
            wordFor(
                {
                    workspaceId: f.owner.workspaceId,
                    linkId: link.id,
                    generation: 1,
                    nodeId: f.folder.id,
                    keyEpoch,
                    ...said,
                },
                by,
                { publicKeys: asked.keys },
            );
        const seal = async (over: Partial<Parameters<typeof links.sealEditLink>[0]> = {}) =>
            links.sealEditLink({
                workspaceId: f.owner.workspaceId,
                linkId: link.id,
                userId: f.owner.userId,
                generation: 1,
                keyEpoch,
                linkEnvelope: randomBytes(72),
                word: await word(),
                writerRecord: null,
                ...over,
            });
        const open = async () =>
            (await links.resolveEditLink({ tokenHash: asked.tokenHash }))?.edits ?? null;
        return { link, asked, keyEpoch, word, seal, open };
    }

    test('one a key change left behind opens again once its maker has said their word for the new key', async () => {
        const f = await mine();
        const l = await leftBehind(f);
        const [before] = await generationsOf(l.link.id);
        expect(await l.open()).toBeNull();
        expect(await l.seal({ word: null })).toEqual({ status: 'invalid' });
        for (const said of [
            { keyEpoch: f.folder.keyEpoch },
            { generation: 2 },
            { linkId: randomUUID() },
        ])
            expect(await l.seal({ word: await l.word(said) })).toEqual({ status: 'invalid' });
        const others = { ...f.maker, signer: hybridKeys('others').signer };
        expect(await l.seal({ word: await l.word({}, others) })).toEqual({ status: 'invalid' });
        // The word alone would leave it as it is.
        expect(await l.seal({ linkEnvelope: null })).toEqual({ status: 'invalid' });
        expect(await l.open()).toBeNull();
        expect(await generationsOf(l.link.id)).toEqual([before]);

        const linkEnvelope = randomBytes(72);
        const { link } = ok(await l.seal({ linkEnvelope }));
        expect(link).toMatchObject({ generation: 1, keyEpoch: l.keyEpoch });
        expect((await linkRow(l.link.id)).linkEnvelope).toEqual(linkEnvelope);
        expect(await l.open()).toBe(true);
        // The keys it writes with are the ones it had: what it wrote reads as before.
        const after = await generationsOf(l.link.id);
        expect(after).toMatchObject([{ ...l.asked.keys, wordKeyEpoch: l.keyEpoch, endedAt: null }]);
        // Two devices resuming it at once: the later one is told so, and nothing of its goes in.
        expect(await l.seal()).toEqual({ status: 'stale' });
        expect((await linkRow(l.link.id)).linkEnvelope).toEqual(linkEnvelope);
    });

    test('not for another generation or key, a view link, or one that ended', async () => {
        const f = await mine();
        const view = await f.viewLink();
        const l = await leftBehind(f);
        expect(await l.seal({ generation: 2 })).toEqual({ status: 'stale' });
        expect(await l.seal({ keyEpoch: l.keyEpoch + 1 })).toEqual({ status: 'stale' });
        expect(await l.seal({ keyEpoch: f.folder.keyEpoch })).toEqual({ status: 'stale' });
        for (const linkId of [view.id, randomUUID()])
            expect(await l.seal({ linkId })).toEqual({ status: 'not-found' });
        await pastItsDate(l.link.id);
        expect(await l.seal()).toEqual({ status: 'not-found' });
        await drive.revokeLink(f.owner.workspaceId, l.link.id, f.owner.userId);
        expect(await l.seal()).toEqual({ status: 'not-found' });
    });

    test('its maker says their word again with new keys of their own, and seals its record again', async () => {
        const f = await mine();
        const l = await leftBehind(f);
        ok(await l.seal());
        const keys = hybridKeys('their next');
        const { keyVersion } = f.maker;
        await db
            .update(accountIdentities)
            .set({ ...keys.publicKeys, keyVersion: keyVersion + 1 })
            .where(eq(accountIdentities.userId, f.owner.userId));
        // The word by the keys they no longer have is refused: it would read as nobody's.
        expect(await l.seal({ linkEnvelope: null })).toEqual({ status: 'invalid' });
        const next = { ...f.maker, ...keys, keyVersion: keyVersion + 1 };
        const word = await l.word({}, next);
        const envelope = randomBytes(SIZES.linkWriter.record);
        // Until then it only shows: what it wrote now would read as nobody's.
        expect(await l.open()).toBe(false);
        const { linkEnvelope, writerRecord } = await linkRow(l.link.id);
        ok(await l.seal({ linkEnvelope: null, word }));
        expect(await l.open()).toBe(true);
        expect(await generationsOf(l.link.id)).toMatchObject([
            { ...l.asked.keys, word, wordKeyVersion: keyVersion + 1 },
        ]);
        expect(await linkRow(l.link.id)).toMatchObject({ linkEnvelope, writerRecord });
        const record = { envelope, keyVersion: null };
        ok(await l.seal({ linkEnvelope: null, word: null, writerRecord: record }));
        expect((await linkRow(l.link.id)).writerRecord).toEqual(envelope);
        // Under a family's key there is none here.
        const family = { envelope, keyVersion: 1 };
        expect(await l.seal({ linkEnvelope: null, word: null, writerRecord: family })).toEqual({
            status: 'invalid',
        });
        const nothing = { linkEnvelope: null, word: null, writerRecord: null };
        expect(await l.seal(nothing)).toEqual({ status: 'invalid' });
        // Nor does it let anybody edit on a word for an earlier key of the item.
        const keyEpoch = l.keyEpoch + 1;
        await db.update(driveNodes).set({ keyEpoch }).where(eq(driveNodes.id, f.folder.id));
        await db.update(driveLinks).set({ keyEpoch }).where(eq(driveLinks.id, l.link.id));
        expect(await l.open()).toBe(false);
        ok(await l.seal({ keyEpoch, linkEnvelope: null, word: await l.word({ keyEpoch }, next) }));
        expect(await l.open()).toBe(true);
    });
});

/* ------------------------------------------------------------------------- */

describe('in a family folder', () => {
    /* A family with a folder in its folder, and what makes and changes links there. */
    async function ours(sharing = 'everyone') {
        const f = await familyOf(sharing);
        const folder = await f.folder();
        /* A generation with `who`'s record for it, and the family's list after `version`. */
        const generation = async (
            who: Person,
            linkId: string,
            number: number,
            {
                version,
                node = folder,
                roster = f.head().rosterVersion,
                ...said
            }: {
                version?: number;
                node?: Node;
                roster?: number;
                role?: 'viewer' | 'editor';
                keysDigest?: string;
            } = {},
        ) => {
            const of = hybridKeys(randomUUID());
            const keys = {
                signingPublicKey: new Uint8Array(of.publicKeys.signingPublicKey),
                mlDsaPublicKey: new Uint8Array(of.publicKeys.mlDsaPublicKey),
            };
            const at = { workspaceId: f.areaId, linkId, generation: number };
            return {
                ...sealed(of),
                voucher: {
                    by: 'family' as const,
                    record: await f.record(who, roster, {
                        grantee: `link:${linkId}`,
                        role: 'editor',
                        nodeId: node.id,
                        keysDigest: await linkKeysDigest(keys, at),
                        ...said,
                    }),
                    list: await nextList(f.areaId, version),
                    keyVersion: 1,
                },
            };
        };
        const input = async (
            who: Person,
            over: Partial<links.CreateEditLink> = {},
            said: Parameters<typeof generation>[3] = {},
        ) => {
            const id = over.id ?? randomUUID();
            const node = said.node ?? folder;
            return {
                ...(await generation(who, id, 1, said)),
                id,
                workspaceId: f.areaId,
                nodeId: node.id,
                granterUserId: who.userId,
                tokenHash: randomBytes(32),
                keyEpoch: node.keyEpoch,
                expiresAt: inDays(30),
                spaceLimit: null,
                ...over,
            };
        };
        const make = async (who: Person, over: Partial<links.CreateEditLink> = {}) => {
            const asked = await input(who, over);
            return { ...ok(await links.createEditLink(asked)), asked };
        };
        const change = async (
            who: Person,
            linkId: string,
            from: number,
            over: Partial<links.ChangeEditLink> = {},
        ) =>
            links.changeEditLink({
                ...(await generation(who, linkId, from + 1)),
                workspaceId: f.areaId,
                linkId,
                userId: who.userId,
                from: from ? 'editor' : 'viewer',
                generation: from,
                keyEpoch: folder.keyEpoch,
                tokenHash: null,
                ...over,
            });
        const viewLink = async (who: Person) => {
            const id = randomUUID();
            return ok(
                await f.link(
                    who,
                    id,
                    await f.record(who, 2, { grantee: `link:${id}`, nodeId: folder.id }),
                    { node: folder },
                ),
            ).link;
        };
        const show = async (who: Person, linkId: string, from: number, role?: 'editor') => {
            const said = role ? { role } : { role: 'viewer' as const, keysDigest: '' };
            const { voucher } = await generation(who, linkId, from, said);
            return links.makeViewLink({
                workspaceId: f.areaId,
                linkId,
                userId: who.userId,
                generation: from,
                keyEpoch: folder.keyEpoch,
                secretEnvelope: randomBytes(136),
                family: voucher,
            });
        };
        return { ...f, folder, generation, input, make, change, show, viewLink };
    }
    const listOf = async (areaId: string) =>
        (
            await db
                .select()
                .from(workspaceDocuments)
                .where(eq(workspaceDocuments.workspaceId, areaId))
        ).find((row) => row.kind === 'family-shares');
    const nextList = async (areaId: string, version?: number) => ({
        kind: 'family-shares',
        version: version ?? (await listOf(areaId))?.version ?? 0,
        envelope: randomBytes(300),
        limits,
    });
    const folderHasNewKeys = (f: Pick<Family, 'areaId'>) =>
        db.update(workspaces).set({ rotationDueAt: null }).where(eq(workspaces.id, f.areaId));
    const waits = (f: Pick<Family, 'areaId'>) =>
        db.update(workspaces).set({ rotationDueAt: new Date() }).where(eq(workspaces.id, f.areaId));

    test('a link and the signed list land together', async () => {
        const f = await ours();
        const { link, asked, document } = await f.make(f.plain);
        expect(link).toMatchObject({
            generation: 1,
            sharedById: f.member.userId,
            writerRecordKeyVersion: 1,
        });
        const { voucher } = asked;
        if (voucher.by !== 'family') throw new Error('A family’s.');
        expect(document).toMatchObject({ version: 1, envelope: voucher.list.envelope });
        expect(await listOf(f.areaId)).toMatchObject({ version: 1 });
        expect(await linkRow(link.id)).toMatchObject({
            sharedBy: f.member.userId,
            record: voucher.record.statement,
        });
        expect((await generationsOf(link.id))[0]).toMatchObject({
            word: null,
            record: voucher.record.statement,
            recordSignature: voucher.record.signature,
        });
        expect((await links.resolveEditLink({ tokenHash: asked.tokenHash }))?.id).toBe(link.id);
    });

    test('or neither does: when the list is behind, under another key, or the link is refused', async () => {
        const f = await ours();
        const first = await f.make(f.plain);
        const nothingMore = async () => {
            expect(await db.$count(driveLinks)).toBe(1);
            expect(await db.$count(driveLinkGenerations)).toBe(1);
            expect((await linkRow(first.link.id)).generation).toBe(1);
            expect((await listOf(f.areaId))!.version).toBe(1);
            expect(await owed(f.areaId)).toEqual([]);
        };
        const behind = await links.createEditLink(await f.input(f.plain, {}, { version: 0 }));
        expect(behind).toMatchObject({
            status: 'list',
            put: { status: 'stale', document: { version: 1 } },
        });
        await nothingMore();
        const changed = await f.change(
            f.plain,
            first.link.id,
            1,
            await f.generation(f.plain, first.link.id, 2, { version: 0 }),
        );
        expect(changed).toMatchObject({ status: 'list', put: { status: 'stale' } });
        await nothingMore();
        const other = await f.input(f.plain);
        if (other.voucher.by !== 'family') throw new Error('A family’s.');
        expect(
            await links.createEditLink({ ...other, voucher: { ...other.voucher, keyVersion: 2 } }),
        ).toMatchObject({ status: 'list', put: { status: 'key-changed', keyVersion: 1 } });
        await nothingMore();
        // The list was right and the address taken: refused after the list was written.
        expect(await links.createEditLink({ ...other, tokenHash: first.asked.tokenHash })).toEqual({
            status: 'conflict',
        });
        await nothingMore();
        expect(
            await f.change(f.manager, first.link.id, 1, { tokenHash: first.asked.tokenHash }),
        ).toEqual({ status: 'conflict' });
        await nothingMore();
    });

    test('not with a record that names other keys, another role, item or signer, or a word', async () => {
        const f = await ours();
        const id = randomUUID();
        const right = await f.input(f.plain, { id });
        const digest = await linkKeysDigest(
            {
                signingPublicKey: new Uint8Array(right.keys.signingPublicKey),
                mlDsaPublicKey: new Uint8Array(right.keys.mlDsaPublicKey),
            },
            { workspaceId: f.areaId, linkId: id, generation: 2 },
        );
        const { signer, keyVersion } = await signsLinks(f.member.userId);
        const at = { workspaceId: f.areaId, nodeId: f.folder.id, keyEpoch: f.folder.keyEpoch };
        for (const [what, over] of Object.entries({
            'other keys': { keys: hybridKeys('others').publicKeys },
            'the next generation’s': await f.generation(f.plain, id, 1, { keysDigest: digest }),
            'a view link': await f.generation(f.plain, id, 1, { role: 'viewer', keysDigest: '' }),
            'another item': await f.generation(f.plain, id, 1, { node: f.root }),
            'somebody else’s': await f.generation(f.manager, id, 1),
            'a word': {
                voucher: {
                    by: 'maker' as const,
                    word: await wordFor(
                        { ...at, linkId: id, generation: 1 },
                        { userId: f.member.userId, signer, keyVersion },
                        hybridKeys('others'),
                    ),
                },
                keys: hybridKeys('others').publicKeys,
            },
        }))
            expect(await links.createEditLink({ ...right, ...over }), what).toEqual({
                status: 'invalid',
            });
        expect(await db.$count(driveLinks)).toBe(0);
    });

    test('nobody makes one who may not share, nor on the family’s folder itself', async () => {
        const f = await ours('managers');
        expect(await links.createEditLink(await f.input(f.plain))).toEqual({
            status: 'family-sharing',
        });
        const top = await links.createEditLink(await f.input(f.manager, {}, { node: f.root }));
        expect(top).toEqual({ status: 'top-folder' });
        const view = await (async () => {
            const id = randomUUID();
            const record = await f.record(f.manager, 2, { grantee: `link:${id}` });
            return ok(await f.link(f.manager, id, record)).link;
        })();
        const next = await f.generation(f.manager, view.id, 1, { node: f.root });
        expect(
            await f.change(f.manager, view.id, 0, {
                ...next,
                keyEpoch: f.root.keyEpoch,
                expiresAt: inDays(1),
            }),
        ).toEqual({ status: 'top-folder' });
        expect((await links.createEditLink(await f.input(f.manager))).status).toBe('ok');
    });

    test('its maker and a manager change its password, and it stays its maker’s', async () => {
        const f = await ours();
        const theirs = await f.make(f.plain);
        const managers = await f.make(f.manager);
        expect(await f.change(f.plain, managers.link.id, 1)).toEqual({ status: 'forbidden' });
        expect(await f.show(f.plain, managers.link.id, 1)).toEqual({ status: 'forbidden' });
        const changed = ok(await f.change(f.manager, theirs.link.id, 1));
        expect(changed.link.sharedById).toBe(f.member.userId);
        // Who signed the present record is what the family's setting goes by.
        expect((await linkRow(theirs.link.id)).sharedBy).toBe(f.creator.userId);
        expect((await generationsOf(theirs.link.id)).map((row) => row.granterUserId)).toEqual([
            f.member.userId,
            f.creator.userId,
        ]);
        // Its maker has the rights they had, and the note is theirs alone still.
        expect((await f.change(f.plain, theirs.link.id, 2)).status).toBe('ok');
        const note = (userId: string) =>
            drive.updateLink({
                workspaceId: f.areaId,
                linkId: theirs.link.id,
                keyEpoch: f.folder.keyEpoch,
                userId,
                noteEnvelope: randomBytes(442),
            });
        expect((await note(f.member.userId)).status).toBe('ok');
        expect(await note(f.creator.userId)).toEqual({ status: 'forbidden' });
        expect(await listRekeysDue(f.areaId)).toEqual([{ nodeId: f.folder.id }]);
    });

    test('narrowed to managers, the setting ends a member’s and leaves one a manager signed since', async () => {
        const f = await ours();
        const [kept, ended] = [await f.make(f.plain), await f.make(f.plain)];
        ok(await f.change(f.manager, kept.link.id, 1));
        expect((await f.next([{ name: 'sharing', value: 'managers' }])).status).toBe('ok');
        expect((await linkRow(kept.link.id)).revokedAt).toBeNull();
        expect((await linkRow(ended.link.id)).revokedAt).not.toBeNull();
        expect((await generationsOf(ended.link.id))[0]!.endedAt).not.toBeNull();
        // Its first maker may not share there now, so changes nothing about it.
        expect(await f.change(f.plain, kept.link.id, 2)).toEqual({ status: 'family-sharing' });
    });

    test('only a manager gives one a new address, and the old one opens nothing', async () => {
        const f = await ours();
        const { link, asked } = await f.make(f.plain);
        const tokenHash = randomBytes(32);
        expect(await f.change(f.plain, link.id, 1, { tokenHash })).toEqual({
            status: 'forbidden',
        });
        expect(ok(await f.change(f.manager, link.id, 1, { tokenHash })).link.generation).toBe(2);
        expect(await links.resolveEditLink({ tokenHash: asked.tokenHash })).toBeNull();
        expect((await links.resolveEditLink({ tokenHash }))?.id).toBe(link.id);
    });

    test('a new address made for one that edits is none for one that only shows by now', async () => {
        const f = await ours();
        const tokenHash = randomBytes(32);
        const { link } = await f.make(f.plain);
        ok(await f.show(f.plain, link.id, 1));
        const shows = await linkRow(link.id);
        expect(await f.change(f.manager, link.id, 1, { tokenHash })).toEqual({ status: 'stale' });
        expect(await linkRow(link.id)).toEqual(shows);
        const other = await f.make(f.plain);
        ok(await f.change(f.manager, other.link.id, 1, { tokenHash }));
        expect(await f.show(f.plain, other.link.id, 1)).toEqual({ status: 'stale' });
        expect((await links.resolveEditLink({ tokenHash }))?.id).toBe(other.link.id);
    });

    test('whoever made one is told that it has ended when they turn it off twice, a manager’s address or not', async () => {
        const f = await ours();
        const [moved, shown] = [await f.make(f.plain), await f.make(f.plain)];
        ok(await f.change(f.manager, moved.link.id, 1, { tokenHash: randomBytes(32) }));
        ok(await f.show(f.manager, shown.link.id, 1));
        const off = (linkId: string, who: Person) => drive.revokeLink(f.areaId, linkId, who.userId);
        for (const { link } of [moved, shown]) {
            expect(await off(link.id, f.plain)).toMatchObject({ id: link.id });
            // The answer was lost, and their device asks again.
            expect(await off(link.id, f.plain)).toBe('ended');
        }
        // One the manager made is still theirs.
        const { link } = await f.make(f.manager);
        await off(link.id, f.manager);
        expect(await off(link.id, f.plain)).toBe('forbidden');
    });

    test('while the folder waits for new keys no generation starts, and one can be turned off or only show', async () => {
        const f = await ours();
        const [{ link }, other] = [await f.make(f.plain), await f.make(f.plain)];
        const view = await f.viewLink(f.plain);
        await waits(f);
        const owed = { status: 'folder-owed-keys' };
        for (const tokenHash of [null, randomBytes(32)]) {
            expect(await f.change(f.manager, link.id, 1, { tokenHash })).toEqual(owed);
            expect(
                await f.change(f.manager, view.id, 0, { expiresAt: inDays(1), tokenHash }),
            ).toEqual(owed);
        }
        expect(await links.createEditLink(await f.input(f.manager))).toEqual(owed);
        expect((await f.show(f.plain, other.link.id, 1)).status).toBe('ok');
        expect(await drive.revokeLink(f.areaId, link.id, f.member.userId)).toMatchObject({
            id: link.id,
        });
    });

    test('to view only again takes a view link’s record and the list with it', async () => {
        const f = await ours();
        const { link } = await f.make(f.plain);
        expect(await f.show(f.plain, link.id, 1, 'editor')).toEqual({ status: 'invalid' });
        const shown = ok(await f.show(f.manager, link.id, 1));
        expect(shown).toMatchObject({
            link: { role: 'viewer', sharedById: f.member.userId },
            document: { version: 2 },
        });
        expect(await linkRow(link.id)).toMatchObject({
            sharedBy: f.creator.userId,
            writerRecord: null,
            writerRecordKeyVersion: null,
        });
        expect(await listRekeysDue(f.areaId)).toEqual([{ nodeId: f.folder.id }]);
    });

    test('goes on when its maker’s account is gone, as made by nobody the family still has', async () => {
        const f = await ours();
        const { link, asked } = await f.make(f.plain);
        await db
            .update(driveLinks)
            .set({ granterUserId: null, sharedBy: null })
            .where(eq(driveLinks.id, link.id));
        expect((await links.resolveEditLink({ tokenHash: asked.tokenHash }))?.id).toBe(link.id);
        expect(await f.change(f.plain, link.id, 1)).toEqual({ status: 'forbidden' });
        const next = ok(await f.change(f.manager, link.id, 1));
        // The manager signed it, and did not make it.
        expect(next.link.sharedById).toBeNull();
    });

    type Gone = Pick<Family, 'groupId' | 'areaId' | 'member' | 'next'>;
    /* The member goes: by themself, or removed by the manager. */
    const leave = async (f: Gone) =>
        expect((await leaveGroup(f.groupId, f.member.userId)).status).toBe('left');
    const remove = async (f: Gone) =>
        expect(
            (await f.next([{ name: 'sharing', value: 'everyone' }], { left: 'removed' })).status,
        ).toBe('ok');
    const pause = (f: Gone, who: { userId: string }, until = inDays(1)) =>
        db
            .insert(groupHolds)
            .values({ groupId: f.groupId, userId: who.userId, expiresAt: until })
            .onConflictDoUpdate({
                target: [groupHolds.groupId, groupHolds.userId],
                set: { expiresAt: until },
            });
    /* What the family's managers owe for a link, and whether it lets anybody edit. */
    const now = async (id: string, tokenHash: Buffer) => {
        const { choice, choiceSince, revokedAt } = await linkRow(id);
        return {
            choice,
            choiceSince,
            live: revokedAt === null,
            // Null for one that opens nothing.
            edits: (await links.resolveEditLink({ tokenHash }))?.edits ?? null,
        };
    };
    const keep = (f: Gone, who: { userId: string }, linkId: string, since: Date | null) =>
        links.keepLink({
            workspaceId: f.areaId,
            linkId,
            userId: who.userId,
            since: since ?? new Date(0),
        });

    test('after somebody leaves, each goes on and waits for a manager’s choice', async () => {
        const f = await ours();
        const [theirs, managers] = [await f.make(f.plain), await f.make(f.manager)];
        await leave(f);
        for (const { link, asked } of [theirs, managers]) {
            const { choiceSince, ...rest } = await now(link.id, asked.tokenHash);
            expect(rest).toEqual({ choice: 'left', live: true, edits: true });
            expect(ok(await keep(f, f.creator, link.id, choiceSince)).link.id).toBe(link.id);
            expect(await now(link.id, asked.tokenHash)).toMatchObject({
                choice: null,
                choiceSince: null,
                edits: true,
            });
        }
    });

    test('after a removal, each only shows until a manager keeps it, and none ends', async () => {
        const f = await ours();
        const [theirs, managers] = [await f.make(f.plain), await f.make(f.manager)];
        await remove(f);
        for (const { link, asked } of [theirs, managers]) {
            const { choiceSince, ...rest } = await now(link.id, asked.tokenHash);
            expect(rest).toEqual({ choice: 'removed', live: true, edits: false });
            const other = new Date(choiceSince!.getTime() - 1);
            expect(await keep(f, f.creator, link.id, other)).toEqual({ status: 'stale' });
            expect(await now(link.id, asked.tokenHash)).toMatchObject({ edits: false });
            ok(await keep(f, f.creator, link.id, choiceSince));
            expect(await now(link.id, asked.tokenHash)).toMatchObject({ edits: true });
            // The same answer again has nothing left to answer.
            expect(await keep(f, f.creator, link.id, choiceSince)).toEqual({ status: 'stale' });
        }
    });

    test('none is kept on an item no key opens any more, which still has the key whoever went knows', async () => {
        const f = await ours();
        const { link, asked } = await f.make(f.manager);
        await remove(f);
        const { choiceSince } = await linkRow(link.id);
        const { id, parentId, keyEpoch } = f.folder;
        await db.insert(driveKeptKeys).values({
            nodeId: id,
            replacedSeq: 1,
            workspaceId: f.areaId,
            keyEnvelope: randomBytes(72),
            keyEpoch,
            parentId: parentId!,
            parentKeyEpoch: 1,
            byOther: false,
            repaired: false,
            frozen: true,
        });
        expect(await keep(f, f.creator, link.id, choiceSince)).toEqual({ status: 'frozen' });
        expect(await now(link.id, asked.tokenHash)).toMatchObject({
            choice: 'removed',
            edits: false,
        });
    });

    test('in the Trash it opens nothing, waiting for a manager or not', async () => {
        const f = await ours();
        const { link, asked } = await f.make(f.manager);
        await remove(f);
        await db
            .update(driveNodes)
            .set({ trashedAt: new Date() })
            .where(eq(driveNodes.id, f.folder.id));
        expect((await now(link.id, asked.tokenHash)).edits).toBeNull();
    });

    test('nobody but a manager who isn’t paused keeps one', async () => {
        const f = await ours();
        const { link } = await f.make(f.plain);
        const at = new Date('2026-12-28T10:00:00Z');
        await db
            .update(driveLinks)
            .set({ choice: 'removed', choiceSince: at })
            .where(eq(driveLinks.id, link.id));
        expect(await keep(f, f.member, link.id, at)).toEqual({ status: 'forbidden' });
        await expect(keep(f, f.outsider, link.id, at)).rejects.toThrow(drive.AccessEndedError);
        await pause(f, f.creator);
        await expect(keep(f, f.creator, link.id, at)).rejects.toThrow(drive.AccessEndedError);
        expect((await linkRow(link.id)).choice).toBe('removed');
    });

    test('a new address is the other answer, once the folder has its new keys', async () => {
        const f = await ours();
        const { link, asked } = await f.make(f.plain);
        await remove(f);
        const tokenHash = randomBytes(32);
        // The removal owes the folder new keys, and the address would be sealed under the old ones.
        expect(await f.change(f.manager, link.id, 1, { tokenHash })).toEqual({
            status: 'folder-owed-keys',
        });
        await folderHasNewKeys(f);
        ok(await f.change(f.manager, link.id, 1, { tokenHash }));
        expect(await now(link.id, tokenHash)).toMatchObject({ choice: null, edits: true });
        expect((await now(link.id, asked.tokenHash)).edits).toBeNull();
    });

    test('a new password alone answers nothing: whoever went has the address', async () => {
        const f = await ours();
        const { link, asked } = await f.make(f.manager);
        await remove(f);
        await folderHasNewKeys(f);
        ok(await f.change(f.manager, link.id, 1));
        expect(await now(link.id, asked.tokenHash)).toMatchObject({
            choice: 'removed',
            edits: false,
        });
    });

    test.each([
        ['left', leave],
        ['removed', remove],
    ] as const)(
        'a view link starts to edit after somebody %s only at a new address, or once it is kept',
        async (choice, go) => {
            const f = await ours();
            const [first, second] = [await f.viewLink(f.manager), await f.viewLink(f.manager)];
            await go(f);
            await folderHasNewKeys(f);
            const starts = { expiresAt: inDays(1) };
            const since = (await linkRow(first.id)).choiceSince!;
            expect(await f.change(f.manager, first.id, 0, starts)).toEqual({
                status: 'choice-owed',
                choice,
                since,
            });
            expect((await linkRow(first.id)).role).toBe('viewer');
            ok(await keep(f, f.creator, first.id, since));
            ok(await f.change(f.manager, first.id, 0, starts));
            const tokenHash = randomBytes(32);
            ok(await f.change(f.manager, second.id, 0, { ...starts, tokenHash }));
            expect(await now(second.id, tokenHash)).toMatchObject({ choice: null, edits: true });
        },
    );

    /*
     * What the migration did to the links there were, by its own statement: nobody can say who had their
     * addresses, so only a new one lets people edit, and nothing else about them changes.
     */
    test('a view link from before departures were noted starts to edit at a new address alone', async () => {
        const f = await ours();
        const old = await f.viewLink(f.manager);
        const before = await linkRow(old.id);
        await drive.revokeLink(f.areaId, (await f.viewLink(f.manager)).id, f.creator.userId);
        const own = (await (await mine()).viewLink()).id;
        await db.execute(sql.raw(MARKS_OLD));
        const since = (await linkRow(old.id)).choiceSince;
        expect(await linkRow(old.id)).toEqual({
            ...before,
            choice: 'old',
            choiceSince: expect.any(Date),
        });
        expect((await linkRow(own)).choice).toBeNull();

        const starts = { expiresAt: inDays(1) };
        const owed = { status: 'choice-owed', choice: 'old', since };
        expect(await f.change(f.manager, old.id, 0, starts)).toEqual(owed);
        // Nothing tells a manager who has the address, so there is no keeping it.
        expect(await keep(f, f.creator, old.id, since)).toEqual(owed);
        const made = await f.viewLink(f.manager);
        ok(await f.change(f.manager, made.id, 0, starts));

        // Whoever goes after that takes nothing away from it.
        await remove(f);
        expect((await linkRow(old.id)).choice).toBe('old');
        await folderHasNewKeys(f);
        const tokenHash = randomBytes(32);
        ok(await f.change(f.manager, old.id, 0, { ...starts, tokenHash }));
        expect(await now(old.id, tokenHash)).toMatchObject({ choice: null, edits: true });
    });

    test('while somebody is paused, each only shows, and lets people edit again after', async () => {
        const f = await ours();
        const other = await ours();
        const [theirs, managers] = [await f.make(f.plain), await f.make(f.manager)];
        const elsewhere = await other.make(other.manager);
        await pause(f, f.member);
        for (const { link, asked } of [theirs, managers])
            expect(await now(link.id, asked.tokenHash)).toEqual({
                choice: null,
                choiceSince: null,
                live: true,
                edits: false,
            });
        expect((await now(elsewhere.link.id, elsewhere.asked.tokenHash)).edits).toBe(true);
        await pause(f, f.member, new Date(Date.now() - 1000));
        for (const { link, asked } of [theirs, managers])
            expect(await now(link.id, asked.tokenHash)).toMatchObject({ edits: true });
    });

    test('leaving while paused counts as removed', async () => {
        const f = await ours();
        const { link, asked } = await f.make(f.manager);
        await pause(f, f.member);
        await leave(f);
        expect(await now(link.id, asked.tokenHash)).toMatchObject({
            choice: 'removed',
            edits: false,
        });
        const g = await ours();
        const after = await g.make(g.manager);
        await pause(g, g.member, new Date(Date.now() - 1000));
        await leave(g);
        expect(await now(after.link.id, after.asked.tokenHash)).toMatchObject({ choice: 'left' });
    });

    test('a removal that lands after they left counts too, and not for a link kept meanwhile', async () => {
        const f = await ours();
        const [waits, kept] = [await f.make(f.manager), await f.make(f.manager)];
        await leave(f);
        ok(await keep(f, f.creator, kept.link.id, (await linkRow(kept.link.id)).choiceSince));
        const since = (await linkRow(waits.link.id)).choiceSince!;
        await remove(f);
        const after = await now(waits.link.id, waits.asked.tokenHash);
        expect(after).toMatchObject({ choice: 'removed', edits: false });
        // What the manager was shown is no longer so: they are asked again.
        expect(await keep(f, f.creator, waits.link.id, since)).toEqual({ status: 'stale' });
        expect(await now(kept.link.id, kept.asked.tokenHash)).toMatchObject({
            choice: null,
            edits: true,
        });
    });

    test('one made after they went, one that ended and one of another family owe nothing', async () => {
        const f = await ours();
        const [before, other] = [await f.make(f.manager), await ours()];
        const elsewhere = await other.make(other.manager);
        await drive.revokeLink(f.areaId, before.link.id, f.creator.userId);
        await remove(f);
        await folderHasNewKeys(f);
        const made = await f.make(f.manager);
        for (const { link } of [before, elsewhere, made])
            expect((await linkRow(link.id)).choice).toBeNull();
    });

    test('any active member’s device seals one again under the folder’s present key', async () => {
        const f = await ours('managers');
        const { link, asked } = await f.make(f.manager);
        const keyEpoch = f.folder.keyEpoch + 1;
        await db.update(driveNodes).set({ keyEpoch }).where(eq(driveNodes.id, f.folder.id));
        await db
            .update(workspaces)
            .set({ workspaceKeyVersion: 2 })
            .where(eq(workspaces.id, f.areaId));
        const envelope = randomBytes(SIZES.linkWriter.record);
        const seal = (over: Partial<Parameters<typeof links.sealEditLink>[0]> = {}) =>
            links.sealEditLink({
                workspaceId: f.areaId,
                linkId: link.id,
                userId: f.member.userId,
                generation: 1,
                keyEpoch,
                linkEnvelope: randomBytes(72),
                word: null,
                writerRecord: { envelope, keyVersion: 2 },
                ...over,
            });
        for (const keyVersion of [1, 3, null])
            expect(await seal({ writerRecord: { envelope, keyVersion } })).toEqual({
                status: 'invalid',
            });
        // A family's link has its record, and nobody's word: not even a right one of whoever made it.
        const maker = await signsLinks(f.manager.userId);
        const at = { workspaceId: f.areaId, linkId: link.id, generation: 1 };
        const word = await wordFor({ ...at, nodeId: f.folder.id, keyEpoch }, maker, {
            publicKeys: asked.keys,
        });
        expect(await seal({ userId: maker.userId, word })).toEqual({ status: 'invalid' });
        expect((await linkRow(link.id)).writerRecord).toEqual(asked.writerRecord);
        await pause(f, f.member);
        await expect(seal()).rejects.toThrow(drive.AccessEndedError);
        await pause(f, f.member, new Date(Date.now() - 1000));
        ok(await seal());
        expect(await linkRow(link.id)).toMatchObject({
            keyEpoch,
            writerRecord: envelope,
            writerRecordKeyVersion: 2,
            granterUserId: f.creator.userId,
        });
        expect(await generationsOf(link.id)).toMatchObject([
            { ...asked.keys, granterUserId: f.creator.userId },
        ]);
        expect((await links.resolveEditLink({ tokenHash: asked.tokenHash }))?.id).toBe(link.id);
        await expect(seal({ userId: f.outsider.userId })).rejects.toThrow(drive.AccessEndedError);
    });
});
