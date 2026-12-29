import { createHash, randomBytes } from 'node:crypto';
import type { Client } from 'pg';
import sodium from 'libsodium-wrappers';
import { and, eq, isNull } from 'drizzle-orm';
import {
    areaGrantStatement,
    groupKeySealStatement,
    rosterDigest,
    signRoster,
    type GroupRole,
    type Roster,
    type RosterArea,
    type RosterMember,
    type SignedGroupStatement,
} from '@hushos/crypto/groups';
import {
    metadataRekeyedStatement,
    metadataStatement,
    signHybrid,
    type MetadataStatement,
    type Rekeyed,
} from '@hushos/crypto/signatures';
import {
    halfId,
    packRecordSignature,
    readRecordSignature,
    rowWriter,
} from '@hushos/crypto/record-signature';
import { signBatch } from '@hushos/crypto/signature-batch';
import { recordStatement, type SignedAs, type SignedRecord } from '@hushos/crypto/signed-records';
import { driveRepository, groupsRepository, scopedId } from '@hushos/db';
import { SIZES } from '@hushos/crypto/sizes';
// The group core's test kits, area commitments and seals: test-only, not package exports.
import { areaKeyCommitment } from '../../crypto/src/groups/area-keys';
import {
    groupIdFor,
    history,
    person,
    type History,
    type Person,
} from '../../crypto/src/groups/group-testkit';
import { replaceKeys, upgrade } from '../../crypto/src/groups/family-v3-testkit';
import { sealV3 } from '../../crypto/src/primitives/sealing-v3';
import { db } from '../../db/src/client';
import {
    accountIdentities,
    accountIdentityHistory,
    driveNodes,
    workspaceDocuments,
} from '../../db/src/schema';
import { createTestAccount, storeTestIdentity } from '../../db/test/helpers';
import type { RekeyWire, SignatureHalves } from '@hushos/drive/api';
import type {
    AreaWire,
    GrantWire,
    RosterCall,
    RotationDocumentWire,
    RotationWire,
    SealWire,
    SelfGrantWire,
    SignedStatementWire,
} from '../src/api';
import * as groups from '../src/server';

/*
 * Groups as the server's tests need them: stored accounts with real identities
 * (the core's test kit `person` bound to each account), a group history signed
 * as clients sign it (the kit's `history`, for a group id derived under its
 * creator), and the seals, grants, roots and rotations a client would send.
 * A seal or grant here carries a real signature over its statement and random
 * sealed bytes: the server checks the signature, never what is sealed.
 */

export const ORGANIZER: GroupRole[] = ['billing', 'guardian', 'members'];
/* The client address the invitation routes' buckets are keyed by. */
export const ADDRESS = '203.0.113.7';
export const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

export type Member = Awaited<ReturnType<typeof createTestAccount>> & { who: Person };
let people = 10;
/* An account with a real identity at key version 1: a new one, or `made` without any keys yet. */
export async function member(
    made?: Awaited<ReturnType<typeof createTestAccount>>,
): Promise<Member> {
    const account = made ?? (await createTestAccount());
    const who = await person(people++, 1, { userId: account.userId });
    await storeTestIdentity(account.userId, who.served);
    return { ...account, who };
}

/* The member's next identity: the current one moves to history, the new one becomes current. */
export async function succeedIdentity(m: Member) {
    const old = m.who;
    const next = await person(old.n, old.keyVersion + 1, { userId: m.userId });
    return moveTo(m, next, randomBytes(3373));
}
/* The upgrade to version 3 as the member's own device makes it, and the link both identities sign. */
export async function upgradeIdentity(m: Member) {
    const { next, link } = await upgrade(m.who);
    await moveTo(m, next, Buffer.from(link.signature, 'base64url'));
    return link;
}
/* Version 3 keys made anew by hand, and the link both sign. */
export async function replaceIdentityV3(m: Member) {
    const { next, link } = await replaceKeys(m.who);
    await moveTo(m, next, Buffer.from(link.signature, 'base64url'));
    return link;
}
async function moveTo(m: Member, next: Person, successionSignature: Buffer) {
    const [current] = await db
        .select()
        .from(accountIdentities)
        .where(eq(accountIdentities.userId, m.userId));
    const { userId: _userId, ...row } = current!;
    await db.insert(accountIdentityHistory).values({
        ...row,
        userId: m.userId,
        replacedByKeyVersion: next.keyVersion,
        newEncryptionPublicKey: Buffer.from(next.served.encryptionPublicKey, 'base64url'),
        newSigningPublicKey: Buffer.from(next.served.signingPublicKey, 'base64url'),
        newKemPublicKey: Buffer.from(next.served.kemPublicKey, 'base64url'),
        newMlDsaPublicKey: Buffer.from(next.served.mlDsaPublicKey, 'base64url'),
        successionSignature,
    });
    await db.delete(accountIdentities).where(eq(accountIdentities.userId, m.userId));
    await storeTestIdentity(m.userId, next.served);
    m.who = next;
    return next;
}

export function wire(signed: SignedGroupStatement): SignedStatementWire {
    return {
        statement: b64(signed.statement),
        signature: { ed25519: b64(signed.signature.ed25519), mlDsa: b64(signed.signature.mlDsa) },
        signerSignature: b64(signed.signerSignature),
    };
}

/* A seal in another form than the two people's keys ask for: signed and sized as one between these, or with more in it. */
export type SealForm = { signer?: Person; recipient?: Person; extra?: number };
export const onVersion3 = (who: Person) => who.kemPublicKey.length === SIZES.mlKem[1024].publicKey;

/*
 * What `by` sends `to`: version 1's envelope between two people on version 2 keys, version 2's as soon
 * as one of them is on version 3. The fields signed are written out here, not taken from the code under test.
 */
async function sealBetween(
    by: Person,
    to: Person,
    payloadBytes: number,
    domain: string,
    fields: (string | number)[],
    versionOne: (sealed: Uint8Array) => Promise<Uint8Array>,
    { signer = by, recipient = to, extra = 0 }: SealForm,
) {
    const payload = randomBytes(payloadBytes + extra);
    if (onVersion3(signer) || onVersion3(recipient))
        return sealV3(
            payload,
            {
                encryptionPublicKey: Buffer.from(recipient.served.encryptionPublicKey, 'base64url'),
                kemPublicKey: recipient.kemPublicKey,
            },
            signer.signer,
            {
                info: `${domain}/v2`,
                fields: (dsa, kem) => [domain, 2, dsa, kem, ...fields],
                invalid: 'invalid',
                unsigned: 'unsigned',
            },
        );
    // An ephemeral key, the ML-KEM-768 ciphertext, a nonce, and the payload with its tag.
    const sealed = randomBytes(32 + 1088 + 24 + payload.length + 16);
    return Buffer.concat([sealed, await signHybrid(await versionOne(sealed), signer.signer)]);
}

export async function sealWire(
    groupId: string,
    by: Person,
    holder: Person,
    at: { rosterVersion: number; rosterDigest: string },
    groupKeyVersion: number,
    form: SealForm = {},
): Promise<SealWire> {
    const ctx = {
        groupId,
        groupKeyVersion,
        holderUserId: holder.userId,
        holderKeyVersion: holder.keyVersion,
        sealerUserId: by.userId,
        ...at,
    };
    const envelope = await sealBetween(
        by,
        holder,
        64,
        'hushos/group/key-seal',
        [
            groupId,
            groupKeyVersion,
            holder.userId,
            holder.keyVersion,
            by.userId,
            at.rosterVersion,
            at.rosterDigest,
        ],
        (sealed) => groupKeySealStatement(ctx, sealed),
        form,
    );
    return {
        groupKeyVersion,
        holderUserId: holder.userId,
        holderKeyVersion: holder.keyVersion,
        ...at,
        envelope: b64(envelope),
    };
}

export async function grantWire(
    groupId: string,
    workspaceId: string,
    workspaceKeyVersion: number,
    by: Person,
    grantee: Person,
    at: { rosterVersion: number; rosterDigest: string },
    form: SealForm = {},
): Promise<GrantWire> {
    const ctx = {
        groupId,
        workspaceId,
        workspaceKeyVersion,
        granteeUserId: grantee.userId,
        granteeKeyVersion: grantee.keyVersion,
        granterUserId: by.userId,
        ...at,
    };
    const envelope = await sealBetween(
        by,
        grantee,
        32,
        'hushos/group/area-grant',
        [
            groupId,
            workspaceId,
            workspaceKeyVersion,
            grantee.userId,
            grantee.keyVersion,
            by.userId,
            at.rosterVersion,
            at.rosterDigest,
        ],
        (sealed) => areaGrantStatement(ctx, sealed),
        form,
    );
    return {
        workspaceId,
        workspaceKeyVersion,
        granteeUserId: grantee.userId,
        granteeKeyVersion: grantee.keyVersion,
        ...at,
        envelope: b64(envelope),
    };
}

export function selfGrant(workspaceId: string, workspaceKeyVersion = 1): SelfGrantWire {
    return {
        version: 1,
        workspaceId,
        keyVersion: 1,
        workspaceKeyVersion,
        wrappingSalt: b64(randomBytes(32)),
        wrappingNonce: b64(randomBytes(24)),
        encryptedKey: b64(randomBytes(48)),
    };
}

/* Ed25519 over a node's metadata statement, with the identity's own signing key. */
export async function signMetadata(
    by: Person,
    workspaceId: string,
    nodeId: string,
    metadataVersion: number,
    metadataEnvelope: Buffer,
) {
    await sodium.ready;
    return b64(
        sodium.crypto_sign_detached(
            await metadataStatement(
                { workspaceId, nodeId, kind: 'folder', metadataVersion },
                metadataEnvelope,
            ),
            by.signer.signingKey,
        ),
    );
}

/* The rekeyed statement over `origin` (as the server will copy it), signed by `by`. */
export async function rekeyMetadata(
    by: Person,
    { metadataEnvelope, ...fields }: Rekeyed<MetadataStatement> & { metadataEnvelope: Buffer },
    origin: { envelope: Buffer; signerId: string; signature: Buffer },
) {
    await sodium.ready;
    const keyEnvelope = randomBytes(72);
    return {
        originKeyEnvelope: b64(keyEnvelope),
        signature: b64(
            sodium.crypto_sign_detached(
                await metadataRekeyedStatement(fields, metadataEnvelope, {
                    ...origin,
                    keyEnvelope,
                }),
                by.signer.signingKey,
            ),
        ),
    };
}

export async function rootWire(workspaceId: string, by: Person) {
    const idSeed = b64(randomBytes(16));
    const id = scopedId('node', workspaceId, idSeed)!;
    const metadataEnvelope = randomBytes(24 + 16 + 256);
    return {
        id,
        idSeed,
        keyEpoch: 1,
        parentKeyEpoch: 1,
        keyEnvelope: b64(randomBytes(72)),
        metadataEnvelope: b64(metadataEnvelope),
        metadataSignature: await signMetadata(by, workspaceId, id, 1, metadataEnvelope),
    };
}

/* A new area's root with the half its name is signed with, as the maker's own device sends them: in version 2 from version 3 keys. */
export async function areaRoot(
    workspaceId: string,
    by: Person,
): Promise<Pick<AreaWire, 'root' | 'halves'>> {
    const root = await rootWire(workspaceId, by);
    if (!onVersion3(by)) return { root };
    const { signature, halves } = await inVersion2(
        by,
        {
            record: 'metadata',
            statement: { workspaceId, nodeId: root.id, kind: 'folder', metadataVersion: 1 },
            envelope: Buffer.from(root.metadataEnvelope, 'base64url'),
        },
        { form: 'written', writer: writerOf(by) },
    );
    return { root: { ...root, metadataSignature: signature }, halves };
}

const writerOf = (by: Person) =>
    ({ kind: 'account', userId: by.userId, keyVersion: by.keyVersion }) as const;
/* One record signed with both halves of `by`'s version 3 keys, as a request brings them. */
async function inVersion2(by: Person, record: SignedRecord, as: SignedAs) {
    await sodium.ready;
    const message = await recordStatement(record, as);
    const signature = sodium.crypto_sign_detached(message, by.signer.signingKey);
    const batch = await signBatch([message], writerOf(by), by.signer.mlDsaSecretKey);
    const { index, path } = batch.places[0]!;
    const origin = as.form === 'rekeyed' ? as.origin : null;
    const originVersion =
        origin &&
        (origin.writer.kind === 'link' ? origin.writer.generation : origin.writer.keyVersion);
    const head = { form: as.form, writer: 'account', version: by.keyVersion } as const;
    const about = { linkId: null, originVersion, held: origin?.held ?? false };
    return {
        signature: b64(packRecordSignature({ ...head, ...about, signature })),
        halves: {
            batches: [{ count: 1, signature: b64(batch.signature) }],
            records: [{ id: b64(await halfId(signature)), batch: 0, index, path: b64(path) }],
        },
    };
}

/* A rotation of an area from `fromVersion`: a target epoch drawn first, the root re-keyed under it. */
/* A sealed workspace document's bytes as a client pads them: one 1 KiB step of plaintext. */
export const documentEnvelope = () => b64(randomBytes(24 + 1024 + 16));

/* Every workspace document the area holds, sealed again at the version stored, as a rotator would. */
export async function resealedDocuments(workspaceId: string): Promise<RotationDocumentWire[]> {
    const stored = await db
        .select({ kind: workspaceDocuments.kind, version: workspaceDocuments.version })
        .from(workspaceDocuments)
        .where(eq(workspaceDocuments.workspaceId, workspaceId));
    return stored.map((row) => ({ ...row, envelope: documentEnvelope() }));
}

export async function rotationWire(
    workspaceId: string,
    by: Person,
    fromVersion: number,
): Promise<RotationWire> {
    const range = await driveRepository.allocateKeyEpochs(workspaceId, 1);
    const [root] = await db
        .select()
        .from(driveNodes)
        .where(and(eq(driveNodes.workspaceId, workspaceId), isNull(driveNodes.parentId)));
    const metadataEnvelope = randomBytes(24 + 16 + 256);
    const { id: nodeId, metadataVersion } = root!;
    const statement = { workspaceId, nodeId, kind: 'folder' as const, metadataVersion };
    const written = {
        envelope: root!.metadataOriginEnvelope ?? root!.metadataEnvelope!,
        signerId: root!.metadataOriginSignerId ?? root!.metadataSignerId!,
        signature: root!.metadataOriginSignature ?? root!.metadataSignature!,
    };
    const relocked = async (): Promise<{ metadataRekey: RekeyWire; halves?: SignatureHalves }> => {
        const keyEpoch = range!.from;
        // A family folder's rotation keeps the writer's record: re-keyed, never re-signed.
        if (!onVersion3(by)) {
            const about = { ...statement, metadataEnvelope, keyEpoch };
            return { metadataRekey: await rekeyMetadata(by, about, written) };
        }
        const keyEnvelope = randomBytes(72);
        const read = readRecordSignature(written.signature);
        if (read.is === 'newer') throw new Error('Not in a test.');
        const writer =
            read.is === 'v2'
                ? rowWriter(read, written.signerId)!
                : { kind: 'account' as const, userId: written.signerId, keyVersion: 1 };
        const kept = { writer, envelope: written.envelope, signature: read.signature };
        const { signature, halves } = await inVersion2(
            by,
            { record: 'metadata', statement, envelope: metadataEnvelope },
            {
                form: 'rekeyed',
                writer: writerOf(by),
                origin: { ...kept, keyEpoch, keyEnvelope, held: true },
            },
        );
        return { metadataRekey: { originKeyEnvelope: b64(keyEnvelope), signature }, halves };
    };
    const { metadataRekey, halves } = await relocked();
    return {
        ...(halves ? { halves } : {}),
        workspaceId,
        fromVersion,
        toVersion: fromVersion + 1,
        targetEpoch: range!.from,
        root: {
            id: root!.id,
            changeSeq: root!.changeSeq!,
            parentKeyEpoch: fromVersion + 1,
            keyEnvelope: b64(randomBytes(72)),
            rotated: {
                metadataEnvelope: b64(metadataEnvelope),
                metadataRekey,
                versions: [],
                shares: [],
                links: [],
                unsealableLinks: [],
            },
        },
        previousRootKeyEnvelope: b64(randomBytes(72)),
        selfGrant: selfGrant(workspaceId, fromVersion + 1),
        documents: await resealedDocuments(workspaceId),
    };
}

/*
 * The keys the kit gives a group's areas and their roots, one per area and
 * version: the server refuses a commitment another group listed (design 2.10),
 * so groups in one test never share one (the core's testkit keys are per
 * workspace id only when it is its AREA).
 */
export function kitAreaKey(workspaceId: string, version: number) {
    return new Uint8Array(createHash('sha256').update(`area:${workspaceId}:${version}`).digest());
}
export function kitRootKey(workspaceId: string, version: number) {
    return new Uint8Array(createHash('sha256').update(`root:${workspaceId}:${version}`).digest());
}

export type Family = Awaited<ReturnType<typeof family>>;

/*
 * A family created through the domain: its creator holding every family
 * role, its first area at version 1 with a root, the creator's seal and
 * grant. `h` is its history as the creator's client signs it.
 */
export async function family(creator?: Member, options: { groupKeySet?: GroupKeySet } = {}) {
    const organizer = creator ?? (await member());
    const built = await familyBody(organizer, options);
    const created = await groups.createGroup(organizer.userId, built.body);
    return { ...built, created };
}

/* What a client sends to create a family (route 1), without sending it. */
export type GroupKeySet = 'ml-dsa-65' | 'ml-dsa-87';
export async function familyBody(
    organizer: Member,
    { groupKeySet }: { groupKeySet?: GroupKeySet } = {},
) {
    const idSeed = b64(randomBytes(16));
    const groupId = await groupIdFor(organizer.userId, idSeed);
    const areaSeed = b64(randomBytes(16));
    const areaId = scopedId('workspace', groupId, areaSeed)!;
    const areas: RosterArea[] = [
        {
            workspaceId: areaId,
            workspaceKeyVersion: 1,
            commitment: await areaKeyCommitment(kitAreaKey(areaId, 1)),
        },
    ];
    const h = await history('family', {
        groupId,
        areas,
        areaKey: kitAreaKey,
        rootKey: kitRootKey,
        groupKeySet: groupKeySet ?? (onVersion3(organizer.who) ? 'ml-dsa-87' : 'ml-dsa-65'),
    });
    const first = await h.roster(organizer.who, [organizer.who.entry(ORGANIZER)]);
    const at = { rosterVersion: 1, rosterDigest: await rosterDigest(first.statement) };
    const body = {
        id: groupId,
        idSeed,
        kind: 'family' as const,
        name: 'The Family',
        groupKey: h.keys[0]!.publicKey,
        roster: wire(first),
        keySeal: {
            envelope: (await sealWire(groupId, organizer.who, organizer.who, at, 1)).envelope,
        },
        area: {
            workspaceId: areaId,
            idSeed: areaSeed,
            ...(await areaRoot(areaId, organizer.who)),
            selfGrant: selfGrant(areaId),
            grant: {
                envelope: (await grantWire(groupId, areaId, 1, organizer.who, organizer.who, at))
                    .envelope,
            },
        },
    };
    return { organizer, groupId, areaId, h, body };
}

/* The group's head as stored: the revision a writer names, and where the next roster goes. */
export async function head(groupId: string) {
    const row = await groupsRepository.getGroupRow(groupId);
    return {
        revision: row!.chainRevision,
        rosterVersion: row!.rosterVersion,
        rosterDigest: b64(row!.rosterDigest),
        groupKeyVersion: row!.groupKeyVersion,
    };
}

/* The last roster's entries, to build the next from. */
export function entries(h: History): RosterMember[] {
    return h.statements.at(-1)!.members.map((entry) => ({ ...entry }));
}
export function withEntry(h: History, entry: RosterMember) {
    return [...entries(h).filter((e) => e.userId !== entry.userId), entry];
}

/* The next roster signed by `by`, and the call that uploads it. */
export async function nextRoster(
    fam: Family,
    by: Member,
    members: RosterMember[],
    options: { keyVersion?: number; areas?: RosterArea[] } = {},
) {
    const { revision } = await head(fam.groupId);
    const signed = await fam.h.roster(by.who, members, options.keyVersion, options.areas);
    const at = {
        rosterVersion: fam.h.statements.length,
        rosterDigest: await rosterDigest(signed.statement),
    };
    const call: RosterCall = { expectedRevision: revision, roster: wire(signed) };
    return { signed, at, call };
}

/*
 * A roster signed outside the kit's rules (a forged previous digest, a wrong
 * entry version, a planted key): the last roster changed by `change`, signed
 * with the group key at `keyVersion`. Not added to the history.
 */
export async function forgedRoster(
    fam: Family,
    by: Member,
    change: (roster: Roster) => Roster,
    keyVersion = fam.h.keys.length,
) {
    const last = fam.h.statements.at(-1)!;
    const roster = change({
        ...structuredClone(last),
        rosterVersion: last.rosterVersion + 1,
        previousRosterDigest: await rosterDigest(fam.h.rosters.at(-1)!.statement),
        signerUserId: by.userId,
        groupKeyVersion: keyVersion,
        areas: [],
    });
    return signRoster(roster, fam.h.keys[keyVersion - 1]!, by.who.signer);
}

/* An invitation accepted by `m`, with the invitation's roles. */
export async function accepted(fam: Family, m: Member, roles: GroupRole[] = []) {
    const token = randomBytes(32).toString('base64url');
    const created = await groupsRepository.createInvitation({
        groupId: fam.groupId,
        email: m.email,
        normalizedEmail: m.email,
        tokenHash: createHash('sha256').update(token).digest(),
        roles,
        invitedBy: fam.organizer.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
    });
    if (created.status !== 'created') throw new Error(created.status);
    await groups.acceptInvitation(m.userId, token, ADDRESS);
    return token;
}

/* Admits `m` (accepted first) with `roles`: the roster, their area grant, and with `members` their seal. */
export async function admitted(fam: Family, m: Member, roles: GroupRole[] = []) {
    await accepted(fam, m, roles);
    const { at, call } = await nextRoster(fam, fam.organizer, [
        ...entries(fam.h),
        m.who.entry(roles),
    ]);
    const { groupKeyVersion } = await head(fam.groupId);
    return groups.admit(fam.organizer.userId, fam.groupId, m.userId, {
        ...call,
        grants: [await grantWire(fam.groupId, fam.areaId, 1, fam.organizer.who, m.who, at)],
        keySeal: roles.includes('members')
            ? await sealWire(fam.groupId, fam.organizer.who, m.who, at, groupKeyVersion)
            : undefined,
    });
}

/* The area's current key version and roster commitment for its next version. */
export async function nextAreaRow(workspaceId: string, version: number): Promise<RosterArea> {
    return {
        workspaceId,
        workspaceKeyVersion: version,
        commitment: await areaKeyCommitment(kitAreaKey(workspaceId, version)),
    };
}

/*
 * Waits (up to about two seconds) until at least `count` other sessions of the test database are
 * waiting on a lock, and answers how many were: a race test asserts it, so the interleaving it
 * forces is known to have happened rather than assumed.
 */
export async function lockWaiters(client: Client, count: number) {
    let waiting = 0;
    for (let tries = 0; tries < 100; tries++) {
        // Inside a transaction the activity view is a snapshot taken once: take a fresh one.
        await client.query('select pg_stat_clear_snapshot()');
        const { rows } = await client.query<{ waiting: number }>(
            `select count(*)::int as waiting from pg_stat_activity
             where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`,
        );
        waiting = rows[0]!.waiting;
        if (waiting >= count) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return waiting;
}
