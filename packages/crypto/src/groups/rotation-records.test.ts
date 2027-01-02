import sodium from 'libsodium-wrappers';
import { expect, test } from 'vitest';
import { metadataContext, openMetadata, seal } from '../drive/drive';
import { rekeyRecord } from './rotation-records';

/* The server refuses a whole request of a key change for one name that isn't padded, and the change never ends. */
test('a name from before names were padded is padded by version 2 too, and vouched for by nobody', async () => {
    await sodium.ready;
    const [old, fresh] = [sodium.randombytes_buf(32), sodium.randombytes_buf(32)];
    const statement = {
        workspaceId: 'c3c3c3c3-0000-4000-8000-000000000003',
        nodeId: 'd4d4d4d4-0000-4000-8000-000000000004',
        kind: 'folder' as const,
        metadataVersion: 1,
    };
    const aad = metadataContext(statement);
    const metadata = { name: 'Plans', mime: null, size: null, modified: null };
    const words = new TextEncoder().encode(JSON.stringify(metadata));
    const signed: unknown[] = [];
    const locked = await rekeyRecord({
        record: 'metadata',
        statement,
        contentRoot: null,
        aad,
        envelope: await seal(words, old, aad),
        signer: null,
        signature: null,
        rekey: null,
        keyEpoch: 1,
        targetEpoch: 2,
        old,
        fresh,
        judge: async () => null,
        writers: async () => null,
        by: () => ({
            userId: 'a1a1a1a1-0000-4000-8000-000000000001',
            keyVersion: 2,
            signingKey: sodium.crypto_sign_keypair().privateKey,
            hybridKeys: () => {
                throw new Error('Nothing is shared.');
            },
            inVersion2: {
                kept: (_half, _statement, as) => {
                    signed.push(as.form);
                    return 'in version 2';
                },
            },
        }),
    });
    // 24 bytes of nonce, 16 of tag.
    expect((locked.envelope.length - 40) % 256).toBe(0);
    expect(await openMetadata(locked.envelope, fresh, statement)).toMatchObject(metadata);
    expect(locked).toMatchObject({ signature: 'in version 2', rekey: null });
    expect(signed).toEqual(['resealed']);
});
