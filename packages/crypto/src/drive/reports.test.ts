import sodium from 'libsodium-wrappers';
import { describe, expect, test } from 'vitest';
import {
    HYBRID_REPORT_ENVELOPE_BYTES,
    REPORT_ENVELOPE_BYTES,
    openReportKey,
    sealPageReport,
    sealReportKey,
    sealToOperators,
} from './reports';
import { openReportKeyV3, sealReportKeyV3 } from './reports-v3';
import { createDeviceKey, rememberAccountKey } from '../account/device';
import { createIdentity, publicIdentity } from '../account/identity';
import { createIdentityV3, openIdentityV3, publicIdentityV3 } from '../account/identity-v3';
import { encode } from '../primitives/keys';
import { linkTitleKey, sealLinkTitle } from './add-files';
import { KEM_SEED_BYTES, kemKeypair } from '../primitives/pq';
import { createCryptoSession, type CryptoRequests, type CryptoResults } from '../session';

/*
 * A report's key opens for the operator it was sealed to, for the report it
 * was sealed for, and for nobody and nothing else. No reporter key is involved,
 * so a visitor with no account can file one.
 */

const ctx = {
    workspaceId: '22222222-2222-4222-8222-222222222222',
    nodeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    keyEpoch: 7,
    reportId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    operatorUserId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
};

describe('report envelopes', () => {
    const x25519 = (pair: { publicKey: Uint8Array; privateKey: Uint8Array }) => ({
        encryptionPublicKey: pair.publicKey,
        kemPublicKey: null,
    });
    const secrets = (
        pair: { publicKey: Uint8Array; privateKey: Uint8Array },
        kem: { secretKey: Uint8Array } | null = null,
    ) => ({
        publicKey: pair.publicKey,
        privateKey: pair.privateKey,
        kemSecretKey: kem?.secretKey ?? null,
    });

    test('an operator without a KEM key is sealed nothing: a classical seal is a harvest-now target', async () => {
        await sodium.ready;
        const operator = sodium.crypto_box_keypair();
        const nodeKey = crypto.getRandomValues(new Uint8Array(32));
        await expect(sealReportKey(nodeKey, x25519(operator), ctx)).rejects.toThrow(
            /no post-quantum key/,
        );
        expect(REPORT_ENVELOPE_BYTES).toBe(112);
    });

    test('suite 2: an operator with a KEM key gets a hybrid envelope that needs both private halves', async () => {
        await sodium.ready;
        const operator = sodium.crypto_box_keypair();
        const kem = kemKeypair(crypto.getRandomValues(new Uint8Array(KEM_SEED_BYTES)));
        const otherKem = kemKeypair(crypto.getRandomValues(new Uint8Array(KEM_SEED_BYTES)));
        const other = sodium.crypto_box_keypair();
        const nodeKey = crypto.getRandomValues(new Uint8Array(32));
        const keys = { encryptionPublicKey: operator.publicKey, kemPublicKey: kem.publicKey };
        const envelope = await sealReportKey(nodeKey, keys, ctx);
        expect(envelope).toHaveLength(HYBRID_REPORT_ENVELOPE_BYTES);
        expect(await openReportKey(envelope, secrets(operator, kem), ctx)).toEqual(nodeKey);
        expect(await sealReportKey(nodeKey, keys, ctx)).not.toEqual(envelope);

        // Either private half alone is not enough: the wrong X25519 key, or the wrong KEM key.
        await expect(openReportKey(envelope, secrets(other, kem), ctx)).rejects.toThrow(
            /not sealed to your operator key/,
        );
        await expect(openReportKey(envelope, secrets(operator, otherKem), ctx)).rejects.toThrow(
            /not sealed to your operator key/,
        );
        // An operator whose device has not minted its KEM secret yet is told so, not handed garbage.
        await expect(openReportKey(envelope, secrets(operator), ctx)).rejects.toThrow(
            /does not hold yet/,
        );
        // The context is bound: another report, another operator, a flipped ciphertext byte, a flipped body byte.
        await expect(
            openReportKey(envelope, secrets(operator, kem), {
                ...ctx,
                reportId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
            }),
        ).rejects.toThrow(/not sealed to your operator key/);
        for (const at of [40, HYBRID_REPORT_ENVELOPE_BYTES - 5]) {
            const tampered = envelope.slice();
            tampered[at] = tampered[at]! ^ 1;
            await expect(openReportKey(tampered, secrets(operator, kem), ctx)).rejects.toThrow(
                /not sealed to your operator key/,
            );
        }
        // X25519 ignores the top bit, so this ephemeral key gives the same DH output; the
        // associated data carries the key itself, so the recoded envelope must not open.
        const recoded = envelope.slice();
        recoded[31] = recoded[31]! ^ 0x80;
        await expect(openReportKey(recoded, secrets(operator, kem), ctx)).rejects.toThrow(
            /not sealed to your operator key/,
        );
        // A bad KEM public key is refused before anything is sealed.
        await expect(
            sealReportKey(nodeKey, { ...keys, kemPublicKey: kem.publicKey.subarray(1) }, ctx),
        ).rejects.toThrow(/Invalid operator key/);
    });

    test('the worker refuses to open a report without the operator’s identity, and to seal a node it has not opened', async () => {
        const session = createCryptoSession();
        await expect(
            session.handle({
                id: 1,
                operation: 'driveOpenReport',
                input: { ...ctx, keyEnvelope: 'AA' },
            }),
        ).rejects.toThrow(/Open your identity first/);
        await expect(
            session.handle({
                id: 2,
                operation: 'driveSealReport',
                input: { ...ctx, operators: [] },
            }),
        ).rejects.toThrow(/Open the containing folder first/);
    });
});

/* The page of a link that lets people add files: the key of its title, and nothing of the folder. */
describe('the report of a page', () => {
    const page = { workspaceId: ctx.workspaceId, linkId: ctx.nodeId, reportId: ctx.reportId };
    const random = (bytes: number) => crypto.getRandomValues(new Uint8Array(bytes));

    /* An operator with their identity open on their device, and as the server serves them. */
    async function operator(userId: string) {
        const root = random(32);
        const identity = await createIdentity(root, userId);
        const deviceKey = await createDeviceKey();
        const bundle = await rememberAccountKey(root, deviceKey, {
            userId,
            keyVersion: 1,
            credentialVersion: 1,
            deviceKeyId: 'device',
        });
        const session = createCryptoSession();
        await session.handle({ id: 1, operation: 'restore', input: { deviceKey, bundle } });
        await session.handle({ id: 2, operation: 'identityOpen', input: { userId, identity } });
        return {
            served: { userId, ...publicIdentity(identity) },
            open: async (input: Omit<CryptoRequests['driveOpenPageReport'], 'operatorUserId'>) =>
                (await session.handle({
                    id: 3,
                    operation: 'driveOpenPageReport',
                    input: { ...input, operatorUserId: userId },
                })) as CryptoResults['driveOpenPageReport'],
            openItem: (keyEnvelope: string) =>
                session.handle({
                    id: 4,
                    operation: 'driveOpenReport',
                    input: { ...ctx, operatorUserId: userId, keyEnvelope },
                }),
        };
    }

    test('says the title to its operators, and to those one of them passes it on to', async () => {
        const [first, later] = await Promise.all([operator('first'), operator('later')]);
        const linkKey = random(32);
        const title = encode(await sealLinkTitle('Upload your passport', linkKey, page));
        const [sealed] = await sealPageReport(linkKey, [first.served], page);
        const { keyEnvelope } = sealed!;
        const opened = await first.open({ ...page, title, keyEnvelope, sealTo: [later.served] });
        expect(opened.title).toBe('Upload your passport');
        expect(opened.envelopes.map(({ userId }) => userId)).toEqual(['later']);
        const passed = { ...page, title, sealTo: [], ...opened.envelopes[0]! };
        expect((await later.open(passed)).title).toBe('Upload your passport');
        await expect(later.open({ ...passed, keyEnvelope })).rejects.toThrow(/not sealed to/);
        // Nobody is sealed to who isn't who the server says.
        const swapped = { ...later.served, encryptionPublicKey: first.served.encryptionPublicKey };
        await expect(sealPageReport(linkKey, [swapped], page)).rejects.toThrow(/does not match/);
    });

    test('opens for no other link or report, nor as the report of an item with the same ids', async () => {
        const mine = await operator('first');
        const linkKey = random(32);
        const title = encode(await sealLinkTitle('Papers', linkKey, page));
        const [sealed] = await sealPageReport(linkKey, [mine.served], page);
        const input = { ...page, title, sealTo: [], keyEnvelope: sealed!.keyEnvelope };
        for (const other of ['workspaceId', 'linkId', 'reportId'])
            await expect(mine.open({ ...input, [other]: ctx.operatorUserId })).rejects.toThrow(
                /not sealed to/,
            );
        await expect(mine.openItem(input.keyEnvelope)).rejects.toThrow(/not sealed to/);
        const [item] = await sealToOperators(random(32), [mine.served], ctx);
        await expect(mine.open({ ...input, ...item! })).rejects.toThrow(/not sealed to/);
        // The classical suite was never used for one.
        await expect(mine.open({ ...input, keyEnvelope: encode(random(112)) })).rejects.toThrow(
            /Invalid report envelope/,
        );
    });

    test('a key that isn’t the title’s is refused, and sealed to nobody else', async () => {
        const mine = await operator('first');
        const title = encode(await sealLinkTitle('Papers', random(32), page));
        const [sealed] = await sealPageReport(random(32), [mine.served], page);
        await expect(
            mine.open({ ...page, title, sealTo: [mine.served], ...sealed! }),
        ).rejects.toThrow(/doesn’t open the title/);
    });

    test('on version 3 keys neither kind opens as the other', async () => {
        const root = random(32);
        const envelope = await createIdentityV3(root, 'op', 3);
        const own = await openIdentityV3(root, 'op', envelope);
        const secret = {
            keyVersion: 3,
            privateKey: own.encryptionPrivateKey,
            kemSecretKey: own.kemSecretKey,
        };
        const item = { ...ctx, operatorUserId: 'op' };
        const aPage = { ...page, operatorUserId: 'op' };
        const key = await linkTitleKey(random(32), page.linkId);
        const sealed = await sealReportKeyV3(key, publicIdentityV3(envelope), aPage);
        expect(await openReportKeyV3(sealed, secret, aPage)).toEqual(key);
        await expect(openReportKeyV3(sealed, secret, item)).rejects.toThrow();
        for (const other of ['workspaceId', 'linkId', 'reportId'])
            await expect(
                openReportKeyV3(sealed, secret, { ...aPage, [other]: 'other' }),
                other,
            ).rejects.toThrow();
    });
});
