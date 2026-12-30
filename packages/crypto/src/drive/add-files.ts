import sodium from 'libsodium-wrappers';
import { decryptKey, encryptKey } from '../primitives/aead';
import { digestOf, encodeStatement, integer, sameBytes, uuid } from '../primitives/canonical';
import { CryptoError, UnknownSuiteError, UnopenedError } from '../primitives/errors';
import { deriveId, ID_SEED_BYTES } from '../primitives/ids';
import { copyOf, encode } from '../primitives/keys';
import { kem1024Keypair } from '../primitives/pq-v3';
import { openAnonymousV3, sealAnonymousV3, type AnonymousKind } from '../primitives/sealing-v3';
import { SIZES } from '../primitives/sizes';
import {
    readSignedRecord,
    SIGNED_CONTENT_SUITE,
    SIGNED_RECORD_BYTES,
    signedRecordBytes,
    type SignedVersionRecord,
} from './content-v4';
import {
    ambiguousJson,
    checkName,
    CONTENT_SUITE,
    readVersionRecord,
    VERSION_RECORD_BYTES,
    versionRecordBytes,
    type VersionRecord,
} from './drive';
import {
    cleanLinkTitle,
    cleanSenderName,
    LINK_TEXT_MAX_CHARACTERS,
    packShortText,
    SENDER_NAME_MAX_CHARACTERS,
    showableShortText,
    showsSomething,
    unpackShortText,
} from './short-text';

/*
 * The keys of a link that lets people add files (docs/editable-links-design.md 17). Whoever has the
 * link seals files to keys of the link's own, and only who holds the link's seed opens them: in My
 * files the person who made it, in a family's folder its members too (add-links-document.ts).
 *
 * - The seed makes the link's X25519 and ML-KEM-1024 keys. It stays in the maker's record, sealed
 *   under a key from their settings key.
 * - The box holds the public halves, under the link key every link has (links.ts). The secret in the
 *   address is a digest over them, so a server that swaps them is refused before anything is sent.
 * - The pin stands in the address beside them: in a family's folder it names the key the family signed
 *   with when the link was made, in My files it is zeros. Nothing goes by it yet; an address can't be
 *   given it later.
 * - The pass is what a visitor shows the server: it follows from the link key, so a wrong password
 *   gives another one.
 * - A drop is one sent file: a key sealed to the link's public keys, and under it the box: which content
 *   suite the file is in, what that suite needs to open it, and what the sender's device says of it.
 *
 * Every key is HKDF-SHA-256 with one salt and an info that names its use and the link. Every seal is
 * a 24-byte nonce and XChaCha20-Poly1305 bound to what it belongs to. One version, one length, but for
 * a maker's record from before there were pins (openRecordsSeed); the Rust core has the same
 * (drive/add_files.rs), and each opens what the other sealed.
 */

const SALT = new TextEncoder().encode('hushos/drive/request/v1');
const DOMAIN = 'hushos/drive/request';
const DROP = 'hushos/drive/request-drop';
const DROP_INFO = 'hushos/drive/request-drop/v1';
const KEY = 32;
const NONCE = 24;
const TAG = 16;
/* A type and its subtype as they are registered (RFC 6838), without parameters, and a time in UTC as ISO 8601 writes it. */
const MIME = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;
const TIME =
    /^([0-9]{4})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,9})?Z$/;
/*
 * A drop's box, before it is sealed: its form, the content suite, what that suite needs, the details as
 * JSON, and spaces up to a whole number of steps. The first two bytes stay where they are in every later form.
 */
const BOX_FORM = 2;
const BOX_HEAD = 2;
const BOX_STEP = 256;
const BOX_STEPS_MAX = 17;
const ROOT_BYTES = 32;
export const DROP_BODY_MIN_BYTES = NONCE + BOX_STEP + TAG;
export const DROP_BODY_MAX_BYTES = NONCE + BOX_STEPS_MAX * BOX_STEP + TAG;

const LINK_CHANGED = 'This link could not be opened. It may be incomplete or damaged.';
const RECORD_UNREADABLE = 'This link’s keys could not be opened.';
const DROP_UNREADABLE = 'This file could not be opened. It may be damaged.';

type Bytes = Uint8Array<ArrayBuffer>;
export type AddFilesContext = { workspaceId: string; linkId: string };
export type MakerContext = AddFilesContext & {
    userId: string;
    nodeId: string;
    /* Goes up with every new password, so that a record from before one is told apart. */
    generation: number;
};
export type DropContext = AddFilesContext & { dropId: string; objectId: string };

const id = (value: string, what: string) => uuid(value.toLowerCase(), what);
function linkStatement(name: string, ctx: AddFilesContext) {
    return encodeStatement([
        `${DOMAIN}/${name}`,
        1,
        id(ctx.workspaceId, 'workspace id'),
        id(ctx.linkId, 'link id'),
    ]);
}
function exactly(value: Uint8Array, length: number, what: string) {
    if (value.length !== length) throw new CryptoError(`Invalid ${what}.`);
}

/* `of`: what else it is for, where the link alone doesn't say it. */
async function derive(
    from: Uint8Array,
    name: string,
    bytes: number,
    linkId: string,
    of: string[] = [],
) {
    exactly(from, KEY, 'link key');
    const info = encodeStatement([DOMAIN, 1, name, id(linkId, 'link id'), ...of]);
    const material = copyOf(from);
    try {
        const key = await crypto.subtle.importKey('raw', material, 'HKDF', false, ['deriveBits']);
        return new Uint8Array(
            await crypto.subtle.deriveBits(
                { name: 'HKDF', hash: 'SHA-256', salt: SALT, info },
                key,
                bytes * 8,
            ),
        );
    } finally {
        material.fill(0);
    }
}
async function seal(body: Uint8Array, key: Uint8Array, context: Uint8Array) {
    const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
    const sealed = await encryptKey(body, key, nonce, context);
    const envelope = new Uint8Array(NONCE + sealed.length);
    envelope.set(nonce);
    envelope.set(sealed, NONCE);
    return envelope;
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
    }
}

/* ------------------------------------------------------------------------- */
/* The link's keys, its box and the secret in its address                     */
/* ------------------------------------------------------------------------- */

/* A new link's seed and blind. They never change while it lives. */
export function generateAddFilesSeed() {
    return {
        seed: crypto.getRandomValues(new Uint8Array(KEY)),
        blind: crypto.getRandomValues(new Uint8Array(KEY)),
    };
}

/* The keys a seed makes: the public halves as the box holds them, X25519 then ML-KEM-1024. */
export async function addFilesKeys(seed: Uint8Array, linkId: string) {
    await sodium.ready;
    exactly(seed, KEY, 'link seed');
    const privateKey = await derive(seed, 'x25519', KEY, linkId);
    const kemSeed = await derive(seed, 'ml-kem-1024', SIZES.mlKem[1024].seed, linkId);
    try {
        const kem = kem1024Keypair(kemSeed);
        const publicKeys = new Uint8Array(SIZES.addFiles.publicKeys);
        publicKeys.set(sodium.crypto_scalarmult_base(privateKey));
        publicKeys.set(kem.publicKey, KEY);
        return { publicKeys, privateKey, kemSecretKey: kem.secretKey };
    } finally {
        kemSeed.fill(0);
    }
}

/* The key a family signs with now, as this device checked it (AcceptedRosters). */
export type FamilyKey = { groupId: string; groupKeyVersion: number; groupKeyDigest: string };
/*
 * The pin of a new link: of the family whose folder it is on, or of My files (null), where there is
 * nobody to name. It differs from link to link, so it tells whoever has the address nothing.
 */
export async function addFilesPin(linkId: string, family: FamilyKey | null): Promise<Bytes> {
    if (!family) return new Uint8Array(KEY);
    const statement = encodeStatement([
        `${DOMAIN}/renewer`,
        1,
        id(linkId, 'link id'),
        id(family.groupId, 'group id'),
        integer(family.groupKeyVersion, 'group key version'),
        digestOf(family.groupKeyDigest, 'group key digest'),
    ]);
    return new Uint8Array(await crypto.subtle.digest('SHA-256', statement));
}

/* What an address names beside the public keys. Neither changes while the link lives. */
export type AddressParts = { blind: Uint8Array; pin: Uint8Array };
function checkParts({ blind, pin }: AddressParts, publicKeys: Uint8Array) {
    exactly(blind, KEY, 'link blind');
    exactly(pin, KEY, 'link pin');
    exactly(publicKeys, SIZES.addFiles.publicKeys, 'link keys');
}

/* What stands after the # in the link's address: it names the public keys, blinded, so it says nothing of them. */
export async function addFilesSecret(
    parts: AddressParts,
    publicKeys: Uint8Array,
    ctx: AddFilesContext,
): Promise<Bytes> {
    checkParts(parts, publicKeys);
    const head = [
        `${DOMAIN}/secret`,
        1,
        id(ctx.linkId, 'link id'),
        id(ctx.workspaceId, 'workspace id'),
        encode(parts.blind),
    ];
    const pin = encode(parts.pin);
    const digest = await crypto.subtle.digest('SHA-256', copyOf(publicKeys));
    const statement = encodeStatement([...head, encode(new Uint8Array(digest)), pin]);
    return new Uint8Array(await crypto.subtle.digest('SHA-256', statement));
}

export async function sealAddFilesBox(
    parts: AddressParts,
    publicKeys: Uint8Array,
    linkKey: Uint8Array,
    ctx: AddFilesContext,
) {
    checkParts(parts, publicKeys);
    const statement = linkStatement('box', ctx);
    const body = new Uint8Array(KEY + publicKeys.length + KEY);
    body.set(parts.blind);
    body.set(publicKeys, KEY);
    body.set(parts.pin, KEY + publicKeys.length);
    let key: Uint8Array | undefined;
    try {
        key = await derive(linkKey, 'box', KEY, ctx.linkId);
        return await seal(body, key, statement);
    } finally {
        key?.fill(0);
        body.fill(0);
    }
}

/*
 * The link's public keys, only if they are the ones its address names. Refused otherwise, before a
 * visitor's device has sent more than the token: another box than the maker's could hold anybody's.
 */
export async function openAddFilesBox(
    envelope: Uint8Array,
    secret: Uint8Array,
    linkKey: Uint8Array,
    ctx: AddFilesContext,
): Promise<Bytes> {
    if (envelope.length !== SIZES.addFiles.box) throw new UnopenedError(LINK_CHANGED);
    const [sealed, named, at] = [copyOf(envelope), copyOf(secret), { ...ctx }];
    let key: Uint8Array | undefined;
    let body: Uint8Array | undefined;
    try {
        key = await derive(linkKey, 'box', KEY, at.linkId);
        body = await open(sealed, key, linkStatement('box', at), LINK_CHANGED);
        const publicKeys = body.slice(KEY, KEY + SIZES.addFiles.publicKeys) as Bytes;
        const parts = { blind: body.subarray(0, KEY), pin: body.subarray(-KEY) };
        if (!sameBytes(await addFilesSecret(parts, publicKeys, at), named))
            throw new UnopenedError(LINK_CHANGED);
        return publicKeys;
    } finally {
        key?.fill(0);
        body?.fill(0);
        named.fill(0);
    }
}

/* What a visitor's page shows the server for a ticket. The server keeps its SHA-256. */
export function addFilesPass(linkKey: Uint8Array, linkId: string) {
    return derive(linkKey, 'pass', KEY, linkId);
}

/* ------------------------------------------------------------------------- */
/* The title                                                                  */
/* ------------------------------------------------------------------------- */

/* The title's own key, which opens nothing else: a report of the page gives it to the operators. */
export function linkTitleKey(linkKey: Uint8Array, linkId: string) {
    return derive(linkKey, 'title', KEY, linkId);
}

/* Sealed also when there is none, so the server can't tell. */
export async function sealLinkTitle(typed: string, linkKey: Uint8Array, ctx: AddFilesContext) {
    const body = packShortText(cleanLinkTitle(typed));
    const key = await linkTitleKey(linkKey, ctx.linkId);
    try {
        return await seal(body, key, linkStatement('title', ctx));
    } finally {
        key.fill(0);
        body.fill(0);
    }
}

/* The title, '' for none and for one that breaks the rules: its page must open all the same. */
export async function openLinkTitle(
    envelope: Uint8Array,
    linkKey: Uint8Array,
    ctx: AddFilesContext,
) {
    const key = await linkTitleKey(linkKey, ctx.linkId);
    try {
        return await openTitleWithKey(envelope, key, ctx);
    } finally {
        key.fill(0);
    }
}
/* The same with the title's own key, as an operator has it. */
export async function openTitleWithKey(
    envelope: Uint8Array,
    titleKey: Uint8Array,
    ctx: AddFilesContext,
) {
    if (envelope.length !== SIZES.addFiles.title) throw new UnopenedError(LINK_CHANGED);
    const body = await open(envelope, titleKey, linkStatement('title', ctx), LINK_CHANGED);
    const title = unpackShortText(body);
    return title !== null && showableShortText(title, LINK_TEXT_MAX_CHARACTERS) ? title : '';
}

/* ------------------------------------------------------------------------- */
/* The maker's record                                                         */
/* ------------------------------------------------------------------------- */

/* Everything the maker needs to open what was sent, show the address again and change the link. */
export type MakerRecord = {
    seed: Uint8Array;
    blind: Uint8Array;
    token: Uint8Array;
    /* The password stretched (passwordKey in links.ts), or 32 zeros without one. */
    fromPassword: Uint8Array;
    pin: Uint8Array;
};
const RECORD_FIELDS = ['seed', 'blind', 'token', 'fromPassword', 'pin'] as const;

function makerStatement(ctx: MakerContext) {
    return encodeStatement([
        `${DOMAIN}/maker`,
        1,
        id(ctx.userId, 'user id'),
        id(ctx.workspaceId, 'workspace id'),
        id(ctx.nodeId, 'node id'),
        id(ctx.linkId, 'link id'),
        integer(ctx.generation, 'link generation'),
    ]);
}

export async function sealMakerRecord(
    record: MakerRecord,
    settingsKey: Uint8Array,
    ctx: MakerContext,
) {
    exactly(settingsKey, KEY, 'settings key');
    const statement = makerStatement(ctx);
    for (const field of RECORD_FIELDS) exactly(record[field], KEY, 'link record');
    const body = new Uint8Array(RECORD_FIELDS.length * KEY);
    RECORD_FIELDS.forEach((field, index) => body.set(record[field], index * KEY));
    let key: Uint8Array | undefined;
    try {
        key = await derive(settingsKey, 'maker', KEY, ctx.linkId);
        return await seal(body, key, statement);
    } finally {
        key?.fill(0);
        body.fill(0);
    }
}

async function recordBody(envelope: Uint8Array, settingsKey: Uint8Array, ctx: MakerContext) {
    exactly(settingsKey, KEY, 'settings key');
    const [sealed, statement] = [copyOf(envelope), makerStatement(ctx)];
    const key = await derive(settingsKey, 'maker', KEY, ctx.linkId);
    try {
        return await open(sealed, key, statement, RECORD_UNREADABLE);
    } finally {
        key.fill(0);
    }
}
const keyAt = (body: Uint8Array, index: number) =>
    body.slice(index * KEY, (index + 1) * KEY) as Bytes;

export async function openMakerRecord(
    envelope: Uint8Array,
    settingsKey: Uint8Array,
    ctx: MakerContext,
) {
    if (envelope.length !== SIZES.addFiles.makerRecord) throw new UnopenedError(RECORD_UNREADABLE);
    const body = await recordBody(envelope, settingsKey, ctx);
    try {
        const [seed, blind, token] = [keyAt(body, 0), keyAt(body, 1), keyAt(body, 2)];
        return { seed, blind, token, fromPassword: keyAt(body, 3), pin: keyAt(body, 4) };
    } finally {
        body.fill(0);
    }
}

/*
 * What a maker's record says of what was sent, also one from before there were pins: 32 bytes
 * shorter, its pin zeros here. That is for opening the files that still wait and for the family's
 * list of them, never for the address, the title or the password: the links of those records have
 * ended, and none of their addresses is one of now.
 */
export async function openRecordsSeed(
    envelope: Uint8Array,
    settingsKey: Uint8Array,
    ctx: MakerContext,
) {
    const old = envelope.length === SIZES.addFiles.makerRecordBefore;
    if (!old && envelope.length !== SIZES.addFiles.makerRecord)
        throw new UnopenedError(RECORD_UNREADABLE);
    const body = await recordBody(envelope, settingsKey, ctx);
    try {
        const pin = old ? new Uint8Array(KEY) : keyAt(body, 4);
        return { seed: keyAt(body, 0), blind: keyAt(body, 1), token: keyAt(body, 2), pin };
    } finally {
        body.fill(0);
    }
}

/* ------------------------------------------------------------------------- */
/* Drops                                                                      */
/* ------------------------------------------------------------------------- */

/*
 * The ids a sent file has once it is in the drive, with the seeds the server asks for (newId). They
 * follow from the link's seed and the object, so every device that takes it in makes the same file.
 */
export async function sentFileIds(seed: Uint8Array, ctx: AddFilesContext & { objectId: string }) {
    const [workspaceId, objectId] = [
        id(ctx.workspaceId, 'workspace id'),
        id(ctx.objectId, 'object id'),
    ];
    const [node, version] = await Promise.all(
        (['node', 'version'] as const).map(async (kind) => {
            const from = encode(await derive(seed, kind, ID_SEED_BYTES, ctx.linkId, [objectId]));
            return { id: await deriveId(kind, workspaceId, from), seed: from };
        }),
    );
    return { node: node!, version: version! };
}

/* What the sender's device says of the file. Nobody has checked any of it. */
export type DropDetails = {
    name: string;
    mime: string | null;
    modified: string | null;
    /* The name the sender typed, or null. */
    from: string | null;
};
/* As opened: the file's name is null when it can't be one, so that the file can still be added. */
export type OpenedDropDetails = Omit<DropDetails, 'name'> & { name: string | null };

/* What isn't a type or a time is left out, when it is sealed and when it is opened. */
const typeOf = (value: unknown) => (typeof value === 'string' && MIME.test(value) ? value : null);
function timeOf(value: unknown) {
    const parts = typeof value === 'string' ? TIME.exec(value) : null;
    if (!parts) return null;
    const [year, month, day] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
    return day <= days ? parts[0] : null;
}

function dropFields(ctx: DropContext) {
    return [
        id(ctx.workspaceId, 'workspace id'),
        id(ctx.linkId, 'link id'),
        id(ctx.dropId, 'drop id'),
        id(ctx.objectId, 'object id'),
    ];
}
function dropKind(ctx: DropContext): AnonymousKind {
    return {
        info: DROP_INFO,
        fields: encodeStatement([DROP, 1, 'ml-kem-1024', ...dropFields(ctx)]),
        invalid: DROP_UNREADABLE,
        other: DROP_UNREADABLE,
    };
}
/* The number stays for every form: a later one still opens here, and says inside that it isn't known. */
const bodyStatement = (ctx: DropContext) =>
    encodeStatement([`${DROP}/body`, 2, ...dropFields(ctx)]);

/*
 * What opens a sent file's object, by the content suite it is in. `root`: the 32 bytes over its sealed
 * chunks (content-root.ts), as the sender's device made it. Whoever takes the file in holds the stored
 * object to it before signing.
 */
export type DropFile =
    | { suite: typeof CONTENT_SUITE; record: VersionRecord }
    | { suite: typeof SIGNED_CONTENT_SUITE; record: SignedVersionRecord; root: Uint8Array };

/* A file's key and details for the link's maker alone; `publicKeys` are those openAddFilesBox gave. */
export async function sealDrop(
    file: DropFile,
    details: DropDetails,
    publicKeys: Uint8Array,
    ctx: DropContext,
) {
    exactly(publicKeys, SIZES.addFiles.publicKeys, 'link keys');
    const body = boxBytes(file, details);
    const key = crypto.getRandomValues(new Uint8Array(KEY));
    try {
        const recipient = {
            encryptionPublicKey: publicKeys.subarray(0, KEY),
            kemPublicKey: publicKeys.subarray(KEY),
        };
        return {
            keyEnvelope: await sealAnonymousV3(key, recipient, dropKind(ctx)),
            bodyEnvelope: await seal(body, key, bodyStatement(ctx)),
        };
    } finally {
        key.fill(0);
        body.fill(0);
    }
}

export function boxBytes(file: DropFile, details: DropDetails) {
    const said = new TextEncoder().encode(
        JSON.stringify({
            name: checkName(details.name),
            mime: typeOf(details.mime),
            modified: timeOf(details.modified),
            from: details.from === null ? null : cleanSenderName(details.from),
        }),
    );
    let root = new Uint8Array();
    if (file.suite === SIGNED_CONTENT_SUITE) {
        exactly(file.root, ROOT_BYTES, 'file root');
        root = copyOf(file.root);
    }
    const record =
        file.suite === SIGNED_CONTENT_SUITE
            ? signedRecordBytes(file.record)
            : versionRecordBytes(file.record);
    const parts = [new Uint8Array([BOX_FORM, file.suite]), record, root, said];
    const length = parts.reduce((sum, part) => sum + part.length, 0);
    // Never past BOX_STEPS_MAX: each part has its own limit, and all of them together are shorter.
    const body = new Uint8Array(Math.ceil(length / BOX_STEP) * BOX_STEP).fill(0x20);
    let at = 0;
    for (const part of parts) {
        body.set(part, at);
        at += part.length;
    }
    record.fill(0);
    said.fill(0);
    try {
        // What the maker couldn't open is never sent.
        readBox(body, file.suite).file.record.contentKey.fill(0);
    } catch {
        body.fill(0);
        throw new CryptoError('Invalid file key or size.');
    }
    return body;
}

/*
 * Asked before anything of a sent file is decoded or its length looked at: a later suite's may be another.
 */
export function sentSuiteKnown(contentSuite: number) {
    if (contentSuite > SIGNED_CONTENT_SUITE) throw new UnknownSuiteError();
}

/*
 * One sent file, or UnopenedError: anybody with the link can send bytes that are no drop. What a
 * changed page wrote against the rules is left out and the file still opens.
 *
 * `contentSuite` is the one the server has on the stored object, and the box has to name the same.
 * UnknownSuiteError where either names one that only a later version of HushOS knows: that says nothing
 * of the file, which is left as it is.
 */
export async function openDrop(
    drop: { keyEnvelope: Uint8Array; bodyEnvelope: Uint8Array },
    keys: { privateKey: Uint8Array; kemSecretKey: Uint8Array },
    ctx: DropContext,
    contentSuite: number,
) {
    const refused = () => new UnopenedError(DROP_UNREADABLE);
    sentSuiteKnown(contentSuite);
    const { keyEnvelope, bodyEnvelope } = drop;
    if (
        bodyEnvelope.length < DROP_BODY_MIN_BYTES ||
        bodyEnvelope.length > DROP_BODY_MAX_BYTES ||
        (bodyEnvelope.length - DROP_BODY_MIN_BYTES) % BOX_STEP
    )
        throw refused();
    // Told apart from a bad drop: the ids and keys are ours.
    const [kind, statement] = [dropKind(ctx), bodyStatement(ctx)];
    exactly(keys.privateKey, KEY, 'link keys');
    exactly(keys.kemSecretKey, SIZES.mlKem[1024].secretKey, 'link keys');
    let key: Uint8Array | undefined;
    let body: Uint8Array | undefined;
    try {
        key = await openAnonymousV3(keyEnvelope, keys, kind);
        body = await decryptKey(
            bodyEnvelope.subarray(NONCE),
            key,
            bodyEnvelope.subarray(0, NONCE),
            statement,
        );
        return readBox(body, contentSuite);
    } catch (error) {
        throw error instanceof UnknownSuiteError ? error : refused();
    } finally {
        key?.fill(0);
        body?.fill(0);
    }
}

/* `body` is at least a step long, which is more than any suite's part. */
export function readBox(body: Uint8Array, contentSuite: number) {
    const [form = 0, suite = 0] = body;
    if (form > BOX_FORM || (form === BOX_FORM && suite > SIGNED_CONTENT_SUITE))
        throw new UnknownSuiteError();
    if (form !== BOX_FORM || suite !== contentSuite) throw new UnopenedError(DROP_UNREADABLE);
    let at = BOX_HEAD;
    const next = (length: number) => body.subarray(at, (at += length));
    const fileOf = (): DropFile => {
        if (suite === CONTENT_SUITE)
            return { suite, record: readVersionRecord(next(VERSION_RECORD_BYTES)) };
        if (suite !== SIGNED_CONTENT_SUITE) throw new UnopenedError(DROP_UNREADABLE);
        const record = readSignedRecord(next(SIGNED_RECORD_BYTES));
        // A thumbnail's hash that says there is none.
        if (record.thumbnailHash?.every((byte) => byte === 0)) {
            record.contentKey.fill(0);
            throw new UnopenedError(DROP_UNREADABLE);
        }
        return { suite, record, root: next(ROOT_BYTES).slice() };
    };
    const file = fileOf();
    try {
        return { file, details: readDetails(body.subarray(at)) };
    } catch (error) {
        file.record.contentKey.fill(0);
        throw error;
    }
}

/* The details as a sealed drop held them: whatever the sender’s page wrote. */
export function readDetails(bytes: Uint8Array): OpenedDropDetails {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const said: unknown = JSON.parse(text);
    // What the core would read differently is refused alike (ambiguousJson).
    if (!said || typeof said !== 'object' || Array.isArray(said) || ambiguousJson(text))
        throw new UnopenedError(DROP_UNREADABLE);
    const { name, mime, modified, from } = said as Record<string, unknown>;
    let named: string | null;
    try {
        named = checkName(name as string);
    } catch {
        named = null;
    }
    return {
        name: named,
        mime: typeOf(mime),
        modified: timeOf(modified),
        from:
            typeof from === 'string' &&
            showsSomething(from) &&
            showableShortText(from, SENDER_NAME_MAX_CHARACTERS)
                ? from
                : null,
    };
}
