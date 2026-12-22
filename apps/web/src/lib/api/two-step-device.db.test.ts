import { randomBytes } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import {
    deviceStepCode,
    deviceStepCommitment,
    deviceStepStatement,
    deviceTurnOnStatement,
    drawApprovalCode,
    turnOnCodeDigest,
} from '@hushos/crypto/device-approval';
import { stepTokenDigest } from '@hushos/crypto/two-step';
import { signingKeyFromSeed } from '../../../../../packages/db/test/helpers';
import { loadEdge, type Account, type Edge } from '@/test/auth-edge.server';

/*
 * Approve on another device as the second step, through the HTTP edge with real OPAQUE,
 * Postgres and device keys (docs/two-step-design.md 12). The two devices here do what the
 * clients do: commit, open, reveal, compare the code, sign. What must hold whatever a client
 * sends: an answer before the approval is `step-pending` and costs nothing; an approval passes
 * its own token and purpose and nothing else; the token's own device never approves; a change
 * is approved only between devices a week old; a denied request never passes and is a failed
 * step; no request outlives its token; a client that did not name the method is never shown it;
 * and no notice carries a device's name.
 */

let edge: Edge;

beforeAll(async () => {
    edge = await loadEdge({
        NOTIFICATIONS_ENABLED: 'true',
        // The headers this server's proxy is said to put a visitor's place in.
        TRUSTED_COUNTRY_HEADER: 'cf-ipcountry',
        TRUSTED_REGION_HEADER: 'cf-region',
        TRUSTED_CITY_HEADER: 'cf-ipcity',
    });
});
beforeEach(async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    await edge.resetDatabase();
    edge.outbox.length = 0;
    edge.emitted.length = 0;
    edge.state.address = '203.0.113.1';
});
afterEach(async () => {
    vi.useRealTimers();
    // Notices and pings go out after the reply, unawaited: the next test starts after they end.
    await edge.quiet();
});
afterAll(() => edge.closeDatabase());

const ALL = ['webauthn', 'device'];
type Signed = { cookie: string; deviceId: string; seed: Buffer; key: string };
type Step = {
    token: string;
    methods: string[];
    withheld?: true;
    defaultUnavailable?: true;
    phrase: { userId: string; recoveryVersion: number; wrappingSalt: string };
};

/* A device signed in with the password, with a device key and the name it gave itself. */
async function device(who: Account, name: string): Promise<Signed> {
    const reply = await edge.signIn(who);
    expect(reply.status).toBe(200);
    const cookie = reply.session!;
    const seed = randomBytes(32);
    const key = signingKeyFromSeed(seed).publicKey.toString('base64url');
    const registered = await edge.call(
        'POST',
        '/devices',
        { kind: 'web', name, signingPublicKey: key },
        { cookie },
    );
    expect(registered.status).toBe(200);
    return { cookie, deviceId: reply.body.device.id as string, seed, key };
}

const password = async (cookie: string) =>
    (await edge.passwordProof('/two-step/reauth', {}, { cookie })).proof;
const prompts = async (cookie: string) =>
    (await edge.call('GET', '/approvals', undefined, { cookie })).body.approvals as {
        id: string;
        purpose: string;
        class: string;
        device: { kind: string | null; name: string | null; addedAt?: string };
        location: string | null;
        selfNamed: boolean;
        chosen: boolean;
        tokenDigest: string;
        commitment: string;
        approverKey?: string;
        reveal?: { deviceSigningKey: string; nonce: string };
    }[];
const status = (id: string, token: string, cookie?: string) =>
    edge.call('GET', `/approvals/${id}`, undefined, {
        cookie,
        headers: { 'x-step-token': token },
    });
const events = async (cookie: string) =>
    (
        (await edge.call('GET', '/security-events', undefined, { cookie })).body.events as {
            kind: string;
            method: string | null;
        }[]
    ).map(({ kind, method }) => `${kind}:${method}`);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');

/* What the asking device does first: its commitment, for this token and purpose. */
async function ask(
    token: string,
    purpose: string,
    key: string,
    options: {
        cookie?: string;
        name?: string;
        headers?: Record<string, string>;
        /* The device the person chose to approve, when the method is being turned on. */
        approver?: Signed;
    } = {},
) {
    const nonce = b64(randomBytes(32));
    const tokenDigest = await stepTokenDigest(token);
    const commitment = await deviceStepCommitment({
        purpose,
        tokenDigest,
        deviceSigningKey: key,
        nonce,
    });
    const reply = await edge.call(
        'POST',
        '/approvals',
        {
            stepToken: token,
            commitment,
            kind: 'web',
            name: options.name ?? 'Chrome on Windows',
            ...(options.approver ? { approverDeviceId: options.approver.deviceId } : {}),
        },
        { cookie: options.cookie, headers: options.headers },
    );
    return { reply, nonce, tokenDigest, key, purpose, token, cookie: options.cookie };
}
type Asked = Awaited<ReturnType<typeof ask>>;

/*
 * The approving device's part, as its client does it: open with a fresh value, wait for the
 * reveal, check it against the commitment it saw first, and sign only if the codes agree.
 * Answers both codes, so a test can see they are the same one.
 *
 * The request that turns the method on is answered the other way round: the approving device
 * draws a code of its own, signs its digest into the approval and posts the digest. `approving`
 * is then that code, which only this device has; `asking` is still what the asking device could
 * work out from what it holds, which is no longer the code.
 */
async function approveFrom(approver: Signed, userId: string, asked: Asked) {
    const id = asked.reply.body.requestId as string;
    const before = (await prompts(approver.cookie)).find((prompt) => prompt.id === id)!;
    const opened = await edge.call(
        'POST',
        `/approvals/${id}/open`,
        { ephemeralKey: b64(randomBytes(32)) },
        { cookie: approver.cookie },
    );
    expect(opened.status).toBe(200);
    const approverKey = opened.body.approverKey as string;
    // The asking device learns the approving device's value, and only then reveals.
    const seen = await status(id, asked.token, asked.cookie);
    expect(seen.body).toEqual({ state: 'opened', approverKey });
    const revealed = await edge.call(
        'POST',
        `/approvals/${id}/reveal`,
        { stepToken: asked.token, deviceSigningKey: asked.key, nonce: asked.nonce },
        { cookie: asked.cookie },
    );
    expect(revealed.status).toBe(200);
    const after = (await prompts(approver.cookie)).find((prompt) => prompt.id === id)!;
    expect(
        await deviceStepCommitment({
            purpose: before.purpose,
            tokenDigest: before.tokenDigest,
            deviceSigningKey: after.reveal!.deviceSigningKey,
            nonce: after.reveal!.nonce,
        }),
    ).toBe(before.commitment);
    const step = {
        userId,
        requestId: id,
        purpose: before.purpose,
        tokenDigest: before.tokenDigest,
        deviceSigningKey: after.reveal!.deviceSigningKey,
    };
    const theirs = await deviceStepCode({ ...step, approverKey, nonce: after.reveal!.nonce });
    const ours = await deviceStepCode({
        userId: asked.reply.body.userId,
        requestId: id,
        purpose: asked.purpose,
        tokenDigest: asked.tokenDigest,
        deviceSigningKey: asked.key,
        approverKey,
        nonce: asked.nonce,
    });
    const sign = (statement: Uint8Array) =>
        signingKeyFromSeed(approver.seed).sign(Buffer.from(statement)).toString('base64url');
    if (before.purpose === 'device-approval') {
        const drawn = drawApprovalCode();
        const codeDigest = await turnOnCodeDigest({ requestId: id, code: drawn });
        const approved = await edge.call(
            'POST',
            `/approvals/${id}/approve`,
            { signature: sign(deviceTurnOnStatement({ ...step, codeDigest })), codeDigest },
            { cookie: approver.cookie },
        );
        return { approved, id, codes: { asking: ours, approving: drawn }, codeDigest };
    }
    const approved = await edge.call(
        'POST',
        `/approvals/${id}/approve`,
        { signature: sign(deviceStepStatement(step)) },
        { cookie: approver.cookie },
    );
    return { approved, id, codes: { asking: ours, approving: theirs }, codeDigest: null };
}

const settings = async (cookie: string, query = '?methods=webauthn,device') =>
    (await edge.call('GET', `/two-step${query}`, undefined, { cookie })).body;

/* A well-formed code that is not `code`: the same word under the next number. */
const another = (code: string) =>
    `${String((Number(code.slice(0, 2)) + 1) % 100).padStart(2, '0')}${code.slice(2)}`;

/* An account with the method on: the laptop asked, the phone approved. */
async function withDeviceStep(removeOthers = false) {
    const who = await edge.account();
    const laptop = await device(who, 'Maya’s Laptop');
    const phone = await device(who, 'Maya’s Phone');
    const third = removeOthers ? await device(who, 'An old tablet') : null;
    const started = await edge.call('POST', '/two-step/device', await password(laptop.cookie), {
        cookie: laptop.cookie,
    });
    expect(started.status).toBe(200);
    const asked = await ask(started.body.token, 'device-approval', laptop.key, {
        cookie: laptop.cookie,
        approver: phone,
    });
    expect(asked.reply.status).toBe(200);
    const { approved, id, codes } = await approveFrom(phone, who.userId, asked);
    expect(approved.status).toBe(200);
    const confirmed = await edge.call(
        'POST',
        `/two-step/device/${started.body.id}/confirm`,
        // The code the phone shows, typed on the laptop.
        {
            token: started.body.token,
            requestId: id,
            code: codes.approving,
            ...(removeOthers ? { removeOthers } : {}),
        },
        { cookie: laptop.cookie },
    );
    expect(confirmed.status).toBe(200);
    return {
        who,
        laptop,
        phone,
        third,
        removed: confirmed.body.devicesRemoved as number | undefined,
        codes: confirmed.body.backupCodes as string[],
    };
}

test('turned on with the other devices to go, the one that approved stays: it is the method', async () => {
    const { laptop, phone, third, removed } = await withDeviceStep(true);
    expect(removed).toBe(1);
    const status = async ({ cookie }: Signed) =>
        (await edge.call('GET', '/two-step', undefined, { cookie })).status;
    expect(await status(third!)).toBe(401);
    expect(await status(phone)).toBe(200);
    expect(await status(laptop)).toBe(200);
});

/* A sign-in as far as the step, from a client that names `methods` (null: one from before passkeys). */
async function toStep(who: Account, methods: string[] | null = ALL, proof?: Signed) {
    const reply = await edge.signIn(who, {
        twoStep: true,
        ...(methods ? { methods } : {}),
        ...(proof ? { device: { deviceId: proof.deviceId, seed: proof.seed } } : {}),
    });
    expect(reply.status).toBe(200);
    expect(reply.session).toBeUndefined();
    return reply.body.twoStep as Step;
}
const answer = (token: string, proof: unknown) =>
    edge.call('POST', '/login/two-step', { token, proof });
/* Moves when a device was approved on the account, as time would. The id is the server's own. */
const age = (signed: Signed, days: number) => {
    if (!/^[0-9a-f-]{36}$/.test(signed.deviceId) || !Number.isInteger(days)) throw new Error('age');
    return edge.db.execute(
        `update account_devices set approved_at = now() - interval '${days} days' where id = '${signed.deviceId}'`,
    );
};
const newKey = () => signingKeyFromSeed(randomBytes(32)).publicKey.toString('base64url');

describe('turning it on', () => {
    test('one real approval from another device confirms it, turns the step on and tells the account, naming no device', async () => {
        const who = await edge.account();
        const laptop = await device(who, 'Maya’s Laptop');
        const phone = await device(who, 'Maya’s Phone');
        // The devices the person can choose from: the other one, as the list of devices shows it.
        const before = await settings(laptop.cookie);
        expect(before).toMatchObject({ on: false, otherDevice: true });
        expect(before.approvers).toMatchObject([
            { id: phone.deviceId, kind: 'web', name: 'Maya’s Phone' },
        ]);

        const started = await edge.call('POST', '/two-step/device', await password(laptop.cookie), {
            cookie: laptop.cookie,
        });
        expect(started.status).toBe(200);
        const confirm = (requestId: string, code?: string) =>
            edge.call(
                'POST',
                `/two-step/device/${started.body.id}/confirm`,
                { token: started.body.token, requestId, ...(code ? { code } : {}) },
                { cookie: laptop.cookie },
            );
        // Without saying which device is to approve, nothing is asked of any.
        const unchosen = await ask(started.body.token, 'device-approval', laptop.key, {
            cookie: laptop.cookie,
        });
        expect(unchosen.reply.status).toBe(409);
        expect(unchosen.reply.body.code).toBe('device-choice');
        const asked = await ask(started.body.token, 'device-approval', laptop.key, {
            cookie: laptop.cookie,
            approver: phone,
        });
        expect(asked.reply.status).toBe(200);
        // Pending, it is no step: the account still signs in with its password alone.
        expect((await confirm(asked.reply.body.requestId, '47 river')).body.code).toBe(
            'step-pending',
        );
        expect((await settings(laptop.cookie)).on).toBe(false);
        expect((await edge.signIn(who)).status).toBe(200);

        // The phone is shown what is asked and by which device, as the server knows it; the
        // laptop is shown nothing, since the request is its own.
        const [shown] = await prompts(phone.cookie);
        expect(shown).toMatchObject({
            purpose: 'device-approval',
            class: 'change',
            device: { kind: 'web', name: 'Maya’s Laptop' },
            // No second step yet: the laptop is whoever signed in with the password, and its
            // name its own word. The phone is told so, and that it is the one asked for.
            selfNamed: true,
            chosen: true,
        });
        // And when that device joined the account, for the prompt to say.
        expect(Date.parse(shown!.device.addedAt!)).toBeLessThanOrEqual(Date.now());
        expect(await prompts(laptop.cookie)).toEqual([]);

        const { approved, id, codes } = await approveFrom(phone, who.userId, asked);
        expect(approved.status).toBe(200);
        // The code is the phone's own: two digits and a word it drew when it approved. What the
        // laptop could work out from its own values and the phone's is something else.
        expect(codes.approving).toMatch(/^\d{2} [a-z]+$/);
        // The ping for it went to the phone alone: its event is the phone's, not the account's.
        await edge.quiet();
        const [pinged] = (await edge.db.select().from(edge.schema.notificationEvents)).filter(
            (event) => event.kind === 'approval-request',
        );
        expect(pinged).toMatchObject({ userId: who.userId, deviceId: phone.deviceId, data: {} });

        // The approval alone turns nothing on: the code the phone shows must be typed here,
        // and the server will not take the request without one, or with something that is none.
        for (const none of [undefined, 'river 47', '47 hushos'])
            expect((await confirm(id, none)).status).toBe(400);
        expect((await settings(laptop.cookie)).on).toBe(false);
        // Typed as a person types it: the case and what stands between the two are forgiven.
        const typed = codes.approving.toUpperCase().replace(' ', '-');
        const confirmed = await confirm(id, ` ${typed} `);
        expect(confirmed.status).toBe(200);
        expect(confirmed.body.backupCodes).toHaveLength(10);
        expect(await settings(laptop.cookie)).toMatchObject({
            on: true,
            defaultKind: 'device',
            backupCodesLeft: 10,
            methods: [{ kind: 'device', name: null }],
        });
        // The password alone no longer signs in.
        expect((await edge.signIn(who)).body.code).toBe('update-required');
        // The same approval turns nothing on twice.
        expect((await confirm(id, codes.approving)).status).toBe(404);

        const [told] = await edge.notices('two-step-on');
        expect(told).toMatchObject({ to: who.email, method: 'Another of your devices' });
        expect(await events(laptop.cookie)).toContain('two-step-on:device');
        for (const notice of edge.outbox) expect(notice.text).not.toMatch(/Maya’s|Laptop|Phone/);
    });

    test('someone else signed in with the password cannot be the device that turns it on', async () => {
        const who = await edge.account();
        const laptop = await device(who, 'Maya’s Laptop');
        const phone = await device(who, 'Maya’s Phone');
        // With the step off the password is enough to sign in: this is not the owner.
        const intruder = await device(who, 'Maya’s Phone');
        const started = await edge.call('POST', '/two-step/device', await password(laptop.cookie), {
            cookie: laptop.cookie,
        });
        const asked = await ask(started.body.token, 'device-approval', laptop.key, {
            cookie: laptop.cookie,
            approver: phone,
        });
        expect(asked.reply.status).toBe(200);
        const id = asked.reply.body.requestId as string;

        // It polls for requests, as any signed-in device does, and is shown none; and the
        // request it cannot see it cannot open, approve or end either.
        expect(await prompts(intruder.cookie)).toEqual([]);
        for (const [path, body] of [
            ['open', { ephemeralKey: b64(randomBytes(32)) }],
            ['approve', { signature: b64(randomBytes(64)) }],
            ['deny', { reason: 'denied' }],
        ] as const)
            expect(
                (
                    await edge.call('POST', `/approvals/${id}/${path}`, body, {
                        cookie: intruder.cookie,
                    })
                ).status,
            ).toBe(404);
        // The phone the owner chose still answers.
        const { approved, codes } = await approveFrom(phone, who.userId, asked);
        expect(approved.status).toBe(200);
        const confirmed = await edge.call(
            'POST',
            `/two-step/device/${started.body.id}/confirm`,
            { token: started.body.token, requestId: id, code: codes.approving },
            { cookie: laptop.cookie },
        );
        expect(confirmed.status).toBe(200);
        // The step is on, and the third device is not one that may approve: a new sign-in's
        // request is not shown to it, so it cannot let itself, or anyone, in.
        const step = await toStep(who);
        const signIn = await ask(step.token, 'login', newKey());
        expect(signIn.reply.status).toBe(200);
        expect(await prompts(intruder.cookie)).toEqual([]);
        expect((await prompts(phone.cookie)).map((prompt) => prompt.id)).toEqual([
            signIn.reply.body.requestId,
        ]);

        // And the owner's tick removes it: every device but the one asking and the one that approved.
        const removed = await edge.call(
            'DELETE',
            '/devices/others',
            {
                ...(await edge.passwordProof('/devices/reauth', {}, { cookie: laptop.cookie }))
                    .proof,
                keep: phone.deviceId,
            },
            { cookie: laptop.cookie },
        );
        expect(removed.body).toEqual({ removed: 1 });
        expect(
            (await edge.call('GET', '/session', undefined, { cookie: intruder.cookie })).body.user,
        ).toBeNull();
        expect(
            (await edge.call('GET', '/session', undefined, { cookie: phone.cookie })).body.user,
        ).not.toBeNull();
    });

    test('a device chosen by the name it gave itself approves, and without the code it shows nothing is turned on', async () => {
        const who = await edge.account();
        const laptop = await device(who, 'Maya’s Laptop');
        // Someone with the password, signed in under the name of the owner's phone. The owner
        // has no other device here: the list they choose from is this one entry.
        const intruder = await device(who, 'Maya’s iPhone');
        const before = await settings(laptop.cookie);
        expect(before.approvers).toMatchObject([{ id: intruder.deviceId, name: 'Maya’s iPhone' }]);
        const started = await edge.call('POST', '/two-step/device', await password(laptop.cookie), {
            cookie: laptop.cookie,
        });
        const confirm = (cookie: string, requestId: string, code: string) =>
            edge.call(
                'POST',
                `/two-step/device/${started.body.id}/confirm`,
                { token: started.body.token, requestId, code },
                { cookie },
            );
        const asked = await ask(started.body.token, 'device-approval', laptop.key, {
            cookie: laptop.cookie,
            approver: intruder,
        });
        // It approves at once, and reads the code off its own screen.
        const { approved, id, codes } = await approveFrom(intruder, who.userId, asked);
        expect(approved.status).toBe(200);
        // The owner sees no code. Whatever is typed on the laptop, one guess is all there is:
        // the request ends, it is a failed step, and the account is told as for any other.
        const guessed = await confirm(laptop.cookie, id, another(codes.approving));
        expect(guessed.status).toBe(409);
        expect(guessed.body.code).toBe('device-code');
        expect((await confirm(laptop.cookie, id, codes.approving)).status).toBe(404);
        expect(await events(laptop.cookie)).toContain('step-failed:device');
        expect(await settings(laptop.cookie)).toMatchObject({ on: false, methods: [] });
        // The password alone still signs in: nothing was turned on, and nobody is locked out.
        expect((await edge.signIn(who)).status).toBe(200);

        // Asked again, approved again; and the intruder, who knows this code, cannot use it:
        // the setup is the laptop's session's, and the token is the laptop's to hold.
        const again = await ask(started.body.token, 'device-approval', laptop.key, {
            cookie: laptop.cookie,
            approver: intruder,
        });
        const second = await approveFrom(intruder, who.userId, again);
        expect(second.approved.status).toBe(200);
        expect((await confirm(intruder.cookie, second.id, second.codes.approving)).status).toBe(
            404,
        );
        expect((await settings(laptop.cookie)).on).toBe(false);
    });

    /*
     * The other way round from the test above: the one who asks has only the password. They
     * start turning the method on from their own session and name the owner's phone; the owner
     * approves the prompt. Nothing the asking session is ever sent may give it the code.
     */
    test('someone with only the password asks the owner’s phone and the owner approves: the code is not theirs to work out, and nothing turns on', async () => {
        const who = await edge.account();
        const phone = await device(who, 'Maya’s iPhone');
        const intruder = await device(who, 'Maya’s Laptop');
        const started = await edge.call(
            'POST',
            '/two-step/device',
            await password(intruder.cookie),
            { cookie: intruder.cookie },
        );
        expect(started.status).toBe(200);
        const asked = await ask(started.body.token, 'device-approval', intruder.key, {
            cookie: intruder.cookie,
            approver: phone,
        });
        expect(asked.reply.status).toBe(200);
        const { approved, id, codes, codeDigest } = await approveFrom(phone, who.userId, asked);
        expect(approved.status).toBe(200);
        // Everything the asking session can read of its request, and of the account's requests,
        // after the approval: neither the code nor its digest is in any of it.
        const told = await status(id, started.body.token, intruder.cookie);
        expect(told.body.state).toBe('approved');
        const seen = JSON.stringify([
            told.body,
            (await edge.call('GET', '/approvals', undefined, { cookie: intruder.cookie })).body,
            await settings(intruder.cookie),
            approved.body,
        ]);
        expect(seen).not.toContain(codes.approving);
        expect(seen).not.toContain(codeDigest!);
        // What it can work out, from its own key and nonce and the phone's value it was told,
        // is the code a sign-in would have had. One try: refused, the request over, a failed step.
        expect(codes.asking).not.toBe(codes.approving);
        const guessed = await edge.call(
            'POST',
            `/two-step/device/${started.body.id}/confirm`,
            { token: started.body.token, requestId: id, code: codes.asking },
            { cookie: intruder.cookie },
        );
        expect(guessed.status).toBe(409);
        expect(guessed.body.code).toBe('device-code');
        expect(guessed.body.message).toBe('That code didn’t match, so nothing was turned on.');
        expect(guessed.body).not.toHaveProperty('backupCodes');
        expect((await status(id, started.body.token, intruder.cookie)).body.state).toBe('ended');
        expect(await events(phone.cookie)).toContain('step-failed:device');
        expect(await settings(phone.cookie)).toMatchObject({ on: false, methods: [] });
        expect((await edge.signIn(who)).status).toBe(200);
    });

    test('a second device cannot start turning it on while another is at it, and is told so', async () => {
        const who = await edge.account();
        const laptop = await device(who, 'Maya’s Laptop');
        const phone = await device(who, 'Maya’s Phone');
        const intruder = await device(who, 'Maya’s Phone');
        const start = async (from: Signed) =>
            edge.call('POST', '/two-step/device', await password(from.cookie), {
                cookie: from.cookie,
            });
        const started = await start(laptop);
        expect(started.status).toBe(200);
        // Replacing it would end the laptop's setup unseen and put another request on the phone.
        const second = await start(intruder);
        expect(second.status).toBe(409);
        expect(second.body.code).toBe('device-busy');
        expect(second.body.message).toBe(
            'Another of your devices is turning this on. Try again in a few minutes.',
        );
        // The laptop's setup stands: asked, approved, and its code turns the method on.
        const asked = await ask(started.body.token, 'device-approval', laptop.key, {
            cookie: laptop.cookie,
            approver: phone,
        });
        const { id, codes } = await approveFrom(phone, who.userId, asked);
        const confirmed = await edge.call(
            'POST',
            `/two-step/device/${started.body.id}/confirm`,
            { token: started.body.token, requestId: id, code: codes.approving },
            { cookie: laptop.cookie },
        );
        expect(confirmed.status).toBe(200);
    });

    test('an approval of the request that turns it on is none without its code’s digest, and a sign-in’s is none with one', async () => {
        const who = await edge.account();
        const laptop = await device(who, 'Maya’s Laptop');
        const phone = await device(who, 'Maya’s Phone');
        const started = await edge.call('POST', '/two-step/device', await password(laptop.cookie), {
            cookie: laptop.cookie,
        });
        const asked = await ask(started.body.token, 'device-approval', laptop.key, {
            cookie: laptop.cookie,
            approver: phone,
        });
        const id = asked.reply.body.requestId as string;
        await edge.call(
            'POST',
            `/approvals/${id}/open`,
            { ephemeralKey: b64(randomBytes(32)) },
            { cookie: phone.cookie },
        );
        await edge.call(
            'POST',
            `/approvals/${id}/reveal`,
            { stepToken: asked.token, deviceSigningKey: asked.key, nonce: asked.nonce },
            { cookie: laptop.cookie },
        );
        const step = {
            userId: who.userId,
            requestId: id,
            purpose: 'device-approval',
            tokenDigest: asked.tokenDigest,
            deviceSigningKey: asked.key,
        };
        const sign = (statement: Uint8Array) =>
            signingKeyFromSeed(phone.seed).sign(Buffer.from(statement)).toString('base64url');
        // The approval as an older app would send it: a signature, and no code.
        const bare = await edge.call(
            'POST',
            `/approvals/${id}/approve`,
            { signature: sign(deviceStepStatement(step)) },
            { cookie: phone.cookie },
        );
        expect(bare.status).toBe(400);
        expect((await status(id, asked.token, laptop.cookie)).body.state).toBe('revealed');
        // A digest posted beside a signature that does not carry it: refused, and the request ended.
        const codeDigest = await turnOnCodeDigest({ requestId: id, code: '07 river' });
        const unbound = await edge.call(
            'POST',
            `/approvals/${id}/approve`,
            { signature: sign(deviceStepStatement(step)), codeDigest },
            { cookie: phone.cookie },
        );
        expect(unbound.status).toBe(400);
        expect(unbound.body.code).toBe('approval-refused');
        expect((await status(id, asked.token, laptop.cookie)).body.state).toBe('ended');
    });

    test('a client that does not name the method never sees it, in settings or at a step', async () => {
        const { who, laptop } = await withDeviceStep();
        const list = async (query: string) =>
            (await edge.call('GET', `/two-step${query}`, undefined, { cookie: laptop.cookie }))
                .body;
        // 1.6 names nothing; 1.7 names passkeys. Both see the step as on, with no method of theirs.
        for (const query of ['', '?methods=webauthn']) {
            const seen = await list(query);
            expect(seen.on).toBe(true);
            expect(seen.methods).toEqual([]);
            expect(seen).not.toHaveProperty('otherDevice');
        }
        expect((await list('?methods=webauthn,device')).methods).toHaveLength(1);

        // At sign-in, 1.6 gets the two ways back and no hint it could not read.
        const old = await toStep(who, null);
        expect(old.methods).toEqual(['backup', 'phrase']);
        expect(old).not.toHaveProperty('withheld');
        expect(old).not.toHaveProperty('defaultUnavailable');
        // 1.7 is told a way was left out and that the usual one is not on offer.
        const passkeys = await toStep(who, ['webauthn']);
        expect(passkeys.methods).toEqual(['backup', 'phrase']);
        expect(passkeys).toMatchObject({ withheld: true, defaultUnavailable: true });
        // A client that names it is offered it first: it is the account's default.
        const current = await toStep(who);
        expect(current.methods).toEqual(['device', 'backup', 'phrase']);
        expect(current).not.toHaveProperty('withheld');

        // A request made with a token whose client never named the method still runs: what a
        // token can pass with does not depend on what was asked for it.
        const made = await ask(old.token, 'login', newKey());
        expect(made.reply.status).toBe(200);
    });

    test('it is not offered where no other device could approve', async () => {
        const who = await edge.account();
        const alone = await device(who, 'Laptop');
        expect(
            (
                await edge.call('GET', '/two-step?methods=device', undefined, {
                    cookie: alone.cookie,
                })
            ).body.otherDevice,
        ).toBe(false);
        const started = await edge.call('POST', '/two-step/device', await password(alone.cookie), {
            cookie: alone.cookie,
        });
        expect(started.status).toBe(409);
        expect(started.body.code).toBe('device-unavailable');
        expect(await edge.db.select().from(edge.schema.twoStepFactors)).toEqual([]);
    });
});

describe('a sign-in on a new device', () => {
    test('is `step-pending` and free until the other device approves, then opens the session', async () => {
        const { who, phone } = await withDeviceStep();
        edge.outbox.length = 0;
        const step = await toStep(who);
        const key = newKey();
        const asked = await ask(step.token, 'login', key, { name: 'Chrome on Windows' });
        expect(asked.reply.status).toBe(200);
        const id = asked.reply.body.requestId as string;
        // The account's id comes with the request: a sign-in has not been told it, and the code covers it.
        expect(asked.reply.body.userId).toBe(who.userId);

        // Asked five times before anyone approved: never counted, never a slot of the token.
        for (let asking = 0; asking < 6; asking++) {
            const early = await answer(step.token, { kind: 'device', requestId: id });
            expect(early.status).toBe(409);
            expect(early.body.code).toBe('step-pending');
            expect(early.session).toBeUndefined();
        }
        const tokens = await edge.db.select().from(edge.schema.twoStepAttempts);
        expect(tokens.filter((token) => token.purpose === 'login')).toMatchObject([
            { answers: 0, failures: 0 },
        ]);

        // The phone is told what is asked, in the new device's own words; every device was pinged.
        const [shown] = await prompts(phone.cookie);
        expect(shown).toMatchObject({
            id,
            purpose: 'login',
            class: 'unknown',
            device: { kind: 'web', name: 'Chrome on Windows' },
            // Its own words for itself: the prompt says so.
            selfNamed: true,
            chosen: false,
        });
        const pinged = (await edge.db.select().from(edge.schema.notificationEvents)).filter(
            (event) => event.kind === 'approval-request',
        );
        // One for the request that turned the method on, one for this sign-in: an id and nothing
        // else. The first was the chosen phone's alone; a sign-in's is for every device.
        expect(pinged).toHaveLength(2);
        for (const event of pinged) expect(event).toMatchObject({ userId: who.userId, data: {} });
        expect(pinged.map((event) => event.deviceId)).toEqual([phone.deviceId, null]);

        const { approved, codes } = await approveFrom(phone, who.userId, asked);
        expect(approved.status).toBe(200);
        expect(codes.asking).toBe(codes.approving);
        expect((await status(id, step.token)).body.state).toBe('approved');

        const passed = await answer(step.token, { kind: 'device', requestId: id });
        expect(passed.status).toBe(200);
        expect(passed.session).toBeTruthy();
        expect(passed.body.envelope.encryptedKey).toBeTruthy();
        expect(await events(passed.session!)).toContain('sign-in:device');
        const [told] = await edge.notices('new-device');
        expect(told!.method).toBe('Your password and another of your devices');
        expect(told!.text).not.toMatch(/Chrome|Windows|Maya/);
        // Used once: the token and the approval are both gone.
        expect((await answer(step.token, { kind: 'device', requestId: id })).body.code).toBe(
            'step-expired',
        );
    });

    test('an approval for one sign-in passes no other, and one for a sign-in passes no change', async () => {
        const { who, laptop, phone } = await withDeviceStep();
        const first = await toStep(who);
        const asked = await ask(first.token, 'login', newKey());
        const { approved, id } = await approveFrom(phone, who.userId, asked);
        expect(approved.status).toBe(200);

        // Another sign-in, with the same password, offers the first one's approval.
        const second = await toStep(who);
        const stolen = await answer(second.token, { kind: 'device', requestId: id });
        expect(stolen.status).toBe(401);
        expect(stolen.body.code).toBe('step-wrong');
        expect(stolen.session).toBeUndefined();

        // A signed-in session offers it for making new backup codes.
        const change = await edge.call(
            'POST',
            '/two-step/challenge',
            { purpose: 'two-step', twoStepMethods: ALL },
            { cookie: laptop.cookie },
        );
        const codes = await edge.call(
            'POST',
            '/two-step/backup-codes',
            {
                ...(await password(laptop.cookie)),
                twoStep: { token: change.body.token, proof: { kind: 'device', requestId: id } },
            },
            { cookie: laptop.cookie },
        );
        expect(codes.status).toBe(403);
        expect(codes.body.code).toBe('step-wrong');
        // It still passes the sign-in it was given for.
        expect((await answer(first.token, { kind: 'device', requestId: id })).status).toBe(200);
    });

    test('a denied request never passes, is a failed step, and This wasn’t me tells the account at once', async () => {
        const { who, phone } = await withDeviceStep();
        edge.outbox.length = 0;
        const step = await toStep(who);
        const asked = await ask(step.token, 'login', newKey(), { name: 'HushOS Support' });
        const id = asked.reply.body.requestId as string;
        const denied = await edge.call(
            'POST',
            `/approvals/${id}/deny`,
            { reason: 'not-me' },
            { cookie: phone.cookie },
        );
        expect(denied.status).toBe(200);
        // The device that asked learns only that it was not approved, never by whom or how.
        expect((await status(id, step.token)).body).toEqual({ state: 'ended', ended: 'refused' });
        const refused = await answer(step.token, { kind: 'device', requestId: id });
        expect(refused.status).toBe(401);
        expect(refused.body.code).toBe('step-wrong');
        expect(refused.session).toBeUndefined();
        // Nothing can approve it afterwards.
        expect(
            (
                await edge.call(
                    'POST',
                    `/approvals/${id}/open`,
                    { ephemeralKey: b64(randomBytes(32)) },
                    { cookie: phone.cookie },
                )
            ).status,
        ).toBe(404);

        // One failed step, in the log and in the account's count, and the notice without waiting
        // for the fifth. The words the new device chose for itself are in none of it.
        const [told] = await edge.notices('step-failed');
        expect(told).toMatchObject({ to: who.email });
        expect(told!.text).not.toContain('HushOS Support');
        expect(await events(phone.cookie)).toContain('step-failed:device');
        const [state] = await edge.db.select().from(edge.schema.twoStepState);
        expect(state!.consecutiveFailures).toBe(1);

        // Ending the request did not end the token: the phrase still signs this device in.
        const signed = await answer(step.token, await edge.phraseProof(who.phrase, step));
        expect(signed.status).toBe(200);
    });

    test('a plain Deny is counted and logged, and the notice waits for the fifth in a row', async () => {
        const { who, phone } = await withDeviceStep();
        edge.outbox.length = 0;
        for (let round = 1; round <= 5; round++) {
            const step = await toStep(who);
            const asked = await ask(step.token, 'login', newKey());
            expect(asked.reply.status).toBe(200);
            const denied = await edge.call(
                'POST',
                `/approvals/${asked.reply.body.requestId}/deny`,
                { reason: round % 2 ? 'denied' : 'wrong-code' },
                { cookie: phone.cookie },
            );
            expect(denied.status).toBe(200);
            if (round < 5) {
                await edge.quiet();
                expect(edge.outbox.filter((notice) => notice.kind === 'step-failed')).toEqual([]);
            }
        }
        expect(await edge.notices('step-failed')).toHaveLength(1);
        // The account's ten a day count requests, not sign-ins: one more sign-in asks five times
        // (each replacing the last), and the eleventh request of the day is refused before any
        // device is asked.
        const last = (await toStep(who)).token;
        for (let round = 6; round <= 10; round++)
            expect((await ask(last, 'login', newKey())).reply.status).toBe(200);
        const eleventh = await ask(last, 'login', newKey());
        expect(eleventh.reply.status).toBe(429);
        expect(eleventh.reply.body.code).toBe('device-limited');
    });

    test('answering the step another way ends the request', async () => {
        const { who, phone, codes } = await withDeviceStep();
        const step = await toStep(who);
        const asked = await ask(step.token, 'login', newKey());
        const id = asked.reply.body.requestId as string;
        expect(await prompts(phone.cookie)).toHaveLength(1);
        // A wrong backup code: the answer is counted as what it is, and the request is over.
        const wrong = await answer(step.token, { kind: 'backup', code: 'AAAAA-AAAAA' });
        expect(wrong.body.code).toBe('step-wrong');
        expect(await prompts(phone.cookie)).toEqual([]);
        expect((await status(id, step.token)).body.state).toBe('ended');
        expect((await answer(step.token, { kind: 'device', requestId: id })).body.code).toBe(
            'step-wrong',
        );
        // The token is still good for a right answer.
        expect((await answer(step.token, { kind: 'backup', code: codes[0] })).status).toBe(200);
    });

    test('no request outlives its token', async () => {
        const { who, phone } = await withDeviceStep();
        const step = await toStep(who);
        const asked = await ask(step.token, 'login', newKey());
        const id = asked.reply.body.requestId as string;
        const opened = await edge.call(
            'POST',
            `/approvals/${id}/open`,
            { ephemeralKey: b64(randomBytes(32)) },
            { cookie: phone.cookie },
        );
        expect(opened.status).toBe(200);
        await edge.call('POST', `/approvals/${id}/reveal`, {
            stepToken: step.token,
            deviceSigningKey: asked.key,
            nonce: asked.nonce,
        });
        // Five minutes on, the token is over, and so is everything that hung from it.
        vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
        expect(await prompts(phone.cookie)).toEqual([]);
        const late = await edge.call(
            'POST',
            `/approvals/${id}/approve`,
            {
                signature: signingKeyFromSeed(phone.seed)
                    .sign(
                        Buffer.from(
                            deviceStepStatement({
                                userId: who.userId,
                                requestId: id,
                                purpose: 'login',
                                tokenDigest: asked.tokenDigest,
                                deviceSigningKey: asked.key,
                            }),
                        ),
                    )
                    .toString('base64url'),
            },
            { cookie: phone.cookie },
        );
        expect(late.status).toBe(404);
        expect((await status(id, step.token)).body.code).toBe('step-expired');
        expect((await answer(step.token, { kind: 'device', requestId: id })).body.code).toBe(
            'step-expired',
        );
        // Left unanswered by a sign-in that proved no device: a failed step, in the log.
        expect(await events(phone.cookie)).toContain('step-failed:device');
    });
});

describe('where the asking device is', () => {
    /* A header value as it travels: UTF-8 bytes, which is what Cloudflare sends. */
    const wire = (text: string) => String.fromCharCode(...new TextEncoder().encode(text));

    test('the approving device is shown the place the proxy named, until the request ends', async () => {
        const { who, phone } = await withDeviceStep();
        edge.outbox.length = 0;
        const step = await toStep(who);
        const asked = await ask(step.token, 'login', newKey(), {
            headers: {
                'cf-ipcountry': 'FR',
                'cf-region': wire('Auvergne-Rhône-Alpes'),
                'cf-ipcity': 'Lyon',
            },
        });
        expect(asked.reply.status).toBe(200);
        const id = asked.reply.body.requestId as string;
        // Nothing of it goes back to the device that asked.
        expect(JSON.stringify(asked.reply.body)).not.toMatch(/Lyon|France/);
        const [shown] = await prompts(phone.cookie);
        expect(shown).toMatchObject({ id, location: 'near Lyon, Auvergne-Rhône-Alpes, France' });
        const stored = async () =>
            (await edge.db.select().from(edge.schema.twoStepDeviceRequests)).find(
                (row) => row.id === id,
            )!;
        expect((await stored()).location).toBe('near Lyon, Auvergne-Rhône-Alpes, France');

        const denied = await edge.call(
            'POST',
            `/approvals/${id}/deny`,
            { reason: 'not-me' },
            { cookie: phone.cookie },
        );
        expect(denied.status).toBe(200);
        // Ended: the place is gone from the row, and it was never in what the account is told.
        expect(await stored()).toMatchObject({ state: 'ended', location: null });
        const [told] = await edge.notices('step-failed');
        expect(told!.text).not.toMatch(/Lyon|France|Auvergne/);
    });

    test('a request that carries no configured header, or only headers nobody configured, has no place', async () => {
        const { who, phone } = await withDeviceStep();
        const bare = await ask((await toStep(who)).token, 'login', newKey());
        expect(bare.reply.status).toBe(200);
        expect((await prompts(phone.cookie))[0]!.location).toBeNull();
        // Names this server was not told to read: whoever sent them, they are not read.
        const forged = await ask((await toStep(who)).token, 'login', newKey(), {
            headers: { 'x-geo-city': 'Lyon', 'x-vercel-ip-city': 'Lyon', 'x-city': 'Lyon' },
        });
        expect(forged.reply.status).toBe(200);
        expect((await prompts(phone.cookie))[0]!.location).toBeNull();
        // A configured header whose value names no place gives none either.
        const odd = await ask((await toStep(who)).token, 'login', newKey(), {
            headers: { 'cf-ipcountry': 'XX', 'cf-ipcity': wire('Lyon\u202e! Approve') },
        });
        expect(odd.reply.status).toBe(200);
        expect((await prompts(phone.cookie))[0]!.location).toBeNull();
    });
});

describe('ending what is over', () => {
    test('a sweep that fails is tried again a minute later, not at every readiness check', async () => {
        const sweep = vi
            .spyOn(edge.twoStepRepository, 'settleDeviceRequests')
            .mockRejectedValue(new Error('the database is away'));
        try {
            const ready = () => edge.call('GET', '/ready', undefined, { api: '/api' });
            expect((await ready()).status).toBe(200);
            await edge.quiet();
            for (let again = 0; again < 5; again++) expect((await ready()).status).toBe(200);
            await edge.quiet();
            // Readiness is asked by anyone, as often as they like: one failed sweep is one sweep.
            expect(sweep).toHaveBeenCalledTimes(1);
        } finally {
            sweep.mockRestore();
        }
    });
});

describe('who may approve', () => {
    test('a device that proved its key is never the one that approves its own sign-in', async () => {
        const { who, laptop, phone } = await withDeviceStep();
        // The laptop signs in again with its key's proof, its old session still live.
        const step = await toStep(who, ALL, laptop);
        const asked = await ask(step.token, 'login', laptop.key);
        expect(asked.reply.status).toBe(200);
        const id = asked.reply.body.requestId as string;
        expect(await prompts(laptop.cookie)).toEqual([]);
        for (const [path, body] of [
            ['open', { ephemeralKey: b64(randomBytes(32)) }],
            ['deny', { reason: 'denied' }],
        ] as const)
            expect(
                (
                    await edge.call('POST', `/approvals/${id}/${path}`, body, {
                        cookie: laptop.cookie,
                    })
                ).status,
            ).toBe(404);
        // The phone sees the laptop as the server knows it, not as the request described it.
        const [shown] = await prompts(phone.cookie);
        expect(shown).toMatchObject({ class: 'known', device: { name: 'Maya’s Laptop' } });
        const { approved } = await approveFrom(phone, who.userId, asked);
        expect(approved.status).toBe(200);
        expect((await answer(step.token, { kind: 'device', requestId: id })).status).toBe(200);
    });

    test('a change is approved only between two devices that have been on the account for a week', async () => {
        const { who, laptop, phone } = await withDeviceStep();
        const challenge = async () =>
            (
                await edge.call(
                    'POST',
                    '/two-step/challenge',
                    { purpose: 'two-step', twoStepMethods: ALL },
                    { cookie: laptop.cookie },
                )
            ).body as Step;
        // Both devices signed in today: the usual way is not on offer for a change, and a
        // request for one is refused whatever the client asks.
        const early = await challenge();
        expect(early.methods).toEqual(['backup', 'phrase']);
        expect(early.defaultUnavailable).toBe(true);
        const refused = await ask(early.token, 'two-step', laptop.key, { cookie: laptop.cookie });
        expect(refused.reply.status).toBe(409);
        expect(refused.reply.body.code).toBe('device-unavailable');

        // One of the two is a week old: still not enough, whichever it is.
        await age(laptop, 8);
        expect((await challenge()).methods).toEqual(['backup', 'phrase']);
        await age(laptop, 1);
        await age(phone, 8);
        expect((await challenge()).methods).toEqual(['backup', 'phrase']);

        await age(laptop, 8);
        const step = await challenge();
        expect(step.methods).toEqual(['device', 'backup', 'phrase']);
        const asked = await ask(step.token, 'two-step', laptop.key, { cookie: laptop.cookie });
        expect(asked.reply.status).toBe(200);
        // The laptop cannot approve its own change.
        expect(await prompts(laptop.cookie)).toEqual([]);
        const [shown] = await prompts(phone.cookie);
        expect(shown).toMatchObject({ purpose: 'two-step', class: 'change' });
        const { approved, id } = await approveFrom(phone, who.userId, asked);
        expect(approved.status).toBe(200);

        const made = await edge.call(
            'POST',
            '/two-step/backup-codes',
            {
                ...(await password(laptop.cookie)),
                twoStep: { token: step.token, proof: { kind: 'device', requestId: id } },
            },
            { cookie: laptop.cookie },
        );
        expect(made.status).toBe(200);
        expect(made.body.codes).toHaveLength(10);
    });

    test('a change denied by the other device is a failed step of the device that asked', async () => {
        const { who, laptop, phone } = await withDeviceStep();
        await age(laptop, 8);
        await age(phone, 8);
        edge.outbox.length = 0;
        const step = (
            await edge.call(
                'POST',
                '/two-step/challenge',
                { purpose: 'password', twoStepMethods: ALL },
                { cookie: laptop.cookie },
            )
        ).body as Step;
        const asked = await ask(step.token, 'password', laptop.key, { cookie: laptop.cookie });
        const denied = await edge.call(
            'POST',
            `/approvals/${asked.reply.body.requestId}/deny`,
            { reason: 'not-me' },
            { cookie: phone.cookie },
        );
        expect(denied.status).toBe(200);
        // From a session that is signed in: this one never says nobody got in.
        const [told] = await edge.notices('change-step-failed');
        expect(told).toMatchObject({ to: who.email });
        const devices = await edge.db.select().from(edge.schema.accountDevices);
        expect(devices.find((row) => row.id === laptop.deviceId)!.twoStepFailures).toBe(1);
    });

    test('a session that never passed the step, and one signed out since, approve nothing', async () => {
        const { who, laptop, phone } = await withDeviceStep();
        // A third device signs in with a backup code and gets a key: it passed the step.
        const step = await toStep(who);
        const asked = await ask(step.token, 'login', newKey());
        const id = asked.reply.body.requestId as string;
        // The phone signs out: its session is gone, and its device with it.
        expect((await edge.call('POST', '/logout', {}, { cookie: phone.cookie })).status).toBe(200);
        expect(
            (
                await edge.call(
                    'POST',
                    `/approvals/${id}/open`,
                    { ephemeralKey: b64(randomBytes(32)) },
                    { cookie: phone.cookie },
                )
            ).status,
        ).toBe(401);
        // The laptop still may.
        const { approved } = await approveFrom(laptop, who.userId, asked);
        expect(approved.status).toBe(200);
    });
});
