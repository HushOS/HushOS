import { randomUUID } from 'node:crypto';
import { generateKey, openVersion, sealVersion } from '@hushos/crypto/drive';
import {
    historyKeyId,
    historyListBy,
    openHistoryEntry,
    sealHistoryEntry,
} from '@hushos/crypto/history';
import { packRecordSignature } from '@hushos/crypto/record-signature';
import type { PastRepair } from '@hushos/crypto/replaced-history';
import { rekeyRing } from '@hushos/crypto/ring';
import { and, eq, isNull } from 'drizzle-orm';
import { signerFor, unchecked } from './helpers';
import { garbage, rowOf, type driveOf, type Item } from './kept-device';
import * as signed from './signed';
import type { Signed } from './writing';
import { db } from '../src/client';
import * as drive from '../src/drive';
import type { HistoryWork, PastKeys, RingInput } from '../src/history';
import * as rotations from '../src/rotations';
import { driveHistoryKeys, fileVersions, driveObjects } from '../src/schema';
import {
    digest,
    historyListStatement,
    listedVersion,
    storedBytes,
    versionStatement,
} from '../src/signatures';

/*
 * A device in a change of keys that leaves a file's earlier versions as they are (src/history.ts): it has only what
 * the server gives it and the keys a test hands it, so a version that is lost here is lost.
 */

export type Batch = Parameters<typeof rotations.rotateNodes>[0];
type Rotated = NonNullable<Parameters<typeof signed.signedBatch>[0]['nodes'][number]['rotated']>;

export const buffer = (value: Uint8Array) => Buffer.from(value);
export const versionsOf = (nodeId: string) =>
    db.select().from(fileVersions).where(eq(fileVersions.nodeId, nodeId)).orderBy(fileVersions.id);
export const entriesOf = (nodeId: string) =>
    db.select().from(driveHistoryKeys).where(eq(driveHistoryKeys.nodeId, nodeId));

/* An earlier version of the file, saved while it had this key, as an app leaves it that names the key, or doesn't. */
export async function older(
    drives: ReturnType<typeof driveOf>,
    item: Item,
    by: string,
    /* `unsigned`: from before records were signed. `left`: its writer's account is deleted since. */
    how: { unnamed?: boolean; unsigned?: boolean; left?: boolean; envelope?: Buffer } = {},
) {
    const present = (await versionsOf(item.id)).find((version) => !version.supersededAt)!;
    const [stored] = await db
        .select()
        .from(driveObjects)
        .where(eq(driveObjects.id, present.objectId!));
    const id = randomUUID();
    const objectId = randomUUID();
    const context = {
        workspaceId: drives.workspaceId,
        nodeId: item.id,
        versionId: id,
        objectId,
        suite: 2,
    };
    const contentKey = generateKey();
    const envelope =
        how.envelope ??
        buffer(
            await sealVersion(
                { contentKey, plaintextSize: 10, thumbnailBytes: 0 },
                item.key,
                context,
            ),
        );
    await db.insert(driveObjects).values({
        ...stored!,
        id: objectId,
        objectKey: `ws/${drives.workspaceId}/${objectId}`,
        contentSuite: context.suite,
    });
    await db.transaction((tx) =>
        drive.adjustStorage(tx, drives.workspaceId, stored!.ciphertextSize, 0n),
    );
    await db.insert(fileVersions).values({
        id,
        nodeId: item.id,
        workspaceId: drives.workspaceId,
        objectId,
        contentKeyEnvelope: envelope,
        ...(how.unsigned
            ? {}
            : {
                  signerId: how.left ? null : by,
                  signature: unchecked(
                      signerFor(by).sign(
                          versionStatement({
                              ...context,
                              contentSuite: 2,
                              contentKeyEnvelope: envelope,
                          }),
                      ),
                  ),
              }),
        ...(how.unnamed
            ? {}
            : { keyId: buffer(await historyKeyId(item.key)), keyEpoch: item.epoch }),
        writtenBy: how.left ? null : by,
        status: 'ready',
        readyAt: new Date(),
        supersededAt: new Date(),
    });
    return { id, contentKey, context };
}

/* The file's present version sealed under another key, as a save under it would be but for what a save removes. */
export async function sealedUnder(
    drives: ReturnType<typeof driveOf>,
    file: Item,
    key: Uint8Array,
    by = drives.owner,
) {
    const [made] = await drives.resealed(file, key);
    const { id, contentKeyEnvelope } = made!;
    const { objectId } = (await versionsOf(file.id)).find((version) => version.id === id)!;
    const statement = versionStatement({
        workspaceId: drives.workspaceId,
        nodeId: file.id,
        versionId: id,
        objectId: objectId!,
        contentSuite: 2,
        contentKeyEnvelope,
    });
    await db
        .update(fileVersions)
        .set({ contentKeyEnvelope, signature: unchecked(signerFor(by).sign(statement)) })
        .where(eq(fileVersions.id, id));
}

/* The file's present version under a key nobody has, as earlier key changes found it. */
export const unopenable = (fileId: string) =>
    db
        .update(fileVersions)
        .set({ contentKeyEnvelope: garbage(84), unopened: true })
        .where(and(eq(fileVersions.nodeId, fileId), isNull(fileVersions.supersededAt)));

/* A device's part of a file's past, as the browser makes it, from the work and the keys the device holds. */
export async function ringOf(
    drives: ReturnType<typeof driveOf>,
    item: Item,
    by: string,
    next: { key: Uint8Array; epoch: number },
    history: HistoryWork | undefined,
    held: readonly Item[] = [],
    /* What a manager's device puts right with it. */
    back: PastRepair | null = null,
): Promise<RingInput> {
    const text = (bytes: Uint8Array) => buffer(bytes).toString('base64url');
    const bytes = (value: string) => Buffer.from(value, 'base64url');
    const rows = new Map((await versionsOf(item.id)).map((row) => [row.id, row]));
    const made = await rekeyRing({
        workspaceId: drives.workspaceId,
        nodeId: item.id,
        kind: 'file',
        history: history
            ? {
                  entries: history.entries.map((entry) => ({
                      ...entry,
                      keyId: text(entry.keyId),
                      keyEnvelope: entry.keyEnvelope && text(entry.keyEnvelope),
                      closed: entry.closed && {
                          ...entry.closed,
                          listed: text(entry.closed.listed),
                          signature: text(entry.closed.signature),
                      },
                  })),
                  open: history.open.map((open) => ({
                      ...open,
                      keyId: text(open.keyId),
                      listed: open.listed && text(open.listed),
                  })),
                  unnamed: history.unnamed.map((id) => {
                      const row = rows.get(id)!;
                      return {
                          id,
                          objectId: row.objectId!,
                          contentSuite: 2,
                          contentKeyEnvelope: text(row.contentKeyEnvelope!),
                          plaintextSize: null,
                          signer: row.signerId,
                          signature: row.signature && text(row.signature),
                          rekey: row.rekeySignature && { signature: text(row.rekeySignature) },
                      };
                  }),
              }
            : null,
        keys: [item, ...held],
        keyEpoch: item.epoch,
        fresh: next.key,
        targetEpoch: next.epoch,
        back,
        signer: { userId: by, keyVersion: 1, signingKey: signerFor(by).secretKey },
        closer: (userId) => ({ keys: [signerFor(userId).publicKey], linksLoaded: true }),
    });
    return {
        keyId: bytes(made.keyId),
        entries: made.entries.map(({ keyId, keyEnvelope }) => ({
            keyId: bytes(keyId),
            keyEnvelope: keyEnvelope === null ? null : bytes(keyEnvelope),
        })),
        closes: made.closes.map(({ keyId, signature }) => ({
            keyId: bytes(keyId),
            signature: bytes(signature),
        })),
        named: made.named.map(({ versionId, key }) => ({
            versionId,
            key: key && { id: bytes(key.id), epoch: key.epoch },
        })),
    };
}
/* A key change from `root` down, one item a batch, with what a file's past needs. */
export async function change(
    drives: ReturnType<typeof driveOf>,
    from: Item,
    by = drives.owner,
    how: PastKeys = 'every',
    /* For an item that was set aside, which no other change comes to. */
    frozen = false,
) {
    const started = await rotations.startRotation({
        workspaceId: drives.workspaceId,
        nodeId: from.id,
        startedBy: by,
        frozen,
    });
    if (started.status !== 'ok') throw new Error(started.status);
    const { targetEpoch } = started.rotation;
    const run = { workspaceId: drives.workspaceId, rootId: from.id, targetEpoch };
    const work = async (id: string) =>
        frozen
            ? (await rotations.listRotationWork({ ...run, pastKeys: how })).nodes.find(
                  (node) => node.id === id,
              )!
            : (await rotations.rotationItems({ ...run, itemIds: [id], pastKeys: how }))[0]!;
    /* The present version sealed again, or as it is where it opens with nothing. */
    const present = async (item: Item, key: Uint8Array) => {
        const again = await drives.resealed(item, key);
        if (again.length) return again;
        const { id } = (await versionsOf(item.id)).find((version) => !version.supersededAt)!;
        return [{ id, contentKeyEnvelope: null }];
    };
    return {
        ...run,
        work,
        finish: () => rotations.finishRotation(run),
        async send(
            item: Item,
            parent: Item,
            sending: {
                by?: string;
                held?: readonly Item[];
                ring?: (
                    ring: RingInput,
                    next: { key: Uint8Array; epoch: number },
                ) => RingInput | null | Promise<RingInput | null>;
                /* The app knows no past keys. */
                old?: boolean;
                key?: Uint8Array;
                /* What its name is signed as, where it isn't the sender's own. */
                forms?: signed.Forms;
                /* Its new key is wrapped for nobody. */
                dead?: boolean;
                /* A second key in this change, for a file it gave one that doesn't open: its epoch. */
                again?: number;
                /* From the key it had before this change: `item` is the file as it was then, and this as it is now. */
                before?: Item;
                /* What the lists in `ring` are signed over, for the halves of an account on version 3 keys. */
                lists?: Signed[];
                /* The rest of the batch otherwise than sealed again from what the item has. */
                over?: (key: Uint8Array, epoch: number) => Promise<Partial<Rotated>>;
                /* The batch as it is about to be sent. */
                sent?: (batch: Batch) => void | Promise<void>;
            } = {},
        ) {
            const from = sending.by ?? by;
            const next = {
                key: sending.key ?? generateKey(),
                epoch: sending.again ?? targetEpoch,
            };
            const row = await rowOf(item.id);
            const records = { ...item, key: (sending.before ?? item).key };
            const called = (key: Uint8Array) =>
                drives.name(row.metadataEnvelope!, item.id, row.metadataVersion, key);
            const name = (await called(records.key)) ?? (await called(item.key));
            const file = row.kind === 'file';
            const { history } = await work(item.id);
            const had = sending.before && file ? { ...history!, ...history!.before! } : history;
            const made = file ? await ringOf(drives, item, from, next, had, sending.held) : null;
            const taken = made && { ...made, fromBefore: !!sending.before };
            const ring = sending.ring ? await sending.ring(taken!, next) : taken;
            const batch = await signed.signedBatch(
                {
                    ...run,
                    userId: from,
                    byRoster: row.parentId === null,
                    pastKeys: sending.old ? undefined : how,
                    nodes: [
                        {
                            id: item.id,
                            changeSeq: row.changeSeq!,
                            parentKeyEpoch: parent.epoch,
                            keyEnvelope: sending.dead
                                ? garbage()
                                : await drives.wrapped(item.id, next.key, next.epoch, parent),
                            rotated: {
                                ...(sending.again ? { againAt: sending.again } : {}),
                                metadataEnvelope:
                                    name === null
                                        ? null
                                        : await drives.named(
                                              item.id,
                                              next.key,
                                              row.metadataVersion,
                                              name,
                                          ),
                                versions: file ? await present(records, next.key) : [],
                                ring,
                                shares: [],
                                links: [],
                                unsealableLinks: [],
                                ...(await sending.over?.(next.key, next.epoch)),
                            },
                        },
                    ],
                },
                sending.forms ?? {},
                sending.lists,
            );
            await sending.sent?.(batch);
            const [done] = await rotations.rotateNodes(batch);
            return { ...done!, now: { ...item, ...next } };
        },
    };
}
/* An earlier version's content key by what the server has: the file's present key, its entry, the record. */
export async function readsPast(
    drives: ReturnType<typeof driveOf>,
    item: Item,
    past: { id: string; context: Parameters<typeof openVersion>[2] },
    /* What the lists are signed with, where it isn't the key the tests gave the account. */
    signingKey?: Uint8Array,
) {
    const row = (await versionsOf(item.id)).find((version) => version.id === past.id)!;
    const entry = (await entriesOf(item.id)).find((each) => each.keyId.equals(row.keyId!))!;
    const opened = await openHistoryEntry(entry, item.key, entry.keyEnvelope!);
    const holds = await historyListBy(
        {
            version: 1,
            workspaceId: drives.workspaceId,
            nodeId: item.id,
            closes: { key: entry.keyId },
            signer: { userId: entry.signerId, keyVersion: entry.signerKeyVersion },
        },
        entry.listed,
        entry.signature,
        { keys: [signingKey ?? signerFor(entry.signerId).publicKey], linksLoaded: true },
    );
    const line = listedVersion(1, {
        ...row,
        bytes: 'unread',
        versionId: row.id,
        objectId: row.objectId!,
        contentSuite: 2,
        contentKeyEnvelope: row.contentKeyEnvelope!,
    });
    const lines: string[] = entry.listed.toString('hex').match(/.{64}/g) ?? [];
    return {
        contentKey: (await openVersion(row.contentKeyEnvelope!, opened.key, past.context))
            .contentKey,
        /* On the list that the entry itself names. */
        listed:
            holds instanceof Uint8Array &&
            buffer(holds).equals(buffer(opened.list!)) &&
            line !== null &&
            lines.includes(line.toString('hex')),
        row,
    };
}

type Sending = Parameters<Awaited<ReturnType<typeof change>>['send']>[2];
/* A batch as a device makes it, that never arrives. */
export async function batchOf(
    run: Awaited<ReturnType<typeof change>>,
    item: Item,
    parent: Item,
    how: Sending = {},
) {
    let batch!: Batch;
    const lost = new Error('lost');
    await run
        .send(item, parent, {
            ...how,
            sent: (made) => {
                batch = made;
                throw lost;
            },
        })
        .catch((error) => {
            if (error !== lost) throw error;
        });
    return batch;
}
/* A file's earlier versions. */
export const pastOf = async (file: Item) =>
    (await versionsOf(file.id)).filter((version) => version.supersededAt);
/* The lines of a file's earlier versions as `listVersion` has them, whoever wrote them. */
export async function linesOf(file: Item, listVersion: 1 | 2) {
    const stored = new Map(
        (await db.select().from(driveObjects)).map((object) => [object.id, object]),
    );
    const lines = (await pastOf(file)).flatMap(
        (row) =>
            listedVersion(listVersion, {
                ...row,
                bytes: storedBytes(stored.get(row.objectId!)!),
                versionId: row.id,
                objectId: row.objectId!,
                contentSuite: stored.get(row.objectId!)!.contentSuite,
                contentKeyEnvelope: row.contentKeyEnvelope!,
            }) ?? [],
    );
    return Buffer.concat(lines.sort((a, b) => a.compare(b)));
}
/*
 * An account on version 3 keys signs each list in version 2, over the lines of `lines`, and the entries it seals name
 * those lists.
 */
export function signs(
    drive: { workspaceId: string },
    file: Item,
    by: string,
    lines: 1 | 2 = 2,
    statement: 1 | 2 = 2,
) {
    const lists: Signed[] = [];
    const ring = async (
        made: RingInput,
        next: { key: Uint8Array; epoch: number },
    ): Promise<RingInput> => {
        const listed = await linesOf(file, lines);
        const named = new Map<string, string>();
        const closes = made.closes.map(({ keyId }) => {
            const message = historyListStatement(statement, {
                workspaceId: drive.workspaceId,
                nodeId: file.id,
                keyId,
                signerId: by,
                signerKeyVersion: 2,
                listed,
            });
            const signature = signerFor(by).sign(message);
            lists.push({ message, ed25519: signature });
            named.set(keyId.toString('hex'), digest(message));
            const head = { form: 'written', writer: 'account', version: 2 } as const;
            const none = { linkId: null, originVersion: null, held: false };
            return {
                keyId,
                signature: Buffer.from(packRecordSignature({ ...head, ...none, signature })),
            };
        });
        const entries = [];
        for (const { keyId, keyEnvelope } of made.entries) {
            const list = named.get(keyId.toString('hex'));
            const at = {
                workspaceId: drive.workspaceId,
                nodeId: file.id,
                keyId,
                keyEpoch: next.epoch,
            };
            const again = async (envelope: Buffer) => {
                const entry = await openHistoryEntry(at, next.key, envelope);
                const names = { ...entry, list: Buffer.from(list!, 'base64url') };
                return buffer(await sealHistoryEntry(at, next.key, names));
            };
            entries.push({
                keyId,
                keyEnvelope: list && keyEnvelope ? await again(keyEnvelope) : keyEnvelope,
            });
        }
        return { ...made, closes, entries };
    };
    return { lists, ring };
}
