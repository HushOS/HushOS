import sodium from 'libsodium-wrappers';
import type { RecordVerdict, VerifiedFamilyShares } from '../groups/family-shares';
import { decryptKey, encryptKey } from '../primitives/aead';
import { encodeStatement, integer, uuid } from '../primitives/canonical';
import { CryptoError, UnopenedError } from '../primitives/errors';
import { copyOf, encode } from '../primitives/keys';
import { mlDsa87Keypair, mlDsa87Sign, mlDsa87Verify } from '../primitives/pq-v3';
import { LINK_WRITER_SIGNATURE_CONTEXT, sameWriter } from '../primitives/signature-batch';
import {
    digest,
    hybridKeysCopy,
    signStatement,
    verifyStatement,
    withSigningKeys,
    type HybridPublicKey,
    type HybridSigningKey,
} from '../primitives/signatures';
import { signHybridV3, verifyHybridV3 } from '../primitives/signatures-v3';
import { SIZES } from '../primitives/sizes';
import { LINK_TOKEN_BYTES, linkKeyFrom } from './links';
import {
    cleanSenderName,
    packShortText,
    SENDER_NAME_MAX_CHARACTERS,
    showableShortText,
    showsSomething,
    unpackShortText,
} from './short-text';
import {
    writerKeysCopy,
    type SignedVerdict,
    type TrustedWriter,
    type WriterKeys,
} from './signed-records';

/*
 * The keys of a link that lets people edit (docs/editable-links-design.md 18). Whoever has the whole
 * address, and the password if there is one, signs what they change with keys of the link's own.
 *
 * - The writing keys follow from the whole address and the password, for one generation: a new password, a
 *   new address, or a link that starts to edit, starts another.
 * - The server holds the public keys and is never the one to say whose they are. In My files the maker
 *   signs a word for them, new at each key change; in a family folder the link's record names them.
 * - What opens the link again is in a record of its own: in My files the maker's, under a key from their
 *   settings key; in a family folder the family's, under a key from the folder's, so that any member's
 *   device can show the address and seal the link for new keys, whoever made it.
 * - A ticket shows the server that a visitor has the writing keys, before they send anything.
 * - The name a visitor types travels with the version they saved, sealed for whoever can open it.
 *
 * What a link signs over a name or a version is the one form everybody signs (signed-records.ts), as
 * the writer ["link", linkId, generation]. The Rust core has the same (drive/link_writer.rs).
 */

const SALT = new TextEncoder().encode('hushos/drive/link-write/v1');
const DOMAIN = 'hushos/drive/link-write';
const WORD = 'hushos/drive/link-writer';
const KEY = 32;
const NONCE = 24;
const RECORD_UNREADABLE = 'This link’s keys could not be opened.';
const NAME_UNREADABLE = 'This name could not be opened. It may be damaged.';

type Bytes = Uint8Array<ArrayBuffer>;
/* One generation of a link: it goes up with every new password and address. */
export type LinkGeneration = { workspaceId: string; linkId: string; generation: number };

const id = (value: string, what: string) => uuid(value.toLowerCase(), what);
const generationParts = (at: LinkGeneration) => [
    id(at.workspaceId, 'workspace id'),
    id(at.linkId, 'link id'),
    integer(at.generation, 'link generation'),
];
const writerOf = (at: LinkGeneration) => ({
    kind: 'link' as const,
    linkId: id(at.linkId, 'link id'),
    generation: integer(at.generation, 'link generation'),
});
function exactly(value: Uint8Array, length: number, what: string) {
    if (value.length !== length) throw new CryptoError(`Invalid ${what}.`);
}

/* HKDF-SHA-256 of 32 bytes, with an info that names the use, the link and its generation, and `also`. */
async function derive(from: Uint8Array, name: string, at: LinkGeneration, ...also: string[]) {
    exactly(from, KEY, 'link key');
    const info = encodeStatement([DOMAIN, 1, name, ...generationParts(at), ...also]);
    const material = new Uint8Array(from);
    try {
        const key = await crypto.subtle.importKey('raw', material, 'HKDF', false, ['deriveBits']);
        return new Uint8Array(
            await crypto.subtle.deriveBits(
                { name: 'HKDF', hash: 'SHA-256', salt: SALT, info },
                key,
                KEY * 8,
            ),
        );
    } finally {
        material.fill(0);
    }
}
/* `body` under the key derived from `from`; it and the key are wiped, whatever fails. */
async function seal(
    body: Uint8Array,
    from: Uint8Array,
    name: string,
    at: LinkGeneration,
    context: Uint8Array,
) {
    let key: Uint8Array | undefined;
    try {
        key = await derive(from, name, at);
        const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
        const sealed = await encryptKey(body, key, nonce, context);
        const envelope = new Uint8Array(NONCE + sealed.length);
        envelope.set(nonce);
        envelope.set(sealed, NONCE);
        return envelope;
    } finally {
        key?.fill(0);
        body.fill(0);
    }
}
async function open(envelope: Uint8Array, key: Uint8Array, context: Uint8Array, refused: string) {
    try {
        return await decryptKey(
            envelope.subarray(NONCE),
            key,
            envelope.subarray(0, NONCE),
            context,
        );
    } catch {
        throw new UnopenedError(refused);
    } finally {
        key.fill(0);
    }
}

/* ------------------------------------------------------------------------- */
/* The writing keys, and who vouches for them                                 */
/* ------------------------------------------------------------------------- */

/*
 * What a link signs with, in one generation: from its link key (links.ts) and the token in its address.
 * So the digest somebody signed of these keys holds the whole address and the password: nobody can put
 * another token beside the right secret, and have an address shown that leads elsewhere.
 */
export async function linkWritingKeys(
    linkKey: Uint8Array,
    token: Uint8Array,
    link: LinkGeneration,
) {
    exactly(token, LINK_TOKEN_BYTES, 'link token');
    const [from, address, at] = [copyOf(linkKey), encode(token), { ...link }];
    const seeds: Uint8Array[] = [];
    try {
        await sodium.ready;
        const first = await derive(from, 'ed25519', at, address);
        seeds.push(first);
        const second = await derive(from, 'ml-dsa-87', at, address);
        seeds.push(second);
        const ed25519 = sodium.crypto_sign_seed_keypair(first);
        const mlDsa = mlDsa87Keypair(second);
        return {
            writer: writerOf(at),
            signingKey: ed25519.privateKey,
            signingPublicKey: ed25519.publicKey,
            mlDsaSecretKey: mlDsa.secretKey,
            mlDsaPublicKey: mlDsa.publicKey,
        };
    } finally {
        for (const secret of [from, ...seeds]) secret.fill(0);
    }
}

/* A generation's public keys as the server serves them: nobody's word yet. */
export type LinkPublicKeys = HybridPublicKey;

/*
 * SHA-256 of ["hushos/drive/link-writer-keys", 1, workspaceId, linkId, generation, ed25519, sha256(mlDsa87)],
 * base64url: the keys as whoever vouches for them names them. The link and its generation are in it, so
 * no other link's keys fit, nor this one's of another generation.
 */
export async function linkKeysDigest(keys: LinkPublicKeys, at: LinkGeneration) {
    exactly(keys.signingPublicKey, SIZES.ed25519.publicKey, 'link keys');
    exactly(keys.mlDsaPublicKey, SIZES.mlDsa[87].publicKey, 'link keys');
    return digest(
        encodeStatement([
            `${WORD}-keys`,
            1,
            ...generationParts(at),
            encode(keys.signingPublicKey),
            await digest(keys.mlDsaPublicKey),
        ]),
    );
}

/* What the maker of a link in My files says of its keys, for the folder's (or file's) key at one epoch. */
export type LinkWord = LinkGeneration & {
    nodeId: string;
    keyEpoch: number;
    granterUserId: string;
    granterKeyVersion: number;
};

/* ["hushos/drive/link-writer", 1, workspaceId, nodeId, keyEpoch, linkId, generation, keysDigest, granterUserId, granterKeyVersion] */
export async function linkWordStatement(said: LinkWord, keys: LinkPublicKeys) {
    const word = { ...said };
    return encodeStatement([
        WORD,
        1,
        id(word.workspaceId, 'workspace id'),
        id(word.nodeId, 'node id'),
        integer(word.keyEpoch, 'key epoch'),
        id(word.linkId, 'link id'),
        integer(word.generation, 'link generation'),
        await linkKeysDigest(keys, word),
        id(word.granterUserId, 'user id'),
        integer(word.granterKeyVersion, 'key version'),
    ]);
}
/* The maker's word, signed by their version 3 identity, the only one that can. */
export async function signLinkWord(word: LinkWord, keys: LinkPublicKeys, maker: HybridSigningKey) {
    exactly(maker.mlDsaSecretKey, SIZES.mlDsa[87].secretKey, 'identity key');
    return withSigningKeys(maker, async (own) =>
        signHybridV3(await linkWordStatement(word, keys), own),
    );
}

/*
 * What tells whether a generation still goes on: the key epoch the maker's word names, or whether the
 * family's signed list has the link's record. The list says that a link ended and not when, so for one it
 * no longer has, `lastKeyEpoch` is the last key of the linked item it still went with, as the server says,
 * or null if it doesn't.
 */
export type FamilyStanding = { listed: true } | { listed: false; lastKeyEpoch: number | null };
export type LinkStanding = { by: 'maker'; keyEpoch: number } | ({ by: 'family' } & FamilyStanding);
/* Keys somebody the reader trusts has vouched for. */
export type VouchedLink = { keys: WriterKeys; standing: LinkStanding };

/* No more than the two, whatever else `keys` holds. */
const writerKeysOf = (
    at: LinkGeneration,
    { signingPublicKey, mlDsaPublicKey }: LinkPublicKeys,
): WriterKeys => ({ writer: writerOf(at), signingPublicKey, mlDsaPublicKey });
/*
 * The link's keys if its maker vouches for them in My files, or null. `maker` is whoever may: the drive's
 * owner, as the reader trusts them, never as the server names them. A word by keys they have replaced
 * since is nobody's: their device says it again under the present ones.
 */
export async function vouchedByMaker(
    served: { word: LinkWord; keys: LinkPublicKeys; signature: Uint8Array },
    maker: TrustedWriter | null,
): Promise<VouchedLink | null> {
    if (!maker) return null;
    const current = writerKeysCopy(maker.current);
    const [word, keys] = [{ ...served.word }, hybridKeysCopy(served.keys)];
    const signature = copyOf(served.signature);
    try {
        const by = {
            kind: 'account' as const,
            userId: id(word.granterUserId, 'user id'),
            keyVersion: word.granterKeyVersion,
        };
        if (!sameWriter(by, current.writer)) return null;
        const statement = await linkWordStatement(word, keys);
        if (!(await verifyHybridV3(statement, signature, current))) return null;
        return {
            keys: writerKeysOf(word, keys),
            standing: { by: 'maker', keyEpoch: word.keyEpoch },
        };
    } catch (error) {
        if (error instanceof CryptoError) return null;
        throw error;
    }
}

/*
 * The same in a family folder: `record` is the link's own as verifyShareRecord judged it. A view link's
 * record vouches for no keys.
 */
export async function vouchedByFamily(
    served: { at: LinkGeneration; keys: LinkPublicKeys },
    record: RecordVerdict,
    list: FamilyStanding,
): Promise<VouchedLink | null> {
    // Of its own fields alone: whatever else the list's row holds is no part of the answer.
    const standing: LinkStanding = list.listed
        ? { by: 'family', listed: true }
        : { by: 'family', listed: false, lastKeyEpoch: list.lastKeyEpoch };
    const [at, keys] = [{ ...served.at }, hybridKeysCopy(served.keys)];
    try {
        const named = keysNamed(record, at);
        if (named === null || named !== (await linkKeysDigest(keys, at))) return null;
        return { keys: writerKeysOf(at, keys), standing };
    } catch (error) {
        if (error instanceof CryptoError) return null;
        throw error;
    }
}

/* The digest of the keys a record names, if it holds and is that of this link, and the link edits. */
function keysNamed(verdict: RecordVerdict, at: LinkGeneration) {
    if (!verdict.ok) return null;
    const { workspaceId, grantee, granteeKeyDigest, role } = verdict.record;
    return role === 'editor' &&
        workspaceId === id(at.workspaceId, 'workspace id') &&
        grantee === `link:${id(at.linkId, 'link id')}`
        ? granteeKeyDigest
        : null;
}

/* ------------------------------------------------------------------------- */
/* Which of its signatures count                                              */
/* ------------------------------------------------------------------------- */

/*
 * Where a record a link signed is kept:
 * - under its item's present key. `linked` is about the item the link is on, as the reader's own copy of
 *   the drive has it: its present key epoch, and `heldByEpoch`, the epoch of the key of it that the
 *   record's item hangs from. The two differ while a key change hasn't reached the item, whose folders are
 *   still under the key before. An item's own epoch says nothing of that: a new one in My files starts low.
 *   Null for somebody who was only given something inside it;
 * - or it is an earlier version under a past key: whether the signed list that closed that key has it.
 */
export type LinkRecordPlace =
    | { under: 'present'; linked: { keyEpoch: number; heldByEpoch: number } | null }
    | { under: 'past'; onClosedList: boolean };

/*
 * The keys to judge a record by, for recordIntegrity and wholeIntegrity, or null where a link's
 * signature no longer counts. Every end of a generation comes with new keys for the item the link is on.
 * So it counts on what hangs from a key the generation still went with, and on nothing after. Whoever
 * can't see the item the link is on has the server's word for it.
 */
export function linkTrust(link: VouchedLink | null, place: LinkRecordPlace): TrustedWriter | null {
    return link && counts(link.standing, place) ? { current: link.keys, retired: [] } : null;
}
function counts(standing: LinkStanding, place: LinkRecordPlace) {
    if (place.under === 'past') return place.onClosedList;
    const { linked } = place;
    if (standing.by === 'maker')
        return (
            !linked ||
            (linked.heldByEpoch <= standing.keyEpoch && standing.keyEpoch <= linked.keyEpoch)
        );
    if (standing.listed) return true;
    // Off the list, only where the key change that came with it hasn't been.
    if (!linked || linked.heldByEpoch >= linked.keyEpoch) return false;
    return standing.lastKeyEpoch !== null && linked.heldByEpoch <= standing.lastKeyEpoch;
}

/*
 * What a device that gives an item new keys signs over a record a link wrote, by what both halves of the
 * link's signature say (wholeIntegrity, or keptIntegrity's origin for one locked again before): that the
 * link wrote it, with the link kept as the writer and `held` true, or nothing about who did.
 */
export function formAfterLink(verdict: SignedVerdict) {
    return verdict === 'by-link' ? 'rekeyed' : 'resealed';
}

/* ------------------------------------------------------------------------- */
/* The ticket                                                                 */
/* ------------------------------------------------------------------------- */

/* ["hushos/drive/link-ticket", 1, workspaceId, linkId, generation, challenge]: the 32 random bytes the server asked with. */
function ticketStatement(at: LinkGeneration, challenge: Uint8Array) {
    exactly(challenge, KEY, 'challenge');
    return encodeStatement([
        'hushos/drive/link-ticket',
        1,
        ...generationParts(at),
        encode(challenge),
    ]);
}
/* Ed25519, then ML-DSA-87 under the context every link signs in. */
export async function signLinkTicket(
    keys: Pick<Awaited<ReturnType<typeof linkWritingKeys>>, 'signingKey' | 'mlDsaSecretKey'>,
    at: LinkGeneration,
    challenge: Uint8Array,
) {
    const statement = ticketStatement(at, challenge);
    return withSigningKeys(keys, async (own) => {
        const signature = new Uint8Array(SIZES.linkWriter.ticket);
        signature.set(await signStatement(statement, own.signingKey));
        signature.set(
            mlDsa87Sign(statement, own.mlDsaSecretKey, LINK_WRITER_SIGNATURE_CONTEXT),
            SIZES.ed25519.signature,
        );
        return signature;
    });
}
export async function verifyLinkTicket(
    keys: LinkPublicKeys,
    at: LinkGeneration,
    challenge: Uint8Array,
    signature: Uint8Array,
) {
    if (signature.length !== SIZES.linkWriter.ticket) return false;
    const statement = ticketStatement(at, challenge);
    const { signingPublicKey, mlDsaPublicKey } = hybridKeysCopy(keys);
    const [first, second] = [
        copyOf(signature.subarray(0, SIZES.ed25519.signature)),
        copyOf(signature.subarray(SIZES.ed25519.signature)),
    ];
    return (
        (await verifyStatement(statement, first, signingPublicKey)) &&
        mlDsa87Verify(second, statement, mlDsaPublicKey, LINK_WRITER_SIGNATURE_CONTEXT)
    );
}

/* ------------------------------------------------------------------------- */
/* What opens the link again: the maker's record, and the family's            */
/* ------------------------------------------------------------------------- */

/* What a device needs to show the address, change the link and seal it for new keys. */
export type LinkWriterRecord = {
    secret: Uint8Array;
    token: Uint8Array;
    /* The password stretched (passwordKey in links.ts), or 32 zeros without one. */
    fromPassword: Uint8Array;
};
type OpenedRecord = { secret: Bytes; token: Bytes; fromPassword: Bytes };

async function sealRecord(
    record: LinkWriterRecord,
    from: Uint8Array,
    name: string,
    at: LinkGeneration,
    context: Uint8Array,
) {
    const fields = [record.secret, record.token, record.fromPassword];
    for (const field of fields) exactly(field, KEY, 'link record');
    const body = new Uint8Array(fields.length * KEY);
    for (const [index, field] of fields.entries()) body.set(field, index * KEY);
    return seal(body, from, name, at, context);
}
async function openRecord(
    envelope: Uint8Array,
    from: Uint8Array,
    name: string,
    at: LinkGeneration,
    context: Uint8Array,
): Promise<OpenedRecord> {
    if (envelope.length !== SIZES.linkWriter.record) throw new UnopenedError(RECORD_UNREADABLE);
    const sealed = copyOf(envelope);
    const key = await derive(from, name, at);
    const body = await open(sealed, key, context, RECORD_UNREADABLE);
    try {
        const field = (index: number) => body.slice(index * KEY, (index + 1) * KEY) as Bytes;
        return { secret: field(0), token: field(1), fromPassword: field(2) };
    } finally {
        body.fill(0);
    }
}

/* In My files: the maker's own, whom nobody else can stand in for. */
export type LinkWriterRecordContext = LinkGeneration & { userId: string; nodeId: string };

/* No key epoch: a key change leaves it as it is. */
const recordContext = (ctx: LinkWriterRecordContext) =>
    encodeStatement([
        `${DOMAIN}/maker`,
        1,
        id(ctx.userId, 'user id'),
        id(ctx.nodeId, 'node id'),
        ...generationParts(ctx),
    ]);

export async function sealLinkWriterRecord(
    record: LinkWriterRecord,
    settingsKey: Uint8Array,
    ctx: LinkWriterRecordContext,
) {
    exactly(settingsKey, KEY, 'settings key');
    return sealRecord(record, settingsKey, 'maker', ctx, recordContext(ctx));
}
export async function openLinkWriterRecord(
    envelope: Uint8Array,
    settingsKey: Uint8Array,
    ctx: LinkWriterRecordContext,
) {
    exactly(settingsKey, KEY, 'settings key');
    return openRecord(envelope, settingsKey, 'maker', ctx, recordContext(ctx));
}

/*
 * In a family folder: the family's, under a key from the folder's own key (the area key), which only members
 * have. Never the item's: whoever the item is shared with holds that, and so does a view link's visitor. It
 * names the version of the folder's key and no account: whoever made the link may be gone.
 */
export type FamilyLinkRecordContext = LinkGeneration & {
    groupId: string;
    areaKeyVersion: number;
    nodeId: string;
};
const familyContext = (ctx: FamilyLinkRecordContext) =>
    encodeStatement([
        `${DOMAIN}/family`,
        1,
        id(ctx.groupId, 'group id'),
        integer(ctx.areaKeyVersion, 'workspace key version'),
        id(ctx.nodeId, 'node id'),
        ...generationParts(ctx),
    ]);

export async function sealFamilyLinkRecord(
    record: LinkWriterRecord,
    areaKey: Uint8Array,
    ctx: FamilyLinkRecordContext,
) {
    exactly(areaKey, KEY, 'workspace key');
    return sealRecord(record, areaKey, 'family', ctx, familyContext(ctx));
}
/*
 * That it opens says only that somebody with the folder's key at that version sealed it: any member, or one
 * who has left since. So it is given out only if it is the link that somebody signed for: `record`, the
 * link's own as verifyShareRecord judged it, on the folder's signed `list`, names the very keys that this
 * secret, token and password make. Without that, a device could seal the item's new key for a stranger's
 * secret. That is why the version may be an earlier one, which a key change by an older app left it under.
 */
export async function openFamilyLinkRecord(
    envelope: Uint8Array,
    areaKey: Uint8Array,
    ctx: FamilyLinkRecordContext,
    { record, list }: { record: RecordVerdict; list: VerifiedFamilyShares | null },
) {
    exactly(areaKey, KEY, 'workspace key');
    const [at, context, named] = [{ ...ctx }, familyContext(ctx), listedKeys(record, list, ctx)];
    if (named === null) throw new UnopenedError(RECORD_UNREADABLE);
    const opened = await openRecord(envelope, areaKey, 'family', at, context);
    let itsOwn = false;
    try {
        itsOwn = (await digestOfKeysOf(opened, at)) === named;
    } finally {
        if (!itsOwn) for (const field of Object.values(opened)) field.fill(0);
    }
    if (!itsOwn) throw new UnopenedError(RECORD_UNREADABLE);
    return opened;
}
/* The keys the link's record names, if the record is of this item and on this folder's list as that. */
function listedKeys(
    verdict: RecordVerdict,
    served: VerifiedFamilyShares | null,
    ctx: FamilyLinkRecordContext,
) {
    const named = keysNamed(verdict, ctx);
    if (named === null || !verdict.ok || !served) return null;
    const { groupId, workspaceId, nodeId, grantee } = verdict.record;
    const { list } = served;
    const listed =
        list.groupId === groupId &&
        list.workspaceId === workspaceId &&
        list.entries.some(
            (entry) =>
                entry.digest === verdict.digest &&
                entry.nodeId === nodeId &&
                entry.grantee === grantee,
        );
    return listed && groupId === id(ctx.groupId, 'group id') && nodeId === id(ctx.nodeId, 'node id')
        ? named
        : null;
}
async function digestOfKeysOf(opened: OpenedRecord, at: LinkGeneration) {
    const secrets: Uint8Array[] = [];
    try {
        const linkKey = await linkKeyFrom(opened.secret, opened.fromPassword);
        secrets.push(linkKey);
        const keys = await linkWritingKeys(linkKey, opened.token, at);
        secrets.push(keys.signingKey, keys.mlDsaSecretKey);
        return await linkKeysDigest(keys, at);
    } finally {
        for (const secret of secrets) secret.fill(0);
    }
}

/* ------------------------------------------------------------------------- */
/* The name somebody typed                                                    */
/* ------------------------------------------------------------------------- */

/* The version it was saved with. */
export type WriterNameContext = LinkGeneration & {
    nodeId: string;
    versionId: string;
    objectId: string;
};
const nameContext = (ctx: WriterNameContext) =>
    encodeStatement([
        `${DOMAIN}/name`,
        1,
        id(ctx.nodeId, 'node id'),
        id(ctx.versionId, 'version id'),
        id(ctx.objectId, 'object id'),
        ...generationParts(ctx),
    ]);

/*
 * The name typed by whoever saved a version through a link, '' for none: sealed either way, so the server
 * can't tell. Its key follows from the version's content key, which no key change touches, so whoever can
 * open the version can read it and nothing has to be sealed again. It proves nothing: everyone with the
 * link can type any name, and it is not signed.
 */
export async function sealWriterName(
    typed: string,
    contentKey: Uint8Array,
    ctx: WriterNameContext,
) {
    exactly(contentKey, KEY, 'content key');
    const context = nameContext(ctx);
    const body = packShortText(cleanSenderName(typed) ?? '');
    return seal(body, contentKey, 'name', ctx, context);
}
/* The name, or null for none and for one that breaks the rules: a changed page can seal anything. */
export async function openWriterName(
    envelope: Uint8Array,
    contentKey: Uint8Array,
    ctx: WriterNameContext,
) {
    exactly(contentKey, KEY, 'content key');
    if (envelope.length !== SIZES.linkWriter.name) throw new UnopenedError(NAME_UNREADABLE);
    const context = nameContext(ctx);
    const sealed = copyOf(envelope);
    const key = await derive(contentKey, 'name', ctx);
    const body = await open(sealed, key, context, NAME_UNREADABLE);
    try {
        const name = unpackShortText(body);
        return name !== null &&
            showsSomething(name) &&
            showableShortText(name, SENDER_NAME_MAX_CHARACTERS)
            ? name
            : null;
    } finally {
        body.fill(0);
    }
}
