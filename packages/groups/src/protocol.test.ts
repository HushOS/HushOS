import { describe, expect, test } from 'vitest';
import { ADD_LINKS_MAX_BYTES } from '@hushos/crypto/add-links-document';
import { DOCUMENT_ENVELOPE_MAX_BYTES, documentPadStep } from '@hushos/crypto/drive';
import { familySharesStatement, MAX_FAMILY_SHARES } from '@hushos/crypto/family-shares';
import { SIZES } from '@hushos/crypto/sizes';
import { WORKSPACE_DOCUMENT_BYTES } from '@hushos/drive/protocol';
import type { GrantWire, SealWire } from './api';
import {
    checkGroupName,
    GRANTS_BODY_BYTES,
    GROUP_NAME_MAX,
    MAX_GRANTS_PER_CALL,
    MAX_SEALS_PER_CALL,
    rosterBodyLimit,
    SEALS_BODY_BYTES,
} from './protocol';

describe('checkGroupName (the server’s rule for a family’s name)', () => {
    test('stores a name trimmed and composed', () => {
        expect(checkGroupName('  Ortega family ')).toBe('Ortega family');
        expect(checkGroupName('José family')).toBe('José family');
    });

    test('refuses what would print badly in an invitation email: controls and invisible marks', () => {
        for (const name of ['Sam\tOrtega', 'مهر‌انگیز', '‫سارا‬', '👨‍👩'])
            expect(checkGroupName(name)).toBeNull();
    });

    test('takes 1 to 100 characters, counted as code points', () => {
        expect(checkGroupName('   ')).toBeNull();
        expect(checkGroupName('👍'.repeat(GROUP_NAME_MAX))).toBe('👍'.repeat(GROUP_NAME_MAX));
        expect(checkGroupName('a'.repeat(GROUP_NAME_MAX + 1))).toBeNull();
    });
});

describe('what a call may weigh, with everybody on identity version 3', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const wire = (bytes: number) => Buffer.alloc(bytes, 7).toString('base64url');
    const version = Number.MAX_SAFE_INTEGER;
    const at = { rosterVersion: version, rosterDigest: wire(32) };
    const grant: GrantWire = {
        workspaceId: id,
        workspaceKeyVersion: version,
        granteeUserId: id,
        granteeKeyVersion: version,
        ...at,
        envelope: wire(SIZES.groupV2.areaGrant['87-1024']),
    };
    const seal: SealWire = {
        groupKeyVersion: version,
        holderUserId: id,
        holderKeyVersion: version,
        ...at,
        envelope: wire(SIZES.groupV2.keySeal['87-1024']),
    };
    const grants = Array.from({ length: MAX_GRANTS_PER_CALL }, () => grant);
    const seals = Array.from({ length: MAX_SEALS_PER_CALL }, () => seal);
    const signed = (statement: number) => ({
        statement: wire(statement),
        signature: { ed25519: wire(64), mlDsa: wire(SIZES.mlDsa[87].signature) },
        signerSignature: wire(SIZES.identity[3].hybridSignature),
    });
    const weight = (body: unknown) => Buffer.byteLength(JSON.stringify(body));

    test('a full call of grants, or a new group key with a full call of seals, goes through', () => {
        expect(weight({ grants })).toBeLessThanOrEqual(GRANTS_BODY_BYTES);
        const succession = signed(16 * 1024);
        expect(weight({ expectedRevision: version, succession, seals })).toBeLessThanOrEqual(
            SEALS_BODY_BYTES,
        );
    });

    test('a folder’s tags, shares and links, each at its fullest, are stored and change keys together', () => {
        // Written once for each change of a share, so ten million is out of reach.
        const listVersion = 9_999_999;
        const shares = familySharesStatement({
            groupId: id,
            workspaceId: id,
            listVersion,
            previousDigest: wire(32),
            writerUserId: id,
            writerKeyVersion: version,
            rosterVersion: version,
            entries: Array.from({ length: MAX_FAMILY_SHARES }, (_, index) => {
                const digest = Buffer.alloc(32);
                digest.writeUInt32BE(index);
                return {
                    digest: digest.toString('base64url'),
                    addedAt: listVersion,
                    nodeId: id,
                    grantee: `link:${id}`,
                };
            }).sort((one, other) => (one.digest < other.digest ? -1 : 1)),
        });
        const written = weight({
            format: 1,
            statement: Buffer.from(shares).toString('base64url'),
            signature: wire(SIZES.identity[3].hybridSignature),
            mlDsaPublicKey: wire(SIZES.mlDsa[87].publicKey),
        });
        const sealed = (bytes: number) => {
            const step = documentPadStep(bytes);
            return 24 + Math.ceil(bytes / step) * step + 16;
        };
        const all = DOCUMENT_ENVELOPE_MAX_BYTES + sealed(written) + sealed(ADD_LINKS_MAX_BYTES);
        expect(all).toBeLessThanOrEqual(WORKSPACE_DOCUMENT_BYTES);
    });

    test('and so does a member list with both, grown since the last one, in a family with one folder or fifty', () => {
        for (const areas of [1, 50]) {
            const head = 1024 + areas * 256;
            const body = {
                expectedRevision: version,
                roster: signed(head + 200 * 1024),
                succession: signed(16 * 1024),
                seals,
                grants,
            };
            expect(weight(body)).toBeLessThanOrEqual(rosterBodyLimit(head, areas, 'none'));
        }
    });
});
