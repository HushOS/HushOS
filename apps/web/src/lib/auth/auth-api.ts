import type { AuthApi } from '@hushos/auth/api';
import { NAMED_STEP_METHODS } from '@hushos/auth/client';
import { apiClient, unwrap, unwrapUnread } from '@/lib/platform/api-client';

const api = () => apiClient().auth;
/*
 * The server can hold identities of version 3 and their links (docs/identity-v3-design.md 2). Each passes
 * through here as it comes, and is checked where its keys are opened or followed.
 */
/*
 * `unwrapUnread` where the auth client reads the reply itself, never taking a 200 on trust
 * (login-reply.ts, device-step.ts): it alone knows what to say when an answer was another page's and
 * the server may have done what was asked. Everything else fails as an answer that never came.
 */
type Read<Call extends keyof AuthApi> = ReturnType<AuthApi[Call]>;

export const authApi: AuthApi = {
    requestEmail: (purpose, email, intent) =>
        purpose === 'register'
            ? // `code`: this page can take the emailed code, so the server may send one.
              unwrap(
                  api().register.email.post({ email, code: true, ...(intent ? { intent } : {}) }),
              )
            : unwrap(api().recover.email.post({ email })),
    verifySignupCode: (input) => unwrap(api().register.code.post(input)),
    verifyEmail: (token) => unwrap(api().register.verify.post({ token })),
    enrollment: (purpose) => unwrap(api()[purpose].get()),
    registerStart: (input) => unwrap(api().register.start.post(input)),
    registerFinish: (input) => unwrap(api().register.finish.post(input)),
    loginStart: (input) => unwrap(api().login.start.post(input)),
    // `twoStep: 1`: this client can answer a second step, so the server may send one. The
    // reply is read by the auth client, which never takes a 200 on trust (login-reply.ts).
    loginFinish: (input) => unwrapUnread(api().login.finish.post({ ...input, twoStep: 1 })),
    loginTwoStep: (input) => unwrapUnread(api().login['two-step'].post(input)),
    // Every kind of method this page can list, whether or not this browser can use one.
    twoStep: () =>
        unwrap(api()['two-step'].get({ query: { methods: NAMED_STEP_METHODS.join(',') } })),
    twoStepReauth: (input) => unwrap(api()['two-step'].reauth.post(input)),
    twoStepChallenge: (purpose, twoStepMethods) =>
        unwrapUnread(
            api()['two-step'].challenge.post({
                purpose,
                ...(twoStepMethods ? { twoStepMethods } : {}),
            }),
        ),
    twoStepKeyOptions: (input) => unwrapUnread(api()['two-step'].keys.options.post(input)),
    twoStepAddKey: (input) => unwrapUnread(api()['two-step'].keys.post(input)),
    twoStepRenameMethod: (id, name) => unwrap(api()['two-step'].methods({ id }).put({ name })),
    twoStepSetDefault: (kind) => unwrap(api()['two-step'].default.put({ kind })),
    twoStepStartDevice: (input) => unwrapUnread(api()['two-step'].device.post(input)),
    twoStepConfirmDevice: (id, input) =>
        unwrapUnread(api()['two-step'].device({ id }).confirm.post(input)),
    approvalStart: (input) => unwrapUnread(api().approvals.post(input)),
    // The step token only reads here, so it goes in a header: never in the address.
    approvalStatus: (id, stepToken) =>
        unwrapUnread(
            api()
                .approvals({ id })
                .get({ headers: { 'x-step-token': stepToken } }),
        ),
    approvalReveal: (id, input) => unwrapUnread(api().approvals({ id }).reveal.post(input)),
    approvals: () => unwrapUnread(api().approvals.get()),
    approvalOpen: (id, ephemeralKey) =>
        unwrapUnread(api().approvals({ id }).open.post({ ephemeralKey })),
    approvalApprove: (id, signature, codeDigest) =>
        unwrapUnread(
            api()
                .approvals({ id })
                .approve.post({ signature, ...(codeDigest ? { codeDigest } : {}) }),
        ),
    approvalDeny: (id, reason) => unwrap(api().approvals({ id }).deny.post({ reason })),
    twoStepStartTotp: (input) => unwrapUnread(api()['two-step'].totp.post(input)),
    twoStepConfirmTotp: (id, code, removeOthers) =>
        unwrapUnread(
            api()
                ['two-step'].totp({ id })
                .confirm.post({ code, ...(removeOthers ? { removeOthers } : {}) }),
        ),
    twoStepRemoveMethod: (id, input) =>
        unwrapUnread(api()['two-step'].methods({ id }).delete(input)),
    twoStepBackupCodes: (input) => unwrapUnread(api()['two-step']['backup-codes'].post(input)),
    securityEvents: () => unwrap(api()['security-events'].get()),
    session: () => unwrap(api().session.get()),
    forgetSession: () => unwrap(api().session.forget.post({})),
    devices: () => unwrap(api().devices.get()),
    registerDevice: (input) => unwrap(api().devices.post(input)),
    renameDevice: (id, name) => unwrap(api().devices({ id }).put({ name })),
    devicesReauth: (input) => unwrap(api().devices.reauth.post(input)),
    removeDevice: (id, proof) => unwrap(api().devices({ id }).delete(proof)),
    removeOtherDevices: (proof) => unwrap(api().devices.others.delete(proof)),
    logout: () => unwrap(api().logout.post({})),
    setup: () => unwrap(api().setup.get()),
    initialize: (input) => unwrap(api().setup.post(input)),
    recoverStart: (input) => unwrap(api().recover.start.post(input)),
    recoverFinish: (input) => unwrapUnread(api().recover.finish.post(input)),
    recoveryBackup: () => unwrap(api()['recovery-key'].get()),
    openRecoveryBackup: (proof) => unwrap(api()['recovery-key'].post(proof)),
    confirmRecoveryBackup: (recoveryVersion) =>
        unwrap(api()['recovery-key'].confirm.post({ recoveryVersion })),
    storage: () => unwrap(api().storage.get()),
    securityStart: (input) => unwrap(api().security.start.post(input)) as Read<'securityStart'>,
    securityFinish: (input) => unwrapUnread(api().security.finish.post(input)),
    deleteStart: (input) => unwrap(api().delete.start.post(input)),
    deleteFinish: (input) => unwrapUnread(api().delete.finish.post(input)),
    updateProfile: (name) => unwrap(api().profile.post({ name })),
    identity: () => unwrap(api().identity.get()) as Read<'identity'>,
    identityHistory: () => unwrap(api().identity.history.get()) as Read<'identityHistory'>,
    succeedIdentity: (input) => unwrap(api().identity.succession.post(input)),
    backfillSuccessionConsent: (input) => unwrap(api().identity.succession.consent.post(input)),
    contactSuccession: (userId, from) =>
        unwrap(
            api().contacts({ userId }).succession.get({ query: { from } }),
        ) as Read<'contactSuccession'>,
    saveSettingsKey: (input) => unwrap(api()['settings-key'].put(input)),
    upgradeIdentity: (input) =>
        unwrap(api().identity.upgrade.post(input)) as Read<'upgradeIdentity'>,
    upgradeIdentityToV3: (input) =>
        unwrap(api().identity.upgrade.v3.post(input)) as Read<'upgradeIdentityToV3'>,
    lookupContact: (email) => unwrap(api().contacts.lookup.post({ email })),
    settings: () => unwrap(api().settings.get()),
    saveSettings: (input) => unwrap(api().settings.put(input)),
};
