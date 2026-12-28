import { describe, expect, it } from 'vitest';
import core from '../__fixtures__/core-family-sharing.json';
import { acceptRosters, type AcceptedRosters } from './group-trust';
import { parseRoster, type SignedGroupStatement } from './groups';
import { READER, person, type Person } from './group-testkit';
import {
    carryShares,
    checkMark,
    readFamilyShares,
    replaceFamilyShares,
    checkRecordAsGrantee,
    rostersOnChain,
    verifyFamilyShares,
    verifyShareRecord,
    type SignedShareRecord,
} from './family-shares';
import { policyOf } from './policies';
import { decode } from '../primitives/keys';

/*
 * Sharing from family folders as the Rust core makes it
 * (crates/hushos-core/examples/family_sharing_fixtures.rs): its format 3
 * chain, whose policy change the core's roster_next built, is accepted here
 * with the setting at its head; the records and the folder's list it signed
 * verify here; and a key change here carries and ends what the core's did.
 * The other direction is crates/hushos-core/tests/family_sharing_fixtures.rs.
 * Regenerate both with `bun run fixtures:groups` at the repository root.
 */

type Served = {
    statement: string;
    signature: { ed25519: string; mlDsa: string };
    signerSignature: string;
};
const signed = (value: Served): SignedGroupStatement => ({
    statement: decode(value.statement),
    signature: { ed25519: decode(value.signature.ed25519), mlDsa: decode(value.signature.mlDsa) },
    signerSignature: decode(value.signerSignature),
});

async function people() {
    return (await Promise.all([1, 2, 3, 4].map((n) => person(n)))) as [
        Person,
        Person,
        Person,
        Person,
    ];
}

/*
 * The core's chains, all under the same keys: the family, one whose setting
 * narrows and widens again, and one the leaver leaves and comes back to.
 */
const chains = {
    chain: core.chain,
    flip: { ...core.chain, ...core.flip },
    back: { ...core.chain, ...core.back },
} as const;
type ChainName = keyof typeof chains;

async function acceptedTo(head: number, name: ChainName = 'chain') {
    const of = chains[name];
    const chain = await acceptRosters({
        groupId: of.groupId,
        firstKeys: of.firstKeys,
        rosters: (of.rosters as Served[]).slice(0, head).map(signed),
        successions: (of.successions as Served[]).map(signed),
        ...READER,
        mlDsaKeys: of.mlDsaKeys,
    });
    if (chain.status !== 'accepted') throw new Error(`the core's chain forked at ${chain.version}`);
    return chain as AcceptedRosters;
}

const served = (name: ChainName = 'chain') =>
    (chains[name].rosters as Served[]).map((roster) => roster.statement);

async function keysOf(n: number | null) {
    if (n === null) return null;
    const who = (await people())[n - 1]!;
    return {
        encryptionPublicKey: decode(who.served.encryptionPublicKey, 32),
        kemPublicKey: who.kemPublicKey,
    };
}

describe('the core’s family sharing', () => {
    it('is a format 3 chain whose head lets everyone share, its policy change built by the core', async () => {
        const chain = await acceptedTo(core.chain.rosters.length);
        expect(chain.roster.format).toBe(core.head.format);
        expect(policyOf(chain.roster, 'sharing')).toBe(core.head.sharing);
        // Off before the change, which reads here exactly as the core built it.
        expect(policyOf((await acceptedTo(1)).roster, 'sharing')).toBe('off');
        const change = parseRoster(decode(core.policyChange.statement));
        expect(change.policies).toEqual([{ name: 'sharing', value: 'everyone' }]);
        expect(core.policyChange.statement).toBe((core.chain.rosters as Served[])[1]!.statement);
    });

    it('verifies every record the core signed, to the digest it named', async () => {
        for (const record of core.records) {
            const chain = await acceptedTo(record.head);
            const verdict = await verifyShareRecord({
                chain,
                rosters: await rostersOnChain(chain, served()),
                signed: record.signed as SignedShareRecord,
                expect: {
                    ...record.expect,
                    granteeKeys: await keysOf(record.expect.granteeKeysOf),
                },
            });
            expect(verdict, record.name).toMatchObject({ ok: true, digest: record.digest });
        }
    });

    it('lets the recipient check the core’s record under the sharer’s own keys', async () => {
        const all = await people();
        const sharer = all[core.grantee.sharer - 1]!;
        const check = async (nodeId: string) =>
            checkRecordAsGrantee({
                signed: core.grantee.signed as SignedShareRecord,
                sharer: {
                    userId: sharer.userId,
                    signingPublicKey: decode(sharer.served.signingPublicKey, 32),
                    mlDsaPublicKey: decode(sharer.served.mlDsaPublicKey),
                },
                workspaceId: core.area,
                nodeId,
                granteeUserId: core.grantee.grantee,
                granteeKeys: await Promise.all(core.grantee.keysOf.map((n) => keysOf(n))).then(
                    (keys) => keys.filter((k) => k !== null),
                ),
            });
        expect(await check(core.grantee.nodeId)).toBe(core.grantee.expected);
        expect(await check('0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f')).toBe(false);
    });

    it('opens the folder’s list as the core wrote it, and only for that folder', async () => {
        const chain = await acceptedTo(core.list.head);
        const rosters = await rostersOnChain(chain, served());
        const verified = await verifyFamilyShares({
            chain,
            rosters,
            workspaceId: core.area,
            document: core.list.document,
        });
        expect(verified.list.listVersion).toBe(core.list.listVersion);
        expect(verified.digest).toBe(core.list.digest);
        await expect(
            verifyFamilyShares({
                chain,
                rosters,
                workspaceId: '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f',
                document: core.list.document,
            }),
        ).rejects.toThrow('This folder’s list of shares could not be checked.');
    });

    it('carries, ends and refuses at a key change what the core’s did', async () => {
        expect(core.carries.length).toBeGreaterThan(0);
        const accepted = new Map<string, AcceptedRosters>();
        for (const c of core.carries) {
            const name = c.chain as ChainName;
            const head = c.head ?? chains[name].rosters.length;
            const key = `${name}:${head}`;
            // Each chain accepted once: accepting verifies every roster's signatures.
            if (!accepted.has(key)) accepted.set(key, await acceptedTo(head, name));
            const chain = accepted.get(key)!;
            const all = served(name);
            const rosters = await rostersOnChain(
                chain,
                c.served ? c.served.map((version) => all[version - 1]!) : all,
            );
            const outcome = await (async () => {
                const list = await readFamilyShares({
                    chain,
                    rosters,
                    workspaceId: core.area,
                    document: c.document,
                });
                const report = await carryShares({
                    chain,
                    rosters,
                    workspaceId: core.area,
                    list,
                    mark: c.mark ? checkMark(c.mark) : null,
                    items: await Promise.all(
                        c.items.map(async (item) => ({
                            id: item.id,
                            nodeId: item.nodeId,
                            grantee: item.grantee,
                            granteeKeys: await keysOf(item.granteeKeysOf),
                            linkKeys: item.linkKeys,
                            record: item.record as SignedShareRecord,
                        })),
                    ),
                });
                return {
                    carried: [...report.carried].sort(),
                    ended: report.ended,
                    fromRemoved: report.fromRemoved,
                };
            })().catch((error: Error) => ({ refused: error.message }));
            expect(outcome, c.name).toEqual(c.expected);
        }
    }, 30_000);

    it('writes a list in place of an unreadable one at the core’s version and previous, and reads the core’s', async () => {
        const chain = await acceptedTo(core.chain.rosters.length);
        const rosters = await rostersOnChain(chain, served());
        const manager = (await people())[0]!;
        expect(core.replacements.length).toBeGreaterThan(0);
        for (const c of core.replacements) {
            const { document, verified } = await replaceFamilyShares({
                chain,
                workspaceId: core.area,
                mark: c.mark ? checkMark(c.mark) : null,
                served: c.served
                    ? { version: c.served.version, envelope: decode(c.served.envelope) }
                    : null,
                writerUserId: manager.userId,
                signer: manager.signer,
                signerMlDsaPublicKey: manager.mlDsaPublicKey,
            });
            expect(
                {
                    listVersion: verified.list.listVersion,
                    previousDigest: verified.list.previousDigest,
                },
                c.name,
            ).toEqual(c.expected);
            for (const written of [document, c.document]) {
                const read = await readFamilyShares({
                    chain,
                    rosters,
                    workspaceId: core.area,
                    document: written,
                });
                expect(read, c.name).toMatchObject({
                    list: { listVersion: c.expected.listVersion, entries: [] },
                });
            }
        }
    }, 30_000);
});
