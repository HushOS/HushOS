import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decode, encode } from '../primitives/keys';
import {
    addFilesKeys,
    addFilesPass,
    addFilesSecret,
    openAddFilesBox,
    openDrop,
    openLinkTitle,
    openMakerRecord,
} from './add-files';
import type { AddFilesFixture } from './add-files-testkit';
import { linkKeyFrom, passwordKey } from './links';

const read = (path: string) =>
    JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as AddFilesFixture;

/* A phone's link that a browser can't open, or a file sent from a browser that a phone can't, is a lost file. */
describe.each([
    ['core', read('../__fixtures__/core-add-files.json')],
    ['web', read('../../../../crates/hushos-core/fixtures/web-add-files.json')],
])('a link that takes files, as the %s made it', (_, link) => {
    const { maker } = link;

    it('has the keys, the address and the pass its seed, blind and password make here', async () => {
        const { publicKeys } = await addFilesKeys(decode(link.seed), maker.linkId);
        expect(encode(publicKeys)).toBe(link.publicKeys);
        const secret = await addFilesSecret(decode(link.blind), publicKeys, maker);
        expect(encode(secret)).toBe(link.secret);
        const fromPassword = await passwordKey(link.password, decode(link.salt));
        expect(encode(fromPassword)).toBe(link.fromPassword);
        const linkKey = await linkKeyFrom(secret, fromPassword);
        expect(encode(linkKey)).toBe(link.linkKey);
        expect(encode(await addFilesPass(linkKey, maker.linkId))).toBe(link.pass);
    });

    it('opens for a visitor', async () => {
        const linkKey = decode(link.linkKey);
        const publicKeys = await openAddFilesBox(
            decode(link.box),
            decode(link.secret),
            linkKey,
            maker,
        );
        expect(encode(publicKeys)).toBe(link.publicKeys);
        expect(await openLinkTitle(decode(link.titleEnvelope), linkKey, maker)).toBe(link.title);
        expect(await openLinkTitle(decode(link.noTitleEnvelope), linkKey, maker)).toBe('');
    });

    it('gives its maker their record and what was sent', async () => {
        const record = await openMakerRecord(
            decode(link.makerRecord),
            decode(link.settingsKey),
            maker,
        );
        expect(Object.values(record).map(encode)).toEqual([
            link.seed,
            link.blind,
            link.token,
            link.fromPassword,
        ]);
        const keys = await addFilesKeys(record.seed, maker.linkId);
        expect(link.drops).toHaveLength(2);
        for (const drop of link.drops) {
            const envelopes = {
                keyEnvelope: decode(drop.keyEnvelope),
                bodyEnvelope: decode(drop.bodyEnvelope),
            };
            expect(await openDrop(envelopes, keys, drop.context)).toEqual({
                record: {
                    contentKey: decode(drop.contentKey),
                    plaintextSize: drop.plaintextSize,
                    thumbnailBytes: drop.thumbnailBytes,
                },
                details: drop.details,
            });
        }
    });
});
