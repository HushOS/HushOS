import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decode, encode } from '../primitives/keys';
import {
    linkKeysDigest,
    linkTrust,
    linkWritingKeys,
    openFamilyLinkRecord,
    openLinkWriterRecord,
    openWriterName,
    verifyLinkTicket,
    vouchedByMaker,
} from './link-writer';
import { vouching, type LinkWriterFixture } from './link-writer-testkit';
import { linkKeyFrom } from './links';
import { wholeIntegrity } from './signed-records';

const read = (path: string) =>
    JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as LinkWriterFixture;

/* What a phone wrote through a link and a browser doesn't take, or the other way round, is work nobody can trust. */
describe.each([
    ['core', read('../__fixtures__/core-link-writer.json')],
    ['web', read('../../../../crates/hushos-core/fixtures/web-link-writer.json')],
])('a link that lets people edit, as the %s made it', (_, link) => {
    const { at } = link;
    const keys = {
        signingPublicKey: decode(link.signingPublicKey),
        mlDsaPublicKey: decode(link.mlDsaPublicKey),
    };

    it('has the keys its link key makes here, by the same digest', async () => {
        const { secret, token, fromPassword } = link.record;
        const linkKey = await linkKeyFrom(decode(secret), decode(fromPassword));
        expect(encode(linkKey)).toBe(link.linkKey);
        const made = await linkWritingKeys(linkKey, decode(token), at);
        expect(encode(made.signingPublicKey)).toBe(link.signingPublicKey);
        expect(encode(made.mlDsaPublicKey)).toBe(link.mlDsaPublicKey);
        expect(await linkKeysDigest(made, at)).toBe(link.keysDigest);
    });

    it('is vouched for by its maker, and what it wrote is taken', async () => {
        const { signature, signingPublicKey, mlDsaPublicKey, ...said } = link.word;
        const vouched = await vouchedByMaker(
            { word: { ...at, ...said }, keys, signature: decode(signature) },
            {
                current: {
                    writer: {
                        kind: 'account',
                        userId: at.userId.toLowerCase(),
                        keyVersion: said.granterKeyVersion,
                    },
                    signingPublicKey: decode(signingPublicKey),
                    mlDsaPublicKey: decode(mlDsaPublicKey),
                },
                retired: [],
            },
        );
        const { keyEpoch } = said;
        const trusted = linkTrust(vouched, {
            under: 'present',
            linked: { keyEpoch, heldByEpoch: keyEpoch },
        });
        const { metadataVersion, envelope, signature: first, latticeSignature } = link.metadata;
        const written = await wholeIntegrity(
            {
                record: 'metadata',
                statement: {
                    workspaceId: at.workspaceId.toLowerCase(),
                    nodeId: at.nodeId.toLowerCase(),
                    kind: 'file',
                    metadataVersion,
                },
                envelope: decode(envelope),
            },
            {
                form: 'written',
                writer: {
                    kind: 'link',
                    linkId: at.linkId.toLowerCase(),
                    generation: at.generation,
                },
            },
            decode(first),
            {
                signature: decode(latticeSignature),
                count: 1,
                index: 0,
                path: new Uint8Array(0),
            },
            trusted,
        );
        expect(written).toBe('by-link');
    });

    it('shows its ticket', async () => {
        const ticket = decode(link.ticket);
        expect(await verifyLinkTicket(keys, at, decode(link.challenge), ticket)).toBe(true);
    });

    it('gives its maker their record, a member the family’s, and a reader the name', async () => {
        const { family } = link;
        const said = await vouching(family.signed);
        expect(said.record).toMatchObject({ digest: family.signedDigest });
        for (const record of [
            await openLinkWriterRecord(decode(link.makerRecord), decode(link.settingsKey), at),
            await openFamilyLinkRecord(
                decode(family.record),
                decode(family.areaKey),
                { ...at, groupId: family.groupId, areaKeyVersion: family.areaKeyVersion },
                said,
            ),
        ])
            expect({
                secret: encode(record.secret),
                token: encode(record.token),
                fromPassword: encode(record.fromPassword),
            }).toEqual(link.record);
        const saved = { ...at, ...link.version };
        const name = (envelope: string) =>
            openWriterName(decode(envelope), decode(link.contentKey), saved);
        expect(await name(link.nameEnvelope)).toBe(link.name);
        expect(await name(link.noNameEnvelope)).toBeNull();
    });
});
