import { noDrafts } from '@/lib/groups/test-harness';
import { randomBytes, createHash } from 'node:crypto';
import type { FamilyEnd, GroupRole } from '@hushos/crypto';
import type { FamilySharesMark } from '@hushos/crypto/family-shares';
import { publicIdentityOf } from '@hushos/crypto/identity-v3';
import { groupsRepository } from '@hushos/db';
import * as addLinks from '@hushos/drive/add-links';
import { DriveApiError, type DriveApi, type SignatureHalves } from '@hushos/drive/api';
import {
    createDriveClient,
    type FamilyCarried,
    type FamilyKeyChange,
    type FamilyPair,
    type FamilySharing,
    type Rpc,
} from '@hushos/drive/client';
import * as drive from '@hushos/drive/server';
import { signing } from '@hushos/drive/signed-writes';
import { createWriteGate } from '@hushos/drive/write-gate';
import * as groups from '@hushos/groups/server';
import { expect } from 'vitest';
import {
    createTestAccount,
    replaceTestIdentity,
    resetTestIdentity,
    storeTestIdentity,
} from '../../../../../packages/db/test/helpers';
import { GroupApiError, type GroupsApi } from '@/lib/groups/api';
import type { GroupContext } from '@/lib/groups/context';
import { familyGuardOf } from '@/lib/groups/context';
import { joinStatus } from '@/lib/groups/join';
import { createFamily, stageChange } from '@/lib/groups/outbox';
import { createRotationSource } from '@/lib/groups/rotations';
import { createMemoryGroupStore } from '@/lib/groups/store';
import { syncGroup } from '@/lib/groups/sync';
import { account, browserLock, pinOf } from '@/lib/groups/worker-testkit';
import { groupWriters } from '@/lib/groups/writers';
import { liveOf, mergeMarks, movedMark } from '@/lib/families/family-sharing';
import { createMemoryFamilyGuard } from '@/lib/trust/contact-guard';

/*
 * Devices of real accounts against the real server: the families data layer, the crypto worker and
 * the Drive client as the app runs them, with the routes called in place of HTTP. Imported by
 * tests on Postgres only, which set the server's environment before anything loads (vi.hoisted).
 */

/* A route's answer as a client reads it: plain JSON, and a refusal as the client's own error. */
const asGroup = <T extends (...args: never[]) => Promise<unknown>>(call: T) =>
    (async (...args: never[]) => {
        try {
            return JSON.parse(JSON.stringify((await call(...args)) ?? null));
        } catch (error) {
            if (error instanceof groups.GroupError)
                throw new GroupApiError(error.message, error.status, error.code, error.data);
            throw error;
        }
    }) as unknown as T;
const asDrive = <T extends (...args: never[]) => Promise<unknown>>(call: T) =>
    (async (...args: never[]) => {
        try {
            return JSON.parse(JSON.stringify((await call(...args)) ?? null));
        } catch (error) {
            if (error instanceof drive.DriveError)
                throw new DriveApiError(error.message, error.code, error.status, error.data);
            throw error;
        }
    }) as unknown as T;

export async function person() {
    const stored = await createTestAccount();
    const keys = await account(stored.userId);
    await storeTestIdentity(stored.userId, keys.served);
    /* The person replaces their keys on `device`, which has the new ones open from then on. */
    const replaceKeys = async (device: { call: Opened['call'] }) => {
        const { identity, history } = keys.now;
        const next = await device.call('identitySucceed', { userId: stored.userId, identity });
        await replaceTestIdentity(stored.userId, publicIdentityOf(next.identity), next);
        Object.assign(keys.now, { identity: next.identity, history: [...history, identity] });
        await device.call('identityOpen', { userId: stored.userId, ...keys.now, refresh: true });
    };
    /* The account moves to version 3 keys, open on `device` from then on. */
    const upgradeKeys = async (device: { call: Opened['call'] }) => {
        const { identity, link } = await keys.upgrade();
        await replaceTestIdentity(stored.userId, publicIdentityOf(identity), link);
        await device.call('identityOpen', { userId: stored.userId, ...keys.now, refresh: true });
    };
    /* The account's keys made anew after it was reset: no link leads to them from the ones before. */
    const startOver = async () => {
        const fresh = await account(stored.userId);
        await resetTestIdentity(stored.userId, fresh.served);
        return fresh;
    };
    return Object.assign(keys, { email: stored.email, replaceKeys, upgradeKeys, startOver });
}
type Opened = Awaited<ReturnType<Awaited<ReturnType<typeof account>>['device']>>;
export type Person = Awaited<ReturnType<typeof person>>;

/* One device of `who`: its own crypto worker, its own mark of the folder's list, the real server. */
export async function deviceOf(who: Person, pins: Person[]) {
    const me = who.userId;
    const device = await who.device();
    /* The identity this device's worker has open, as the app knows it (lib/trust/contacts.ts). */
    let inUse: { key: string; version: number } | undefined;
    const call: Opened['call'] = async (operation, input) => {
        const answer = await device.call(operation, input);
        if (operation === 'identityOpen') {
            const { keyVersion, identityVersion } = answer as {
                keyVersion: number;
                identityVersion: number;
            };
            inUse = { key: `${keyVersion}`, version: identityVersion };
        }
        return answer;
    };
    const opened = { ...device, call };
    const renew = async () => {
        const before = inUse?.key;
        await call('identityOpen', { userId: me, ...who.now, refresh: true });
        return inUse?.key !== before;
    };
    if (pins.length) {
        const { settings, version } = await opened.settings.read();
        const contacts = Object.fromEntries(
            await Promise.all(pins.map(async (p) => [p.userId, await pinOf(p)] as const)),
        );
        await opened.settings.write(version, { ...settings, contacts });
    }
    const groupsApi = {
        createGroup: asGroup((body: never) => groups.createGroup(me, body)),
        listGroups: asGroup(() => groups.listGroups(me).then((list) => list)),
        group: asGroup((id: string) => groups.getGroup(me, id)),
        rosters: asGroup((id: string, after: number) =>
            groups.getRosters(me, id, after > 0 ? { after } : {}),
        ),
        identities: asGroup((id: string, after: string | null) =>
            groups.getIdentities(me, id, after),
        ),
        postRoster: asGroup((id: string, call: never) => groups.postRoster(me, id, call)),
        putKeySeals: asGroup((id: string, seals: never) => groups.putKeySeals(me, id, { seals })),
        keySeal: asGroup((id: string) => groups.getKeySeal(me, id)),
        admit: asGroup((id: string, user: string, call: never) => groups.admit(me, id, user, call)),
        patchMember: asGroup((id: string, user: string, call: never) =>
            groups.patchMember(me, id, user, call),
        ),
        removeMember: asGroup((id: string, user: string, call: never) =>
            groups.removeMember(me, id, user, call),
        ),
        familyShares: asGroup((id: string) => groups.familyShares(me, id)),
        removalPreview: asGroup((id: string, user: string) => groups.removalPreview(me, id, user)),
        hold: asGroup((id: string, user: string) => groups.hold(me, id, user)),
        spaces: asGroup(() => groups.spaces(me).then((spaces) => ({ spaces }))),
        putSelfGrant: asGroup((id: string, ws: string, grant: never) =>
            groups.putSelfGrant(me, id, ws, { grant } as never),
        ),
        areaRoot: asGroup((id: string, ws: string) => groups.areaRoot(me, id, ws)),
        rotateArea: asGroup((id: string, ws: string, call: never) =>
            groups.rotateArea(me, id, ws, call),
        ),
        createArea: asGroup((id: string, call: never) => groups.createArea(me, id, call)),
        deleteArea: asGroup((id: string, ws: string, call: never) =>
            groups.deleteArea(me, id, ws, call),
        ),
        postGrants: asGroup((id: string, ws: string, grants: never) =>
            groups.postGrants(me, id, ws, { grants }),
        ),
        askTakeover: asGroup((id: string) => groups.askTakeover(me, id)),
        stopTakeover: asGroup((id: string) => groups.stopTakeover(me, id)),
        finishTakeover: asGroup((id: string, call: never) => groups.finishTakeover(me, id, call)),
        postSuccession: asGroup((id: string, call: never) => groups.postSuccession(me, id, call)),
    } as unknown as GroupsApi;
    // As the web sends them (lib/drive/drive-api.ts): signed as the request leaves.
    const own = {
        asNow: (signatures: string[]) => opened.call('driveSignatures', { signatures }),
        ofKeyChange: async (signatures: string[]) =>
            (await opened.call('driveRotateHalves', { signatures })).halves,
        keep: (signatures: string[]) => opened.call('driveSignaturesKeep', { signatures }),
        renew,
    };
    const served = {
        capabilities: async () => drive.capabilities(),
        allocateEpochs: asDrive((ws: string, count: number) => drive.allocateEpochs(me, ws, count)),
        beginUpload: asDrive((ws: string, input: object, halves?: SignatureHalves) =>
            drive.beginUpload(me, ws, { ...input, halves } as never),
        ),
        completeUpload: asDrive(
            (ws: string, id: string, parts: never, name?: never, halves?: SignatureHalves) =>
                drive.completeUpload(me, ws, id, parts, name, halves),
        ),
        history: asDrive((ws: string, id: string, after?: string | null, once?: boolean) =>
            drive.listHistory(me, ws, id, after ?? undefined, true, once),
        ),
        children: asDrive((ws: string, id: string, query: never) =>
            drive.listChildren(me, ws, id, query),
        ),
        createFolders: asDrive((ws: string, folders: never, halves?: SignatureHalves) =>
            drive.createFolders(me, ws, folders, halves),
        ),
        share: asDrive((ws: string, id: string, input: never) =>
            drive.shareNode(me, ws, id, input),
        ),
        nodeShares: asDrive((ws: string, id: string) => drive.listNodeShares(me, ws, id)),
        revokeShare: asDrive((ws: string, id: string) => drive.revokeShare(me, ws, id)),
        changes: asDrive((ws: string, since: number, limit?: number) =>
            drive.changes(me, ws, since, limit),
        ),
        document: asDrive((ws: string, kind: string) => drive.workspaceDocument(me, ws, kind)),
        putDocument: asDrive((ws: string, kind: string, input: never) =>
            drive.putWorkspaceDocument(me, ws, kind, input),
        ),
        startRotation: asDrive((ws: string, id: string) => drive.startRotation(me, ws, id)),
        rotationWork: asDrive((ws: string, id: string, after?: string | null) =>
            drive.rotationWork(me, ws, id, after, undefined, true),
        ),
        rotateNodes: asDrive((ws: string, id: string, nodes: never, halves?: SignatureHalves) =>
            drive.rotateNodes(me, ws, id, nodes, true, halves),
        ),
        rotationItems: asDrive((ws: string, id: string, items: string[]) =>
            drive.rotationItems(me, ws, id, items, true),
        ),
        signatureHalves: asDrive((ws: string, ids: string[]) => drive.signatureHalves(me, ws, ids)),
        writers: asDrive((ws: string, records: never) => drive.recordWriters(me, ws, records)),
        lookAt: asDrive((ws: string, ask: never) => drive.lookAt(me, ws, ask)),
        freezeNodes: asDrive((ws: string, id: string, nodes: never) =>
            drive.freezeNodes(me, ws, id, nodes),
        ),
        rekeysDue: asDrive((ws: string) => drive.rekeysDue(me, ws)),
        trashListing: async () => ({ items: [] }),
        kept: asDrive((ws: string, ask: never) => drive.kept(me, ws, ask)),
        replaced: asDrive((ws: string, ask: never) => drive.replaced(me, ws, ask)),
        confirmReplaced: asDrive((ws: string, items: never) =>
            drive.confirmReplaced(me, ws, items, true),
        ),
        createAddLink: asDrive((ws: string, id: string, input: never) =>
            addLinks.createAddLink(me, ws, id, input),
        ),
        driveAddLinks: asDrive((ws: string) => addLinks.listDriveAddLinks(me, ws)),
        stopAddLink: asDrive((ws: string, id: string, since: string | null) =>
            addLinks.stopAddLink(me, ws, id, since),
        ),
        keepAddLink: asDrive((ws: string, id: string, since: string) =>
            addLinks.keepAddLink(me, ws, id, since),
        ),
    } as unknown as DriveApi;
    const driveApi = createWriteGate().wrap(
        served,
        signing(() => own),
    );
    const guard = createMemoryFamilyGuard();
    const marks = new Map<string, FamilySharesMark>();
    const pending = new Map<string, FamilyEnd[]>();
    const carried: FamilyCarried[] = [];
    const changes: FamilyKeyChange[] = [];
    const ending: FamilyPair[][] = [];
    let groupId = '';
    const rosters = async () =>
        (await groupsApi.rosters(groupId, 0)).rosters.map((at) => at.statement);
    // As the web's familySharing gives them (lib/families/family-sharing.ts): a mark moved by an edit
    // or a walk counts nothing more as seen, one seen whole does.
    const familyShares: FamilySharing = {
        rosters,
        readMark: (ws) => marks.get(ws) ?? null,
        writeMark: (ws, mark, seen) => {
            const stored = marks.get(ws) ?? null;
            const moved = mergeMarks(stored, movedMark(stored, mark))!;
            marks.set(
                ws,
                seen ? mergeMarks(moved, { ...mark, seen: mark.seen.slice(-1) })! : moved,
            );
        },
        readPending: (ws) => pending.get(ws) ?? [],
        writePending: (ws, pairs) => void pending.set(ws, pairs),
        onCarried: (change) => {
            changes.push(change);
            const total: FamilyCarried = { carried: 0, ended: 0, fromRemoved: 0 };
            for (const item of change.items.values()) {
                total.carried += item.carried;
                total.ended += item.ended;
                total.fromRemoved += item.fromRemoved;
                if (item.listUnchecked) total.listUnchecked = true;
            }
            carried.push(total);
        },
        live: async (ws) => liveOf(await groupsApi.familyShares(groupId), ws),
        onRepaired: (_ws, pairs) => void ending.push(pairs),
    };
    const writers = async () => (await groupWriters(ctx, groupId, {}, {})).writers;
    let client: ReturnType<typeof createDriveClient> | undefined;
    // The roster calls' rotations as the web reads them (lib/families/spaces.ts), its walks by this client.
    const rotations = createRotationSource({
        areaRoot: (id, ws) => groupsApi.areaRoot(id, ws),
        allocateEpochs: (ws, count) => driveApi.allocateEpochs(ws, count),
        document: (ws, kind) => driveApi.document(ws, kind),
        writers,
        walk: async (_groupId, run) => {
            await client!.walkRotation(run, undefined, { endUnvouched: run.endUnvouched });
        },
        familyShares: {
            rosters,
            readMark: (ws) => familyShares.readMark(ws),
            settle: async (ws) => client?.settleFamilyList(ws),
        },
    });
    const ctx: GroupContext = {
        userId: me,
        api: groupsApi,
        rpc: opened.call as GroupContext['rpc'],
        store: createMemoryGroupStore(),
        settings: opened.settings,
        guard: familyGuardOf(() => guard, me),
        lock: browserLock(),
        sleep: async () => {},
        now: () => new Date(),
        identities: async () => who.now,
        openIdentity: async () => {
            const { kemPublicKey } = await opened.call('identityOpen', {
                userId: me,
                ...who.now,
                refresh: true,
            });
            return { kemPublicKey: kemPublicKey! };
        },
        forgetFolders: async () => {},
        forgetCopies: async () => {},
        drafts: noDrafts,
        rotations,
    };
    /* `folder`: which of the family's, as its sync lists them. */
    async function open(id: string, folder = 0) {
        groupId = id;
        const synced = await syncGroup(ctx, id);
        if (synced.status !== 'accepted') throw new Error(synced.status);
        const state = synced.areas[folder]!;
        if (state.write !== 'writable') throw new Error(`${state.write}: ${state.error}`);
        client = createDriveClient(opened.call as unknown as Rpc, driveApi, {
            view: async () => ({
                workspaceId: state.workspaceId,
                changeSeq: state.view.changeSeq,
                grant: null,
                root: state.view.root as never,
                rotation: state.view.rotation as never,
            }),
            verify: async (
                ws: string,
                nodes: unknown,
                signs: boolean,
                given?: { halves?: SignatureHalves },
            ) =>
                (
                    await opened.call('groupVerify', {
                        groupId,
                        workspaceId: ws,
                        writers: await writers(),
                        nodes: nodes as never,
                        signs: signs === true,
                        ...(given?.halves ? { halves: given.halves } : {}),
                    })
                ).nodes as never,
            signers: async () => [],
            rotationTrust: async () => ({ groupId, staged: null, writers: await writers() }),
            familyShares,
            openIdentity: async () => {},
            // Open since the device was unlocked.
            openSettingsKey: async () => {},
            renewIdentity: renew,
            identityInUse: () => inUse?.key,
            signsVersion2: () => inUse?.version === 3,
        } as never);
        await client.open(me);
        return {
            client: client!,
            ws: state.workspaceId,
            rootId: state.view.root!.id,
            state,
            synced,
        };
    }
    return {
        who,
        ctx,
        call: opened.call,
        driveApi,
        marks,
        pending,
        carried,
        changes,
        ending,
        rosters,
        open,
    };
}
export type Device = Awaited<ReturnType<typeof deviceOf>>;

/* A family: Alice manages it, Bob and Mallory are in it, Carol and Dave are outside. */
export async function family() {
    const [alice, bob, mallory, carol, dave] = [
        await person(),
        await person(),
        await person(),
        await person(),
        await person(),
    ];
    const a = await deviceOf(alice, [bob, mallory]);
    const { groupId, outcome } = await createFamily(a.ctx, 'Lindqvist');
    if (outcome.status !== 'landed') console.log(JSON.stringify(outcome));
    expect(outcome.status).toBe('landed');
    const admit = async (who: Person, roles: GroupRole[] = [], by: Device = a) => {
        const token = randomBytes(32).toString('base64url');
        await groupsRepository.createInvitation({
            groupId,
            email: who.email,
            normalizedEmail: who.email,
            tokenHash: createHash('sha256').update(token).digest(),
            roles,
            invitedBy: alice.userId,
            expiresAt: new Date(Date.now() + 86_400_000),
        });
        await groups.acceptInvitation(who.userId, token, '203.0.113.7');
        expect(
            await stageChange(by.ctx, groupId, {
                kind: 'admit',
                userId: who.userId,
                served: who.served,
                roles: [],
            }),
        ).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
    };
    await admit(bob);
    await admit(mallory);
    expect(
        await stageChange(a.ctx, groupId, {
            kind: 'policies',
            policies: { sharing: 'everyone' },
        }),
    ).toMatchObject({ status: 'sent', outcome: { status: 'landed' } });
    const b = await deviceOf(bob, []);
    const m = await deviceOf(mallory, []);
    expect((await joinStatus(b.ctx, groupId)).status).toBe('joined');
    expect((await joinStatus(m.ctx, groupId)).status).toBe('joined');
    return { groupId, a, b, m, carol, dave, alice, bob, mallory, admit };
}
