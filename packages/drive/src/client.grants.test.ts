import { describe, expect, test, vi } from 'vitest';
import { DriveApiError, type DriveApi } from './api';
import {
    createDriveClient,
    GrantUnrecordedError,
    grantRefused,
    type DriveClientOptions,
    type DriveNode,
    type Rpc,
} from './client';

/*
 * A share or link of a photo without its location and camera details (docs/editing-design.md, "As
 * built: cleaned share copies") is held to the cleaned version on a route of its own, which a
 * server from before doesn't have: it answers 404 and grants nothing, and the client must never
 * fall back to the plain route, which that server would serve with whatever version is current.
 * A stop asked before the request is sent grants nothing; one asked after can't take it back, so
 * the client resolves with what the server did. And a grant the server made counts as made even
 * when noting it in the owner's ledger fails after: the caller is told, with what was made.
 * Once the request is out only its answer says whether anything was granted, and a copy that wasn't
 * shared goes only while it is as its maker left it.
 */

const WS = 'ws';
const photo = {
    id: 'photo',
    workspaceId: WS,
    parentId: 'root',
    kind: 'file',
    name: 'Beach.jpg',
    keyEpoch: 4,
    changeSeq: 11,
    currentVersion: { id: 'v-1' },
} as unknown as DriveNode;
const sam = { userId: 'sam', keyVersion: 1, encryptionPublicKey: 'x', kemPublicKey: 'k' };
const SHARE = { id: 'share-1' };
const LINK = { id: 'link-1' };

const notFound = () => new DriveApiError('Not found.', 'not-found', 404);

function setup(ledgerFails = false, options: DriveClientOptions = {}) {
    const calls: string[] = [];
    const sealedTo: string[] = [];
    let sealing: (() => void) | null = null;
    let hold = false;
    /* The name an item listed again opens to. */
    const listed = { name: photo.name };
    const api = {
        share: vi.fn(async () => {
            calls.push('share');
            return { share: SHARE, changeSeq: 12 };
        }),
        shareVersion: vi.fn(async (_ws: string, _node: string, versionId: string) => {
            calls.push(`shareVersion:${versionId}`);
            return { share: SHARE, changeSeq: 12 };
        }),
        createLink: vi.fn(async () => {
            calls.push('createLink');
            return { link: LINK, changeSeq: 12 };
        }),
        createVersionLink: vi.fn(async (_ws: string, _node: string, versionId: string) => {
            calls.push(`createVersionLink:${versionId}`);
            return { link: LINK, changeSeq: 12 };
        }),
        removeUnsharedCopy: vi.fn(
            async (_ws: string, _node: string, versionId: string, _created: unknown) => {
                calls.push(`removeUnsharedCopy:${versionId}`);
                return { removed: 'deleted' as const };
            },
        ),
        trash: vi.fn(),
        purge: vi.fn(),
        // The drive opens as the server serves it: every grant waits for that (DriveClient.ready).
        workspace: async () => ({
            workspaceId: 'ws',
            changeSeq: 0,
            grant: { workspaceKeyVersion: 1 },
            root: { id: 'root', workspaceId: 'ws', parentId: null },
            rotation: null,
        }),
    };
    const rpc = (async (operation: string, input: { nodes?: unknown[] }) => {
        if (operation === 'driveOpenWorkspace') return {};
        if (operation === 'driveOpenNodes')
            return {
                nodes: input.nodes!.map(() => ({
                    metadata: { ...listed, mime: null, size: null, modified: null },
                })),
            };
        // Sealing takes a while; a test can hold it to stop the act meanwhile.
        if (operation === 'driveSealShare' || operation === 'driveSealLink')
            await new Promise<void>((resolve) => {
                sealing = resolve;
                if (!hold) resolve();
            });
        if (operation === 'driveSealShare') {
            const to = input as { granteeKemPublicKey: string; granteeKeyVersion: number };
            sealedTo.push(`${to.granteeKemPublicKey}@${to.granteeKeyVersion}`);
            return { shareEnvelope: 'env' };
        }
        if (operation === 'driveSealLink')
            return {
                token: 'tok',
                linkEnvelope: 'le',
                salt: 'salt',
                secretEnvelope: 'se',
                secret: 'sec',
            };
        throw new Error(`unexpected ${operation}`);
    }) as unknown as Rpc;
    const ledger = {
        read: async () => ({ shares: {}, links: {} }),
        addShare: vi.fn(async () => {
            if (ledgerFails) throw new Error('Settings are locked.');
        }),
        removeShare: async () => {},
        addLink: vi.fn(async () => {
            if (ledgerFails) throw new Error('Settings are locked.');
        }),
        removeLink: async () => {},
    };
    const client = createDriveClient(rpc, api as unknown as DriveApi, { ledger, ...options });
    client.open('owner').catch(() => {});
    return {
        client,
        api,
        ledger,
        calls,
        sealedTo,
        listed,
        holdSealing: () => {
            hold = true;
        },
        sealed: async () => {
            await vi.waitFor(() => expect(sealing).not.toBeNull());
            sealing!();
        },
    };
}

/* The item listed again, as it is `now`. */
const relist = (h: ReturnType<typeof setup>, now: Partial<DriveNode>) => {
    h.listed.name = now.name ?? photo.name;
    Object.assign(h.api, {
        children: async () => ({
            folder: { id: 'root', workspaceId: WS, parentId: null, kind: 'folder' },
            ancestors: [],
            children: [{ ...photo, ...now }],
            nextCursor: null,
        }),
    });
};

describe('a grant for one version', () => {
    test('goes to the version’s own route, never the plain one', async () => {
        const h = setup();
        await h.client.share(photo, sam, 'viewer', { versionId: 'v-clean' });
        await h.client.createLink(
            photo,
            { password: null, expiresAt: null },
            { versionId: 'v-clean' },
        );
        expect(h.calls).toEqual(['shareVersion:v-clean', 'createVersionLink:v-clean']);
    });

    test('a server from before answers 404: nothing is granted and nothing is tried on the plain route', async () => {
        const h = setup();
        h.api.shareVersion.mockRejectedValueOnce(notFound());
        h.api.createVersionLink.mockRejectedValueOnce(notFound());
        await expect(
            h.client.share(photo, sam, 'viewer', { versionId: 'v-clean' }),
        ).rejects.toBeInstanceOf(DriveApiError);
        await expect(
            h.client.createLink(
                photo,
                { password: null, expiresAt: null },
                { versionId: 'v-clean' },
            ),
        ).rejects.toBeInstanceOf(DriveApiError);
        expect(h.api.share).not.toHaveBeenCalled();
        expect(h.api.createLink).not.toHaveBeenCalled();
        expect(h.ledger.addShare).not.toHaveBeenCalled();
        expect(h.ledger.addLink).not.toHaveBeenCalled();
    });

    test('a share without a version still takes the plain route', async () => {
        const h = setup();
        await h.client.share(photo, sam, 'viewer');
        expect(h.calls).toEqual(['share']);
    });
});

/*
 * The server says `stale` for an item that moved and for keys that did. Where the item didn't, the
 * person's keys are read once more, and the share goes again only if theirs are others by now.
 */
describe('someone whose keys moved while the sheet was open', () => {
    const stale = () => new DriveApiError('This item changed.', 'stale', 409);
    const asShown = (...how: Parameters<typeof setup>) => {
        const h = setup(...how);
        relist(h, {});
        return h;
    };
    const later = { ...sam, keyVersion: 2, kemPublicKey: 'larger' };

    test('gets the share sealed to their keys of now', async () => {
        const h = asShown();
        h.api.share.mockRejectedValueOnce(stale());
        await h.client.share(photo, sam, 'viewer', { keysAgain: async () => later });
        expect(h.sealedTo).toEqual(['k@1', 'larger@2']);
        expect(h.calls).toEqual(['share']);
    });

    test('is refused with the same keys again, or with others again: never tried a third time', async () => {
        const h = asShown();
        const keysAgain = vi.fn(async () => sam);
        h.api.share.mockRejectedValueOnce(stale());
        await expect(h.client.share(photo, sam, 'viewer', { keysAgain })).rejects.toThrow(
            'This item changed.',
        );
        expect(h.sealedTo).toEqual(['k@1']);
        h.api.share.mockRejectedValueOnce(stale()).mockRejectedValueOnce(stale());
        keysAgain.mockResolvedValue(later);
        await expect(h.client.share(photo, sam, 'viewer', { keysAgain })).rejects.toThrow(
            'This item changed.',
        );
        expect(h.sealedTo).toEqual(['k@1', 'k@1', 'larger@2']);
        expect(keysAgain).toHaveBeenCalledTimes(2);
        expect(h.ledger.addShare).not.toHaveBeenCalled();
    });

    test('and this account’s own too, moved on another device: both asked for before it goes again', async () => {
        const moved = vi.fn(async () => true);
        const h = asShown(false, { renewIdentity: moved });
        const keysAgain = vi.fn(async () => sam);
        h.api.share.mockRejectedValueOnce(stale());
        await h.client.share(photo, sam, 'viewer', { keysAgain });
        expect(h.sealedTo).toEqual(['k@1', 'k@1']);
        // Theirs replaced as well: the server would take one sealed to the keys they gave up.
        keysAgain.mockResolvedValue(later);
        h.api.share.mockRejectedValueOnce(stale());
        await h.client.share(photo, sam, 'viewer', { keysAgain });
        expect(h.sealedTo).toEqual(['k@1', 'k@1', 'k@1', 'larger@2']);
        expect(moved).toHaveBeenCalledTimes(2);
        expect(h.calls).toEqual(['share', 'share']);
    });

    /* Fails if it goes again to keys nobody asked about: the server would take it, sealed to ones they gave up. */
    test('and with no way to ask for theirs, this account’s own moving sends nothing again', async () => {
        const h = asShown(false, { renewIdentity: async () => true });
        const refused = stale();
        h.api.share.mockRejectedValueOnce(refused);
        await expect(h.client.share(photo, sam, 'viewer')).rejects.toBe(refused);
        expect(h.sealedTo).toEqual(['k@1']);
    });

    test('goes again where something else here opened this account’s newer keys meanwhile', async () => {
        let inUse = 'first';
        const h = asShown(false, {
            renewIdentity: async () => false,
            identityInUse: () => inUse,
        });
        h.api.share.mockImplementationOnce(async () => {
            inUse = 'second';
            throw stale();
        });
        await h.client.share(photo, sam, 'viewer', { keysAgain: async () => sam });
        expect(h.sealedTo).toEqual(['k@1', 'k@1']);
    });

    /* Fails if a lookup without an answer hides that nothing was shared: a cleaned copy would be left behind. */
    test('stays refused where the look for newer keys has no answer', async () => {
        const offline = new TypeError('Failed to fetch');
        const refused = stale();
        const own = asShown(false, { renewIdentity: () => Promise.reject(offline) });
        own.api.share.mockRejectedValueOnce(refused);
        const keysAgain = async () => later;
        await expect(own.client.share(photo, sam, 'viewer', { keysAgain })).rejects.toBe(refused);
        const theirs = asShown();
        theirs.api.share.mockRejectedValueOnce(refused);
        const failed = await theirs.client
            .share(photo, sam, 'viewer', { keysAgain: () => Promise.reject(offline) })
            .catch((cause: unknown) => cause);
        expect(failed).toBe(offline);
        expect(grantRefused(failed)).toBe(true);
        expect([...own.sealedTo, ...theirs.sealedTo]).toEqual(['k@1', 'k@1']);
    });

    test('is asked about for no other refusal', async () => {
        const h = asShown();
        const keysAgain = vi.fn(async () => later);
        h.api.share.mockRejectedValueOnce(notFound());
        await expect(h.client.share(photo, sam, 'viewer', { keysAgain })).rejects.toBeInstanceOf(
            DriveApiError,
        );
        expect(keysAgain).not.toHaveBeenCalled();
    });
});

describe('a stop', () => {
    test('asked while the share is sealed sends nothing', async () => {
        const h = setup();
        h.holdSealing();
        const stop = new AbortController();
        const sharing = h.client.share(photo, sam, 'viewer', {
            versionId: 'v-clean',
            signal: stop.signal,
        });
        const reason = new Error('Closed.');
        stop.abort(reason);
        await h.sealed();
        await expect(sharing).rejects.toBe(reason);
        expect(h.calls).toEqual([]);
    });

    test('asked while the link is sealed sends nothing', async () => {
        const h = setup();
        h.holdSealing();
        const stop = new AbortController();
        const linking = h.client.createLink(
            photo,
            { password: null, expiresAt: null },
            { versionId: 'v-clean', signal: stop.signal },
        );
        stop.abort(new Error('Closed.'));
        await h.sealed();
        await expect(linking).rejects.toThrow('Closed.');
        expect(h.calls).toEqual([]);
    });

    test('asked once the request is sent resolves with what the server made', async () => {
        const h = setup();
        const stop = new AbortController();
        let answer!: () => void;
        h.api.shareVersion.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    answer = () => resolve({ share: SHARE, changeSeq: 12 });
                }),
        );
        const sharing = h.client.share(photo, sam, 'viewer', {
            versionId: 'v-clean',
            signal: stop.signal,
        });
        await vi.waitFor(() => expect(h.api.shareVersion).toHaveBeenCalled());
        stop.abort(new Error('Closed.'));
        answer();
        await expect(sharing).resolves.toEqual({ share: SHARE, listed: true });
        expect(h.ledger.addShare).toHaveBeenCalledWith('photo', 'sam');
    });
});

describe('a grant the ledger couldn’t note', () => {
    test('is said as made, with the share', async () => {
        const h = setup(true);
        const failed = await h.client
            .share(photo, sam, 'viewer', { versionId: 'v-clean' })
            .catch((cause: unknown) => cause);
        expect(failed).toBeInstanceOf(GrantUnrecordedError);
        expect((failed as GrantUnrecordedError).granted).toEqual({ share: SHARE, listed: true });
    });

    test('is said as made, with the link and what opens it', async () => {
        const h = setup(true);
        const failed = await h.client
            .createLink(photo, { password: null, expiresAt: null }, { versionId: 'v-clean' })
            .catch((cause: unknown) => cause);
        expect(failed).toBeInstanceOf(GrantUnrecordedError);
        expect((failed as GrantUnrecordedError).granted).toEqual({
            link: LINK,
            listed: true,
            token: 'tok',
            secret: 'sec',
        });
    });
});

describe('the moment a grant goes out', () => {
    test('is told before its answer, and not for one that was stopped first', async () => {
        const h = setup();
        const sent = vi.fn(() => void h.calls.push('sent'));
        await h.client.share(photo, sam, 'viewer', { versionId: 'v-clean', onSend: sent });
        await h.client.createLink(
            photo,
            { password: null, expiresAt: null },
            { versionId: 'v-clean', onSend: sent },
        );
        expect(h.calls).toEqual([
            'sent',
            'shareVersion:v-clean',
            'sent',
            'createVersionLink:v-clean',
        ]);
        sent.mockClear();
        const stopped = { versionId: 'v-clean', signal: AbortSignal.abort(), onSend: sent };
        await expect(h.client.share(photo, sam, 'viewer', stopped)).rejects.toThrow();
        await expect(
            h.client.createLink(photo, { password: null, expiresAt: null }, stopped),
        ).rejects.toThrow();
        expect(sent).not.toHaveBeenCalled();
    });

    test('only an answer that refuses it says it wasn’t made', () => {
        for (const status of [400, 403, 404, 409, 422, 429])
            expect(
                grantRefused(new DriveApiError('No.', 'unavailable', status)),
                String(status),
            ).toBe(true);
        // Made, or not: nobody knows, so a copy it may have shared is kept.
        for (const status of [0, 408, 500, 502, 503, 504])
            expect(
                grantRefused(new DriveApiError('No.', 'unavailable', status)),
                String(status),
            ).toBe(false);
        expect(grantRefused(new TypeError('Failed to fetch'))).toBe(false);
        expect(grantRefused(new DOMException('Closed.', 'AbortError'))).toBe(false);
    });
});

describe('a copy that wasn’t shared', () => {
    const copy = { id: 'copy', workspaceId: WS } as DriveNode;
    const fate = async (error?: unknown) => {
        const h = setup();
        if (error) h.api.removeUnsharedCopy.mockRejectedValueOnce(error);
        const result = await h.client.removeUnsharedCopy(copy, 'v-clean', 'folder');
        // Held to where and as it was made: a file just made is at metadata version 1.
        expect(h.api.removeUnsharedCopy).toHaveBeenCalledWith(WS, 'copy', 'v-clean', {
            parentId: 'folder',
            metadataVersion: 1,
        });
        // Whatever the answer, never the plain routes: they take what someone else saved on it too.
        expect(h.api.trash).not.toHaveBeenCalled();
        expect(h.api.purge).not.toHaveBeenCalled();
        return result;
    };

    test('goes, or is found gone', async () => {
        expect(await fate()).toBe('gone');
        expect(await fate(notFound())).toBe('gone');
    });

    test('stays when someone saved over it or shared it', async () => {
        expect(await fate(new DriveApiError('Changed.', 'stale', 409))).toBe('changed');
    });

    test('is said to be left when nothing says it went', async () => {
        // A server from before: no such route, answered by the router and not by Drive.
        expect(await fate(new DriveApiError('Please try again.', 'unavailable', 404))).toBe('left');
        expect(await fate(new DriveApiError('No.', 'unsupported', 501))).toBe('left');
        expect(await fate(new DriveApiError('Keys changed.', 'key-changed', 409))).toBe('left');
        expect(await fate(new TypeError('Failed to fetch'))).toBe('left');
    });
});

/*
 * A share or link names the change number of the item as it was shown, and the server refuses another
 * (packages/db createShare, createLink). Left out, what someone renamed or replaced meanwhile under
 * the same key would be shared as what the person saw.
 */
describe('a grant of the item as it was shown', () => {
    const stale = () => new DriveApiError('This item changed.', 'stale', 409);
    const ways = [
        ['a share', 'share', (h: ReturnType<typeof setup>) => h.client.share(photo, sam, 'viewer')],
        [
            'a link',
            'createLink',
            (h: ReturnType<typeof setup>) =>
                h.client.createLink(photo, { password: null, expiresAt: null }),
        ],
    ] as const;
    /* The item as its folder lists it once the request was refused. */
    const seqs = (sent: { mock: { calls: unknown[][] } }) =>
        sent.mock.calls.map((call) => (call.at(-1) as { changeSeq?: number }).changeSeq);

    test.each(ways)('%s names the item’s change number', async (_what, route, send) => {
        const h = setup();
        await send(h);
        expect(seqs(h.api[route])).toEqual([11]);
    });

    test.each(ways)(
        '%s refused over nothing the person saw is sent once more, naming the item as it is now',
        async (_what, route, send) => {
            const h = setup();
            h.api[route].mockRejectedValueOnce(stale());
            // Its own last share moved the number, and a key change its epoch: same name, same contents.
            relist(h, { changeSeq: 15, keyEpoch: 6 });
            await send(h);
            expect(seqs(h.api[route])).toEqual([11, 15]);
        },
    );

    /* The sheet keeps the row it was opened on. Fails if each grant after the first is refused once. */
    test('the next from the same sheet names the number the last one’s answer gave', async () => {
        const h = setup();
        h.api.share.mockResolvedValueOnce({ share: SHARE, changeSeq: 12 });
        h.api.createLink.mockResolvedValueOnce({ link: LINK, changeSeq: 14 });
        for (const [, , send] of [...ways, ways[0]]) await send(h);
        expect(seqs(h.api.share)).toEqual([11, 14]);
        expect(seqs(h.api.createLink)).toEqual([12]);
    });

    /* Two people sharing one item at once each move its number under the other. */
    test.each(ways)(
        '%s refused again and again by others’ grants goes by the fourth try, and no more are made',
        async (_what, route, send) => {
            for (const refusals of [3, 4]) {
                const h = setup();
                let seq = 11;
                for (let i = 0; i < refusals; i++)
                    h.api[route].mockImplementationOnce(async () => {
                        relist(h, { changeSeq: ++seq });
                        throw stale();
                    });
                const sending = send(h);
                if (refusals === 3) await sending;
                else await expect(sending).rejects.toMatchObject({ code: 'stale' });
                expect(seqs(h.api[route])).toEqual([11, 12, 13, 14]);
            }
        },
    );

    test.each(ways)(
        '%s refused though the item is as it was named is not sent again',
        async (_what, route, send) => {
            const h = setup();
            h.api[route].mockRejectedValue(stale());
            relist(h, {});
            await expect(send(h)).rejects.toMatchObject({ code: 'stale' });
            expect(seqs(h.api[route])).toEqual([11]);
        },
    );

    test.each([
        ...ways.map((way) => [way[0], 'another name', way, { name: 'Payroll.xlsx' }] as const),
        ...ways.map(
            (way) =>
                [
                    way[0],
                    'other contents',
                    way,
                    { currentVersion: { id: 'v-2' } as never },
                ] as const,
        ),
    ])('%s of an item with %s since is never sent again', async (_what, _since, way, now) => {
        const [, route, send] = way;
        const h = setup();
        h.api[route].mockRejectedValue(stale());
        relist(h, { changeSeq: 15, ...now });
        await expect(send(h)).rejects.toMatchObject({ code: 'stale' });
        expect(seqs(h.api[route])).toEqual([11]);
    });

    /* Fails if newer keys send again what is no longer the item that was shown. */
    test('a share of an item renamed since isn’t sent again for newer keys either', async () => {
        const h = setup(false, { renewIdentity: async () => true });
        h.api.share.mockRejectedValue(stale());
        relist(h, { changeSeq: 15, name: 'Payroll.xlsx' });
        const again = h.client.share(photo, sam, 'viewer', { keysAgain: async () => sam });
        await expect(again).rejects.toMatchObject({ code: 'stale' });
        expect(seqs(h.api.share)).toEqual([11]);
    });
});
