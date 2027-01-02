import { randomUUID } from 'node:crypto';
import {
    createCryptoSession,
    type CryptoRequests,
    type CryptoResults,
    type DriveSigners,
} from '@hushos/crypto';
import { createDeviceKey, rememberAccountKey } from '@hushos/crypto/device';
import { createIdentity, type IdentityEnvelopeV2 } from '@hushos/crypto/identity';
import { openIdentityV3, publicIdentityV3, upgradeToV3 } from '@hushos/crypto/identity-v3';
import { halfId } from '@hushos/crypto/half-id';
import { pinKeysOfServed } from '@hushos/crypto/pins';
import { packRecordSignature } from '@hushos/crypto/record-signature';
import { signBatch } from '@hushos/crypto/signature-batch';
import {
    metadataStatement,
    signStatement,
    versionStatement,
} from '../../crypto/src/primitives/signatures';
import { recordStatement, type SignedRecord } from '@hushos/crypto/signed-records';
import { CONTENT_SUITE } from '../../crypto/src/drive/drive';
import { createWorkspaceGrant } from '../../crypto/src/drive/workspace';
import type {
    CopyInput,
    DriveApi,
    KeptPage,
    NodeView,
    RecordWriters,
    ReplacedPage,
    RestoreVersionInput,
    RotateNodeWire,
    SignatureHalves,
    VersionListView,
} from '../src/api';
import { createDriveClient, type DriveClientOptions, type Rpc } from '../src/client';
import { signing } from '../src/signed-writes';
import { createWriteGate } from '../src/write-gate';

/*
 * A drive of one account on version 3 keys, with real keys and the real worker over a server in memory, some of whose
 * records are signed in version 2: by the account itself, and by a contact who may edit there. The server keeps the
 * lattice halves apart, as the real one does, and hands out what a test lets it.
 */
type Call = <K extends keyof CryptoRequests>(
    operation: K,
    input: CryptoRequests[K],
) => Promise<CryptoResults[K]>;
const raw = (text: string) => new Uint8Array(Buffer.from(text, 'base64url'));
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const NOW = '2026-12-30T10:00:00.000Z';

export type Person = Awaited<ReturnType<typeof person>>;
export async function person(name: string) {
    const userId = randomUUID();
    const root = crypto.getRandomValues(new Uint8Array(32));
    const old = (await createIdentity(root, userId)) as IdentityEnvelopeV2;
    const { identity, link } = await upgradeToV3(root, userId, old);
    const keys = await openIdentityV3(root, userId, identity);
    /* `before`: as somebody who hasn't upgraded, on the keys of before. */
    const open = async (before = false): Promise<Call> => {
        const deviceKey = await createDeviceKey();
        const bundle = await rememberAccountKey(root, deviceKey, {
            userId,
            keyVersion: 1,
            credentialVersion: 1,
            deviceKeyId: randomUUID(),
        });
        const session = createCryptoSession();
        let id = 0;
        const call = ((operation: string, input: unknown) =>
            session.handle({ id: ++id, operation, input } as Parameters<
                typeof session.handle
            >[0])) as unknown as Call;
        await call('restore', { deviceKey, bundle });
        await call(
            'identityOpen',
            before ? { userId, identity: old, history: [] } : { userId, identity, history: [old] },
        );
        return call;
    };
    return { userId, name, root, identity, old, link, keys, open };
}

type Version = 1 | 2;
/* The two of every drive in one test file: their keys take most of the time to make a drive. */
const both = Promise.all([person('Olga'), person('Femi')]);
export type Tools = { call: Call; owner: Person; friend: Person; trust: DriveSigners };
/*
 * `over`: what else the client is made with, a family folder's judges for one. `before`: the account hasn't upgraded,
 * so what it writes here is signed in version 1.
 */
export async function driveInVersionTwo(
    over?: (tools: Tools) => DriveClientOptions,
    { before = false } = {},
) {
    const [owner, friend] = await both;
    const ws = randomUUID();
    const call = await owner.open(before);
    const grant = await createWorkspaceGrant(owner.root, owner.userId, ws, 1);
    await call('driveOpenWorkspace', { userId: owner.userId, workspaceId: ws, grant });

    const rows = new Map<string, NodeView>();
    /* A file's earlier versions, the newest first. */
    const earlier = new Map<string, VersionListView[]>();
    /* Of a version 2 signature, by the id of its half. */
    const halves = new Map<
        string,
        { count: number; signature: string; index: number; path: string }
    >();
    let [seq, epoch] = [0, 100];

    const signer = (who: Person) => ({ id: who.userId, name: who.name });
    async function sign(who: Person, record: SignedRecord, version: Version): Promise<string> {
        const writer = {
            kind: 'account' as const,
            userId: who.userId,
            keyVersion: who.identity.keyVersion,
        };
        if (version === 1)
            return b64(
                await signStatement(
                    record.record === 'metadata'
                        ? await metadataStatement(record.statement, record.envelope)
                        : await versionStatement(record.statement, record.envelope),
                    who.keys.signingKey,
                ),
            );
        const message = await recordStatement(record, { form: 'written', writer });
        const { signature, places } = await signBatch([message], writer, who.keys.mlDsaSecretKey);
        const row = b64(
            packRecordSignature({
                form: 'written',
                writer: 'account',
                version: writer.keyVersion,
                linkId: null,
                originVersion: null,
                held: false,
                signature: await signStatement(message, who.keys.signingKey),
            }),
        );
        const { count, index, path } = places[0]!;
        halves.set(halfId(row)!, { count, index, path: b64(path), signature: b64(signature) });
        return row;
    }
    /* Signed by `who`, in version `version`, over what the owner's worker sealed. */
    const nameSigned = async (node: NodeView, who: Person, version: Version) => ({
        metadataSigner: signer(who),
        metadataSignature: await sign(
            who,
            {
                record: 'metadata',
                statement: {
                    workspaceId: ws,
                    nodeId: node.id,
                    kind: node.kind,
                    metadataVersion: node.metadataVersion,
                },
                envelope: raw(node.metadataEnvelope),
            },
            version,
        ),
    });
    async function put(
        kind: 'folder' | 'file',
        name: string,
        parent: NodeView | null,
        who: Person,
        version: Version,
    ) {
        const at = {
            id: randomUUID(),
            kind,
            parentId: parent?.id ?? ws,
            parentKeyEpoch: parent?.keyEpoch ?? 1,
            keyEpoch: 1,
        };
        const metadata = { name, mime: null, size: kind === 'file' ? 5 : null, modified: null };
        const { nodes } = await call('driveCreateNodes', {
            workspaceId: ws,
            nodes: [{ ...at, metadata }],
        });
        const { keyEnvelope, metadataEnvelope } = nodes[0]!;
        const bare: NodeView = {
            ...at,
            workspaceId: ws,
            parentId: parent?.id ?? null,
            keyEnvelope,
            metadataEnvelope,
            prevKeyEnvelope: null,
            prevKeyEpoch: null,
            prevParentKeyEpoch: null,
            metadataVersion: 1,
            currentVersion: null,
            trashedAt: null,
            changeSeq: ++seq,
            createdAt: NOW,
            updatedAt: NOW,
            envelopeSuite: 1,
            metadataSigner: null,
            metadataSignature: null,
        };
        const node = {
            ...bare,
            ...(await nameSigned(bare, who, version)),
            currentVersion: kind === 'file' ? await uploaded(bare, who, version) : null,
        };
        rows.set(node.id, node);
        return node;
    }
    async function uploaded(node: NodeView, who: Person, version: Version) {
        const [id, objectId] = [randomUUID(), randomUUID()];
        const { contentKeyEnvelope } = await call('driveUploadPrepare', {
            workspaceId: ws,
            nodeId: node.id,
            keyEpoch: node.keyEpoch,
            versionId: id,
            objectId,
            plaintextSize: 5,
        });
        return {
            id,
            objectId,
            contentKeyEnvelope,
            status: 'ready' as const,
            objectStatus: 'ready' as const,
            contentSuite: CONTENT_SUITE,
            chunkSize: 4 * 1024 * 1024,
            chunkCount: 1,
            contentNonce: 'nonce',
            plaintextSize: null,
            ciphertextSize: '21',
            createdAt: NOW,
            readyAt: NOW,
            signer: signer(who),
            signature: await sign(
                who,
                {
                    record: 'version',
                    statement: {
                        workspaceId: ws,
                        nodeId: node.id,
                        versionId: id,
                        objectId,
                        contentSuite: CONTENT_SUITE,
                    },
                    envelope: raw(contentKeyEnvelope),
                    bytes: 'unread',
                },
                version,
            ),
        };
    }
    /* A new version of a file on top of the one it has. */
    async function save(file: NodeView, who: Person, version: Version) {
        const now = rows.get(file.id)!;
        const past = { ...now.currentVersion!, current: false, supersededAt: NOW };
        earlier.set(file.id, [
            { ...past, createdAt: NOW, mayDelete: true },
            ...(earlier.get(file.id) ?? []),
        ]);
        const row = { ...now, currentVersion: await uploaded(now, who, version), changeSeq: ++seq };
        rows.set(file.id, row);
        return row;
    }
    const top = await put('folder', 'My files', null, owner, 1);

    const upgrade = (who: Person) => [{ kind: 'upgrade' as const, ...who.link }];
    const servedKeys = (who: Person) => ({
        ...publicIdentityV3(who.identity),
        id: who.userId,
        identityVersion: 3,
        links: upgrade(who),
    });
    /* What a test may have the server do. */
    const server = {
        /* The halves it leaves out. */
        without: new Set<string>(),
        /* Whether it brings one for whatever it is asked, and be it for a record nobody made. */
        any: false,
        /* What it does before it answers for halves, or for people. */
        halves: async () => {},
        writers: async () => {},
        /* What happens while the worker makes a key change's halves, its request admitted already. */
        changing: async () => {},
        /* What it does before it hands a key change this item. */
        work: async (_id: string) => {},
        knows: [friend] as Person[],
        /* What the worker answers in place of its own word. */
        worker: {} as Partial<Record<keyof CryptoRequests, (input: never) => unknown>>,
        replaced: async (): Promise<ReplacedPage> =>
            ({ items: [], above: [], grants: [] }) as never,
        kept: async (): Promise<KeptPage> => ({ items: [], above: [] }) as never,
        /* How often it was asked for anything, and with what. */
        log: [] as { what: string; asked: unknown[] }[],
    };
    const above = (node: NodeView): NodeView[] => {
        const parent = node.parentId ? rows.get(node.parentId) : undefined;
        return parent ? [...above(parent), parent] : [];
    };
    const change = (id: string, over: Partial<NodeView>) => {
        const node = { ...rows.get(id)!, ...over, changeSeq: ++seq };
        rows.set(id, node);
        return node;
    };
    const mine = signer(owner);
    /* What the running key change has done. It is handed one item at a time, a folder before what is in it. */
    let walked = new Set<string>();
    const api = {
        workspace: async () => ({ workspaceId: ws, grant, root: top, changeSeq: seq }),
        children: async (_ws: string, id: string) => {
            const folder = rows.get(id)!;
            const children = [...rows.values()].filter((node) => node.parentId === id);
            return { folder, ancestors: above(folder), children, nextCursor: null };
        },
        changes: async (_ws: string, since: number) => ({
            changes: [...rows.values()]
                .filter((node) => node.changeSeq! > since)
                .map((node) => ({ kind: 'node' as const, changeSeq: node.changeSeq!, node })),
            nextCursor: seq,
            head: seq,
            droppedThrough: 0,
            hasMore: false,
            resync: false,
        }),
        sharedWithMe: async () => ({ shares: [] }),
        document: async () => null,
        allocateEpochs: async (_ws: string, count: number) => ({ from: (epoch += count) - count }),
        rename: async (
            _ws: string,
            id: string,
            { metadataEnvelope, metadataSignature }: Record<string, string>,
        ) => ({
            node: change(id, {
                metadataVersion: rows.get(id)!.metadataVersion + 1,
                metadataEnvelope: metadataEnvelope!,
                metadataSignature: metadataSignature!,
                metadataSigner: mine,
            }),
        }),
        createFolders: async (_ws: string, folders: NodeView[]) => ({
            nodes: folders.map((folder) => {
                const node = {
                    ...top,
                    ...folder,
                    kind: 'folder' as const,
                    metadataVersion: 1,
                    metadataSigner: mine,
                    changeSeq: ++seq,
                };
                rows.set(node.id, node);
                return node;
            }),
        }),
        copy: async (_ws: string, id: string, input: CopyInput) => {
            const of = rows.get(id)!.currentVersion!;
            const node: NodeView = {
                ...top,
                ...input.node,
                kind: 'file',
                metadataSigner: mine,
                changeSeq: ++seq,
                currentVersion: {
                    ...of,
                    id: input.versionId,
                    contentKeyEnvelope: input.contentKeyEnvelope,
                    signer: mine,
                    signature: input.versionSignature,
                },
            };
            rows.set(node.id, node);
            return { node };
        },
        history: async (_ws: string, id: string) => ({
            versions: [
                {
                    ...rows.get(id)!.currentVersion!,
                    current: true,
                    supersededAt: null,
                    createdAt: NOW,
                    mayDelete: false,
                },
                ...(earlier.get(id) ?? []),
            ].map((version) => ({ ...version, keyId: null, keyEpoch: null })),
            pastKeys: [],
            nextCursor: null,
            whole: true,
        }),
        restoreVersions: async (_ws: string, [file]: RestoreVersionInput[]) => {
            const from = earlier.get(file!.nodeId)!.find(({ id }) => id === file!.fromVersionId)!;
            const currentVersion = {
                ...from,
                id: file!.versionId,
                contentKeyEnvelope: file!.contentKeyEnvelope,
                signer: mine,
                signature: file!.versionSignature,
            };
            const node = change(file!.nodeId, { currentVersion });
            return { results: [{ id: node.id, status: 'restored' as const, node }] };
        },
        startRotation: async () => {
            walked = new Set();
            return { rotation: { targetEpoch: ++epoch } };
        },
        rotationWork: async (_ws: string, id: string) => {
            const next = [...rows.values()].find(
                (node) => (node.id === id || node.parentId === id) && !walked.has(node.id),
            );
            if (!next) return { done: true, nextCursor: null, nodes: [] };
            await server.work(next.id);
            const { currentVersion, ...node } = next;
            const versions = currentVersion ? [currentVersion] : [];
            const depth = node.id === id ? 0 : 1;
            const work = { ...node, currentVersion, depth, versions, shares: [], links: [] };
            return { done: false, nextCursor: null, nodes: [work] };
        },
        rotateNodes: async (_ws: string, _root: string, nodes: RotateNodeWire[]) => {
            for (const { id } of nodes) walked.add(id);
            sent.push(...nodes);
            return { results: nodes.map(({ id }) => ({ id, status: 'ok' as const })) };
        },
        replaced: () => server.replaced(),
        kept: () => server.kept(),
        confirmKept: async (_ws: string, items: { id: string }[]) => ({
            results: items.map(({ id }) => ({ id, status: 'confirmed' as const })),
        }),
        signatureHalves: async (_ws: string, ids: string[]): Promise<SignatureHalves> => {
            await server.halves();
            const halfOf = (id: string) =>
                halves.get(id) ?? (server.any ? [...halves.values()][0] : undefined);
            const found = ids.filter((id) => halfOf(id) && !server.without.has(id));
            return {
                batches: found.map((id) => {
                    const { count, signature } = halfOf(id)!;
                    return { count, signature };
                }),
                records: found.map((id, batch) => {
                    const { index, path } = halfOf(id)!;
                    return { id, batch, index, path };
                }),
            };
        },
        writers: async (): Promise<RecordWriters> => {
            await server.writers();
            return { people: server.knows.map(servedKeys) } as RecordWriters;
        },
    } as unknown as DriveApi;
    /* The halves a write brings with its records. */
    function keepHalves(brought: unknown) {
        const { batches, records } = (brought ?? {}) as Partial<SignatureHalves>;
        for (const { id, batch, index, path } of (batches && records) || [])
            halves.set(id, { ...batches![batch]!, index, path });
    }
    /* What a key change handed the server. */
    const sent: RotateNodeWire[] = [];
    const logged = new Proxy(api, {
        get: (target, what, receiver) => {
            const value: unknown = Reflect.get(target, what, receiver);
            if (typeof value !== 'function') return value;
            return (...asked: unknown[]) => {
                server.log.push({ what: String(what), asked });
                keepHalves(asked.at(-1));
                return (value as (...asked: unknown[]) => unknown)(...asked);
            };
        },
    });

    /* The worker, with what it was asked. */
    const worker: { operation: string; input: Record<string, unknown> }[] = [];
    const rpc = (async (operation: keyof CryptoRequests, input: never) => {
        worker.push({ operation, input });
        const instead = server.worker[operation];
        return instead ? instead(input) : call(operation, input);
    }) as unknown as Rpc;
    const pinned = async (who: Person): Promise<DriveSigners[string]> => ({
        current: who.identity.signingPublicKey,
        retired: [],
        pin: await pinKeysOfServed(publicIdentityV3(who.identity) as never, 'verified'),
    });
    const trust: DriveSigners = { [friend.userId]: await pinned(friend) };
    const own = {
        asNow: (signatures: string[]) => rpc('driveSignatures', { signatures }),
        ofKeyChange: async (signatures: string[]) => {
            // The worker answers later, never as it is asked.
            await Promise.resolve().then(server.changing);
            return (await call('driveRotateHalves', { signatures })).halves;
        },
        renew: async () => {},
        keep: (signatures: string[]) => call('driveSignaturesKeep', { signatures }),
    };
    const writeGate = createWriteGate();
    const gated = writeGate.wrap(
        logged,
        signing(() => own),
    );
    const client = createDriveClient(rpc, gated, {
        writeGate,
        signers: async () => ({ ...trust }),
        ledger: {
            read: async () => ({ shares: {}, links: {} }),
            addShare: async () => {},
            removeShare: async () => {},
            addLink: async () => {},
            removeLink: async () => {},
        },
        lowEpochs: true,
        ...over?.({ call, owner, friend, trust }),
    } satisfies DriveClientOptions);
    await client.open(owner.userId);

    const asked = (what: string) =>
        server.log.filter((each) => each.what === what).map((each) => each.asked);
    return {
        ws,
        owner,
        friend,
        top,
        rows,
        client,
        gated,
        writeGate,
        server,
        worker,
        servedKeys,
        trust,
        sent,
        call,
        put,
        save,
        /* The half of each of these signatures left out from now on. */
        leaveOut(...signatures: (string | null | undefined)[]) {
            for (const signature of signatures) server.without.add(halfId(signature)!);
        },
        asked,
        /* As it is listed now. */
        listed: async (id: string) => {
            const { parentId } = rows.get(id)!;
            if (!parentId) throw new Error('The top folder is in no listing.');
            const { children } = await client.listFolder(parentId);
            return children.find((child) => child.id === id)!;
        },
    };
}
