import { writeFile } from 'node:fs/promises';
import sodium from 'libsodium-wrappers';
import { createIdentity } from '../src/account/identity';
import { openHalf } from '../src/account/identity-halves';
import {
    createIdentityV3,
    openIdentityV3,
    publicIdentityV3,
    upgradeToV3,
} from '../src/account/identity-v3';
import { sealReportKeyV3 } from '../src/drive/reports-v3';
import { openPerson, type SealPerson, type SealsV3Fixture } from '../src/drive/seals-v3-testkit';
import { sealShareKeyV5 } from '../src/drive/shares-v3';
import { decode, encode } from '../src/primitives/keys';

/*
 * Share suite 5 and report suite 3 as the web seals them, for the Rust core to
 * open (`crates/hushos-core/tests/seals_v3_fixtures.rs` and the report's own
 * tests): Jamie's shares with Maya for each pair of identity versions, and one
 * report. Writes `crates/hushos-core/fixtures/web-seals-v3.json`; the core's
 * mirror is `examples/seals_v3_fixtures.rs`. Regenerate both with
 * `bun run fixtures:seals-v3` at the root. Every key is new each time.
 */
await sodium.ready;
const random = (bytes: number) => crypto.getRandomValues(new Uint8Array(bytes));

async function person(): Promise<SealPerson> {
    const userId = crypto.randomUUID().toUpperCase();
    const root = random(32);
    const v2 = await createIdentity(root, userId);
    const { identity: v3 } = await upgradeToV3(root, userId, v2);
    return { userId, accountKey: encode(root), v2, v3 };
}

const nodeKey = random(32);
const people = { jamie: await person(), maya: await person() };
const place = {
    workspaceId: crypto.randomUUID().toUpperCase(),
    nodeId: crypto.randomUUID().toUpperCase(),
    keyEpoch: 3,
};
const shares: SealsV3Fixture['shares'] = [];
for (const [from, to] of [
    [3, 3],
    [3, 2],
    [2, 3],
] as const) {
    const jamie = await openPerson(people.jamie, from);
    const maya = await openPerson(people.maya, to);
    const context = {
        ...place,
        granteeUserId: people.maya.userId,
        granteeKeyVersion: maya.keyVersion,
        granterUserId: people.jamie.userId,
        granterKeyVersion: jamie.keyVersion,
    };
    const envelope = await sealShareKeyV5(nodeKey, maya.recipient, jamie.signer, context);
    shares.push({ from, to, context, envelope: encode(envelope) });
}

/* The core opens no report, so its test needs the operator's bare keys and what the seal is over. */
const context = {
    ...place,
    reportId: crypto.randomUUID().toUpperCase(),
    operatorUserId: crypto.randomUUID().toUpperCase(),
    operatorKeyVersion: 5,
};
const root = random(32);
const operator = await createIdentityV3(root, context.operatorUserId, context.operatorKeyVersion);
const own = await openIdentityV3(root, context.operatorUserId, operator);
const kemSeed = await openHalf(
    root,
    decode(operator.wrappingSalt, 32),
    context.operatorUserId,
    operator.keyVersion,
    'ml-kem-1024-seed-wrap',
    {
        publicKey: operator.kem.publicKey,
        nonce: operator.kem.seedNonce,
        encrypted: operator.kem.encryptedSeed,
    },
);
const report = {
    context,
    operator: {
        encryptionPublicKey: operator.encryptionPublicKey,
        encryptionPrivateKey: encode(own.encryptionPrivateKey),
        kemSeed: encode(kemSeed),
    },
    envelope: encode(await sealReportKeyV3(nodeKey, publicIdentityV3(operator), context)),
};

await writeFile(
    new URL('../../../crates/hushos-core/fixtures/web-seals-v3.json', import.meta.url),
    `${JSON.stringify({ nodeKey: encode(nodeKey), people, shares, report }, null, 4)}\n`,
);
console.log('Wrote crates/hushos-core/fixtures/web-seals-v3.json');
