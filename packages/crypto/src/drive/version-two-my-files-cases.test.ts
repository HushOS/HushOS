import { expect, test } from 'vitest';
import { createDeviceKey, rememberAccountKey } from '../account/device';
import { createIdentity } from '../account/identity';
import type { MemberLink } from '../account/identity-v3';
import { decode, encode } from '../primitives/keys';
import {
    createCryptoSession,
    type CryptoRequests,
    type CryptoResults,
    type DriveSigners,
} from '../session';
import type { ServedWriter } from '../trust/writer-keys';
import { CONTENT_SUITE, sealVersion, wrapNodeKey } from './drive';
import { edHalf } from './row-verdict';
import cases from './version-two-my-files-cases.json';
import { createWorkspaceGrant, openWorkspaceKey } from './workspace';

/*
 * Who wrote a name that a key change kept in a drive of somebody's own, and what a copy of it reads as, where version 2
 * has a part in it: as the worker answers, for cases with every answer stated by hand
 * (scripts/version-two-my-files-cases.ts). An answer that differs would blame a contact, or vouch for what nobody checked.
 */
type Name = keyof typeof cases.people;
type Kept = (typeof cases.keptCases)[number];
type Call = <K extends keyof CryptoRequests>(
    operation: K,
    input: CryptoRequests[K],
) => Promise<CryptoResults[K]>;
const { workspaceId, nodeId, metadataVersion } = cases.statement;
const WORKSPACE_KEY_EPOCH = 1;
const keyEpoch = 2;
const VERSION = 'e5e5e5e5-0000-4000-8000-000000000005';
const OBJECT = 'f6f6f6f6-0000-4000-8000-000000000006';
const COPY = 'd4d4d4d4-0000-4000-8000-000000000004';
const person = (name: string) => cases.people[name as Name];

/*
 * The reader's device, with the file open under the key the cases have. Each case has one of its own, since a half that
 * held once stands in for one that is missing later.
 */
const { userId } = person('sam');
const root = crypto.getRandomValues(new Uint8Array(32));
const deviceKey = await createDeviceKey();
const bundle = await rememberAccountKey(root, deviceKey, {
    userId,
    keyVersion: 1,
    credentialVersion: 1,
    deviceKeyId: 'device',
});
const identity = await createIdentity(root, userId);
const grant = await createWorkspaceGrant(root, userId, workspaceId, 1);
async function device(): Promise<Call> {
    const session = createCryptoSession();
    let id = 0;
    const ask: Call = (operation, input) =>
        session.handle({ id: ++id, operation, input } as Parameters<
            typeof session.handle
        >[0]) as Promise<never>;
    await ask('restore', { deviceKey, bundle });
    await ask('identityOpen', { userId, identity });
    await ask('driveOpenWorkspace', { userId, workspaceId, grant });
    const at = { workspaceId, nodeId, parentId: workspaceId, parentKeyEpoch: WORKSPACE_KEY_EPOCH };
    const workspaceKey = await openWorkspaceKey(root, userId, grant);
    const keyEnvelope = await wrapNodeKey(decode(cases.nodeKey), workspaceKey, { ...at, keyEpoch });
    const { nodes } = await ask('driveOpenNodes', {
        workspaceId,
        nodes: [
            {
                id: nodeId,
                parentId: workspaceId,
                parentKeyEpoch: WORKSPACE_KEY_EPOCH,
                keyEpoch,
                keyEnvelope: encode(keyEnvelope),
                metadataVersion,
                metadataEnvelope: cases.locked['kim3 by maya3'].envelope,
            },
        ],
    });
    expect(nodes[0]).toMatchObject({ metadata: { name: 'budget.ods' } });
    return ask;
}

/* Whom the reader trusts, and what the server brought of the people and the signatures. */
async function evidenceOf({ record, writers, without }: Kept) {
    const { origin, change } = cases.locked[record as keyof typeof cases.locked];
    const signers: DriveSigners = {};
    const served: ServedWriter[] = [];
    for (const { user, personal, links, ...writer } of writers) {
        const { userId } = person(user);
        served.push({
            id: userId,
            mlDsaPublicKey: writer.served && person(writer.served).served.mlDsaPublicKey,
            links: links.map((name) => cases.links[name as keyof typeof cases.links] as MemberLink),
        });
        const earlier = ('earlier' in writer ? (writer.earlier ?? []) : []).map(
            (name) => person(name).pin,
        );
        const { pin } = person(personal);
        signers[userId] = {
            current: pin.signingPublicKey,
            retired: earlier.map(({ signingPublicKey }) => signingPublicKey),
            ...('seen' in writer ? { seen: true } : {}),
            pin: { ...pin, replacedKeys: earlier },
        };
    }
    const batches: { count: number; signature: string }[] = [];
    const records: { id: string; batch: number; index: number; path: string }[] = [];
    for (const [whose, { signature, half }] of [
        ['writer', origin],
        ['change', change],
    ] as const) {
        if (!half || without.some((who) => who === whose)) continue;
        const ed = edHalf(decode(signature)).slice();
        records.push({
            id: encode(new Uint8Array(await crypto.subtle.digest('SHA-256', ed))),
            batch: batches.length,
            index: half.index,
            path: half.path,
        });
        batches.push({
            count: half.count,
            signature: cases.latticeSignatures[half.signature]!,
        });
    }
    return { signers, writers: served, halves: { batches, records } };
}
const rowOf = ({ record, rekeyer }: Kept) => {
    const { envelope, origin, change } = cases.locked[record as keyof typeof cases.locked];
    const { half: _none, ...kept } = origin;
    return {
        metadataEnvelope: envelope,
        metadataSigner: rekeyer && person(rekeyer).userId,
        // Version 2 leaves no signature of its own beside the change's.
        metadataSignature: null,
        keyEpoch,
        metadataRekey: { origin: kept, signature: change.signature },
    };
};

const named = cases.keptCases.map((at) => [at.name, at] as const);
test.each(named)('a name that a key change kept: %s', async (_, at) => {
    const call = await device();
    const node = { id: nodeId, kind: 'file' as const, metadataVersion, ...rowOf(at) };
    const { nodes } = await call('driveVerify', {
        workspaceId,
        nodes: [node],
        ...(await evidenceOf(at)),
    });
    const { metadata, metadataRekey, waits } = nodes[0]!;
    expect([metadata, metadataRekey!.rekeyer, metadataRekey!.bound]).toEqual(at.expected);
    expect([waits === true, metadataRekey!.waits === true]).toEqual(at.waits);
});

/* The file to copy, its name as `row` has it, and the copy to make of it. */
async function sourceOf<Row extends object>(row: Row) {
    const content = { contentKey: new Uint8Array(32).fill(3), plaintextSize: 9, thumbnailBytes: 0 };
    const of = { workspaceId, nodeId, versionId: VERSION, objectId: OBJECT, suite: CONTENT_SUITE };
    return {
        source: {
            nodeId,
            metadataVersion,
            ...row,
            id: VERSION,
            objectId: OBJECT,
            contentSuite: CONTENT_SUITE,
            contentKeyEnvelope: encode(await sealVersion(content, decode(cases.nodeKey), of)),
            plaintextSize: null,
            signer: null,
            signature: null,
        },
        node: {
            id: COPY,
            parentId: workspaceId,
            parentKeyEpoch: WORKSPACE_KEY_EPOCH,
            keyEpoch: 3,
            metadata: { name: 'budget.ods', mime: null, size: 9, modified: null },
        },
        versionId: 'c3c3c3c3-0000-4000-8000-000000000003',
    };
}
/* What the copy reads as to whoever made it: what it is signed as. */
const SIGNED = { ordinary: 'verified', saved: 'saved-from-link', resealed: 'resealed' };
test.each(named)('a copy of a name that a key change kept: %s', async (_, at) => {
    const call = await device();
    const copying = call('driveCopyFile', {
        workspaceId,
        ...(await evidenceOf(at)),
        ...(await sourceOf(rowOf(at))),
    });
    if (at.copy === null) {
        await expect(copying).rejects.toThrow('couldn’t check who wrote this');
        return;
    }
    const { metadataEnvelope, metadataSignature } = await copying;
    const { nodes } = await call('driveVerify', {
        workspaceId,
        signers: {},
        nodes: [
            {
                id: COPY,
                kind: 'file',
                metadataVersion: 1,
                metadataEnvelope,
                metadataSigner: userId,
                metadataSignature,
            },
        ],
    });
    expect(nodes[0]!.metadata).toBe(SIGNED[at.copy as keyof typeof SIGNED]);
});

/* Which key the two envelopes are under is what says whether the kept name is the one that was written. */
test('a file whose kept name comes without the epoch of its key is not copied', async () => {
    const call = await device();
    const [at] = cases.keptCases;
    const { keyEpoch: _left, ...row } = rowOf(at!);
    const copying = call('driveCopyFile', {
        workspaceId,
        ...(await evidenceOf(at!)),
        ...(await sourceOf(row)),
    });
    await expect(copying).rejects.toThrow('couldn’t check who wrote this');
});
