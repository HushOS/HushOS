import { randomBytes, randomUUID } from 'node:crypto';
import { signLinkTicket } from '@hushos/crypto/link-writer';
import { SIZES } from '@hushos/crypto/sizes';
import { driveRepository, openEditTicket } from '@hushos/db';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { db } from '../../db/src/client';
import { driveLinks } from '../../db/src/schema';
import { hybridKeys, signsLinks, wordFor, type HybridKeys } from '../../db/test/edit-link';
import { closeDatabase, resetDatabase } from '../../db/test/helpers';
import {
    folder,
    link as viewLink,
    member,
    minted,
    root,
    share,
    type Account,
} from '../test/fixtures';
import * as links from './edit-links';

/*
 * What an edit link's page has to show before it may write, and what the people who read its work can
 * ask. Who may make and change one is tested in packages/db (edit-links.test.ts).
 */

const ADDRESS = '203.0.113.1';
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
let owner: Account;
let maker: Awaited<ReturnType<typeof signsLinks>>;
let place: { id: string; keyEpoch: number };
beforeEach(async () => {
    await resetDatabase();
    owner = await member();
    place = await folder(owner, await root(owner));
    // After the folders, which the fixtures sign in version 1.
    maker = await signsLinks(owner.userId);
});
afterAll(closeDatabase);

/* A generation as the owner's device sends it. */
async function generation(linkId: string, number: number, of: HybridKeys) {
    return {
        signingPublicKey: b64(of.publicKeys.signingPublicKey),
        mlDsaPublicKey: b64(of.publicKeys.mlDsaPublicKey),
        word: b64(
            await wordFor(
                {
                    workspaceId: owner.workspaceId,
                    nodeId: place.id,
                    keyEpoch: place.keyEpoch,
                    linkId,
                    generation: number,
                },
                maker,
                of,
            ),
        ),
        writerRecord: b64(randomBytes(SIZES.linkWriter.record)),
        linkEnvelope: b64(randomBytes(72)),
        linkSalt: b64(randomBytes(16)),
        hasPassword: false,
    };
}
async function link(over: object = {}) {
    const { id, seed } = minted('link', owner.workspaceId);
    const token = b64(randomBytes(32));
    const first = hybridKeys(randomUUID());
    const input = {
        ...(await generation(id, 1, first)),
        linkId: id,
        linkIdSeed: seed,
        token,
        keyEpoch: place.keyEpoch,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        spaceLimit: null,
        ...over,
    };
    const make = () => links.createEditLink(owner.userId, owner.workspaceId, place.id, input);
    /* What the page answers `asked` with, holding `of`'s keys of generation `number`. */
    const answer = async (
        { challenge, sealed }: { challenge: string; sealed: string },
        of = first,
        number = 1,
    ) => ({
        sealed,
        signature: b64(
            await signLinkTicket(
                of.signer,
                { workspaceId: owner.workspaceId, linkId: id, generation: number },
                new Uint8Array(Buffer.from(challenge, 'base64url')),
            ),
        ),
    });
    const ask = () => links.askEditor(token, ADDRESS);
    const visit = async (earlier?: string) =>
        links.startEditVisit(token, ADDRESS, { ...(await answer(await ask())), earlier });
    const again = async (of: HybridKeys, from = 1) =>
        links.changeEditLink(owner.userId, owner.workspaceId, id, {
            ...(await generation(id, from + 1, of)),
            from: 'editor' as const,
            generation: from,
            keyEpoch: place.keyEpoch,
        });
    return { id, token, first, make, ask, answer, visit, again };
}

describe('a page that has the link', () => {
    test('gets a ticket for showing that it holds the present keys', async () => {
        const l = await link();
        await l.make();
        const asked = await l.ask();
        expect(asked.generation).toBe(1);
        const { ticket, endsAt } = await l.visit();
        expect(openEditTicket(ticket)).toMatchObject({
            linkId: l.id,
            generation: 1,
            endsAt: new Date(endsAt),
        });
        // Another page of the same link is another visit; one that goes on is the same.
        const other = openEditTicket((await l.visit()).ticket)!;
        const same = openEditTicket((await l.visit(ticket)).ticket)!;
        expect(other.visitId).not.toBe(openEditTicket(ticket)!.visitId);
        expect(same.visitId).toBe(openEditTicket(ticket)!.visitId);
    });

    test('none for other keys, and the right ones still answer the same question after', async () => {
        const l = await link();
        await l.make();
        const asked = await l.ask();
        const wrong = await l.answer(asked, hybridKeys('others'));
        await expect(links.startEditVisit(l.token, ADDRESS, wrong)).rejects.toMatchObject({
            code: 'forbidden',
        });
        // Signed right, over another question.
        const elsewhere = { ...(await l.answer(await l.ask())), sealed: asked.sealed };
        await expect(links.startEditVisit(l.token, ADDRESS, elsewhere)).rejects.toMatchObject({
            code: 'forbidden',
        });
        expect(await links.startEditVisit(l.token, ADDRESS, await l.answer(asked))).toHaveProperty(
            'ticket',
        );
    });

    test('one question is worth one ticket', async () => {
        const l = await link();
        await l.make();
        const answered = await l.answer(await l.ask());
        const start = () => links.startEditVisit(l.token, ADDRESS, answered);
        const both = await Promise.allSettled([start(), start()]);
        expect(both.map((one) => one.status).sort()).toEqual(['fulfilled', 'rejected']);
        await expect(start()).rejects.toMatchObject({ code: 'expired' });
    });

    test('a question about another link answers nothing here', async () => {
        const [one, other] = [await link(), await link()];
        await one.make();
        await other.make();
        const answered = await other.answer(await other.ask());
        await expect(links.startEditVisit(one.token, ADDRESS, answered)).rejects.toMatchObject({
            code: 'expired',
        });
    });

    test('after a new password, neither the old keys nor a question from before it', async () => {
        const l = await link();
        await l.make();
        const before = await l.answer(await l.ask());
        const second = hybridKeys(randomUUID());
        await l.again(second);
        await expect(links.startEditVisit(l.token, ADDRESS, before)).rejects.toMatchObject({
            code: 'forbidden',
            message: 'This link’s password has changed. Open the link again.',
        });
        const asked = await l.ask();
        expect(asked.generation).toBe(2);
        for (const [of, number] of [
            [l.first, 2],
            [second, 1],
        ] as const)
            await expect(
                links.startEditVisit(l.token, ADDRESS, await l.answer(asked, of, number)),
            ).rejects.toMatchObject({ code: 'forbidden' });
        expect(
            await links.startEditVisit(l.token, ADDRESS, await l.answer(asked, second, 2)),
        ).toHaveProperty('ticket');
    });

    test('while it only shows, is told so and gets no ticket', async () => {
        const l = await link();
        await l.make();
        const answered = await l.answer(await l.ask());
        // Its maker has new keys of their own, and hasn't said the word for it again.
        const turn = (by: number) =>
            db.$client.query(
                `update account_identities set key_version = key_version + $2 where user_id = $1`,
                [owner.userId, by],
            );
        await turn(1);
        const held = { code: 'held', status: 403 };
        await expect(l.ask()).rejects.toMatchObject(held);
        await expect(links.startEditVisit(l.token, ADDRESS, answered)).rejects.toMatchObject(held);
        await turn(-1);
        expect(await l.visit()).toHaveProperty('ticket');
        await driveRepository.revokeLink(owner.workspaceId, l.id, owner.userId);
        await expect(l.ask()).rejects.toMatchObject({ status: 404 });
    });

    test('nothing for a view link, one that ended, or one past its end date', async () => {
        const view = await viewLink(owner, place);
        await expect(links.askEditor(view, ADDRESS)).rejects.toMatchObject({ status: 404 });
        const l = await link();
        await l.make();
        const answered = await l.answer(await l.ask());
        await db.$client.query(
            `update drive_links set expires_at = now() - interval '1 second' where id = $1`,
            [l.id],
        );
        await expect(l.ask()).rejects.toMatchObject({ status: 404 });
        await expect(links.startEditVisit(l.token, ADDRESS, answered)).rejects.toMatchObject({
            status: 404,
        });
        const ended = await link();
        await ended.make();
        await driveRepository.revokeLink(owner.workspaceId, ended.id, owner.userId);
        await expect(ended.ask()).rejects.toMatchObject({ status: 404 });
    });
});

test('one is made only under an id its maker’s drive gave, with one voucher and an end date', async () => {
    const other = minted('link', randomUUID());
    for (const over of [
        // Its own id and word, with a seed this drive doesn't make that id of.
        { linkIdSeed: other.seed },
        { linkId: other.id, linkIdSeed: other.seed },
        { word: undefined },
        { expiresAt: new Date(Date.now() - 1000).toISOString() },
        { spaceLimit: '99999999' },
    ])
        await expect((await link(over)).make(), JSON.stringify(over)).rejects.toMatchObject({
            code: 'invalid',
        });
    expect(await db.$count(driveLinks)).toBe(0);
    // Nobody makes one in a drive that isn't theirs.
    const stranger = await member();
    const l = await link();
    await l.make();
    await expect(
        links.makeViewLink(stranger.userId, owner.workspaceId, l.id, {
            generation: 1,
            keyEpoch: place.keyEpoch,
            secretEnvelope: b64(randomBytes(136)),
        }),
    ).rejects.toMatchObject({ status: 404 });
});

test('a view link somebody took with them says what is to be chosen before it edits', async () => {
    await viewLink(owner, place);
    const [view] = await db.select().from(driveLinks);
    const since = '2026-12-28T10:00:00.123Z';
    await db.$client.query(`update drive_links set choice = 'left', choice_since = $1`, [since]);
    await expect(
        links.changeEditLink(owner.userId, owner.workspaceId, view!.id, {
            ...(await generation(view!.id, 1, hybridKeys('first'))),
            from: 'viewer',
            generation: 0,
            keyEpoch: place.keyEpoch,
            expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        }),
    ).rejects.toMatchObject({
        code: 'choice-owed',
        status: 409,
        data: { choice: { after: 'left', since } },
    });
});

test('whoever can open the item reads who a link’s keys are vouched for by, and nobody else', async () => {
    const l = await link();
    await l.make();
    await l.again(hybridKeys(randomUUID()));
    const [reader, stranger] = [await member(), await member()];
    await share(owner, place, reader, 'viewer', SIZES.shareV5['87-768']);
    const ask = (userId: string, nodeId = place.id) =>
        links.linkWriters(userId, {
            workspaceId: owner.workspaceId,
            nodeId,
            writers: [
                { linkId: l.id, generation: 1 },
                { linkId: l.id, generation: 9 },
            ],
        });
    const { writers } = await ask(reader.userId);
    expect(writers).toMatchObject([
        {
            linkId: l.id,
            generation: 1,
            nodeId: place.id,
            signingPublicKey: b64(l.first.publicKeys.signingPublicKey),
            word: {
                keyEpoch: place.keyEpoch,
                granterUserId: owner.userId,
                granterKeyVersion: maker.keyVersion,
            },
            record: null,
            lastKeyEpoch: place.keyEpoch,
        },
    ]);
    expect(await ask(owner.userId)).toEqual({ writers });
    await expect(ask(stranger.userId)).rejects.toMatchObject({ status: 404 });
    // The stranger's own drive doesn't get them the owner's links.
    const own = await root(stranger);
    await expect(ask(stranger.userId, own.id)).rejects.toMatchObject({ status: 404 });
});
