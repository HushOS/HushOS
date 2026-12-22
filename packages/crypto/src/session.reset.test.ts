import { describe, expect, test } from 'vitest';
import { createDeviceKey, rememberAccountKey } from './account/device';
import { createIdentity } from './account/identity';
import { CONTENT_SUITE } from './drive/drive';
import { createWorkspaceGrant } from './drive/workspace';
import { createCryptoSession } from './session';

/*
 * A failed account operation starts the session over (auth/worker.ts) at whatever moment it fails,
 * and the operation after it may already be under way: it has read its keys and waits for the
 * library. What it stores once it goes on must not outlive the session it was asked in.
 */

const USER = '11111111-1111-4111-8111-111111111111';
const WS = '22222222-2222-4222-8222-222222222222';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [FOLDER, FILE, VERSION, OBJECT] = [uuid(1), uuid(2), uuid(3), uuid(4)];

async function opened() {
    const root = crypto.getRandomValues(new Uint8Array(32));
    const deviceKey = await createDeviceKey();
    const bundle = await rememberAccountKey(root, deviceKey, {
        userId: USER,
        keyVersion: 1,
        credentialVersion: 1,
        deviceKeyId: 'device',
    });
    const grant = await createWorkspaceGrant(root, USER, WS, 1);
    const session = createCryptoSession();
    let id = 0;
    const call = <K extends Parameters<typeof session.handle>[0]['operation']>(
        operation: K,
        input: Extract<Parameters<typeof session.handle>[0], { operation: K }>['input'],
    ) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0]) as Promise<Extract<Awaited<ReturnType<typeof session.handle>>, object>>;
    await call('restore', { deviceKey, bundle });
    await call('identityOpen', { userId: USER, identity: await createIdentity(root, USER) });
    await call('driveOpenWorkspace', { userId: USER, workspaceId: WS, grant });
    const meta = (name: string) => ({ name, mime: null, size: null, modified: null });
    const parent = { parentKeyEpoch: 1, keyEpoch: 1 };
    const { nodes } = (await call('driveCreateNodes', {
        workspaceId: WS,
        nodes: [
            { id: FOLDER, kind: 'folder', parentId: WS, ...parent, metadata: meta('Drive') },
            { id: FILE, kind: 'file', parentId: FOLDER, ...parent, metadata: meta('a.txt') },
        ],
    })) as { nodes: { keyEnvelope: string; metadataEnvelope: string }[] };
    const prepareUpload = () =>
        call('driveUploadPrepare', {
            workspaceId: WS,
            nodeId: FILE,
            keyEpoch: 1,
            versionId: VERSION,
            objectId: OBJECT,
            plaintextSize: 5,
            thumbnail: null,
        });
    const { contentKeyEnvelope, contentNonce } = (await prepareUpload()) as {
        contentKeyEnvelope: string;
        contentNonce: string;
    };
    await call('driveUploadForget', { objectId: OBJECT });
    const openFile = () =>
        call('driveDownloadOpen', {
            reader: 'viewer',
            workspaceId: WS,
            nodeId: FILE,
            version: {
                id: VERSION,
                objectId: OBJECT,
                contentKeyEnvelope,
                contentSuite: CONTENT_SUITE,
                plaintextSize: null,
            },
            contentNonce,
        });
    const openFolder = () =>
        call('driveOpenNodes', {
            workspaceId: WS,
            nodes: [FOLDER, FILE].map((node, at) => ({
                id: node,
                parentId: at === 0 ? WS : FOLDER,
                ...parent,
                keyEnvelope: nodes[at]!.keyEnvelope,
                metadataVersion: 1,
                metadataEnvelope: nodes[at]!.metadataEnvelope,
            })),
        });
    return { session, call, prepareUpload, openFile, openFolder };
}

describe('a session that starts over while an operation is under way', () => {
    /* How far into an operation the session ends: each microtask up to here. The two
     * opens are done well before; an upload's prepare waits for longer than all of them. */
    type Operation = 'prepareUpload' | 'openFile' | 'openFolder';
    const MOMENTS = Array.from({ length: 60 }, (_, ticks) => ticks);
    /* Asked, let go on for so many microtasks, and the session ended there. */
    async function endedAfter(ticks: number, operation: Operation) {
        const at = await opened();
        const asked = at[operation]().then(
            () => {},
            () => {},
        );
        for (let tick = 0; tick < ticks; tick++) await Promise.resolve();
        at.session.reset();
        await asked;
        return at;
    }

    test('has both opens through within the moments tried', async () => {
        for (const operation of ['openFile', 'openFolder'] as const) {
            const at = await opened();
            let done = false;
            const asked = at[operation]().then(() => (done = true));
            for (const _ of MOMENTS) await Promise.resolve();
            expect(done, operation).toBe(true);
            await asked;
        }
    });

    test('keeps no file open from before', async () => {
        for (const ticks of MOMENTS) {
            const { call } = await endedAfter(ticks, 'openFile');
            await expect(
                call('driveDownloadChunk', {
                    reader: 'viewer',
                    url: 'http://127.0.0.1:1/',
                    index: 0,
                }),
                `ended ${ticks} microtasks into the open`,
            ).rejects.toThrow('no longer open');
        }
    });

    test('keeps no upload’s key from before', async () => {
        for (const ticks of MOMENTS) {
            const { call } = await endedAfter(ticks, 'prepareUpload');
            await expect(
                call('driveUploadEncrypt', {
                    objectId: OBJECT,
                    file: new Blob(['hello']),
                    index: 0,
                }),
                `ended ${ticks} microtasks into the prepare`,
            ).rejects.toThrow('no longer prepared');
        }
    });

    test('keeps no folder’s keys from before', async () => {
        for (const ticks of MOMENTS) {
            const { openFile } = await endedAfter(ticks, 'openFolder');
            await expect(openFile(), `ended ${ticks} microtasks into the listing`).rejects.toThrow(
                'Open the containing folder first',
            );
        }
    });
});
