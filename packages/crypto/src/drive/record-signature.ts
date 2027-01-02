import { CryptoError } from '../primitives/errors';
import type { Writer } from '../primitives/signature-batch';
import { SIZES } from '../primitives/sizes';
import type { RecordForm } from './signed-records';

/*
 * What a row keeps of a record signed in version 2 (docs/identity-v3-design.md
 * 4, "What a row keeps"): the Ed25519 half, and in front of it all of the
 * statement that the row's own columns don't say.
 *
 *   2 || form || writer's kind || held || u32be(version) || u32be(origin's version) || link's id || Ed25519 signature
 *
 * A version is an account's key version or a link's generation. The origin is
 * the record a key change kept: a rekeyed statement names its writer's version,
 * which an origin signed in version 1 doesn't say. 0 for every other form.
 * Whatever copies a signature copies its form and its writer's key version
 * with it, and there is no second column to forget. An account's id stays in
 * the row's own column, which is emptied when the account is deleted. A link's
 * is here, 16 bytes, for no column has one: only a link's signature has that
 * part. A version 1 signature is the 64 bytes alone, and the length tells them
 * apart.
 */
const HEAD = SIZES.writerSignature[2] - SIZES.ed25519.signature;
const LINK_ID = 16;
const LENGTHS = { account: SIZES.writerSignature[2], link: SIZES.linkWriterSignature };
/* By their number, which is their place here plus one. A later app adds at the end. */
const FORMS: readonly RecordForm[] = ['written', 'saved', 'resealed', 'rekeyed'];
const KINDS: readonly Writer['kind'][] = ['account', 'link'];

/* What a row keeps of a version 2 signature. `held` belongs to a rekeyed record alone, and is false for any other. */
export type RecordSignature = {
    form: RecordForm;
    writer: Writer['kind'];
    version: number;
    /* Of the link that signed; null for an account, whose id the row's column has. */
    linkId: string | null;
    /* Of the kept record's writer, in a rekeyed one alone. */
    originVersion: number | null;
    held: boolean;
    signature: Uint8Array;
};

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const idBytes = (id: string) =>
    Uint8Array.from(id.replaceAll('-', '').match(/../g)!, (byte) => Number.parseInt(byte, 16));
const idText = (bytes: Uint8Array) =>
    Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'))
        .join('')
        .replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
const isVersion = (value: number | null) =>
    Number.isInteger(value) && value! >= 1 && value! <= 0xffffffff;

export function packRecordSignature(kept: RecordSignature): Uint8Array {
    const { form, writer, version, linkId, originVersion, held, signature } = kept;
    const at = [FORMS.indexOf(form), KINDS.indexOf(writer)];
    if (
        at.includes(-1) ||
        !isVersion(version) ||
        (writer === 'link' ? !UUID.test(linkId ?? '') : linkId !== null) ||
        (form === 'rekeyed' ? !isVersion(originVersion) : originVersion !== null || held) ||
        signature.length !== SIZES.ed25519.signature
    )
        throw new CryptoError('Invalid signature.');
    const packed = new Uint8Array(LENGTHS[writer]);
    packed.set([2, at[0]! + 1, at[1]! + 1, held ? 1 : 0]);
    const versions = new DataView(packed.buffer);
    versions.setUint32(4, version);
    versions.setUint32(8, originVersion ?? 0);
    if (linkId) packed.set(idBytes(linkId), HEAD);
    packed.set(signature, packed.length - signature.length);
    return packed;
}

/*
 * A row's signature as it is served.
 * - `v1`: the 64 bytes of version 1;
 * - `newer`: a version, a form or a kind of writer that came after this app.
 *   Nobody is blamed: HushOS has to be updated to say who wrote the record;
 * - anything else that isn't a version 2 signature is refused.
 */
export type ServedSignature =
    | { is: 'v1'; signature: Uint8Array }
    | { is: 'newer' }
    | ({ is: 'v2' } & RecordSignature);
export function readRecordSignature(served: Uint8Array): ServedSignature {
    if (served.length === SIZES.writerSignature[1]) return { is: 'v1', signature: served.slice() };
    const [layout = 0, form = 0, kind = 0, held = 0] = served;
    // Whatever comes later has a head as well, and no signature is shorter than Ed25519's.
    if (layout < 2 || form < 1 || kind < 1 || served.length < SIZES.writerSignature[2])
        throw new CryptoError('Invalid signature.');
    if (layout > 2 || form > FORMS.length || kind > KINDS.length) return { is: 'newer' };
    const writer = KINDS[kind - 1]!;
    if (served.length !== LENGTHS[writer]) throw new CryptoError('Invalid signature.');
    const versions = new DataView(served.buffer, served.byteOffset);
    const [version, origin] = [versions.getUint32(4), versions.getUint32(8)];
    const rekeyed = FORMS[form - 1] === 'rekeyed';
    if (version < 1 || held > 1 || (rekeyed ? origin < 1 : origin > 0 || held > 0))
        throw new CryptoError('Invalid signature.');
    return {
        is: 'v2',
        form: FORMS[form - 1]!,
        writer,
        version,
        linkId: writer === 'link' ? idText(served.slice(HEAD, HEAD + LINK_ID)) : null,
        originVersion: rekeyed ? origin : null,
        held: held === 1,
        signature: served.slice(served.length - SIZES.ed25519.signature),
    };
}

/*
 * The writer a row names: a link by the signature alone, an account by the id in the row's column.
 * Null where that has none: the account was deleted.
 */
export function rowWriter(kept: RecordSignature, signerId: string | null): Writer | null {
    if (kept.linkId) return { kind: 'link', linkId: kept.linkId, generation: kept.version };
    return signerId ? { kind: 'account', userId: signerId, keyVersion: kept.version } : null;
}

/* The key version a row's signature names; null for one in version 1, which names none, and one that can't be read. */
export function namedVersion(signature: Uint8Array) {
    try {
        const by = readRecordSignature(signature);
        return by.is === 'v2' ? by.version : null;
    } catch {
        return null;
    }
}

/* Whether a link signed it, as its own word: no account is beside such a one in its row. */
export function isByLink(signature: Uint8Array) {
    try {
        const by = readRecordSignature(signature);
        return by.is === 'v2' && by.writer === 'link';
    } catch {
        return false;
    }
}

/* What nobody's keys are asked about: a change of keys is no record a writer made, whoever signed it. */
export function isKeyChange(signature: Uint8Array) {
    try {
        const by = readRecordSignature(signature);
        return by.is === 'v2' && by.form === 'rekeyed';
    } catch {
        return false;
    }
}

/* Under which the lattice half of a record is kept and asked for: its Ed25519 half's digest. */
export async function halfId(signature: Uint8Array) {
    if (signature.length !== SIZES.ed25519.signature) throw new CryptoError('Invalid signature.');
    return new Uint8Array(await crypto.subtle.digest('SHA-256', signature.slice()));
}
