import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import type { ServedKeys } from '../account/identity';
import type { MemberLink } from '../account/identity-v3';
import { edAlone, edHalf, leavesOpen } from '../drive/row-verdict';
import type { SignedRecord } from '../drive/signed-records';
import { decode, encode } from '../primitives/keys';
import type { BatchProof } from '../primitives/signature-batch';
import {
    digest,
    metadataStatements,
    type MetadataStatement,
    type RekeyedRecord,
} from '../primitives/signatures';
import type { SignerPin } from '../trust/writer-keys';
import { signedOf, type SignedJson } from './family-v3-fixture-testkit';
import { AREA, GROUP, READER } from './group-testkit';
import { acceptRosters } from './group-trust';
import { judgeWith, recordVerdicts } from './group-verdicts';
import type { GroupPublicKey } from './groups';

/*
 * Who wrote a record in a family folder where version 2 has a part in it, as both languages are held to it
 * (scripts/version-two-family-cases.ts writes the cases, with every answer stated by hand;
 * `crates/hushos-core/src/groups/version_two_family_cases_tests.rs` reads the same file). An answer that differs
 * between the two would blame a member on one device and clear them on another.
 */
type Half = { signature: number; index: number; count: number; path: string };
type Signed = { signature: string; half: Half | null };
type Writer = {
    user: string;
    served: string | null;
    unsaid?: true;
    version?: number;
    links: string[] | null;
    pinned?: string;
    personal?: string;
    noted?: true;
    gone?: true;
    kept?: 'nothing' | 'no answer';
};
type Case = {
    name: string;
    chain: string | null;
    me: string;
    writers: Writer[];
    copy?: string | null;
};
type Served = ServedKeys & { keysSignature: string };
const cases = JSON.parse(
    readFileSync(
        new URL(
            '../../../../crates/hushos-core/fixtures/version-two-family-cases.json',
            import.meta.url,
        ),
        'utf8',
    ),
) as {
    people: Record<
        string,
        {
            userId: string;
            served: Served;
            pin: SignerPin & { keyVersion: number; mlDsaPublicKeyHash: string };
        }
    >;
    links: Record<string, MemberLink>;
    firstKeys: GroupPublicKey;
    chains: Record<string, SignedJson[]>;
    statement: MetadataStatement;
    envelope: string;
    nodeKey: string;
    rows: Record<string, Signed>;
    locked: Record<
        string,
        {
            envelope: string;
            origin: { envelope: string; signerId: string | null; keyEnvelope: string } & Signed;
            change: Signed;
        }
    >;
    latticeSignatures: string[];
    cases: (Case & {
        row: string;
        half: string | null;
        signer: string | null;
        expected: string;
        byFamily: boolean;
        toSign?: string;
        unasked?: string;
    })[];
    keptCases: (Case & {
        record: string;
        rekeyer: string | null;
        without: ('writer' | 'change')[];
        expected: [string, string, boolean | null];
        unasked?: [string, string, boolean | null];
    })[];
};
const named = <T extends { name: string }>(list: T[]) =>
    list.map((one) => [one.name, one] as const);
const idOf = (name: string | null) => (name === null ? null : cases.people[name]!.userId);
const proofOf = (half: Half | null): BatchProof | null =>
    half && {
        count: half.count,
        index: half.index,
        path: half.path ? decode(half.path) : new Uint8Array(),
        signature: decode(cases.latticeSignatures[half.signature]!),
    };
const nameOf = (envelope: Uint8Array): SignedRecord => ({
    record: 'metadata',
    statement: cases.statement,
    envelope,
});

const mlDsaKeys = Object.fromEntries(
    await Promise.all(
        Object.values(cases.people).map(
            async ({ served: { mlDsaPublicKey } }) =>
                [await digest(decode(mlDsaPublicKey)), mlDsaPublicKey] as const,
        ),
    ),
);

const chains = new Map<string, ReturnType<typeof acceptRosters>>();
async function chainOf(name: string) {
    const accepting =
        chains.get(name) ??
        acceptRosters({
            groupId: GROUP,
            firstKeys: cases.firstKeys,
            rosters: cases.chains[name]!.map(signedOf),
            successions: [],
            mlDsaKeys,
            ...READER,
        });
    chains.set(name, accepting);
    const chain = await accepting;
    if (chain.status !== 'accepted') throw new Error('Expected a list that holds.');
    return chain;
}

type Halves = Map<string, BatchProof | null>;
/* `halves`: null for what the Ed25519 halves say by themselves. */
async function verdictsOf(at: Case, halves: Halves | null, signs = false) {
    const chain = at.chain === null ? null : await chainOf(at.chain);
    const me = cases.people[at.me]!;
    const personal = at.writers.flatMap(({ user, personal, noted }) =>
        personal ? [{ user, keys: personal, noted }] : [],
    );
    return recordVerdicts({
        groupId: GROUP,
        workspaceId: AREA,
        reading: chain ? { status: 'accepted', chain } : { status: 'unavailable' },
        writers: at.writers.map((writer) => {
            const { keysSignature, ...keys } = cases.people[writer.served ?? writer.user]!.served;
            const pin = writer.personal && cases.people[writer.personal]!.pin;
            return {
                userId: idOf(writer.user)!,
                pinned: writer.pinned
                    ? { ...cases.people[writer.pinned]!.pin, trustedVia: null }
                    : null,
                served:
                    writer.served === null
                        ? null
                        : {
                              ...keys,
                              keyVersion: writer.version ?? keys.keyVersion,
                              ...(writer.unsaid ? {} : { keysSignature }),
                          },
                links: writer.links && writer.links.map((name) => cases.links[name]!),
                gone: writer.gone,
                kept: writer.kept,
                personal: pin ? { current: pin.signingPublicKey, retired: [], pin } : null,
            };
        }),
        trusted: new Map(
            [{ user: at.me, keys: at.me, noted: undefined }, ...personal].map(
                ({ user, keys, noted }) => {
                    const current = decode(cases.people[keys]!.served.signingPublicKey);
                    const onlyVersion2 = noted && [current];
                    return [idOf(user)!, { current, retired: [], onlyVersion2 }];
                },
            ),
        ),
        me: me.userId,
        own: { current: me.served, retired: [] },
        areas: { [AREA]: 1 },
        signs,
        proofOf: halves ? (ed) => halves.get(encode(ed)) ?? null : edAlone,
    });
}
test.each(named(cases.cases))('a record, %s', async (_, at) => {
    const signature = cases.rows[at.row]!.signature;
    const half = at.half === null ? null : proofOf(cases.rows[at.half]!.half);
    const halves = new Map([[encode(edHalf(decode(signature))), half]]);
    const envelope = decode(cases.envelope);
    const statements = () => metadataStatements(cases.statement, envelope);
    const record = {
        statements,
        signed: () => nameOf(envelope),
        signer: idOf(at.signer),
        signature,
    };
    const verdict = await verdictsOf(at, halves);
    const { integrity, via } = await verdict(statements, record.signer, signature, record.signed);
    expect([integrity, via !== null]).toEqual([at.expected, at.byFamily]);
    if (at.unasked !== undefined) {
        const say = async (given: Halves | null) => {
            const judge = await verdictsOf(at, given);
            const said = await judge(statements, record.signer, signature, record.signed);
            return said.integrity;
        };
        const none = await say(new Map());
        const open = await leavesOpen(none, [signature], () => say(null));
        expect(open ? 'unasked' : none).toBe(at.unasked);
    }
    if (at.copy === undefined) return;
    const signs = await verdictsOf(at, halves, true);
    const toSign = await signs(statements, record.signer, signature, record.signed);
    if (at.toSign) expect(toSign.integrity).toBe(at.toSign);
    const copied = judgeWith(signs)(record);
    if (at.copy === null) await expect(copied).rejects.toThrow('couldn’t check who wrote this');
    else expect(await copied).toBe(at.copy);
});

test.each(named(cases.keptCases))('a record locked again, %s', async (_, at) => {
    const { envelope, origin, change } = cases.locked[at.record]!;
    const halves = new Map(
        [['writer', origin] as const, ['change', change] as const].map(
            ([whose, { signature, half }]) => [
                encode(edHalf(decode(signature))),
                at.without.includes(whose) ? null : proofOf(half),
            ],
        ),
    );
    const record: RekeyedRecord = {
        record: 'metadata',
        statement: cases.statement as never,
        keyEpoch: 2,
        envelope: decode(envelope),
        origin: {
            envelope: decode(origin.envelope),
            signerId: origin.signerId,
            signature: decode(origin.signature),
            keyEnvelope: decode(origin.keyEnvelope),
        },
        rekeySignature: decode(change.signature),
    };
    const nodeKey = decode(cases.nodeKey);
    const rekeyer = idOf(at.rekeyer);
    const said = await (await verdictsOf(at, halves)).rekeyed(record, nodeKey, rekeyer);
    expect([said.origin.integrity, said.rekeyer.integrity, said.bound]).toEqual(at.expected);
    if (at.unasked !== undefined) {
        const say = async (given: Halves | null) =>
            (await verdictsOf(at, given)).rekeyed(record, nodeKey, rekeyer);
        const none = await say(new Map());
        const word = async (whose: 'origin' | 'rekeyer', ...signatures: string[]) => {
            const { integrity } = none[whose];
            const alone = async () => (await say(null))[whose].integrity;
            return (await leavesOpen(integrity, signatures, alone)) ? 'unasked' : integrity;
        };
        const words = [
            await word('origin', change.signature, origin.signature),
            await word('rekeyer', change.signature),
        ];
        expect([...words, none.bound]).toEqual(at.unasked);
    }
    if (at.copy === undefined) return;
    const copied = judgeWith(await verdictsOf(at, halves, true))({
        statements: () => metadataStatements(cases.statement, record.envelope),
        signed: () => nameOf(record.envelope),
        signer: rekeyer,
        signature: null,
        rekeyed: { record, nodeKey, rekeyer },
    });
    if (at.copy === null) await expect(copied).rejects.toThrow('couldn’t check who wrote this');
    else expect(await copied).toBe(at.copy);
});
