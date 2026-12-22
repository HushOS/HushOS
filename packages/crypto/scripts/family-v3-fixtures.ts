import { writeFile } from 'node:fs/promises';
import {
    EXPECTED,
    SEALS,
    fixtureHistory,
    fixturePeople,
    grantContext,
    keyContext,
    signedJson,
} from '../src/groups/family-v3-fixture-testkit';
import { AREA_SEED, acceptedTo } from '../src/groups/group-testkit';
import { sealAreaGrant, sealGroupKey } from '../src/groups/groups';
import { encode } from '../src/primitives/keys';

/*
 * A family half on identity version 3 as the web signs and seals it, for the
 * Rust core to accept and open (`crates/hushos-core/tests/family_v3_fixtures.rs`).
 * Writes `crates/hushos-core/fixtures/web-family-v3.json`; the core's mirror is
 * `examples/family_v3_fixtures.rs`, which signs the same lists with the keys of
 * the people written here. Regenerate both with `bun run fixtures:family-v3` at
 * the root.
 */
const people = await fixturePeople();
const h = await fixtureHistory(people);
const seals = [];
for (const [index, { kind, list, from, to }] of SEALS.entries()) {
    const chain = await acceptedTo(h, list, Object.values(people));
    const [by, reader, payload] = [people[from], people[to], EXPECTED[index]!];
    const envelope =
        kind === 'key'
            ? await sealGroupKey(payload, keyContext(chain, by, reader), {
                  chain,
                  holderKemPublicKey: reader.kemPublicKey,
                  sealer: by.signer,
              })
            : await sealAreaGrant(payload, grantContext(chain, by, reader), {
                  chain,
                  areaIdSeed: AREA_SEED,
                  granteeKemPublicKey: reader.kemPublicKey,
                  granter: by.signer,
              });
    seals.push({ kind, list, from, to, envelope: encode(envelope) });
}
const fixture = {
    people: Object.fromEntries(
        Object.entries(people).map(([name, { userId, seeds, served }]) => [
            name,
            { userId, seeds, served },
        ]),
    ),
    rosters: h.rosters.map(signedJson),
    successions: h.successions.map(signedJson),
    seals,
};
await writeFile(
    new URL('../../../crates/hushos-core/fixtures/web-family-v3.json', import.meta.url),
    `${JSON.stringify(fixture, null, 4)}\n`,
);
console.log('Wrote crates/hushos-core/fixtures/web-family-v3.json');
