import { expect, test } from 'vitest';
import type { DriveApi, NodeView } from './api';
import { createDriveClient, type Rpc } from './client';

/*
 * A folder Maya shares, after she changed its key (she stopped sharing it with someone else). Its
 * top opens here only by the share's own envelope, sealed again to this account, since nothing above
 * it is this account's to open it with. The fake worker keeps keys as the real one does: what a
 * share opened, at its epoch, and what opens under a key it holds.
 */

const MINE = 'mine';
const MAYAS = 'mayas';

const node = (
    id: string,
    parentId: string | null,
    keyEpoch: number,
    parentKeyEpoch: number,
    workspaceId = MAYAS,
) =>
    ({
        id,
        workspaceId,
        parentId,
        kind: 'folder',
        keyEpoch,
        parentKeyEpoch,
        keyEnvelope: 'ke',
        prevKeyEnvelope: null,
        prevKeyEpoch: null,
        prevParentKeyEpoch: null,
        metadataVersion: 1,
        metadataEnvelope: 'me',
        currentVersion: null,
        trashedAt: null,
        changeSeq: null,
        createdAt: '',
        updatedAt: '',
        envelopeSuite: 1,
        metadataSigner: null,
        metadataSignature: null,
    }) as NodeView;

test('someone else’s folder opens again after its owner changed the key', async () => {
    let epoch = 1;
    const held = new Map<string, number>([[MINE, 1]]);
    let mounts = 0;
    const top = () => node('top', 'above', epoch, 1);
    const api = {
        workspace: async () => ({
            workspaceId: MINE,
            grant: { workspaceKeyVersion: 1 },
            root: node('root', null, 1, 1, MINE),
            changeSeq: 0,
        }),
        sharedWithMe: async () => {
            mounts++;
            return {
                shares: [
                    {
                        id: 'share',
                        workspaceId: MAYAS,
                        role: 'editor',
                        keyEpoch: epoch,
                        shareEnvelope: 'env',
                        prevShareEnvelope: null,
                        prevKeyEpoch: null,
                        createdAt: '',
                        cursor: '',
                        granter: { id: 'maya', name: 'Maya', email: 'maya@example.com' },
                        node: top(),
                        family: null,
                    },
                ],
            };
        },
        children: async () => ({
            folder: top(),
            ancestors: [],
            children: [node('inner', 'top', 1, epoch)],
            nextCursor: null,
        }),
    } as unknown as DriveApi;
    const rpc = (async (operation: string, input: Record<string, unknown>) => {
        switch (operation) {
            case 'driveOpenWorkspace':
                return {};
            case 'driveOpenShare':
                held.set(input.nodeId as string, input.keyEpoch as number);
                return { opened: true };
            case 'driveOpenNodes':
                return {
                    nodes: (input.nodes as ReturnType<typeof node>[]).map((each) => {
                        const open =
                            held.get(each.id) === each.keyEpoch ||
                            held.get(each.parentId!) === each.parentKeyEpoch;
                        if (!open)
                            return { id: each.id, error: 'Open the containing folder first.' };
                        held.set(each.id, each.keyEpoch);
                        return { id: each.id, metadata: { name: each.id } };
                    }),
                };
            case 'driveVerify':
                return { nodes: [] };
            default:
                throw new Error(`unexpected ${operation}`);
        }
    }) as unknown as Rpc;
    const client = createDriveClient(rpc, api, {
        trustGranters: async (asked) =>
            asked.map(() => ({ keys: { signingPublicKey: 'ed', mlDsaPublicKey: 'ml' } })),
        signers: async () => ({}),
    });
    await client.open('sam');
    await client.mountShares();
    const names = async () => {
        const { folder, children } = await client.listFolder('top');
        return [folder, ...children].map(({ name, openError }) => [name, openError]);
    };
    const opened = [
        ['top', null],
        ['inner', null],
    ];
    expect(await names()).toEqual(opened);
    // Listed again with nothing changed: the shares are not asked for each time.
    await names();
    expect(mounts).toBe(1);
    epoch = 2;
    expect(await names()).toEqual(opened);
});

/*
 * One listing with shares from several people. Judging who made them happens under a lock the whole
 * account waits for, so it is asked for everybody at once and over before any share is opened.
 */
test('the people of a listing are judged at once, before any share is opened, each on their own', async () => {
    const steps: string[] = [];
    const share = (id: string, granter: string, sharedBy: string | null) => ({
        id,
        workspaceId: MAYAS,
        role: 'viewer',
        keyEpoch: 1,
        shareEnvelope: 'env',
        prevShareEnvelope: null,
        prevKeyEpoch: null,
        createdAt: '',
        cursor: '',
        granter: { id: granter, name: granter, email: `${granter}@example.com` },
        node: node(id, 'above', 1, 1),
        family: sharedBy && {
            name: 'Home',
            record: {},
            sharedBy: { id: sharedBy, name: sharedBy },
        },
    });
    const api = {
        workspace: async () => ({
            workspaceId: MINE,
            grant: { workspaceKeyVersion: 1 },
            root: node('root', null, 1, 1, MINE),
            changeSeq: 0,
        }),
        sharedWithMe: async () => ({
            shares: [
                share('refused', 'changed', 'maker-of-refused'),
                share('plain', 'maya', null),
                share('family', 'jonas', 'maker'),
            ],
        }),
    } as unknown as DriveApi;
    const rpc = (async (operation: string, input: Record<string, unknown>) => {
        switch (operation) {
            case 'driveOpenShare':
                steps.push(
                    `open ${input.nodeId as string} under ${input.granterSigningPublicKey as string}`,
                );
                return { opened: true };
            case 'driveOpenNodes':
                return {
                    nodes: (input.nodes as { id: string }[]).map(({ id }) => ({
                        id,
                        metadata: { name: id },
                    })),
                };
            case 'familyShareRecordCheck':
                return { verified: true };
            case 'driveVerify':
                return { nodes: [] };
            default:
                return {};
        }
    }) as unknown as Rpc;
    const client = createDriveClient(rpc, api, {
        trustGranters: async (asked) => {
            const names = asked.map(({ granter }) => granter.id);
            steps.push(`judge ${names.join(', ')}`);
            await new Promise((resolve) => setTimeout(resolve));
            steps.push('judged');
            return names.map((name) =>
                name === 'changed'
                    ? { error: new Error('Their keys changed.') }
                    : { keys: { signingPublicKey: `${name}’s key`, mlDsaPublicKey: 'ml' } },
            );
        },
        signers: async () => ({}),
    });
    await client.open('sam');
    const mounts = await client.mountShares();
    expect(mounts.map(({ id, error }) => [id, error])).toEqual([
        ['refused', 'Their keys changed.'],
        ['plain', null],
        ['family', null],
    ]);
    expect(mounts.map(({ fromFamily }) => fromFamily?.verified ?? null)).toEqual([
        false,
        null,
        true,
    ]);
    // Looking at who made a family's share may add them: never for one that did not open.
    expect(steps).toEqual([
        'judge changed, maya, jonas',
        'judged',
        'open plain under maya’s key',
        'open family under jonas’s key',
        'judge maker',
        'judged',
    ]);
});
