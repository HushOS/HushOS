import { readdirSync } from 'node:fs';
import { dirname } from 'node:path';
import sodium from 'libsodium-wrappers';
import { API, SignatureKind, SymbolFlags, type Type } from 'typescript/unstable/sync';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import linkCases from '../../../crates/hushos-core/fixtures/link-writer-cases.json';
import {
    addFilesPin,
    openRecordsSeed,
    sealMakerRecord,
    sentFileIds,
    type MakerContext,
} from './drive/add-files';
import { sealRecordBefore } from './drive/add-files-testkit';
import { openDocumentText, sealDocumentText, contentLength, encryptChunk } from './drive/drive';
import {
    linkKeysDigest,
    linkWordStatement,
    linkWritingKeys,
    openFamilyLinkRecord,
    openLinkWriterRecord,
    openWriterName,
    sealFamilyLinkRecord,
    sealLinkWriterRecord,
    sealWriterName,
    signLinkTicket,
    signLinkWord,
    verifyLinkTicket,
    vouchedByFamily,
    vouchedByMaker,
} from './drive/link-writer';
import { familyCase, filled } from './drive/link-writer-testkit';
import {
    hashesOf,
    openChunk,
    opensLastChunk,
    openThumbnail,
    openVersionRecord,
    sealVersionRecord,
    type StoredContent,
} from './drive/stored-content';
import { signedFile } from './testing';
import {
    asOf,
    bytes,
    cases,
    keptOf,
    mixedOf,
    proofOf,
    recordOf,
    trusted,
} from './drive/files-v4-testkit';
import {
    checkedHistoryList,
    checkedHistoryListV2,
    historyListBy,
    listedVersion,
    signHistoryList,
} from './drive/history';
import { halfId, packRecordSignature, type RecordSignature } from './drive/record-signature';
import { lineOn } from './drive/ring';
import { createSignedUpload, isOwnRow } from './drive/signed-upload';
import { leavesOpen, versionTwoIntegrity } from './drive/row-verdict';
import {
    keptIntegrity,
    mixedIntegrity,
    recordIntegrity,
    recordOfRow,
    recordStatement,
    wholeIntegrity,
    type TrustedWriter,
} from './drive/signed-records';
import {
    carryShares,
    checkRecordAsGrantee,
    granteeKeysDigest,
    linkGrantee,
    markAfterRead,
    readFamilyShares,
    repairFamilyShares,
    replaceFamilyShares,
    rostersOnChain,
    shareRecordDigest,
    signShareRecord,
    verifyFamilyShares,
    verifyShareRecord,
    writeFamilyShares,
    type RecordVerdict,
    type VerifiedFamilyShares,
} from './groups/family-shares';
import {
    checkNextTakeover,
    groupVerdictOf,
    groupVersionTwoIntegrity,
    groupWriterTrust,
    nextRoster,
    type AcceptedRosters,
} from './groups/group-trust';
import { groupKeptIntegrity } from './groups/kept-records';
import { keptWriter, versionItHolds } from './groups/kept-writer';
import { remembered, replacementsOf } from './groups/succession-path';
import {
    acceptedOf,
    acceptedTo,
    AREA,
    areaKeyAt,
    GROUP,
    groupKeyAt,
    history,
    mlDsaKeysOf,
    NODE,
    OTHER_AREA,
    person,
    rootKeyAt,
    succeed,
    type Person,
} from './groups/group-testkit';
import { replaceKeys, upgrade } from './groups/family-v3-testkit';
import { rosterDigest, signGroupTakeover, type Roster } from './groups/groups';
import {
    invitationEmailDigest,
    invitedRolesOn,
    rolesAskedFor,
    signInvitation,
} from './groups/invitation';
import { signIdentity, verifyIdentitySignature } from './primitives/identity-signatures';
import { decode, encode } from './primitives/keys';
import { mlDsaKeypair } from './primitives/pq';
import { mlDsa87Keypair } from './primitives/pq-v3';
import { changedWhileAsked } from './primitives/reused-buffer-testkit';
import {
    batchRoot,
    batchTree,
    signBatch,
    verifyBatch,
    type Writer,
} from './primitives/signature-batch';
import {
    digest,
    integrityOf,
    metadataStatement,
    rekeyerIntegrityOf,
    signHybrid,
    signStatement,
    verifyHybrid,
    verifyStatement,
    withSigningKeys,
} from './primitives/signatures';
import { signHybridV3, verifyHybridV3 } from './primitives/signatures-v3';
import { createIdentityV3, publicIdentityV3, replaceIdentityV3 } from './account/identity-v3';
import { nextGuardEntry, pinKeysOfServed } from './trust/pins';
import { keysOfPin, pairsOf } from './trust/writer-keys';

/*
 * What an async function was asked is what it was handed when it was called. Whoever calls may use its
 * buffers and objects again while the answer is awaited, so a function that reads one after its first
 * await may check one thing and answer about another. Each exported one is run here with everything it was
 * handed changed as it first waits (changedWhileAsked), and has to answer as if nothing had been.
 *
 * A new one belongs in the table: the last test here fails until it is.
 */
type Asked = () => Promise<void>;
/* `read`: what counts of an answer. It has to be a yes: a refusal would be the same whatever was changed. */
async function ask<Inputs extends unknown[], T>(
    run: (...inputs: Inputs) => Promise<T>,
    inputs: Inputs,
    read: (answer: T) => unknown = (answer) => answer,
) {
    const calm = await read(await sameRandom(() => run(...inputs)));
    expect(calm).toBeTruthy();
    const asked = await sameRandom(() => changedWhileAsked(inputs, run));
    expect(await read(asked)).toEqual(calm);
}
/* An ML-DSA signature has random bytes in it: the same ones each time, so that two over the same are the same. */
async function sameRandom<T>(run: () => Promise<T>) {
    let next = 0;
    const spy = vi.spyOn(crypto, 'getRandomValues').mockImplementation((into) => {
        const { buffer, byteOffset, byteLength } = into as Uint8Array;
        for (let at = 0; at < byteLength; at++)
            new Uint8Array(buffer, byteOffset)[at] = next++ & 0xff;
        return into;
    });
    try {
        return await run();
    } finally {
        spy.mockRestore();
    }
}

const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));
const uuid = (digit: number) => `0190a8c0-${`${digit}`.repeat(4)}-4111-8111-111111111111`;
const at = { workspaceId: uuid(1), linkId: uuid(2), generation: 2 };
const [message, secret, challenge] = [random(90), random(32), random(32)];

let link: Awaited<ReturnType<typeof linkWritingKeys>>;
/* An identity of either version. */
let signers: {
    signer: Person['signer'];
    keys: { signingPublicKey: Uint8Array; mlDsaPublicKey: Uint8Array };
}[];
let maker: Person;
let friend: Person;
let leaver: Person;
let chain: AcceptedRosters;
let rosters: Map<number, Roster>;
beforeAll(async () => {
    [maker, friend, leaver] = [await person(1), await person(3), await person(4)];
    link = await linkWritingKeys(random(32), random(32), at);
    signers = [mlDsaKeypair(random(32)), mlDsa87Keypair(random(32))].map((lattice) => ({
        signer: { signingKey: maker.signer.signingKey, mlDsaSecretKey: lattice.secretKey },
        keys: {
            signingPublicKey: decode(maker.served.signingPublicKey),
            mlDsaPublicKey: lattice.publicKey,
        },
    }));
    const family = await history('family', { format: 3 });
    family.policies = [{ name: 'sharing', value: 'everyone' }];
    for (let version = 1; version <= 2; version++)
        await family.roster(maker, [maker.entry(['billing', 'members'])]);
    chain = await acceptedTo(family, 2, [maker]);
    rosters = await rostersOnChain(chain, served(family));
});
/* A family whose list names the friend as its stand-in, and what they sign to take over. */
async function naming() {
    const family = await history('family', { format: 3 });
    family.policies = [{ name: 'standIn', value: friend.userId }];
    await family.roster(maker, [maker.entry(['billing', 'members']), friend.entry([])]);
    return family;
}
async function takingOver(
    family: Awaited<ReturnType<typeof history>>,
): Promise<Parameters<typeof signGroupTakeover>> {
    const [old, next] = [family.keys[0]!.publicKey, await groupKeyAt(2)];
    const says = {
        groupId: family.groupId,
        oldVersion: 1,
        newVersion: 2,
        oldEd25519PublicKey: old.ed25519PublicKey,
        oldMlDsaPublicKey: old.mlDsaPublicKey,
        newEd25519PublicKey: next.publicKey.ed25519PublicKey,
        newMlDsaPublicKey: next.publicKey.mlDsaPublicKey,
        lastRosterVersion: 1,
        lastRosterDigest: await rosterDigest(family.rosters[0]!.statement),
        signerUserId: friend.userId,
    };
    return [says, next, friend.signer];
}
const served = (of: Awaited<ReturnType<typeof history>>) =>
    of.rosters.map((roster) => encode(roster.statement));
const publicKeys = () => ({
    signingPublicKey: link.signingPublicKey,
    mlDsaPublicKey: link.mlDsaPublicKey,
});

/* What the maker of a link in My files says, on version 3. */
const word = { ...at, nodeId: uuid(4), keyEpoch: 9, granterUserId: uuid(3), granterKeyVersion: 3 };
const spoken = async () => ({
    word,
    keys: publicKeys(),
    signature: await signLinkWord(word, link, signers[1]!.signer),
});
const byMaker = () => ({
    current: {
        writer: { kind: 'account' as const, userId: uuid(3), keyVersion: 3 },
        ...signers[1]!.keys,
    },
    retired: [],
});
const makersContext = { ...at, userId: uuid(3), nodeId: uuid(4) };
const makersRecord = () => ({ secret: random(32), token: random(32), fromPassword: random(32) });
const familysLink = () => familyCase(linkCases.family.base, { name: '', opens: true });
const documentAt = { workspaceId: AREA, kind: 'add-links', version: 4 };
const nameContext = { ...at, nodeId: uuid(4), versionId: uuid(5), objectId: uuid(6) };

/* The list of a file's past key, signed by the maker. */
async function pastList(version: 1 | 2) {
    const { signer, keys } = signers[1]!;
    const list = {
        version,
        workspaceId: uuid(1),
        nodeId: uuid(2),
        closes: { key: random(16) },
        signer: { userId: uuid(3), keyVersion: 4 },
    };
    const listed = random(64);
    const sum = new Uint8Array(await crypto.subtle.digest('SHA-256', listed));
    const signed = await signHistoryList(list, 2, sum, signer.signingKey);
    return { list, listed, sum, key: keys.signingPublicKey, ...signed };
}

/* A share, and a link that edits, from the family's folder. */
const friendsKeys = () => ({
    encryptionPublicKey: decode(friend.served.encryptionPublicKey, 32),
    kemPublicKey: friend.kemPublicKey,
});
const said = async () => ({
    workspaceId: AREA,
    nodeId: NODE,
    grantee: friend.userId,
    granteeKeyDigest: await granteeKeysDigest(friendsKeys()),
    role: 'viewer' as const,
    granterUserId: maker.userId,
});
const share = async () => signShareRecord(chain, await said(), maker.signer, maker.mlDsaPublicKey);
const linkKeys = 'a'.repeat(42) + 'A';
const linkRecord = async () =>
    signShareRecord(
        chain,
        {
            ...(await said()),
            grantee: linkGrantee(at.linkId),
            granteeKeyDigest: linkKeys,
            role: 'editor',
        },
        maker.signer,
        maker.mlDsaPublicKey,
    );
const onList = async (record: { statement: string }, grantee: string) => ({
    digest: await shareRecordDigest(decode(record.statement)),
    nodeId: NODE,
    grantee,
});
const writer = () => ({
    chain,
    workspaceId: AREA,
    writerUserId: maker.userId,
    signer: maker.signer,
    signerMlDsaPublicKey: maker.mlDsaPublicKey,
});
/* What a device keeps that saw `list`, as document 1, under the member list before the present one too. */
const markOf = (list: VerifiedFamilyShares) => {
    const seen = { ...list, documentVersion: 1 };
    return markAfterRead(markAfterRead(null, rosters.get(1)!, seen), chain.roster, seen);
};
const listWith = async (entries: Awaited<ReturnType<typeof onList>>[]) =>
    writeFamilyShares({ ...writer(), current: null, entries });

/* One of the shared cases with every half there and good. */
const record = (name = 'a file, both halves good') => {
    const {
        signed,
        as,
        signature,
        proof,
        trusted: by,
    } = cases.records.find((one) => one.name === name)!;
    return [recordOf(signed), asOf(as), bytes(signature), proofOf(proof), trusted(by)] as const;
};
const kept = (name: string) => keptOf(cases.kept.find((one) => one.name === name)!);
const signedBy = { kind: 'account' as const, userId: uuid(3), keyVersion: 3 };
const batch = () => [message, random(40), random(50)];

/* What a family says of a member with these keys. */
const memberWith = (by: TrustedWriter | null) => {
    const ids = [by!.current, ...by!.retired].map(({ writer, ...keys }) => ({
        keyVersion: writer.kind === 'account' ? writer.keyVersion : 0,
        signingPublicKey: encode(keys.signingPublicKey),
        mlDsaPublicKey: encode(keys.mlDsaPublicKey),
    }));
    const [current, ...retired] = ids.map((keys) => decode(keys.signingPublicKey));
    return {
        trust: 'roster' as const,
        via: uuid(8),
        followed: null,
        linksLoaded: true,
        signer: { current: current!, retired },
        keys: { current: ids[0]!, retired: ids.slice(1) },
    };
};
/* A row's signature of version 2 as it is kept. */
const packed = (signature: Uint8Array, writer: Writer, over: Partial<RecordSignature> = {}) => {
    if (writer.kind !== 'account') throw new Error('Not this case.');
    return packRecordSignature({
        form: 'written',
        writer: 'account',
        version: writer.keyVersion,
        linkId: null,
        originVersion: null,
        held: false,
        signature,
        ...over,
    });
};
const idOf = (writer: Writer) => (writer.kind === 'account' ? writer.userId : null);
const replacedOnce = async () => {
    const [root, userId] = [random(32), uuid(6)];
    const old = await createIdentityV3(root, userId);
    const { identity, link: next } = await replaceIdentityV3(root, userId, old);
    const links = [{ kind: 'replacement' as const, ...next }];
    return { userId, now: publicIdentityV3(identity), links };
};

/* A small file in suite 4, with a thumbnail, and its list as a reader holds it. */
const fileAt = { workspaceId: uuid(1), nodeId: uuid(2), versionId: uuid(3), objectId: uuid(4) };
async function aSignedFile() {
    const nodeKey = random(32);
    const file = await signedFile(fileAt, nodeKey, random(900), random(300));
    const checked = (await hashesOf(file.content, file.hashes, file.root))!;
    return { ...file, nodeKey, checked };
}

const TABLE: Record<string, Record<string, Asked>> = {
    'drive/signed-upload': {
        isOwnRow: async () => {
            const { envelope, root, nodeKey } = await aSignedFile();
            const { current } = byMaker();
            const statement = { ...fileAt, contentSuite: 4 };
            const said = recordStatement(
                recordOfRow('version', statement, decode(envelope), root),
                { form: 'written', writer: current.writer },
            );
            const signature = await signStatement(await said, signers[1]!.signer.signingKey);
            const row = {
                statement,
                envelope,
                contentRoot: root,
                signer: current.writer.userId,
                signature: encode(packed(signature, current.writer)),
                plaintextSize: 900,
            };
            await ask(isOwnRow, [row, nodeKey, current]);
        },
    },
    'drive/stored-content': {
        openVersionRecord: async () => {
            const { envelope, nodeKey } = await aSignedFile();
            await ask(openVersionRecord, [decode(envelope), nodeKey, { ...fileAt, suite: 4 }]);
        },
        sealVersionRecord: async () => {
            const { content, nodeKey } = await aSignedFile();
            await ask(sealVersionRecord, [content, nodeKey, fileAt]);
        },
        hashesOf: async () => {
            const { content, hashes, root } = await aSignedFile();
            await ask(hashesOf, [content, hashes, root], (list) => list !== null);
        },
        openChunk: async () => {
            const { content, checked, object } = await aSignedFile();
            // The part itself is handed over, so each of the two gets its own.
            await ask(
                (file: StoredContent, index: number) =>
                    openChunk(file, checked, index, object.slice()),
                [content, 0],
            );
            // What its caller does with the buffer once it was handed over changes nothing, in an older suite either.
            const older = { ...content, suite: 3, thumbnailBytes: 0 };
            const plain = random(contentLength(3, content.plaintextSize, 0));
            const ctx = { ...older, index: 0, chunkCount: 1 };
            const sealed = await encryptChunk(plain, older.contentKey, older.contentNonce, ctx);
            const room = new Uint8Array(sealed.length + 8);
            room.set(sealed, 8);
            for (const part of [sealed, room.subarray(8)]) {
                const opening = openChunk(older, null, 0, part);
                // Nothing is left in it, or what is left is the caller's own again.
                if (part.length) part.fill(0);
                expect(await opening).toEqual(plain);
            }
        },
        openThumbnail: async () => {
            const { content, object } = await aSignedFile();
            await ask(openThumbnail, [content, object]);
        },
        opensLastChunk: async () => {
            const { content, object } = await aSignedFile();
            await ask(opensLastChunk, [content, object]);
        },
    },
    'primitives/signatures': {
        digest: () => ask(digest, [message]),
        signStatement: () => ask(signStatement, [message, signers[0]!.signer.signingKey]),
        verifyStatement: async () => {
            const { signer, keys } = signers[0]!;
            const signature = await signStatement(message, signer.signingKey);
            await ask(verifyStatement, [message, signature, keys.signingPublicKey]);
        },
        integrityOf: async () => {
            const { signer, keys } = signers[0]!;
            const signature = await signStatement(message, signer.signingKey);
            const said = message.slice();
            const forms = async () => ({ ordinary: said, saved: said, resealed: said });
            const by = { current: random(32), retired: [keys.signingPublicKey] };
            await ask(
                (given: Uint8Array, known: typeof by) => integrityOf(forms, given, known),
                [signature, by],
                (verdict) => verdict === 'retired-key',
            );
            // The keys that never signed version 1 by themselves: changed, they would let this one hold.
            await ask(
                (onlyVersion2: Uint8Array[]) =>
                    integrityOf(forms, signature, {
                        current: keys.signingPublicKey,
                        retired: [],
                        onlyVersion2,
                    }),
                [[keys.signingPublicKey.slice()]],
                (verdict) => verdict === 'bad-signature',
            );
        },
        rekeyerIntegrityOf: async () => {
            const { signer, keys } = signers[0]!;
            const signature = await signStatement(message, signer.signingKey);
            const by = { current: random(32), retired: [keys.signingPublicKey] };
            const said = message.slice();
            await ask(
                (given: Uint8Array, known: typeof by) =>
                    rekeyerIntegrityOf(async () => said, given, known, false),
                [signature, by],
                (verdict) => verdict === 'retired-key',
            );
        },
        signHybrid: () => ask(signHybrid, [message, signers[0]!.signer]),
        verifyHybrid: async () => {
            const { signer, keys } = signers[0]!;
            await ask(verifyHybrid, [message, await signHybrid(message, signer), keys]);
        },
        withSigningKeys: () =>
            ask(
                (keys: Person['signer']) =>
                    withSigningKeys(keys, async (own) => {
                        await digest(message);
                        return encode(own.signingKey) + encode(own.mlDsaSecretKey);
                    }),
                [signers[0]!.signer],
            ),
    },
    'primitives/signatures-v3': {
        signHybridV3: () => ask(signHybridV3, [message, signers[1]!.signer]),
        verifyHybridV3: async () => {
            const { signer, keys } = signers[1]!;
            await ask(verifyHybridV3, [message, await signHybridV3(message, signer), keys]);
        },
    },
    'primitives/identity-signatures': {
        signIdentity: async () => {
            for (const { signer } of signers) await ask(signIdentity, [message, signer]);
        },
        verifyIdentitySignature: async () => {
            for (const { signer, keys } of signers) {
                const signature = await signIdentity(message, signer);
                await ask(verifyIdentitySignature, [message, signature, keys]);
            }
        },
    },
    'primitives/signature-batch': {
        batchTree: () => ask(batchTree, [batch()]),
        batchRoot: async () => {
            const { places } = await batchTree(batch());
            await ask(batchRoot, [message, places[0]!]);
        },
        signBatch: () => ask(signBatch, [batch(), signedBy, signers[1]!.signer.mlDsaSecretKey]),
        verifyBatch: async () => {
            const { signer, keys } = signers[1]!;
            const { signature, places } = await signBatch(batch(), signedBy, signer.mlDsaSecretKey);
            const proof = { ...places[0]!, signature };
            await ask(verifyBatch, [message, proof, signedBy, keys.mlDsaPublicKey]);
        },
    },
    'drive/record-signature': {
        halfId: () => ask(halfId, [new Uint8Array(64).fill(7)], encode),
    },
    'drive/row-verdict': {
        leavesOpen: () => {
            const signature = encode(packed(random(64), signedBy));
            return ask(leavesOpen, ['unchecked', [signature], async () => 'verified']);
        },
        versionTwoIntegrity: () => {
            const [signed, { form, writer: by }, signature, proof, trusted] =
                record('both halves good');
            if (by.kind !== 'account' || form === 'rekeyed') throw new Error('Not this case.');
            const packed = packRecordSignature({
                form,
                writer: by.kind,
                version: by.keyVersion,
                linkId: null,
                originVersion: null,
                held: false,
                signature: signature!,
            });
            return ask(
                versionTwoIntegrity,
                [{ signed, signerId: by.userId, signature: packed, proof }, { writer: trusted }],
                (verdict) => verdict === 'verified',
            );
        },
    },
    'trust/pins': {
        nextGuardEntry: async () => {
            const [root, userId] = [random(32), uuid(6)];
            const old = await createIdentityV3(root, userId);
            const { identity } = await replaceIdentityV3(root, userId, old);
            const pinOf = async (keys: ReturnType<typeof publicIdentityV3>) => ({
                ...(await pinKeysOfServed(keys, 'verified')),
                onlyVersion2: [keys.signingPublicKey],
            });
            const before = await nextGuardEntry(null, await pinOf(publicIdentityV3(old)));
            const earlier = { ...before, previousSigningKeys: [encode(random(32))] };
            await ask(nextGuardEntry, [earlier, await pinOf(publicIdentityV3(identity))]);
        },
    },
    'trust/writer-keys': {
        keysOfPin: async () => {
            const { userId, now, links } = await replacedOnce();
            const pin = { ...(await pinKeysOfServed(now, 'verified')), replacedKeys: [] };
            await ask(
                keysOfPin,
                [userId, pin, { mlDsaPublicKey: now.mlDsaPublicKey, links }],
                (known) => known?.retired.length === 1 && known,
            );
        },
        pairsOf: async () => {
            const [root, userId] = [random(32), uuid(6)];
            const old = await createIdentityV3(root, userId);
            const { identity, link: next } = await replaceIdentityV3(root, userId, old);
            const now = publicIdentityV3(identity);
            await ask(
                pairsOf,
                [
                    userId,
                    { ...(await pinKeysOfServed(now, 'verified')), replacedKeys: [] },
                    {
                        id: userId,
                        mlDsaPublicKey: now.mlDsaPublicKey,
                        links: [{ kind: 'replacement', ...next }],
                    },
                ],
                ({ current, retired }) => current && retired.length === 1,
            );
        },
    },
    'drive/signed-records': {
        recordStatement: async () => {
            await ask(recordStatement, [record()[0], record()[1]]);
            const [{ signed, writer: by, origin }] = kept('a name, everything good');
            await ask(recordStatement, [signed, { form: 'rekeyed', writer: by, origin }]);
        },
        recordIntegrity: async () => {
            const [signed, as, signature, , by] = record();
            const inputs = [signed, as, signature, by] as Parameters<typeof recordIntegrity>;
            await ask(recordIntegrity, inputs, (verdict) => verdict === 'verified');
        },
        wholeIntegrity: () =>
            ask(wholeIntegrity, [...record()], (verdict) => verdict === 'verified'),
        keptIntegrity: async () => {
            for (const name of [
                'a name, everything good',
                'a file, everything good',
                'a name, signed in version 1',
            ])
                await ask(
                    keptIntegrity,
                    [...kept(name)],
                    ({ origin, rekeyer }) => origin === 'verified' && rekeyer === 'verified',
                );
        },
        mixedIntegrity: async () => {
            for (const name of ['a name, everything good', 'a file, everything good'])
                await ask(
                    mixedIntegrity,
                    [...mixedOf(cases.mixed.find((one) => one.name === name)!)],
                    ({ origin, rekeyer }) => origin === 'verified' && rekeyer === 'verified',
                );
        },
    },
    'drive/history': {
        listedVersion: () =>
            ask(listedVersion, [
                2,
                {
                    versionId: uuid(1),
                    objectId: uuid(2),
                    contentSuite: 3,
                    contentKeyEnvelope: random(72),
                    bytes: 'unread',
                    signerId: uuid(3),
                    signature: random(64),
                    rekeySignature: null,
                },
            ]),
        signHistoryList: async () => {
            const { list, sum } = await pastList(1);
            await ask(signHistoryList, [list, 2, sum, signers[1]!.signer.signingKey]);
        },
        checkedHistoryList: async () => {
            const { list, listed, signature, key } = await pastList(1);
            await ask(checkedHistoryList, [list, listed, signature, key]);
        },
        historyListBy: async () => {
            const { list, listed, signature, key } = await pastList(1);
            const signer = { keys: [random(32), key], linksLoaded: true };
            await ask(historyListBy, [list, listed, signature, signer]);
        },
        checkedHistoryListV2: async () => {
            const { signer, keys } = signers[1]!;
            const { list, listed, signature, statement } = await pastList(2);
            const writer: Writer = { kind: 'account', ...list.signer };
            const batch = await signBatch([statement], writer, signer.mlDsaSecretKey);
            const proof = { ...batch.places[0]!, signature: batch.signature };
            await ask(
                checkedHistoryListV2,
                [list, listed, signature, proof, { writer, ...keys }],
                (held) => held instanceof Uint8Array && encode(held),
            );
        },
    },
    'drive/ring': {
        lineOn: async () => {
            const version = {
                id: uuid(1),
                objectId: uuid(2),
                contentSuite: 3,
                contentKeyEnvelope: encode(random(72)),
                plaintextSize: null,
                signer: uuid(3),
                signature: encode(random(64)),
                rekey: null,
            };
            for (const listVersion of [1, 2] as const) await ask(lineOn, [version, listVersion]);
        },
    },
    'drive/add-files': {
        addFilesPin: () =>
            ask(addFilesPin, [
                at.linkId,
                { groupId: uuid(7), groupKeyVersion: 3, groupKeyDigest: 'a'.repeat(42) + 'A' },
            ]),
        openRecordsSeed: async () => {
            const [settingsKey, mine] = [random(32), { ...at, userId: uuid(3), nodeId: uuid(4) }];
            const [seed, blind, token] = [random(32), random(32), random(32)];
            const whole = { seed, blind, token, fromPassword: random(32), pin: random(32) };
            const context: MakerContext = mine;
            for (const sealed of [
                await sealMakerRecord(whole, settingsKey, context),
                await sealRecordBefore(whole, settingsKey, context),
            ])
                await ask(openRecordsSeed, [sealed, settingsKey, context]);
        },
        sentFileIds: () => ask(sentFileIds, [random(32), { ...at, objectId: uuid(6) }]),
    },
    'drive/drive': {
        sealDocumentText: () =>
            ask(sealDocumentText, ['{"links":{}}', secret, documentAt], (sealed) =>
                openDocumentText(sealed, secret, documentAt),
            ),
        openDocumentText: async () => {
            const sealed = await sealDocumentText('{"links":{}}', secret, documentAt);
            await ask(openDocumentText, [sealed, secret, documentAt]);
        },
    },
    'drive/link-writer': {
        linkWritingKeys: () => ask(linkWritingKeys, [secret, random(32), at]),
        linkKeysDigest: () => ask(linkKeysDigest, [publicKeys(), at]),
        linkWordStatement: () => ask(linkWordStatement, [word, publicKeys()]),
        signLinkWord: () => ask(signLinkWord, [word, publicKeys(), signers[1]!.signer]),
        vouchedByMaker: async () => ask(vouchedByMaker, [await spoken(), byMaker()]),
        vouchedByFamily: async () => {
            const verdict: RecordVerdict = {
                ok: true,
                digest: '',
                record: {
                    ...(await said()),
                    groupId: uuid(7),
                    workspaceId: at.workspaceId,
                    grantee: linkGrantee(at.linkId),
                    granteeKeyDigest: await linkKeysDigest(link, at),
                    role: 'editor',
                    granterKeyVersion: 1,
                    rosterVersion: 1,
                },
            };
            const ended = { listed: false, lastKeyEpoch: 4 } as const;
            await ask(vouchedByFamily, [{ at, keys: publicKeys() }, verdict, ended]);
        },
        signLinkTicket: () => ask(signLinkTicket, [link, at, challenge]),
        verifyLinkTicket: async () => {
            const ticket = await signLinkTicket(link, at, challenge);
            await ask(verifyLinkTicket, [publicKeys(), at, challenge, ticket]);
        },
        sealLinkWriterRecord: () =>
            ask(sealLinkWriterRecord, [makersRecord(), secret, makersContext], (sealed) =>
                openLinkWriterRecord(sealed, secret, makersContext),
            ),
        openLinkWriterRecord: async () => {
            const sealed = await sealLinkWriterRecord(makersRecord(), secret, makersContext);
            await ask(openLinkWriterRecord, [sealed, secret, makersContext]);
        },
        sealFamilyLinkRecord: async () => {
            const { sealed, contents, vouching } = await familysLink();
            const areaKey = filled(sealed.areaKey);
            await ask(sealFamilyLinkRecord, [contents, areaKey, sealed], (envelope) =>
                openFamilyLinkRecord(envelope, areaKey, sealed, vouching),
            );
        },
        openFamilyLinkRecord: async () => {
            const { sealed, contents, vouching } = await familysLink();
            const areaKey = filled(sealed.areaKey);
            const envelope = await sealFamilyLinkRecord(contents, areaKey, sealed);
            await ask(openFamilyLinkRecord, [envelope, areaKey, sealed, vouching]);
        },
        sealWriterName: () =>
            ask(sealWriterName, ['Erik', secret, nameContext], (sealed) =>
                openWriterName(sealed, secret, nameContext),
            ),
        openWriterName: async () => {
            const sealed = await sealWriterName('Erik', secret, nameContext);
            await ask(openWriterName, [sealed, secret, nameContext]);
        },
    },
    'groups/groups': {
        signGroupTakeover: async () => ask(signGroupTakeover, await takingOver(await naming())),
    },
    'groups/succession-path': {
        remembered: () => ask(remembered, [new Map(), ['a', 1], async () => true]),
        replacementsOf: async () => {
            const { userId, now, links } = await replacedOnce();
            await ask(
                replacementsOf,
                [userId, [now.signingPublicKey], links, new Map()],
                (held) => held.length === 1 && held,
            );
        },
    },
    'groups/kept-records': {
        groupKeptIntegrity: async () => {
            const [row, nodeKey, by] = kept('a name, everything good');
            const { signed, writer, signature, origin, form, proofs } = row;
            if (signed.record !== 'metadata' || !form || proofs === 'not asked')
                throw new Error('Not this case.');
            const { keyEpoch, held, ...rest } = origin;
            const originVersion = origin.writer.kind === 'account' ? origin.writer.keyVersion : 0;
            const halves = new Map(
                [
                    [signature!, proofs.rekeyer!] as const,
                    [origin.signature, proofs.origin!] as const,
                ].map(([half, proof]) => [encode(half), proof]),
            );
            const record = {
                record: signed.record,
                statement: signed.statement,
                envelope: signed.envelope,
                keyEpoch,
                origin: {
                    envelope: rest.envelope,
                    keyEnvelope: rest.keyEnvelope,
                    signerId: idOf(origin.writer),
                    signature: packed(origin.signature, origin.writer, { form }),
                },
                rekeySignature: packed(signature!, writer, {
                    form: 'rekeyed',
                    originVersion,
                    held,
                }),
            };
            const named = {
                rekeyer: { trust: memberWith(by!.rekeyer), personal: null },
                origin: { trust: memberWith(by!.origin), personal: null },
            };
            const proofFor = (half: Uint8Array) => halves.get(encode(half)) ?? null;
            await ask(
                groupKeptIntegrity,
                [record, nodeKey, idOf(writer), named, proofFor],
                (said) => said.origin.integrity === 'verified' && said.bound && said,
            );
        },
    },
    'groups/kept-writer': {
        keptWriter: async () => {
            const [signed, { writer }, signature, , by] = record();
            if (writer.kind !== 'account') throw new Error('Not this case.');
            const own = { signerId: writer.userId, signature: packed(signature!, writer) };
            const keys = {
                keyVersion: writer.keyVersion,
                signingPublicKey: encode(by!.current.signingPublicKey),
                mlDsaPublicKey: encode(by!.current.mlDsaPublicKey),
            };
            const known = {
                signer: { current: by!.current.signingPublicKey, retired: [] },
                keys: { current: keys, retired: [] },
            };
            await ask(keptWriter, [signed, own, async () => known], (said) => said?.held && said);
        },
        versionItHolds: async () => {
            const pair = sodium.crypto_sign_keypair();
            const statement = {
                workspaceId: uuid(1),
                nodeId: uuid(2),
                kind: 'file' as const,
                metadataVersion: 1,
            };
            const envelope = random(80);
            const signature = sodium.crypto_sign_detached(
                await metadataStatement(statement, envelope),
                pair.privateKey,
            );
            const keys = {
                keyVersion: 3,
                signingPublicKey: encode(pair.publicKey),
                mlDsaPublicKey: null,
            };
            await ask(versionItHolds, [
                { record: 'metadata' as const, statement, envelope },
                signature,
                { signer: { current: pair.publicKey, retired: [], onlyVersion2: [] } },
                { current: keys, retired: [] },
            ]);
        },
    },
    'groups/group-trust': {
        groupVerdictOf: () =>
            ask(
                groupVerdictOf,
                [memberWith(record()[4]), true, async () => 'verified' as const],
                (said) => said.via && said,
            ),
        groupVersionTwoIntegrity: async () => {
            const [signed, { writer }, signature, proof, by] = record('both halves good');
            const row = {
                signed,
                signerId: idOf(writer),
                signature: packed(signature!, writer),
                proof,
            };
            const known = memberWith(by);
            for (const inputs of [
                [row, known, null],
                [row, { trust: 'outside' }, known],
            ] as Parameters<typeof groupVersionTwoIntegrity>[])
                await ask(
                    groupVersionTwoIntegrity,
                    inputs,
                    (said) => said.integrity === 'verified' && said,
                );
        },
        // Whose keys a record's writer has: by the list, a link past it and their own word for the keys.
        groupWriterTrust: async () => {
            const { next: upgraded, link: first } = await upgrade(friend);
            const { next, link: step } = await replaceKeys(upgraded);
            const family = await history();
            await family.roster(maker, [maker.entry(['billing', 'members']), upgraded.entry([])]);
            const input = {
                groupId: GROUP,
                areas: { [AREA]: 1 },
                reading: {
                    status: 'accepted' as const,
                    chain: await acceptedOf(family, [maker, upgraded]),
                },
                workspaceId: AREA,
                writerUserId: friend.userId,
                pinned: null,
                onlyVersion2: [random(32)],
                served: next.served,
                links: [first, step],
            };
            await ask(
                groupWriterTrust,
                [input],
                (said) => said.trust === 'roster' && said.keys?.retired.length === 1 && said,
            );
        },
        checkNextTakeover: async () => {
            const family = await naming();
            const head = await acceptedTo(family, 1, [maker]);
            const over = await takingOver(family);
            // On newer keys of theirs, or whose they are is not asked.
            const { next: newer } = await succeed(friend);
            family.keys.push(over[1]);
            family.policies = [{ name: 'standIn', value: 'none' }];
            await family.roster(friend, [
                maker.entry(['billing', 'members']),
                newer.entry(['members']),
            ]);
            await ask(checkNextTakeover, [
                head,
                await signGroupTakeover(...over),
                family.rosters[1]!,
                mlDsaKeysOf(maker, friend, newer),
                { [maker.userId]: [maker.served], [friend.userId]: [friend.served, newer.served] },
            ]);
        },
        // Each of what the next list is made of: who signs it, the people, a policy, whether the
        // stand-in is dropped, a new folder's keys and a deleted folder.
        nextRoster: async () => {
            const family = await naming();
            const people = family.statements[0]!.members;
            const head = await acceptedTo(family, 1, [maker]);
            const next = (options: Omit<Parameters<typeof nextRoster>[2], 'signerUserId'>) =>
                ask(nextRoster, [head, people, { signerUserId: maker.userId, ...options }]);
            await next({ dropStandIn: true });
            await next({ policies: { sharing: 'everyone' } });
            await next({
                areaKeys: [
                    {
                        workspaceId: OTHER_AREA,
                        workspaceKey: areaKeyAt(OTHER_AREA, 1),
                        rootKey: rootKeyAt(OTHER_AREA, 1),
                    },
                ],
                retireAreas: [AREA],
            });
        },
    },
    'groups/family-shares': {
        granteeKeysDigest: () => ask(granteeKeysDigest, [friendsKeys()]),
        shareRecordDigest: () => ask(shareRecordDigest, [message]),
        signShareRecord: async () =>
            ask(signShareRecord, [chain, await said(), maker.signer, maker.mlDsaPublicKey]),
        rostersOnChain: async () => {
            const family = await history('family', { format: 3 });
            for (let version = 1; version <= 3; version++)
                await family.roster(maker, [maker.entry(['billing', 'members'])]);
            const head = await acceptedTo(family, 3, [maker]);
            await ask(rostersOnChain, [head, served(family)], (found) => {
                expect(found.size).toBe(3);
                return found;
            });
        },
        verifyShareRecord: async () => {
            const expected = { workspaceId: AREA, nodeId: NODE };
            for (const [signed, expect] of [
                [
                    await share(),
                    { ...expected, grantee: friend.userId, granteeKeys: friendsKeys() },
                ],
                [
                    await linkRecord(),
                    {
                        ...expected,
                        grantee: linkGrantee(at.linkId),
                        granteeKeys: null,
                        linkKeys,
                    },
                ],
            ] as const)
                await ask(
                    verifyShareRecord,
                    [{ chain, rosters, signed, expect }],
                    (verdict) => verdict.ok && verdict,
                );
        },
        checkRecordAsGrantee: async () => {
            const sharer = {
                userId: maker.userId,
                signingPublicKey: decode(maker.served.signingPublicKey, 32),
                mlDsaPublicKey: maker.mlDsaPublicKey,
            };
            await ask(checkRecordAsGrantee, [
                {
                    signed: await share(),
                    sharer,
                    workspaceId: AREA,
                    nodeId: NODE,
                    granteeUserId: friend.userId,
                    granteeKeys: [
                        { encryptionPublicKey: random(32), kemPublicKey: friend.kemPublicKey },
                        friendsKeys(),
                    ],
                },
            ]);
        },
        writeFamilyShares: async () => {
            const { verified } = await listWith([]);
            const entries = [await onList(await share(), friend.userId)];
            const current = { ...verified, documentVersion: 5 };
            await ask(writeFamilyShares, [{ ...writer(), current, entries }]);
        },
        verifyFamilyShares: async () => {
            const { document } = await listWith([await onList(await share(), friend.userId)]);
            await ask(verifyFamilyShares, [
                { chain, rosters, workspaceId: AREA, document, documentVersion: 7 },
            ]);
        },
        readFamilyShares: async () => {
            const { document } = await listWith([]);
            await ask(
                readFamilyShares,
                [{ chain, rosters, workspaceId: AREA, document, documentVersion: 7 }],
                (list) => list !== 'unreadable' && list,
            );
        },
        replaceFamilyShares: async () => {
            const { verified } = await listWith([]);
            const mark = markOf(verified);
            // The first names the served envelope as what it follows, the second the newest in the mark.
            for (const version of [5, 1])
                await ask(replaceFamilyShares, [
                    { ...writer(), mark, served: { version, envelope: message } },
                ]);
        },
        repairFamilyShares: async () => {
            const entry = await onList(await share(), friend.userId);
            // Ended here: off the list, and named in the answer.
            const grantee = linkGrantee(at.linkId);
            const off = await onList(await linkRecord(), grantee);
            const entries = [entry, off];
            const first = (await listWith(entries)).verified;
            const mark = markOf(first);
            // The second version of a list that isn't the one this device saw.
            const other = (await listWith([])).verified;
            const next = await writeFamilyShares({ ...writer(), current: other, entries });
            const rival = { ...next.verified, documentVersion: 2 };
            const live = new Set(entries.map((one) => one.digest));
            const ended = [{ nodeId: NODE, grantee }];
            await ask(
                repairFamilyShares,
                [{ ...writer(), served: rival, mark, live, ended }],
                (repaired) =>
                    repaired &&
                    repaired.verified.list.entries.length === 1 &&
                    repaired.ended.length === 1 &&
                    repaired,
            );
        },
        carryShares: async () => {
            const [shared, edits] = [await share(), await linkRecord()];
            const { verified: list } = await listWith([
                await onList(shared, friend.userId),
                await onList(edits, linkGrantee(at.linkId)),
            ]);
            const items = [
                {
                    id: 'a link',
                    nodeId: NODE,
                    grantee: linkGrantee(at.linkId),
                    granteeKeys: null,
                    linkKeys,
                    record: edits,
                },
                {
                    id: 'a share',
                    nodeId: NODE,
                    grantee: friend.userId,
                    granteeKeys: friendsKeys(),
                    record: shared,
                },
            ];
            await ask(
                carryShares,
                [{ chain, rosters, workspaceId: AREA, list, mark: null, items }],
                (report) => report.carried.size === 2 && report,
            );
            // By somebody who has left since: carried by what this device saw listed before.
            const family = await history('family', { format: 3 });
            family.policies = [{ name: 'sharing', value: 'everyone' }];
            for (const status of ['active', 'left'] as const) {
                const since = status === 'left' ? 2 : 1;
                await family.roster(maker, [
                    maker.entry(['billing', 'members']),
                    leaver.entry([], since, status),
                ]);
            }
            const [before, after] = [
                await acceptedTo(family, 1, [maker, leaver]),
                await acceptedTo(family, 2, [maker, leaver]),
            ];
            const theirs = await signShareRecord(
                before,
                { ...(await said()), granterUserId: leaver.userId },
                leaver.signer,
                leaver.mlDsaPublicKey,
            );
            const { verified: seen } = await writeFamilyShares({
                ...writer(),
                chain: before,
                current: null,
                entries: [await onList(theirs, friend.userId)],
            });
            await ask(
                carryShares,
                [
                    {
                        chain: after,
                        rosters: await rostersOnChain(after, served(family)),
                        workspaceId: AREA,
                        list: seen,
                        mark: markAfterRead(null, before.roster, seen),
                        items: [{ ...items[1]!, record: theirs }],
                    },
                ],
                (report) => report.carried.size === 1 && report.fromRemoved === 0 && report,
            );
        },
    },
    'groups/invitation': {
        invitedRolesOn: async () => {
            const maya = await person(1);
            const { next, link } = await upgrade(maya);
            const family = await history('family', { format: 3 });
            await family.roster(maya, [maya.entry(['billing', 'members'])]);
            await family.roster(next, [next.entry(['billing', 'members'])]);
            const expected = { email: 'kim@example.com', invitationId: NODE, now: 1 };
            const invited = (by: Person) => invitationBy(by, expected.email);
            for (const [list, by] of [
                [1, next],
                [1, maya],
                [0, next],
            ] as const)
                await ask(invitedRolesOn, [
                    family.statements[list]!,
                    await invited(by),
                    next.mlDsaPublicKey,
                    { ...expected },
                    { ...link },
                ]);
        },
        rolesAskedFor: async () => {
            const email = 'kim@example.com';
            const signed = await invitationBy(await person(1), email);
            await ask(
                rolesAskedFor,
                [
                    {
                        ...signed,
                        signature: encode(signed.signature),
                        statement: encode(signed.statement),
                    },
                    { groupId: GROUP, invitationId: NODE, email },
                ],
                (roles) => roles.length === 1 && roles,
            );
        },
    },
};

/* `by`'s signed invitation of whoever has `email`, to manage the family. */
const invitationBy = async (by: Person, email: string) =>
    signInvitation(
        {
            groupId: GROUP,
            invitationId: NODE,
            emailDigest: await invitationEmailDigest(email),
            roles: ['members'],
            inviterUserId: by.userId,
            inviterKeyVersion: by.keyVersion,
            expiresAt: 10,
        },
        by.signer,
    );

/* Not held to it yet: they come in a change of their own, and nothing new goes here. */
const OWED: Record<string, string> = {
    'account/account-key-seal-server':
        'deriveAccountKeySealKey openSealedAccountKey sealWrappedAccountKey',
    'account/device-approval':
        'deviceStepCode deviceStepCommitment signDeviceStep signDeviceTurnOn turnOnCodeDigest',
    'account/device-identity':
        'attemptDigest createDeviceSigningKey deviceSessionStatement emailDigest signDeviceSession',
    'account/device-store': 'deriveStoreKey openStoreBytes sealStoreBytes',
    'account/device': 'createDeviceKey rememberAccountKey restoreAccountKey',
    'account/drafts': 'draftKey draftSlot draftWorkspaceTag openDraft sealDraft',
    'account/identity-halves': 'openHalf wrapHalf',
    'account/identity-v3':
        'completeIdentity createIdentityV3 followIdentityLinks missingSeeds openIdentityV3 openOwnIdentityKeys proveOwnIdentity replaceIdentityV3 rewrapIdentityV3 rewrapOwnIdentity upgradeSeeds upgradeToV3 verifyIdentityKeysV3 verifyLink verifyReplacementLink verifyServedContact verifyServedIdentity verifyUpgradeLink',
    'account/identity-wrap': 'identityWrappingKey',
    'account/identity':
        'createIdentity createSuccessor openIdentityEncryptionKey openIdentityKemKey openIdentityMlDsaKey openIdentitySigningKey rewrapIdentity upgradeIdentity verifyIdentityKeys verifyOwnIdentity verifySuccessionChain verifySuccessionConsent verifySuccessionLink',
    'account/recovery':
        'createRecovery openRecovery readRecoveryPhrase signRecoveryReset verifyRecoveryReset',
    'account/stash': 'deriveStashKey openStash sealStash',
    'account/two-step-server':
        'deriveTwoStepKey hashBackupCode openTotpSecret sealTotpSecret totpCode totpMatches twoStepKeyId',
    'account/two-step': 'recoveryStepKey signTwoStepPhrase stepTokenDigest verifyTwoStepPhrase',
    'drive/add-files':
        'addFilesKeys addFilesPass addFilesSecret linkTitleKey openAddFilesBox openDrop openLinkTitle openMakerRecord openTitleWithKey sealAddFilesBox sealDrop sealLinkTitle sealMakerRecord',
    'drive/content-root': 'checkedHashes chunkHash contentRoot',
    'drive/content-v4':
        'decryptSignedChunk decryptSignedThumbnail encryptSignedChunk encryptSignedThumbnail openSignedVersion sealSignedVersion',
    'drive/drive':
        'chunkDigest decryptChunk decryptThumbnail encryptChunk encryptThumbnail openContentKey openDocument openEnvelopeBytes openMetadata openNodeKey openOriginKey openPreviousRootKey openVersion openWithOriginKey originKeyContext rekeyEnvelope seal sealDocument sealMetadata sealVersion thumbnailKey wrapContentKey wrapNodeKey wrapOriginKey wrapPreviousRootKey',
    'drive/file-hash': 'chunkCheck chunkHash createFileHash createSentHash',
    'drive/files-v4-fixture': 'makeFilesV4 writerKeys',
    'drive/history': 'historyKeyId openHistoryEntry sealHistoryEntry',
    'drive/kept': 'judgeKept readName',
    'drive/link-note': 'openLinkNote sealLinkNote',
    'drive/links':
        'linkKeyFrom openLinkKey openLinkSecret passwordKey sealLinkKey sealLinkKeyWith sealLinkSecret',
    'drive/look': 'judgeLook',
    'drive/past-versions': 'openPastKey underPastKey',
    'drive/photo-index-seal': 'openPhotoIndex sealPhotoIndex',
    'drive/photo': 'openPhoto photoTagKey photoTaggedBefore refillPhoto sealPhoto',
    'drive/replaced-history': 'judgePast openPast',
    'drive/replaced': 'judgeReplaced',
    'drive/reports-v3': 'openReportKeyV3 sealReportKeyV3',
    'drive/reports': 'openReportKey openReportWithAny sealPageReport sealReportKey sealToOperators',
    'drive/ring': 'digestOf lineOf opensUnder rekeyRing',
    'drive/share-form': 'granterKeysFor openShareWithAny sealShareTo',
    'drive/shares-v3': 'openShareKeyV5 sealShareKeyV5',
    'drive/shares': 'openShareKey sealShareKey',
    'drive/store-read': 'readRange',
    'drive/stored-file': 'whichOpens',
    'drive/workspace':
        'createWorkspaceGrant grantAreaKey openAreaSelfGrant openWorkspaceKey rewrapAreaSelfGrant rewrapWorkspaceGrant',
    'groups/area-keys': 'areaKeyCommitment areaRootCommitment rowsAfter',
    'groups/entry-upgrade': 'entryAfterUpgrade entryBeforeUpgrade',
    'groups/group-trust-server': 'acceptStoredChain',
    'groups/group-trust':
        'acceptKept acceptRosters acceptStored checkNextRoster checkNextSuccession firstRoster foldInEntry groupIntegrityOf groupRekeyedIntegrityOf joinCode newRosterEntry ownEntry ownRosterEntry pairCodeAt pairCodeOf pinAfter pinHistoryOf servedIsEntry trustAsGroupDoes',
    'groups/groups':
        'areaGrantHolds areaGrantStatement areaRows checkAreaRoot groupFingerprint groupKeyDigest groupKeyPair groupKeySealHolds groupKeySealStatement groupWords memberRecipient memberSigner nextAreaKey openAreaGrant openEarlierAreaGrant openGroupKey rosterDigest sealAreaGrant sealGroupKey signGroup signGroupSuccession signRoster verifyGroup verifyMemberSignature',
    'groups/invitation':
        'checkInvitationForServer invitationEmailDigest invitedRoles signInvitation',
    'groups/outbox-upgrade': 'commitmentBeforeUpgrade',
    'groups/rotation-records': 'carryNode legacyRecord openVersionUnder rekeyNode rekeyRecord',
    'groups/session-groups':
        'admittedAt codeAt openDeviceRecord pairCode pairMatch rekeyOnly sealDeviceRecord sealKeptArea',
    'groups/succession-path': 'successionPath',
    'primitives/aead': 'decryptKey encryptKey',
    'primitives/fingerprint': 'fingerprint fingerprintOfKeys keyDigest',
    'primitives/hybrid': 'hybridKey hybridKeyWithSalt',
    'primitives/ids': 'checkId deriveId newId',
    'primitives/keys': 'wrappingKey',
    'primitives/sealing-v3':
        'openAnonymousV3 openV3 openV3Known sealAnonymousV3 sealBodyKey sealV3 sealedByV3',
    'primitives/sealing': 'openHybrid openHybridKnown sealHybrid',
    'primitives/signatures-v3':
        'keysStatementV3 replacementStatement signUpgrade upgradeStatement verifyUpgradeSignature',
    'primitives/signatures':
        'carryOrigin keysStatement metadataRekeyedStatement metadataResealedStatement metadataSavedStatement metadataStatement metadataStatementAs metadataStatements openOriginAs rekeyedChecks rekeyedIntegrityOf shareStatement successionConsentStatement successionStatement versionRekeyedStatement versionResealedStatement versionSavedStatement versionStatement versionStatementAs versionStatements',
    'trust/contact-guard': 'guardRowId openGuardRow sealGuardRow',
    'trust/contacts':
        'createSettingsKey hkdf openSettings openSettingsKey rewrapSettingsKey sealSettings',
    'trust/first-seen': 'firstSeenOfLegacy guardAgrees',
    'trust/pins':
        'entryCommitment keyCommitment pinKeysOfServed pinTrust pinVerified servedKeyDigest',
    'trust/record-acceptance': 'acceptFromRecord',
    'trust/rollback-marks':
        'openRollbackMarks rollbackMarksSlot sealRollbackMarks updateRollbackMarks',
    'trust/security': 'rewrapAccountKeys',
    'trust/settings-marks': 'settingsOpenFor',
};

describe.each(Object.entries(TABLE))('%s', (_, functions) => {
    it.each(Object.entries(functions))('%s goes by what it was handed', async (_, asked) => {
        await asked();
    });
});

/*
 * What every module of the package exports that answers later, as TypeScript's own checker sees it: a
 * function that hands on another's promise says so nowhere in its text. The checker's interface is called
 * unstable, and TypeScript is held to one version: if an upgrade moves it, this moves with it.
 */
function answeringLater() {
    const root = dirname(import.meta.dirname);
    const api = new API({ cwd: root });
    try {
        const config = `${root}/tsconfig.json`;
        const { checker, program } = api
            .updateSnapshot({ openProjects: [config] })
            .getProject(config)!;
        const later = (type: Type | undefined): boolean =>
            !!type &&
            (type.isUnionType()
                ? type.getTypes().some(later)
                : /^(Promise(Like)?|Async\w+)$/.test(type.getSymbol()?.name ?? ''));
        const found: string[] = [];
        for (const file of readdirSync(`${root}/src`, { recursive: true, encoding: 'utf8' })) {
            if (!file.endsWith('.ts') || /(\.test|testkit|\.d)\.ts$|^testing\.ts$/.test(file))
                continue;
            const source = program.getSourceFile(`${root}/src/${file}`);
            const module = source && checker.getSymbolAtLocation(source);
            // Neither a type nor handed on from the module that has it.
            const values = (module ? checker.getExportsOfModule(module) : []).filter(
                ({ flags }) => flags & SymbolFlags.Value && !(flags & SymbolFlags.Alias),
            );
            for (const [index, type] of checker.getTypeOfSymbol(values).entries()) {
                const calls = type ? checker.getSignaturesOfType(type, SignatureKind.Call) : [];
                if (calls.some((call) => later(checker.getReturnTypeOfSignature(call))))
                    found.push(`${file.slice(0, -3)}: ${values[index]!.name}`);
            }
        }
        return found;
    } finally {
        api.close();
    }
}
it('an upload seals the part and the thumbnail it was handed', async () => {
    const { content } = await aSignedFile();
    const its = { ...content, plaintextSize: 900, thumbnailBytes: 300 };
    const part = random(contentLength(4, 900, 300));
    await ask(
        (plain: Uint8Array, trailer: Uint8Array) =>
            createSignedUpload(its).seal(0, plain, { trailer }),
        [part, random(316)],
    );
});
it('is asked of every async function the package has', () => {
    const known: string[] = [];
    for (const [module, functions] of Object.entries(TABLE))
        known.push(...Object.keys(functions).map((name) => `${module}: ${name}`));
    for (const [module, names] of Object.entries(OWED))
        known.push(...names.split(' ').map((name) => `${module}: ${name}`));
    expect(known.sort()).toEqual(answeringLater().sort());
});
