import { expect, test } from 'vitest';
import cases from '../../../../crates/hushos-core/fixtures/version-two-cases.json';
import type { MemberLink } from '../account/identity-v3';
import { decode } from '../primitives/keys';
import { integrityOf, metadataStatements, type TrustedSigner } from '../primitives/signatures';
import {
    keysOfPin,
    onlyVersion2,
    pairsIn,
    pairsOf,
    type SignerPair,
    type SignerPin,
} from '../trust/writer-keys';
import { createDeviceKey, rememberAccountKey } from '../account/device';
import { createIdentity } from '../account/identity';
import {
    createCryptoSession,
    type CryptoRequests,
    type CryptoResults,
    type DriveSigners,
} from '../session';
import { edHalf, isLonger, proofsIn, versionTwoIntegrity } from './row-verdict';
import { recordOfRow, type SignedRecord } from './signed-records';

/*
 * Who wrote a row signed in version 2, as both languages are held to it (scripts/version-two-cases.ts writes the cases,
 * with every answer stated by hand; `crates/hushos-core/tests/version_two_cases.rs` reads the same file). An answer that
 * differs between the two would blame a writer on one device and clear them on another.
 */
type Name = Exclude<keyof typeof cases.identities, 'forked'>;
type Person = (typeof cases.people)[keyof typeof cases.people];
const named = <T extends { name: string }>(list: readonly T[]) =>
    list.map((at) => [at.name, at] as const);
const servedOf = (person: Person) => ({
    id: person.userId,
    mlDsaPublicKey: person.served ? cases.identities[person.served as Name].mlDsaPublicKey : null,
    links: person.links.map((link) => cases.links[link as keyof typeof cases.links] as MemberLink),
});
const pairOf = (pair: { signing: string; mlDsa: string; keyVersion: number }): SignerPair => ({
    keyVersion: pair.keyVersion,
    signingPublicKey: cases.identities[pair.signing as Name].signingPublicKey,
    mlDsaPublicKey: cases.identities[pair.mlDsa as Name].mlDsaPublicKey,
});

test.each(named(Object.values(cases.people)))('a contact’s pairs are %s', async (_, person) => {
    const pairs = await pairsOf(person.userId, person.pin as SignerPin, servedOf(person));
    const { current, retired } = person.pairs;
    expect(pairs).toEqual({ current: current && pairOf(current), retired: retired.map(pairOf) });
    const never = person.never.map((name) => cases.identities[name as Name].signingPublicKey);
    expect(onlyVersion2(pairs).sort()).toEqual(never.sort());
});

/* One half that was garbled on its way takes no other with it. */
test.each(named(cases.answers))('an answer about two records: %s', (_, answer) => {
    const rows = answer.rows.map((name) => cases.rows.find((row) => row.name === name)!);
    const served = {
        batches: rows.map(({ half }) => ({
            count: half!.count,
            signature: cases.latticeSignatures[half!.signature],
        })),
        records: rows.map(({ id, half }, batch) => ({
            id,
            batch,
            index: half!.index,
            path: half!.path,
        })),
    };
    for (const [list, fields] of Object.entries(answer.garbled))
        for (const [field, value] of Object.entries(fields)) {
            const last = served[list as keyof typeof served].at(-1)! as Record<string, unknown>;
            if (value === null) delete last[field];
            else last[field] = value;
        }
    const proofs = proofsIn(served as never);
    const here = rows.filter((row) => proofs(edHalf(decode(row.signature))));
    expect(here.map((row) => row.name)).toEqual(answer.here);
});

test.each(named(cases.rows))('a row is judged: %s', async (_, row) => {
    const person = row.by ? cases.people[row.by as keyof typeof cases.people] : null;
    const seen = 'seen' in row;
    const pin = person?.pin as SignerPin & { onlyVersion2?: string[] };
    const served = person && servedOf(person);
    const keys = person && (await keysOfPin(person.userId, pin, served!));
    const [signature, envelope] = [decode(row.signature), decode(row.record.envelope)];
    const statement = row.record.statement as never;
    if (!isLonger(signature)) {
        const pairs = await pairsOf(person!.userId, pin, served!);
        const signer: TrustedSigner = {
            current: decode(pin.signingPublicKey),
            retired: pin.replacedKeys!.map((one) => decode(one.signingPublicKey)),
            onlyVersion2: [...onlyVersion2(pairs), ...(pin.onlyVersion2 ?? [])].map((key) =>
                decode(key),
            ),
        };
        const statements = () => metadataStatements(statement, envelope);
        expect(await integrityOf(statements, signature, signer)).toBe(row.expected);
        return;
    }
    const halves = row.half && {
        batches: [
            { count: row.half.count, signature: cases.latticeSignatures[row.half.signature]! },
        ],
        records: [{ id: row.id!, batch: 0, index: row.half.index, path: row.half.path }],
    };
    const kind = row.record.record as SignedRecord['record'];
    const signed = recordOfRow(kind, statement, envelope, row.contentRoot);
    const proof = proofsIn(halves)(edHalf(signature));
    const known = person && { writer: keys && pairsIn(person.userId, keys, seen) };
    expect(
        await versionTwoIntegrity({ signed, signerId: row.signer, signature, proof }, known),
    ).toBe(row.expected);
});

/* A reader's worker, as a page asks it: any account's, for none of the rows is by it. */
async function worker() {
    const userId = '99999999-0000-4000-8000-000000000009';
    const root = crypto.getRandomValues(new Uint8Array(32));
    const deviceKey = await createDeviceKey();
    const session = createCryptoSession();
    const call = <K extends keyof CryptoRequests>(operation: K, input: CryptoRequests[K]) =>
        session.handle({ id: 1, operation, input } as Parameters<
            typeof session.handle
        >[0]) as Promise<CryptoResults[K]>;
    const device = { userId, keyVersion: 1, credentialVersion: 1, deviceKeyId: 'device' };
    await call('restore', { deviceKey, bundle: await rememberAccountKey(root, deviceKey, device) });
    await call('identityOpen', { userId, identity: await createIdentity(root, userId) });
    return call;
}
/* What the core has a word of its own for: `unchecked`, for want of a half nobody asked for. */
const word = (integrity: string, waits?: true) => (waits ? 'unasked' : integrity);

/*
 * As a list shows them, with neither their halves nor their writers' keys asked for, and with the keys alone. By the
 * worker itself, where the rule is.
 */
test('what nobody asked a half for is told from what can’t be checked', async () => {
    const call = await worker();
    const listed = async (row: (typeof cases.rows)[number], withKeys: boolean) => {
        const person = row.by ? cases.people[row.by as keyof typeof cases.people] : null;
        const signers: DriveSigners = {};
        if (person) {
            const pin = person.pin as SignerPin;
            const retired = pin.replacedKeys!.map((one) => one.signingPublicKey);
            const seen = 'seen' in row;
            signers[person.userId] = { current: pin.signingPublicKey, retired, seen, pin };
        }
        const at = row.record.statement;
        const by = { signer: row.signer, signature: row.signature };
        const isName = row.record.record === 'metadata';
        const { nodes } = await call('driveVerify', {
            workspaceId: at.workspaceId,
            signers,
            // The server has keys of some of them.
            writers: person?.served && withKeys ? [servedOf(person)] : undefined,
            nodes: [
                {
                    id: at.nodeId,
                    kind: 'file',
                    metadataVersion: at.metadataVersion ?? 1,
                    metadataEnvelope: row.record.envelope,
                    metadataSigner: isName ? by.signer : null,
                    metadataSignature: isName ? by.signature : null,
                    versions: isName
                        ? []
                        : [
                              {
                                  id: at.versionId!,
                                  objectId: at.objectId!,
                                  contentSuite: at.contentSuite!,
                                  contentKeyEnvelope: row.record.envelope,
                                  ...by,
                              },
                          ],
                },
            ],
        });
        const [node] = nodes;
        if (isName) return word(node!.metadata, node!.waits);
        return word(node!.versions[0]!.integrity, node!.versions[0]!.waits);
    };
    // A file in suite 4 reads `newer-app` here, for no row of the web brings its root yet.
    const rows = cases.rows.filter(
        (row) => row.unasked && !(row.record.statement.contentSuite! > 3),
    );
    expect(rows.length).toBeGreaterThan(30);
    for (const row of rows) {
        expect([row.name, await listed(row, false)]).toEqual([row.name, row.unasked]);
        const withKeys = row.unaskedWithKeys ?? row.unasked;
        expect([row.name, await listed(row, true)]).toEqual([row.name, withKeys]);
    }
});
