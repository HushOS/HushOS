import { expect, test } from 'vitest';
import type { DriveApi, NodeView } from './api';
import { DriveApiError } from './api';
import { createDriveClient, type Rpc } from './client';
import { audienceSaid } from './openers';

/*
 * Who can open a folder of Maya's: Trips, in her drive, with Summer in it. Whoever is missing here gets
 * her photos without her being told, so a server that leaves somebody, or a folder, out must not get by.
 */

const [WS, ROOT, TRIPS, SUMMER] = ['ws', 'root', 'trips', 'summer'];
const [SAM, ERIK, LINK] = ['sam', 'erik', 'link-1'];
const node = (id: string, parentId: string | null) =>
    ({
        id,
        workspaceId: WS,
        parentId,
        kind: 'folder',
        keyEpoch: 1,
        parentKeyEpoch: 1,
        keyEnvelope: 'ke',
        metadataVersion: 1,
        metadataEnvelope: 'me',
        currentVersion: null,
        trashedAt: null,
        changeSeq: null,
        createdAt: '',
        updatedAt: '',
        envelopeSuite: 1,
    }) as unknown as NodeView;

async function drive() {
    const server = {
        chain: [node(ROOT, null), node(TRIPS, ROOT)],
        shares: {} as Record<string, unknown[]>,
        links: {} as Record<string, unknown[]>,
        fails: null as DriveApiError | null,
        unread: '',
        folder: node(SUMMER, TRIPS),
    };
    const ledger = {
        shares: {} as Record<string, string[]>,
        links: {} as Record<string, string>,
        locked: false,
    };
    const served = (of: 'shares' | 'links') => async (_ws: string, id: string) => {
        if (server.fails) throw server.fails;
        return { [of]: server[of][id] ?? [] };
    };
    const client = createDriveClient(
        (async (operation: string, input: { nodes?: { id: string }[] }) => {
            if (operation === 'driveOpenNodes')
                return {
                    nodes: input.nodes!.map(({ id }) =>
                        id === server.unread
                            ? { id, error: 'Not opened.' }
                            : { id, metadata: { name: id } },
                    ),
                };
            return { nodes: [] };
        }) as unknown as Rpc,
        {
            workspace: async () => ({
                workspaceId: WS,
                grant: { workspaceKeyVersion: 1 },
                root: node(ROOT, null),
                changeSeq: 0,
            }),
            children: async () => ({
                folder: server.folder,
                ancestors: server.chain,
                children: [],
                nextCursor: null,
            }),
            nodeShares: served('shares'),
            nodeLinks: served('links'),
        } as unknown as DriveApi,
        {
            ledger: {
                read: async () => {
                    if (ledger.locked) throw new Error('Settings are locked.');
                    return ledger;
                },
            } as never,
        },
    );
    await client.open('maya');
    return {
        server,
        ledger,
        ask: () => client.whoCanOpen({ id: SUMMER, workspaceId: WS }),
    };
}
const share = (id: string, who: string) => ({
    id,
    grantee: { id: who, name: `Not ${who}`, email: `${who.toLowerCase()}@example.com` },
});

test('the people and links of the folder and of all above it, each person once with every share', async () => {
    const { server, ask } = await drive();
    server.shares = {
        [SUMMER]: [share('s1', SAM)],
        [TRIPS]: [share('s2', SAM.toUpperCase())],
        [ROOT]: [share('s3', ERIK)],
        elsewhere: [share('s4', 'nora')],
    };
    // One past its end opens nothing: counted, whatever is said of who can open it is never the server's.
    server.links = { [TRIPS]: [{ id: LINK }, { id: 'link-past', ended: true }] };
    const found = await ask();
    expect(found).toHaveLength(3);
    expect(found).toContainEqual({
        kind: 'person',
        id: SAM,
        email: 'sam@example.com',
        shares: ['s1', 's2'],
        served: true,
        noted: false,
    });
    expect(found).toContainEqual({
        kind: 'person',
        id: ERIK,
        email: 'erik@example.com',
        shares: ['s3'],
        served: true,
        noted: false,
    });
    expect(found).toContainEqual({
        kind: 'link',
        id: LINK,
        email: null,
        shares: [],
        served: true,
        noted: false,
    });
});

test('somebody the server leaves out is there by the device’s own list, with no share to agree to', async () => {
    const { ledger, ask } = await drive();
    ledger.shares = { [TRIPS]: [SAM], elsewhere: [ERIK] };
    ledger.links = { [LINK]: ROOT, 'link-2': 'elsewhere' };
    expect(await ask()).toEqual([
        { kind: 'person', id: SAM, email: null, shares: [], served: false, noted: true },
        { kind: 'link', id: LINK, email: null, shares: [], served: false, noted: true },
    ]);
});

test('a folder above it that the server leaves out, or that doesn’t open, is no answer at all', async () => {
    const { server, ask } = await drive();
    const whole = server.chain;
    server.chain = [node(ROOT, null)];
    await expect(ask()).rejects.toThrow('can’t be told');
    server.chain = [node(TRIPS, ROOT)];
    await expect(ask()).rejects.toThrow('can’t be told');
    server.chain = whole;
    // Another folder's listing, whole in itself: whoever Summer is shared with isn't in it.
    server.folder = node('scans', TRIPS);
    await expect(ask()).rejects.toThrow('can’t be told');
    server.folder = node(SUMMER, TRIPS);
    server.unread = TRIPS;
    await expect(ask()).rejects.toThrow('can’t be told');
});

test('no answer from the server, or a device’s list that can’t be read, is no short list', async () => {
    const { server, ledger, ask } = await drive();
    server.fails = new DriveApiError('No.', 'forbidden', 403);
    await expect(ask()).rejects.toThrow('No.');
    server.fails = null;
    ledger.locked = true;
    await expect(ask()).rejects.toThrow('locked');
});

/*
 * What a request says is held against the server's own list: somebody only the device knows of, whose
 * share ended elsewhere, must not have it refused for good, nor may somebody only the server knows of
 * be left unasked about.
 */
test('a request says whom the server names, and which of them the device didn’t know is told', async () => {
    const { server, ledger, ask } = await drive();
    server.shares = {
        [TRIPS]: [{ id: 's1', grantee: { id: ERIK, email: 'erik@example.com' } }],
    };
    server.links = { [ROOT]: [{ id: LINK }] };
    ledger.shares = { [TRIPS]: [SAM] };
    ledger.links = { [LINK]: ROOT };
    const openers = await ask();
    expect(audienceSaid(openers, null).sort()).toEqual([`link:${LINK}`, `person:${ERIK}`]);
    expect(audienceSaid(openers, 'fam')).toContain('family:fam');
    expect(openers.filter(({ served, noted }) => served && !noted).map(({ id }) => id)).toEqual([
        ERIK,
    ]);
});
