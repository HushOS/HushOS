import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { acceptRosters, type AcceptedRosters } from '../src/groups/group-trust';
import type { SignedGroupStatement } from '../src/groups/groups';
import { READER, mlDsaKeysOf, person, GROUP, type Person } from '../src/groups/group-testkit';
import {
    openIdentityEncryptionKey,
    openIdentityKemKey,
    type IdentityEnvelope,
} from '../src/account/identity';
import { decode } from '../src/primitives/keys';
import type { LinkWriterFixture } from '../src/drive/link-writer-testkit';
import type { GranteeSecrets } from '../src/drive/shares';

/*
 * The fixture documents both twins share, read once per process from the
 * repository (crates/hushos-core/fuzz/src/fixtures.rs reads the same files):
 * the records the open targets start from and the histories the acceptance
 * target mutates. Read at run time rather than imported, so a Jazzer.js
 * bundle stays small and is not instrumented over 14 MB of JSON.
 */

/* Fixture documents are plain JSON; the targets read the fields they need. */
export type Json = any;

/* The repository root: HUSHOS_ROOT, or the first directory up from here that holds the fixtures. */
export function repository() {
    const fixture = join('packages', 'crypto', 'src', '__fixtures__', 'core.json');
    if (process.env.HUSHOS_ROOT) return process.env.HUSHOS_ROOT;
    for (let at = process.cwd(); ; at = dirname(at)) {
        if (existsSync(join(at, fixture))) return at;
        if (dirname(at) === at) throw new Error('Run from inside the HushOS repository.');
    }
}

const cached = new Map<string, Json>();
function read(relative: string): Json {
    if (!cached.has(relative))
        cached.set(relative, JSON.parse(readFileSync(join(repository(), relative), 'utf8')));
    return cached.get(relative);
}

/* packages/crypto/src/__fixtures__/core.json: records the Rust core sealed. */
export const core = () => read('packages/crypto/src/__fixtures__/core.json');
/* crates/hushos-core/fixtures/web.json: records this twin sealed. */
export const web = () => read('crates/hushos-core/fixtures/web.json');
/* crates/hushos-core/fixtures/photo-cases.json: the `photo` value as a third implementation writes it. */
export const photoCases = () => read('crates/hushos-core/fixtures/photo-cases.json');
/* crates/hushos-core/fixtures/photo-index-cases.json: a photo index's entries as a third implementation packs them. */
export const photoIndexCases = () => read('crates/hushos-core/fixtures/photo-index-cases.json');
/* A link that lets people edit, as this twin or the core made it (web-link-writer.json, core-link-writer.json). */
export const linkWriter = (by: 'web' | 'core'): LinkWriterFixture =>
    read(
        by === 'web'
            ? 'crates/hushos-core/fixtures/web-link-writer.json'
            : 'packages/crypto/src/__fixtures__/core-link-writer.json',
    );
/* crates/hushos-core/fixtures/history-cases.json: the lists of a file's past keys, in both versions. */
export const historyCases = () => read('crates/hushos-core/fixtures/history-cases.json');
/* crates/hushos-core/fixtures/files-v4-cases.json: records signed in version 2, with their keys and lattice halves. */
const versionTwoCases = () => read('crates/hushos-core/fixtures/version-two-cases.json');
export const versionTwoHalves = (): string[] => versionTwoCases().latticeSignatures;
/* Each of its rows as the document `signed_v2` takes: with the pin, the keys and the links its person comes with. */
export function versionTwoRows(): { name: string; expected: string; row: object }[] {
    const { rows, people, identities, links } = versionTwoCases();
    return rows
        .filter((k: Json) => k.id)
        .map((k: Json) => {
            const by = k.by && people[k.by];
            const person = by && {
                userId: by.userId,
                pin: by.pin,
                mlDsaPublicKey: by.served && identities[by.served].mlDsaPublicKey,
                links: by.links.map((link: string) => links[link]),
            };
            const { record: signed, signer, signature, half: answer, seen = false } = k;
            const { contentRoot } = k;
            const row = {
                signed,
                contentRoot,
                signer,
                signature,
                answer,
                person: person ?? null,
                seen,
            };
            return { name: k.name, expected: k.expected, row };
        });
}
export const filesV4Cases = () => read('crates/hushos-core/fixtures/files-v4-cases.json');
/* crates/hushos-core/fixtures/link-writer-cases.json: which signatures of such a link count. */
export const linkWriterCases = () => read('crates/hushos-core/fixtures/link-writer-cases.json');
/* packages/crypto/src/__fixtures__/core-groups.json: the group history, seals and cases. */
export const groups = () => read('packages/crypto/src/__fixtures__/core-groups.json');
/* crates/hushos-core/fixtures/web-groups.json: the same history as this twin signed it. */
export const webGroups = () => read('crates/hushos-core/fixtures/web-groups.json');
/* crates/hushos-core/fixtures/area-ledger-scenarios.json: the family write rules as steps. */
export const ledgerScenarios = () => read('crates/hushos-core/fixtures/area-ledger-scenarios.json');
/* crates/hushos-core/fixtures/add-links-document-cases.json: a family's links as text, and what is read of them. */
export const addLinksCases = () =>
    read('crates/hushos-core/fixtures/add-links-document-cases.json') as Json[];
/* crates/hushos-core/fixtures/add-files-cases.json: what a sender's device may say of a file. */
export const dropDetailsCases = () =>
    read('crates/hushos-core/fixtures/add-files-cases.json').details as Json[];
/* crates/hushos-core/fixtures/sent-box-cases.json: what a sent file's box holds, and what is made of one that can't be used. */
export const sentBoxCases = () =>
    read('crates/hushos-core/fixtures/sent-box-cases.json') as Record<'boxes' | 'read', Json[]>;
/* crates/hushos-core/fixtures/stored-pieces-cases.json: how a server may say it cut a file, and what is where. */
export const storedPiecesCases = () =>
    read('crates/hushos-core/fixtures/stored-pieces-cases.json').cases as Json[];
/* crates/hushos-core/fixtures/kept-cases.json: what a device makes of kept keys and names. */
export const keptCases = () => read('crates/hushos-core/fixtures/kept-cases.json').cases;
/* crates/hushos-core/fixtures/look-cases.json: what a key change does with what doesn't open. */
export const lookCases = () => read('crates/hushos-core/fixtures/look-cases.json').cases;
/* crates/hushos-core/fixtures/replaced-cases.json: what is made of what a key change's batch replaced. */
export const replacedCases = () => read('crates/hushos-core/fixtures/replaced-cases.json').cases;
/*
 * crates/hushos-core/fixtures/entry-upgrade-cases.json: a member's entry and a contact's pin around the
 * member's upgrade, each as the document the `pins` kind `entry_upgrade` takes (the core's twin builds
 * them in its own test), with the verdict stated by hand.
 */
export function entryUpgradeCases(): { name: string; input: Json; expected: Json }[] {
    const world = structuredClone(read('crates/hushos-core/fixtures/web-identity-v3.json'));
    const sha = (key: string) => createHash('sha256').update(Buffer.from(key, 'base64url'));
    const at = (from: Json, path: string) =>
        path
            .split('/')
            .slice(1)
            .reduce((value, key) => value[key], from);
    world.entries = {};
    world.pins = {};
    for (const [name, keys] of Object.entries<Json>(world.identities)) {
        const { encryptionPublicKey, signingPublicKey, mlDsaPublicKey, kemPublicKey } = keys;
        world.entries[name] = {
            userId: world.userId.toLowerCase(),
            keyVersion: keys.keyVersion,
            encryptionPublicKey,
            signingPublicKey,
            mlDsaPublicKeyDigest: sha(mlDsaPublicKey).digest('base64url'),
            kemPublicKeyDigest: sha(kemPublicKey).digest('base64url'),
        };
        world.pins[name] = {
            encryptionPublicKey,
            signingPublicKey,
            mlDsaPublicKeyHash: sha(mlDsaPublicKey).digest('hex'),
            kemPublicKeyHash: sha(kemPublicKey).digest('hex'),
        };
    }
    const { kemPublicKey, keysSignature } = world.identities.second;
    const served = (link: Json) =>
        link.kind === 'upgrade' ? { ...link, replaced: { kemPublicKey, keysSignature } } : link;
    return read('crates/hushos-core/fixtures/entry-upgrade-cases.json').cases.map((each: Json) => {
        const input = structuredClone({
            kind: 'entry_upgrade',
            entry: world.entries[each.entry],
            pin: world.pins[each.pin],
            links: each.links.map((name: string) => served(world.links[name])),
        });
        for (const [path, to] of Object.entries<Json>(each.set ?? {})) {
            const end = path.lastIndexOf('/');
            const parent = at(input, path.slice(0, end));
            const key = path.slice(end + 1);
            if (to === null) delete parent[key];
            else
                parent[key] =
                    typeof to === 'string' && to.startsWith('=') ? at(world, to.slice(1)) : to;
        }
        return { name: each.name, input, expected: each.expected };
    });
}
/* crates/hushos-core/fixtures/past-cases.json: what becomes of a file's past keys. */
export const pastCases = () => read('crates/hushos-core/fixtures/past-cases.json');
/* packages/crypto/src/__fixtures__/core-area-ledger.json: the core's run of them, and the nodes it walked. */
export const coreLedger = () => read('packages/crypto/src/__fixtures__/core-area-ledger.json');
/* crates/hushos-core/fixtures/web-area-ledger.json: the same as this twin ran and walked them. */
export const webLedger = () => read('crates/hushos-core/fixtures/web-area-ledger.json');
/* packages/crypto/src/__fixtures__/core-join.json: the core's join previews, checks and consents. */
export const coreJoin = () => read('packages/crypto/src/__fixtures__/core-join.json');
/* crates/hushos-core/fixtures/web-join.json: the same as this twin ran them. */
export const webJoin = () => read('crates/hushos-core/fixtures/web-join.json');
export const coreRosterCalls = () =>
    read('packages/crypto/src/__fixtures__/core-roster-calls.json');
export const webRosterCalls = () => read('crates/hushos-core/fixtures/web-roster-calls.json');
export const rosterCallSessions = () =>
    read('crates/hushos-core/fixtures/roster-call-sessions.json');
/* crates/hushos-core/fixtures/join-check-cases.json: the typed-words cases both twins run. */
export const joinCheckCases = () => read('crates/hushos-core/fixtures/join-check-cases.json');
export const joinSessionScenarios = () =>
    read('crates/hushos-core/fixtures/join-session-scenarios.json');

type Served = {
    statement: string;
    signature: { ed25519: string; mlDsa: string };
    signerSignature: string;
};
export const signed = (value: Served): SignedGroupStatement => ({
    statement: decode(value.statement),
    signature: { ed25519: decode(value.signature.ed25519), mlDsa: decode(value.signature.mlDsa) },
    signerSignature: decode(value.signerSignature),
});

function once<T>(make: () => Promise<T>) {
    let made: Promise<T> | undefined;
    return () => (made ??= make());
}

/* The four people of the group fixtures, from the shared seeds. */
export const people = once(
    async () => (await Promise.all([1, 2, 3, 4].map((n) => person(n)))) as Person[],
);

/* The fixture history, accepted as group-fixtures.test.ts accepts it. */
export const chain = once(async () => {
    const fixture = groups();
    const accepted = await acceptRosters({
        groupId: GROUP,
        firstKeys: {
            ed25519PublicKey: fixture.groupKeys[0].ed25519PublicKey,
            mlDsaPublicKey: fixture.groupKeys[0].mlDsaPublicKey,
        },
        rosters: fixture.rosters.map(signed),
        successions: fixture.successions.map(signed),
        ...READER,
        mlDsaKeys: mlDsaKeysOf(...(await people())),
    });
    if (accepted.status !== 'accepted') throw new Error('the fixture history forked');
    return accepted as AcceptedRosters;
});

/* The grantee of core.json's share: this twin's identity, opened under its account key. */
export const shareGrantee = once(async (): Promise<GranteeSecrets> => {
    const fixture = web();
    const root = decode(fixture.account.accountKey, 32);
    const identity = fixture.share.identity as IdentityEnvelope;
    const privateKey = await openIdentityEncryptionKey(root, fixture.account.userId, identity);
    const kem = await openIdentityKemKey(root, fixture.account.userId, identity);
    return { privateKey, kemSecretKey: kem!.secretKey };
});
/* crates/hushos-core/fixtures/settings-area-cases.json: Core 6's settings and family folder cases. */
export const settingsAreaCases = () => read('crates/hushos-core/fixtures/settings-area-cases.json');
/* crates/hushos-core/fixtures/stand-in-cases.json: a stand-in and their take-over (docs/groups-design.md 3.7). */
export const standInCases = () => read('crates/hushos-core/fixtures/stand-in-cases.json');
/* Its take-overs as the `accept` target's documents, what is served beside each chain last. */
export const takeoverInputs = () => {
    const { takeovers, rosters, successions, firstKeys, mlDsaKeys } = standInCases();
    return (takeovers as Json[]).map((given) => ({
        anchor: given.pin ? null : 'created',
        cache: null,
        firstKeys,
        joinMark: null,
        me: { userId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', identities: [] },
        mlDsaKeys,
        next: null,
        pairMarks: [],
        pins: given.pin ? [given.pin] : [],
        record: null,
        root: null,
        rosters: [...given.rosters, ...(given.also?.rosters ?? [])].map((at) => rosters[at]),
        successions: [...given.successions, ...(given.also?.successions ?? [])].map(
            (at) => successions[at],
        ),
    }));
};
