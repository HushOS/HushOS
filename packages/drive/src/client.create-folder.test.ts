import { describe, expect, test } from 'vitest';
import type { DriveApi, NodeView } from './api';
import { createDriveClient, type DriveClientOptions, type Rpc } from './client';

/*
 * Making a folder in this account's own drive takes one round trip: its key epochs need no
 * request, and the people this person trusts load beside the create, not after it. In this account's own drive
 * (a personal drive) the server hands out 1 to n to anyone and takes any epoch to its cap, so
 * nothing is asked; anywhere else (a family folder, a share, which may be in one) the create
 * still asks for its epochs, just before it, as it always did.
 */

const OWN = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

function node(id: string, parentId: string | null, workspaceId = OWN): NodeView {
    return {
        id,
        workspaceId,
        parentId,
        kind: 'folder',
        keyEpoch: 2,
        parentKeyEpoch: 1,
        keyEnvelope: 'ke',
        prevKeyEnvelope: null,
        prevKeyEpoch: null,
        prevParentKeyEpoch: null,
        metadataVersion: 1,
        metadataEnvelope: `me-${id}`,
        currentVersion: null,
        trashedAt: null,
        changeSeq: 1,
        createdAt: '2026-12-16T00:00:00.000Z',
        updatedAt: '2026-12-16T00:00:00.000Z',
        envelopeSuite: 1,
        metadataSigner: null,
        metadataSignature: null,
    };
}

function harness(options: DriveClientOptions = {}) {
    const calls: string[] = [];
    /* Each createFolders request's epochs, in order. */
    const sent: number[][] = [];
    let counter = 40;
    let answer: (() => void) | undefined;
    let hold = false;
    const api = {
        workspace: async () => ({
            workspaceId: OWN,
            grant: { workspaceKeyVersion: 1 },
            root: node('root', null),
            changeSeq: 0,
        }),
        children: async (ws: string, folderId: string) => ({
            folder: node(folderId, folderId === 'root' ? null : 'root', ws),
            ancestors: folderId === 'root' ? [] : [node('root', null, ws)],
            children: [],
            nextCursor: null,
        }),
        allocateEpochs: async (_ws: string, count: number) => {
            calls.push(`epochs ${count}`);
            const from = counter + 1;
            counter += count;
            return { from, to: counter };
        },
        createFolders: async (
            ws: string,
            specs: { id: string; parentId: string; keyEpoch: number }[],
        ) => {
            calls.push('create');
            sent.push(specs.map((spec) => spec.keyEpoch));
            if (hold) await new Promise<void>((resolve) => (answer = resolve));
            return { nodes: specs.map((spec) => node(spec.id, spec.parentId, ws)) };
        },
    } as unknown as DriveApi;
    const rpc = (async (operation: string, input: Record<string, unknown>) => {
        switch (operation) {
            case 'driveOpenWorkspace':
                return { workspaceId: OWN, workspaceKeyVersion: 1 };
            case 'driveOpenNodes':
                return {
                    nodes: (input.nodes as { id: string }[]).map((n) => ({
                        id: n.id,
                        metadata: { name: n.id, mime: null, size: null, modified: null },
                    })),
                };
            case 'driveVerify':
                calls.push('verify');
                return {
                    nodes: (input.nodes as { id: string }[]).map((n) => ({
                        id: n.id,
                        metadata: 'verified',
                        versions: [],
                    })),
                };
            case 'driveCreateNodes':
                return {
                    nodes: (input.nodes as unknown[]).map(() => ({
                        keyEnvelope: 'k',
                        metadataEnvelope: 'm',
                        metadataSignature: 's',
                    })),
                };
            default:
                throw new Error(`unexpected ${operation}`);
        }
    }) as unknown as Rpc;
    const client = createDriveClient(rpc, api, {
        signers: async () => {
            calls.push('signers');
            return {};
        },
        ...options,
    });
    return {
        client,
        calls,
        sent,
        holdAnswers: () => (hold = true),
        answer: () => answer?.(),
    };
}

async function opened(options: DriveClientOptions = {}) {
    const h = harness(options);
    await h.client.open('owner');
    const top = await h.client.listFolder('root');
    h.calls.length = 0;
    return { ...h, top: top.folder };
}

describe('making folders in one round trip', () => {
    test('in this account’s own drive, asks for no epochs and makes a chain at 1 to n', async () => {
        const { client, calls, sent, top } = await opened({ lowEpochs: true });
        const made = await client.createFolderPath(top, ['Reports', '2026', 'Q3']);
        expect(made.map((folder) => folder.keyEpoch)).toEqual([1, 2, 3]);
        expect(calls.filter((call) => call.startsWith('epochs'))).toEqual([]);
        expect(sent).toEqual([[1, 2, 3]]);
    });

    test('in a share (another workspace), draws its epochs from the server even with low epochs on', async () => {
        const { client, calls, sent, top } = await opened({ lowEpochs: true });
        const shared = { ...top, id: 'shared', workspaceId: OTHER };
        await client.createFolderPath(shared, ['In theirs']);
        expect(calls.filter((call) => call !== 'signers')).toEqual([
            'epochs 1',
            'create',
            'verify',
        ]);
        expect(sent).toEqual([[41]]);
    });

    /*
     * Not drawn ahead: an epoch drawn before a key change another device has since started could
     * leave the new folder under an older key. Each create asks for its own, just before it, and
     * the dialog's opening asks for none.
     */
    test('in a family folder, each create draws its own epochs just before it, none ahead', async () => {
        const { client, calls, sent, top } = await opened();
        client.prepareFolders();
        expect(calls.filter((call) => call.startsWith('epochs'))).toEqual([]);
        await client.createFolderPath(top, ['One']);
        await client.createFolderPath(top, ['Two', 'Three']);
        expect(calls.filter((call) => call !== 'signers')).toEqual([
            'epochs 1',
            'create',
            'verify',
            'epochs 2',
            'create',
            'verify',
        ]);
        expect(sent).toEqual([[41], [42, 43]]);
    });

    test('loads the people this person trusts while the request is out, then checks the folder', async () => {
        const { client, calls, top, holdAnswers, answer } = await opened({ lowEpochs: true });
        holdAnswers();
        const making = client.createFolderPath(top, ['Reports']);
        await expect.poll(() => calls).toContain('create');
        // The answer hasn't come, and the trust set is already on its way.
        expect(calls).toContain('signers');
        answer();
        const [made] = await making;
        expect(made!.integrity).toMatchObject({ metadata: 'verified' });
        expect(calls.indexOf('verify')).toBeGreaterThan(calls.indexOf('create'));
    });

    test('the dialog’s opening loads the people this person trusts', async () => {
        const { client, calls } = await opened({ lowEpochs: true });
        client.prepareFolders();
        expect(calls).toEqual(['signers']);
    });
});
