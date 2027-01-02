import {
    MAX_BATCH_PARTS,
    MAX_TRASH_BATCH,
    MAX_UPLOAD_BATCH,
    MAX_WAITING_LINKS,
} from '@hushos/drive/protocol';
import { describe, expect, test } from 'vitest';
import {
    bodyCaps,
    boundBody,
    DEFAULT_BODY_BYTES,
    ROTATION_BODY_BYTES,
    SENT_FILE_BODY_BYTES,
    TRASH_BATCH_BODY_BYTES,
} from '@/lib/platform/server/body-caps';

/*
 * The API's edge for writes: a body past its route's cap is refused before anything parses it,
 * and the largest body a client sends still reaches the route as it was sent.
 */

const ORIGIN = 'http://localhost';
const ID = '0b6d4a3e-2c1f-4d5e-8a9b-1c2d3e4f5a6b';
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const send = (method: string, path: string, body?: string, headers: Record<string, string> = {}) =>
    new Request(`${ORIGIN}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body,
    });
const signedIn = async () => null;
const signedOut = async () =>
    Response.json({ message: 'Sign in to continue.', code: 'forbidden' }, { status: 401 });

async function refused(answer: Request | Response, status: number) {
    expect(answer).toBeInstanceOf(Response);
    expect((answer as Response).status).toBe(status);
}

describe('a batch trash or restore body, and a purge’s', () => {
    test('past its cap is a 413', async () => {
        const huge = JSON.stringify({ nodeIds: Array.from({ length: 1_600 }, (_, n) => id(n)) });
        expect(huge.length).toBeGreaterThan(TRASH_BATCH_BODY_BYTES);
        expect(huge.length).toBeLessThan(DEFAULT_BODY_BYTES);
        for (const route of ['trash-batch', 'restore-batch']) {
            const answer = await boundBody(
                send('POST', `/api/drive/workspaces/${ID}/${route}`, huge),
                signedIn,
            );
            await refused(answer, 413);
            expect(await (answer as Response).json()).toMatchObject({ code: 'too-large' });
        }
    });

    test('the largest batch a client may send fits, and reaches the route as it was sent', async () => {
        const body = JSON.stringify({
            nodeIds: Array.from({ length: MAX_TRASH_BATCH }, (_, n) => id(n)),
        });
        const answer = await boundBody(
            send('POST', `/api/drive/workspaces/${ID}/trash-batch/`, body),
            signedIn,
        );
        expect(answer).toBeInstanceOf(Request);
        expect(await (answer as Request).text()).toBe(body);
        // A clean-up's purge, saying what it made of each.
        const made = JSON.stringify({
            made: Array.from({ length: MAX_TRASH_BATCH }, (_, n) => ({
                id: id(n),
                trashedAt: new Date().toISOString(),
                key: 'f'.repeat(64),
                count: 1_000_000,
                digest: 'f'.repeat(64),
            })),
        });
        // And one that names all the links with files that wait it may.
        const waiting = JSON.stringify({
            nodeIds: Array.from({ length: MAX_TRASH_BATCH }, (_, n) => id(n)),
            waiting: Array.from({ length: MAX_WAITING_LINKS }, (_, n) => ({
                linkId: id(n),
                files: 1_000,
                until: '2026-12-31T09:00:00.000001Z',
            })),
        });
        for (const purge of [made, waiting])
            expect(
                await boundBody(
                    send('POST', `/api/drive/workspaces/${ID}/purge-batch`, purge),
                    signedIn,
                ),
            ).toBeInstanceOf(Request);
    });
});

describe('every other write', () => {
    test('is held to the default cap, whatever its route, signed in or not', async () => {
        const huge = 'x'.repeat(DEFAULT_BODY_BYTES + 1);
        for (const [method, path] of [
            ['POST', `/api/drive/nodes/${ID}/trash`],
            ['POST', '/api/billing/checkout'],
            ['POST', `/api/admin/reports/${ID}/notes`],
            ['DELETE', `/api/drive/links/${ID}`],
            ['POST', '/api/drive/links/versions/urls'],
        ])
            await refused(await boundBody(send(method!, path!, huge), signedIn), 413);
    });

    test('a declared Content-Length past the cap is refused before the body is read', async () => {
        let pulled = 0;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                pulled += 1;
                controller.enqueue(new Uint8Array(1024));
            },
        });
        const request = new Request(`${ORIGIN}/api/billing/checkout`, {
            method: 'POST',
            headers: { 'content-length': String(DEFAULT_BODY_BYTES + 1) },
            body,
            // @ts-expect-error Node and Bun need this for a streamed request body.
            duplex: 'half',
        });
        await refused(await boundBody(request, signedIn), 413);
        // At most what the stream queued before it was cancelled, never the body it claimed.
        expect(pulled).toBeLessThan(4);
    });

    test('a larger route still takes its largest real body', async () => {
        const parts = Array.from({ length: 10_000 }, (_, n) => ({
            partNumber: n + 1,
            etag: `"${n.toString(16).padStart(32, '0')}"`,
        }));
        const body = JSON.stringify({ parts });
        expect(body.length).toBeGreaterThan(DEFAULT_BODY_BYTES);
        const answer = await boundBody(
            send('POST', `/api/drive/uploads/${ID}/complete`, body),
            signedIn,
        );
        expect(answer).toBeInstanceOf(Request);
        expect(await (answer as Request).text()).toBe(body);

        // As many through a link, from somebody without an account, and no more than that.
        const path = `/api/drive/add-links/files/${ID}/complete`;
        // Each ETag as long as partSchema lets one be: how a store makes them is its own business.
        const longest = parts.map(({ partNumber }) => ({
            partNumber,
            etag: `"${'e'.repeat(254)}"`,
        }));
        const sent = JSON.stringify({
            ticket: 'A'.repeat(96),
            objectId: ID,
            // The longest box (add-links.server.ts).
            keyEnvelope: 'A'.repeat(2272),
            body: 'A'.repeat(5856),
            parts: longest,
        });
        const through = await boundBody(send('POST', path, sent), signedOut);
        expect(through).toBeInstanceOf(Request);
        expect(await (through as Request).text()).toBe(sent);
        const huge = 'x'.repeat(SENT_FILE_BODY_BYTES + 1);
        await refused(await boundBody(send('POST', path, huge), signedOut), 413);
    });

    test('the most files taken in from links at once fit, each at its longest', async () => {
        // As add-links.server.ts bounds them.
        const of = (length: number) => 'A'.repeat(length);
        const file = {
            linkId: ID,
            id: ID,
            audience: of(43),
            node: {
                id: ID,
                idSeed: of(64),
                parentId: ID,
                keyEpoch: 2_147_483_646,
                parentKeyEpoch: 2_147_483_646,
                keyEnvelope: of(96),
                metadataVersion: 2_147_483_646,
                metadataEnvelope: of(5515),
                metadataSignature: of(86),
            },
            versionId: ID,
            versionIdSeed: of(64),
            contentKeyEnvelope: of(112),
            keyId: of(22),
            versionSignature: of(86),
            mends: of(96),
        };
        const files = Array.from({ length: MAX_UPLOAD_BATCH }, () => file);
        const body = JSON.stringify({ workspaceId: ID, files, readBack: true });
        const path = '/api/drive/add-links/waiting/take-in';
        const answer = await boundBody(send('POST', path, body), signedIn);
        expect(answer).toBeInstanceOf(Request);
        expect(await (answer as Request).text()).toBe(body);
        await refused(await boundBody(send('POST', path, body), signedOut), 401);
    });

    test('a link for adding files fits with a family’s whole document of them', async () => {
        const of = (length: number) => 'A'.repeat(length);
        const body = JSON.stringify({
            workspaceId: ID,
            linkId: ID,
            linkIdSeed: of(64),
            token: of(43),
            salt: of(22),
            box: of(2272),
            title: of(590),
            makerRecord: of(267),
            passHash: of(43),
            hasPassword: true,
            spaceLimit: '9'.repeat(16),
            expiresAt: '2027-01-01T00:00:00.000Z',
            // As long as documentEnvelopeSchema lets one be.
            document: { over: 2_147_483_646, envelope: of(1_398_155), workspaceKeyVersion: 9999 },
            replaces: ID,
        });
        const path = `/api/drive/nodes/${ID}/add-links`;
        const answer = await boundBody(send('POST', path, body), signedIn);
        expect(answer).toBeInstanceOf(Request);
        expect(await (answer as Request).text()).toBe(body);
        await refused(await boundBody(send('POST', path, body), signedOut), 401);
        await refused(await boundBody(send('POST', path, of(1.6 * 1024 * 1024)), signedIn), 413);
    });

    test.each(['begin', 'attach', 'complete'])(
        'the largest %s batch of a phone’s backup fits',
        async (kind) => {
            // As drive.server.ts bounds them: every id, seed and envelope at its longest.
            const of = (length: number) => 'A'.repeat(length);
            const name = {
                metadataVersion: 2_147_483_646,
                keyEpoch: 2_147_483_646,
                metadataEnvelope: of(5515),
                metadataSignature: of(86),
            };
            const keys = {
                ...name,
                parentKeyEpoch: 2_147_483_646,
                keyEnvelope: of(96),
                id: ID,
                idSeed: of(64),
                parentId: ID,
            };
            const version = { contentKeyEnvelope: of(112), versionSignature: of(86) };
            const file = {
                begin: {
                    ...version,
                    node: { existing: false, ...keys },
                    versionId: ID,
                    versionIdSeed: of(64),
                    objectId: ID,
                    objectIdSeed: of(64),
                    contentNonce: of(22),
                    contentSuite: 3,
                    chunkCount: 10_000,
                    ciphertextSize: '9'.repeat(16),
                },
                attach: {
                    id: ID,
                    audience: of(43),
                    attach: { ...version, mode: 'sibling', node: keys },
                },
                complete: {
                    id: ID,
                    audience: of(43),
                    name: { ...name, changeSeq: Number.MAX_SAFE_INTEGER },
                    parts: Array.from({ length: MAX_BATCH_PARTS / MAX_UPLOAD_BATCH }, () => ({
                        partNumber: 10_000,
                        etag: `"${of(32)}"`,
                    })),
                },
            }[kind];
            const body = JSON.stringify({
                workspaceId: ID,
                parentId: ID,
                audience: of(43),
                files: Array.from({ length: MAX_UPLOAD_BATCH }, () => file),
            });
            const path = `/api/drive/uploads/${kind}-batch`;
            expect(await boundBody(send('POST', path, body), signedIn)).toBeInstanceOf(Request);
            // Not read at all for a stranger.
            await refused(await boundBody(send('POST', path, body), signedOut), 401);
        },
    );

    test('a restore of versions of as many files as it takes fits', async () => {
        const of = (length: number) => 'A'.repeat(length);
        const file = {
            nodeId: ID,
            keyEnvelope: of(96),
            fromVersionId: ID,
            expectedVersionId: ID,
            versionId: ID,
            versionIdSeed: of(64),
            contentKeyEnvelope: of(112),
            keyId: of(22),
            versionSignature: of(86),
        };
        const body = JSON.stringify({ files: Array.from({ length: 200 }, () => file) });
        expect(body.length).toBeGreaterThan(DEFAULT_BODY_BYTES);
        const path = `/api/drive/workspaces/${ID}/versions/restore`;
        expect(await boundBody(send('POST', path, body), signedIn)).toBeInstanceOf(Request);
        await refused(await boundBody(send('POST', path, body), signedOut), 401);
        // On a server that doesn't restore this way yet, no more than for a route it doesn't have.
        const off = bodyCaps({ addLinks: true, editLinks: true, pastKeys: false });
        for (const session of [signedIn, signedOut])
            await refused(await boundBody(send('POST', path, body), session, off), 413);
    });

    test('a read goes on untouched', async () => {
        const request = new Request(`${ORIGIN}/api/drive/workspace`);
        expect(await boundBody(request, signedOut)).toBe(request);
    });
});

describe('a cap past the default', () => {
    const path = `/api/drive/nodes/${ID}/rotation/nodes`;

    test('is read only once signed in: the body is never read for a stranger', async () => {
        let pulled = 0;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                pulled += 1;
                controller.enqueue(new Uint8Array(1024));
            },
        });
        const request = new Request(`${ORIGIN}${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
            // @ts-expect-error Node and Bun need this for a streamed request body.
            duplex: 'half',
        });
        await refused(await boundBody(request, signedOut), 401);
        expect(pulled).toBeLessThan(4);
        // The same for every larger cap but a report's, which a link holder files with no session.
        for (const [method, route] of [
            ['POST', '/api/drive/folders'],
            ['POST', `/api/drive/uploads/${ID}/complete`],
            ['PUT', `/api/drive/workspaces/${ID}/documents/tags`],
            ['POST', `/api/admin/reports/${ID}/keys`],
        ])
            await refused(await boundBody(send(method!, route!, '{}'), signedOut), 401);
        expect(await boundBody(send('POST', '/api/drive/reports', '{}'), signedOut)).toBeInstanceOf(
            Request,
        );
    });

    test('a rotation takes megabytes when signed in, and a declared body past its cap is refused', async () => {
        const big = 'x'.repeat(8 * 1024 * 1024);
        expect(await boundBody(send('POST', path, big), signedIn)).toBeInstanceOf(Request);
        const declared = new Request(`${ORIGIN}${path}`, {
            method: 'POST',
            headers: { 'content-length': String(ROTATION_BODY_BYTES + 1) },
            body: '{}',
        });
        await refused(await boundBody(declared, signedIn), 413);
    });
});
