import sodium from 'libsodium-wrappers';
import type { RecordVerdict } from '../groups/family-shares';
import { decryptKey, encryptKey } from '../primitives/aead';
import { encodeStatement, integer, uuid } from '../primitives/canonical';
import { CryptoError, UnopenedError } from '../primitives/errors';
import { copyOf, encode } from '../primitives/keys';
import { mlDsa87Keypair, mlDsa87Sign, mlDsa87Verify } from '../primitives/pq-v3';
import { LINK_WRITER_SIGNATURE_CONTEXT, sameWriter } from '../primitives/signature-batch';
import {
    digest,
    signStatement,
    verifyStatement,
    type HybridSigningKey,
} from '../primitives/signatures';
import { signHybridV3, verifyHybridV3 } from '../primitives/signatures-v3';
import { SIZES } from '../primitives/sizes';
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
 * - The writing keys follow from the link key every link has (links.ts), for one generation: a new
 *   password, or a link that starts to edit, starts another.
 * - The server holds the public keys and is never the one to say whose they are. In My files the maker
 *   signs a word for them, new at each key change; in a family folder the link's record names them.
 * - What opens the link again is in the maker's record, under a key from their settings key.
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
/* One generation of a link: it goes up with every new password. */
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

/* HKDF-SHA-256 of 32 bytes, with an info that names the use, the link and its generation. */
async function derive(from: Uint8Array, name: string, at: LinkGeneration) {
    exactly(from, KEY, 'link key');
    const info = encodeStatement([DOMAIN, 1, name, ...generationParts(at)]);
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
async function seal(body: Uint8Array, key: Uint8Array, context: Uint8Array) {
    const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
    try {
        const sealed = await encryptKey(body, key, nonce, context);
        const envelope = new Uint8Array(NONCE + sealed.length);
        envelope.set(nonce);
        envelope.set(sealed, NONCE);
        return envelope;
    } finally {
        key.fill(0);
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

/* What a link signs with, in one generation. */
export async function linkWritingKeys(linkKey: Uint8Array, link: LinkGeneration) {
    const [from, at] = [copyOf(linkKey), { ...link }];
    const seeds: Uint8Array[] = [];
    try {
        await sodium.ready;
        const first = await derive(from, 'ed25519', at);
        seeds.push(first);
        const second = await derive(from, 'ml-dsa-87', at);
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

/* `sign` with a copy of the keys that nobody else can change while it runs, wiped after. */
async function withSigningKeys<T>(
    keys: HybridSigningKey,
    sign: (own: HybridSigningKey) => Promise<T>,
) {
    const own = {
        signingKey: copyOf(keys.signingKey),
        mlDsaSecretKey: copyOf(keys.mlDsaSecretKey),
    };
    try {
        return await sign(own);
    } finally {
        own.signingKey.fill(0);
        own.mlDsaSecretKey.fill(0);
    }
}

/* A generation's public keys as the server serves them: nobody's word yet. */
export type LinkPublicKeys = { signingPublicKey: Uint8Array; mlDsaPublicKey: Uint8Array };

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
export type LinkStanding = { keyEpoch: number } | FamilyStanding;
/* Keys somebody the reader trusts has vouched for. */
export type VouchedLink = { keys: WriterKeys; standing: LinkStanding };

/* No more than the two, whatever else `keys` holds. */
const writerKeysOf = (
    at: LinkGeneration,
    { signingPublicKey, mlDsaPublicKey }: LinkPublicKeys,
): WriterKeys => ({ writer: writerOf(at), signingPublicKey, mlDsaPublicKey });
/* Taken before anything is awaited, so that what was checked is what is given back. */
const publicKeysOf = (keys: LinkPublicKeys): LinkPublicKeys => ({
    signingPublicKey: copyOf(keys.signingPublicKey),
    mlDsaPublicKey: copyOf(keys.mlDsaPublicKey),
});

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
    const [word, keys] = [{ ...served.word }, publicKeysOf(served.keys)];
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
        return { keys: writerKeysOf(word, keys), standing: { keyEpoch: word.keyEpoch } };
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
    const standing = { ...list };
    const [at, keys] = [{ ...served.at }, publicKeysOf(served.keys)];
    if (!record.ok || record.record.role !== 'editor') return null;
    try {
        const { workspaceId, grantee, granteeKeyDigest } = record.record;
        if (
            workspaceId !== id(at.workspaceId, 'workspace id') ||
            grantee !== `link:${id(at.linkId, 'link id')}` ||
            granteeKeyDigest !== (await linkKeysDigest(keys, at))
        )
            return null;
        return { keys: writerKeysOf(at, keys), standing };
    } catch (error) {
        if (error instanceof CryptoError) return null;
        throw error;
    }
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
    | { linked: { keyEpoch: number; heldByEpoch: number } | null }
    | { onClosedList: boolean };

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
    if ('onClosedList' in place) return place.onClosedList;
    const { linked } = place;
    if ('keyEpoch' in standing)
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
    const { signingPublicKey, mlDsaPublicKey } = publicKeysOf(keys);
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
/* The maker's record                                                         */
/* ------------------------------------------------------------------------- */

/* What the maker's devices need to show the address, change the link and seal it for new keys. */
export type LinkWriterRecord = {
    secret: Uint8Array;
    token: Uint8Array;
    /* The password stretched (passwordKey in links.ts), or 32 zeros without one. */
    fromPassword: Uint8Array;
};
export type LinkWriterRecordContext = LinkGeneration & { userId: string; nodeId: string };

/* No key epoch: a key change by anybody leaves it as it is. */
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
    const fields = [record.secret, record.token, record.fromPassword];
    for (const field of fields) exactly(field, KEY, 'link record');
    const context = recordContext(ctx);
    const body = new Uint8Array(fields.length * KEY);
    for (const [index, field] of fields.entries()) body.set(field, index * KEY);
    const key = await derive(settingsKey, 'maker', ctx);
    return seal(body, key, context);
}
export async function openLinkWriterRecord(
    envelope: Uint8Array,
    settingsKey: Uint8Array,
    ctx: LinkWriterRecordContext,
): Promise<{ secret: Bytes; token: Bytes; fromPassword: Bytes }> {
    exactly(settingsKey, KEY, 'settings key');
    if (envelope.length !== SIZES.linkWriter.makerRecord)
        throw new UnopenedError(RECORD_UNREADABLE);
    const context = recordContext(ctx);
    const sealed = copyOf(envelope);
    const key = await derive(settingsKey, 'maker', ctx);
    const body = await open(sealed, key, context, RECORD_UNREADABLE);
    const field = (index: number) => body.slice(index * KEY, (index + 1) * KEY) as Bytes;
    const record = { secret: field(0), token: field(1), fromPassword: field(2) };
    body.fill(0);
    return record;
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
    return seal(body, await derive(contentKey, 'name', ctx), context);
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
    const name = unpackShortText(await open(sealed, key, context, NAME_UNREADABLE));
    return name !== null &&
        showsSomething(name) &&
        showableShortText(name, SENDER_NAME_MAX_CHARACTERS)
        ? name
        : null;
}
