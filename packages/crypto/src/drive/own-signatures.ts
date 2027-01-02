import { copyOf, decode, encode } from '../primitives/keys';
import { BATCH_MAX, sameWriter, signBatch, type Writer } from '../primitives/signature-batch';
import {
    metadataStatementAs,
    signStatement,
    versionStatementAs,
    type SignatureForm,
} from '../primitives/signatures';
import { edHalf, halfIdOf } from './half-id';
import type { HeldHalves } from './held-halves';
import { packRecordSignature } from './record-signature';
import { recordCopy, recordStatement, type SignedRecord } from './signed-records';

/*
 * Where this account signs what it writes (docs/identity-v3-design.md 4): on version 2 keys in version 1, on version 3
 * keys in version 2. The Ed25519 half is made with the record. The lattice half is one for all records of a request, so
 * it waits until the request is there: what was signed is kept here by its signature, and a batch is only ever made of
 * that. Nothing a page hands in is signed.
 *
 * The record is kept as well, because the account may move to version 3 keys on another device between the signing and
 * the sending. It is then signed again as it stands, in the form that was decided for it, and nothing is sealed anew.
 *
 * A session has one of these, and a lock leaves it behind (session.ts, forgetDriveKeys).
 */
/* As the open identity has them. `mlDsa` null for version 2 keys, which sign version 1. */
export type OwnSigner = {
    userId: string;
    keyVersion: number;
    signingKey: Uint8Array;
    mlDsa: { secretKey: Uint8Array; publicKey: string } | null;
};
/* One request's lattice halves, as its body has them (SignatureHalves in packages/drive/src/api.ts). */
export type RequestHalves = {
    batches: { count: number; signature: string }[];
    records: { id: string; batch: number; index: number; path: string }[];
};
export type SignedNow =
    | { signatures: string[]; halves: RequestHalves | null; tooOld?: undefined }
    | { tooOld: string[] };
type Made = {
    record: SignedRecord;
    form: SignatureForm;
    writer: Writer;
    /* What version 2 signed, a leaf of the batch; null for version 1. */
    statement: Uint8Array | null;
};
const FORMS = { ordinary: 'written', saved: 'saved', resealed: 'resealed' } as const;
/*
 * How many are kept, the one longest not asked for let go first. A request is signed right before it leaves, and the
 * largest brings 400 records (200 versions restored): five of those. One that failed may be sent again as it was after
 * any time (a copy waits for room, a file taken in for an answer), so its records are kept apart (`keep`), where
 * nothing that lands takes their place.
 */
const MOST = { made: 2_048, failed: 8_192 };

export type OwnSignatures = ReturnType<typeof createOwnSignatures>;
/* `held`: a half made here is as good as one that was checked, so what this account just wrote reads so at once. */
export function createOwnSignatures(held?: HeldHalves, most = MOST) {
    const made = new Map<string, Made>();
    const failed = new Map<string, Made>();
    const put = (to: typeof made, signature: string, what: Made) => {
        to.delete(signature);
        to.set(signature, what);
        if (to.size > (to === made ? most.made : most.failed)) to.delete(to.keys().next().value!);
    };
    /* These went out and didn't land. Those that aren't here any more, or never were, are passed over. */
    function keep(signatures: readonly string[]) {
        for (const signature of signatures) {
            const what = made.get(signature) ?? failed.get(signature);
            if (!what) continue;
            made.delete(signature);
            put(failed, signature, what);
        }
    }

    /* A record signed by `by`, as its row's column takes it, base64url. */
    async function sign(by: OwnSigner, given: SignedRecord, form: SignatureForm = 'ordinary') {
        const [own, record] = [signerCopy(by), recordCopy(given)];
        const writer = writerOf(own);
        try {
            const whole = own.mlDsa !== null;
            const statement = whole
                ? await recordStatement(record, { form: FORMS[form], writer })
                : record.record === 'metadata'
                  ? await metadataStatementAs(form, record.statement, record.envelope)
                  : await versionStatementAs(form, record.statement, record.envelope);
            const ed25519 = await signStatement(statement, own.signingKey);
            const signature = encode(
                whole
                    ? packRecordSignature({
                          form: FORMS[form],
                          writer: 'account',
                          version: own.keyVersion,
                          linkId: null,
                          originVersion: null,
                          held: false,
                          signature: ed25519,
                      })
                    : ed25519,
            );
            put(made, signature, { record, form, writer, statement: whole ? statement : null });
            return signature;
        } finally {
            forget(own);
        }
    }

    /*
     * The signatures of one request as `by` signs now, in their order, and the lattice halves that go with them: a
     * batch for every 256. A signature that isn't of `by`'s present keys is made again. `halves` null on version 2 keys.
     * Asked again for the same request it answers with the same signatures: an answer may have been lost. `tooOld`:
     * those it has nothing of any more, and then there is no answer for the others either.
     */
    async function asNow(by: OwnSigner, given: readonly string[]): Promise<SignedNow> {
        const [own, asked] = [signerCopy(by), [...given]];
        const writer = writerOf(own);
        try {
            const here = new Map<string, Made>();
            const tooOld: string[] = [];
            for (const signature of asked) {
                const kept = made.get(signature) ?? failed.get(signature);
                if (kept?.writer.kind === 'account' && kept.writer.userId === own.userId)
                    here.set(signature, kept);
                else tooOld.push(signature);
            }
            if (tooOld.length) return { tooOld };
            const signatures: string[] = [];
            const statements = new Map<string, Uint8Array>();
            for (const signature of asked) {
                const kept = here.get(signature)!;
                const same =
                    sameWriter(kept.writer, writer) &&
                    (kept.statement !== null) === (own.mlDsa !== null);
                const now = same ? signature : await sign(own, kept.record, kept.form);
                signatures.push(now);
                const statement = same ? kept.statement : made.get(now)!.statement;
                if (statement) statements.set(now, statement);
            }
            if (!own.mlDsa) return { signatures, halves: null };
            const halves = await halvesOf(statements, writer, own.mlDsa.secretKey);
            const publicKey = decode(own.mlDsa.publicKey);
            for (const statement of held ? statements.values() : [])
                held!.add(await held!.named(statement, publicKey));
            return { signatures, halves };
        } finally {
            forget(own);
        }
    }
    return { sign, asNow, keep };
}

async function halvesOf(
    statements: ReadonlyMap<string, Uint8Array>,
    writer: Writer,
    mlDsaSecretKey: Uint8Array,
): Promise<RequestHalves> {
    const all = [...statements];
    const { batches, records }: RequestHalves = { batches: [], records: [] };
    for (let from = 0; from < all.length; from += BATCH_MAX) {
        const some = all.slice(from, from + BATCH_MAX);
        const { signature, places } = await signBatch(
            some.map(([, statement]) => statement),
            writer,
            mlDsaSecretKey,
        );
        for (const [at, { index, path }] of places.entries())
            records.push({
                id: halfIdOf(edHalf(decode(some[at]![0]))),
                batch: batches.length,
                index,
                path: encode(path),
            });
        batches.push({ count: some.length, signature: encode(signature) });
    }
    return { batches, records };
}

const writerOf = ({ userId, keyVersion }: OwnSigner): Writer => ({
    kind: 'account',
    userId: userId.toLowerCase(),
    keyVersion,
});
/* The keys as they were when the signing began: a lock wipes the session's own meanwhile. */
function signerCopy(by: OwnSigner): OwnSigner {
    return {
        userId: by.userId.toLowerCase(),
        keyVersion: by.keyVersion,
        signingKey: copyOf(by.signingKey),
        mlDsa: by.mlDsa && { ...by.mlDsa, secretKey: copyOf(by.mlDsa.secretKey) },
    };
}
function forget(own: OwnSigner) {
    own.signingKey.fill(0);
    own.mlDsa?.secretKey.fill(0);
}
