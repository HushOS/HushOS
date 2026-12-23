import sodium from 'libsodium-wrappers';
import { decryptKey, encryptKey } from '../primitives/aead';
import { encodeStatement, integer, sameBytes, uuid } from '../primitives/canonical';
import { CryptoError, UnopenedError } from '../primitives/errors';
import { encode } from '../primitives/keys';
import { kem1024Keypair } from '../primitives/pq-v3';
import { openAnonymousV3, sealAnonymousV3, type AnonymousKind } from '../primitives/sealing-v3';
import { SIZES } from '../primitives/sizes';
import {
    ambiguousJson,
    checkName,
    readVersionRecord,
    VERSION_RECORD_BYTES,
    versionRecordBytes,
    type VersionRecord,
} from './drive';
import {
    LINK_TEXT_MAX_CHARACTERS,
    packShortText,
    SENDER_NAME_MAX_CHARACTERS,
    showableShortText,
    showsSomething,
    tidyShortText,
    unpackShortText,
} from './short-text';

/*
 * The keys of a link that lets people add files (docs/editable-links-design.md 17). Whoever has the
 * link seals files to keys of the link's own, and only the person who made it opens them.
 *
 * - The seed makes the link's X25519 and ML-KEM-1024 keys. It stays in the maker's record, sealed
 *   under a key from their settings key.
 * - The box holds the public halves, under the link key every link has (links.ts). The secret in the
 *   address is a digest over them, so a server that swaps them is refused before anything is sent.
 * - The pass is what a visitor shows the server: it follows from the link key, so a wrong password
 *   gives another one.
 * - A drop is one sent file: a key sealed to the link's public keys, and under it the version record
 *   and what the sender's device says of the file.
 *
 * Every key is HKDF-SHA-256 with one salt and an info that names its use and the link. Every seal is
 * a 24-byte nonce and XChaCha20-Poly1305 bound to what it belongs to. One version, one length; the
 * Rust core has the same (drive/add_files.rs), and each opens what the other sealed.
 */

const SALT = new TextEncoder().encode('hushos/drive/request/v1');
const DOMAIN = 'hushos/drive/request';
const DROP = 'hushos/drive/request-drop';
const DROP_INFO = 'hushos/drive/request-drop/v1';
const KEY = 32;
const NONCE = 24;
const TAG = 16;
const DETAILS_STEP = 256;
const DETAILS_MAX_BYTES = 4096;
/* A type and its subtype as they are registered (RFC 6838), without parameters, and a time in UTC as ISO 8601 writes it. */
const MIME = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;
const TIME =
    /^([0-9]{4})-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,9})?Z$/;
/* What is sealed beside a drop's key: the version record, and the details at their shortest and longest. */
export const DROP_BODY_MIN_BYTES = NONCE + VERSION_RECORD_BYTES + DETAILS_STEP + TAG;
export const DROP_BODY_MAX_BYTES = NONCE + VERSION_RECORD_BYTES + DETAILS_MAX_BYTES + TAG;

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

async function derive(from: Uint8Array, name: string, bytes: number, linkId: string) {
    exactly(from, KEY, 'link key');
    const material = new Uint8Array(from);
    try {
        const key = await crypto.subtle.importKey('raw', material, 'HKDF', false, ['deriveBits']);
        const info = encodeStatement([DOMAIN, 1, name, id(linkId, 'link id')]);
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

/* What stands after the # in the link's address: it names the public keys, blinded, so it says nothing of them. */
export async function addFilesSecret(
    blind: Uint8Array,
    publicKeys: Uint8Array,
    ctx: AddFilesContext,
): Promise<Bytes> {
    exactly(blind, KEY, 'link blind');
    exactly(publicKeys, SIZES.addFiles.publicKeys, 'link keys');
    const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(publicKeys));
    const statement = encodeStatement([
        `${DOMAIN}/secret`,
        1,
        id(ctx.linkId, 'link id'),
        id(ctx.workspaceId, 'workspace id'),
        encode(blind),
        encode(new Uint8Array(digest)),
    ]);
    return new Uint8Array(await crypto.subtle.digest('SHA-256', statement));
}

export async function sealAddFilesBox(
    blind: Uint8Array,
    publicKeys: Uint8Array,
    linkKey: Uint8Array,
    ctx: AddFilesContext,
) {
    exactly(blind, KEY, 'link blind');
    exactly(publicKeys, SIZES.addFiles.publicKeys, 'link keys');
    const body = new Uint8Array(KEY + publicKeys.length);
    body.set(blind);
    body.set(publicKeys, KEY);
    const key = await derive(linkKey, 'box', KEY, ctx.linkId);
    try {
        return await seal(body, key, linkStatement('box', ctx));
    } finally {
        key.fill(0);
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
    const key = await derive(linkKey, 'box', KEY, ctx.linkId);
    let body: Uint8Array | undefined;
    try {
        body = await open(envelope, key, linkStatement('box', ctx), LINK_CHANGED);
        const publicKeys = body.slice(KEY) as Bytes;
        const named = await addFilesSecret(body.subarray(0, KEY), publicKeys, ctx);
        if (!sameBytes(named, secret)) throw new UnopenedError(LINK_CHANGED);
        return publicKeys;
    } finally {
        key.fill(0);
        body?.fill(0);
    }
}

/* What a visitor's page shows the server for a ticket. The server keeps its SHA-256. */
export function addFilesPass(linkKey: Uint8Array, linkId: string) {
    return derive(linkKey, 'pass', KEY, linkId);
}

/* ------------------------------------------------------------------------- */
/* The title                                                                  */
/* ------------------------------------------------------------------------- */

/* The title as it is kept; '' is none. Refused if it can't be one. */
export function cleanLinkTitle(typed: string) {
    const { text, wrong } = tidyShortText(typed, LINK_TEXT_MAX_CHARACTERS);
    if (wrong === 'characters')
        throw new CryptoError('This title has characters that can’t be saved.');
    if (wrong)
        throw new CryptoError(`A title can have at most ${LINK_TEXT_MAX_CHARACTERS} characters.`);
    return text;
}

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
};
const RECORD_FIELDS = ['seed', 'blind', 'token', 'fromPassword'] as const;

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
    const body = new Uint8Array(RECORD_FIELDS.length * KEY);
    RECORD_FIELDS.forEach((field, index) => {
        exactly(record[field], KEY, 'link record');
        body.set(record[field], index * KEY);
    });
    const key = await derive(settingsKey, 'maker', KEY, ctx.linkId);
    try {
        return await seal(body, key, makerStatement(ctx));
    } finally {
        key.fill(0);
        body.fill(0);
    }
}

export async function openMakerRecord(
    envelope: Uint8Array,
    settingsKey: Uint8Array,
    ctx: MakerContext,
) {
    exactly(settingsKey, KEY, 'settings key');
    if (envelope.length !== SIZES.addFiles.makerRecord) throw new UnopenedError(RECORD_UNREADABLE);
    const key = await derive(settingsKey, 'maker', KEY, ctx.linkId);
    let body: Uint8Array | undefined;
    try {
        body = await open(envelope, key, makerStatement(ctx), RECORD_UNREADABLE);
        const field = (index: number) => body!.slice(index * KEY, (index + 1) * KEY) as Bytes;
        return { seed: field(0), blind: field(1), token: field(2), fromPassword: field(3) };
    } finally {
        key.fill(0);
        body?.fill(0);
    }
}

/* ------------------------------------------------------------------------- */
/* Drops                                                                      */
/* ------------------------------------------------------------------------- */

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

/* The name a sender typed as it is sent; null for none. Refused if it can't be one, for the page to say so. */
export function cleanSenderName(typed: string) {
    const { text, wrong } = tidyShortText(typed, SENDER_NAME_MAX_CHARACTERS);
    if (wrong === 'characters' || (text && !showsSomething(text)))
        throw new CryptoError('This name has characters that can’t be sent.');
    if (wrong)
        throw new CryptoError(`A name can have at most ${SENDER_NAME_MAX_CHARACTERS} characters.`);
    return text || null;
}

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
const bodyStatement = (ctx: DropContext) =>
    encodeStatement([`${DROP}/body`, 1, ...dropFields(ctx)]);

/* A file's key and details for the link's maker alone; `publicKeys` are those openAddFilesBox gave. */
export async function sealDrop(
    record: VersionRecord,
    details: DropDetails,
    publicKeys: Uint8Array,
    ctx: DropContext,
) {
    exactly(publicKeys, SIZES.addFiles.publicKeys, 'link keys');
    const said = new TextEncoder().encode(
        JSON.stringify({
            name: checkName(details.name),
            mime: typeOf(details.mime),
            modified: timeOf(details.modified),
            from: details.from === null ? null : cleanSenderName(details.from),
        }),
    );
    // Never past DETAILS_MAX_BYTES: each part has its own limit, and all of them together are shorter.
    const padded = Math.ceil(said.length / DETAILS_STEP) * DETAILS_STEP;
    const body = new Uint8Array(VERSION_RECORD_BYTES + padded).fill(0x20);
    const version = versionRecordBytes(record);
    const key = crypto.getRandomValues(new Uint8Array(KEY));
    try {
        body.set(version);
        body.set(said, VERSION_RECORD_BYTES);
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
        version.fill(0);
        body.fill(0);
        said.fill(0);
    }
}

/*
 * One sent file, or UnopenedError: anybody with the link can send bytes that are no drop. What a
 * changed page wrote against the rules is left out and the file still opens.
 */
export async function openDrop(
    drop: { keyEnvelope: Uint8Array; bodyEnvelope: Uint8Array },
    keys: { privateKey: Uint8Array; kemSecretKey: Uint8Array },
    ctx: DropContext,
) {
    const refused = () => new UnopenedError(DROP_UNREADABLE);
    const { keyEnvelope, bodyEnvelope } = drop;
    if (
        bodyEnvelope.length < DROP_BODY_MIN_BYTES ||
        bodyEnvelope.length > DROP_BODY_MAX_BYTES ||
        (bodyEnvelope.length - DROP_BODY_MIN_BYTES) % DETAILS_STEP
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
        const details = readDetails(body.subarray(VERSION_RECORD_BYTES));
        return { record: readVersionRecord(body.subarray(0, VERSION_RECORD_BYTES)), details };
    } catch {
        throw refused();
    } finally {
        key?.fill(0);
        body?.fill(0);
    }
}

function readDetails(bytes: Uint8Array): OpenedDropDetails {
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
