import { describe, expect, it } from 'vitest';
import fixture from '../../../../crates/hushos-core/fixtures/earlier-grant-cases.json';
import { CryptoError, UnopenedError } from '../primitives/errors';
import { decode, encode } from '../primitives/keys';
import { openHybridKnown } from '../primitives/sealing';
import { GROUP, READER, groupKeyAt, person } from './group-testkit';
import { acceptRosters, type AcceptedRosters } from './group-trust';
import { areaGrantContext, openAreaGrant, openEarlierAreaGrant } from './groups';

/*
 * A person's own grants of a family folder's earlier keys, on the cases the Rust core is held to as
 * well (crates/hushos-core/tests/earlier_grants.rs). A key taken here that the member list doesn't name
 * would open whatever the server made up under it.
 */
const accepted = new Map<string, Promise<AcceptedRosters>>();
async function accept(name: keyof typeof fixture.chains) {
    const { rosters, mlDsaKeys } = fixture.chains[name];
    const chain = await acceptRosters({
        groupId: GROUP,
        firstKeys: (await groupKeyAt(1)).publicKey,
        rosters: rosters.map((roster) => ({
            statement: decode(roster.statement),
            signature: {
                ed25519: decode(roster.signature.ed25519),
                mlDsa: decode(roster.signature.mlDsa),
            },
            signerSignature: decode(roster.signerSignature),
        })),
        successions: [],
        mlDsaKeys,
        ...READER,
    });
    if (chain.status !== 'accepted') throw new Error(`${name} forked`);
    return chain;
}
function chainOf(name: string) {
    const known = accepted.get(name) ?? accept(name as keyof typeof fixture.chains);
    accepted.set(name, known);
    return known;
}
type Case = (typeof fixture.cases)[number];
async function answer(c: Case) {
    const { secrets } = await person(c.reader.n, c.reader.keyVersion);
    try {
        const key = await openEarlierAreaGrant(decode(c.envelope), c.ctx, {
            chain: await chainOf(c.chain),
            areaIdSeed: c.areaIdSeed,
            reader: c.claim,
            grantee: secrets,
        });
        return { key: encode(key) };
    } catch (error) {
        if (error instanceof UnopenedError) return 'unopened';
        if (error instanceof CryptoError) return { refused: error.message };
        throw error;
    }
}

describe('a grant of a family folder’s earlier key', () => {
    it.each(fixture.cases)('$name', async (c) => {
        expect(await answer(c)).toEqual(c.expected);
    });

    it('is one the ordinary opening refuses once whoever gave it has left', async () => {
        const c = fixture.cases.find((each) => each.name === 'whoever gave it has left')!;
        const [giver, reader] = [await person(2), await person(3)];
        await expect(
            openAreaGrant(decode(c.envelope), c.ctx, {
                chain: await chainOf(c.chain),
                areaIdSeed: c.areaIdSeed,
                granterMlDsaPublicKey: giver.mlDsaPublicKey,
                reader: c.claim,
                grantee: reader.secrets,
            }),
        ).rejects.toThrow('not from an active member');
    });

    it('leaves nothing of a key that isn’t the one listed', async () => {
        const c = fixture.cases.find(
            (each) => each.name === 'signed by a stranger, with a key of their own',
        )!;
        const { secrets } = await person(3);
        for (const isRight of [
            async () => false,
            async () => {
                throw new Error('the check broke');
            },
        ]) {
            let seen: Uint8Array | null = null;
            await expect(
                openHybridKnown(
                    decode(c.envelope),
                    32,
                    secrets,
                    {
                        info: 'hushos/group/area-grant/v1',
                        associatedData: areaGrantContext(c.ctx),
                        statement: async (bytes) => bytes,
                        noun: 'grant',
                        invalid: 'x',
                        unsigned: 'x',
                    },
                    {
                        isRight: (payload) => {
                            seen = payload;
                            expect(payload.some((byte) => byte !== 0)).toBe(true);
                            return isRight();
                        },
                        wrong: 'wrong',
                    },
                ),
            ).rejects.toThrow();
            expect(seen!.every((byte) => byte === 0)).toBe(true);
        }
    });
});
