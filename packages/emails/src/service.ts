import { randomUUID } from 'node:crypto';
import { emailEnv, validateEmailAdapter } from '@hushos/env/email';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import nodemailer from 'nodemailer';
import { Resend } from 'resend';
import { accountNotice } from './rendered/account-notice';
import { familyDissolved } from './rendered/family-dissolved';
import { familyPlanEnding } from './rendered/family-plan-ending';
import { groupInvitation } from './rendered/group-invitation';
import { securityNotice } from './rendered/security-notice';
import { shareNotice } from './rendered/share-notice';
import { verifyEmail } from './rendered/verify-email';
import { versionsGoing } from './rendered/versions-going';

type EmailMessage = { to: string; subject: string; html: string; text: string };
type EmailAdapter = { send: (message: EmailMessage) => Promise<void> };

function createEmailAdapter(): EmailAdapter {
    validateEmailAdapter();
    const from = emailEnv.EMAIL_FROM;
    switch (emailEnv.EMAIL_ADAPTER) {
        case 'smtp': {
            const port = emailEnv.SMTP_PORT;
            if (!Number.isInteger(port) || port < 1 || port > 65535)
                throw new Error('SMTP_PORT must be a valid port.');
            const user = emailEnv.SMTP_USER;
            const pass = emailEnv.SMTP_PASSWORD;
            if (Boolean(user) !== Boolean(pass))
                throw new Error('Set both SMTP_USER and SMTP_PASSWORD.');
            const transport = nodemailer.createTransport({
                host: emailEnv.SMTP_HOST,
                port,
                secure: emailEnv.SMTP_SECURE ?? port === 465,
                requireTLS: emailEnv.SMTP_REQUIRE_TLS,
                auth: user && pass ? { user, pass } : undefined,
                connectionTimeout: 10_000,
                greetingTimeout: 10_000,
                socketTimeout: 15_000,
                disableFileAccess: true,
                disableUrlAccess: true,
            });
            return {
                async send(message) {
                    await transport.sendMail({ from, ...message });
                },
            };
        }
        case 'resend': {
            const resend = new Resend(emailEnv.RESEND_API_KEY);
            return {
                async send(message) {
                    const { error } = await resend.emails.send({ from, ...message });
                    if (error)
                        throw new Error('Resend rejected email delivery.', {
                            cause: Object.assign(new Error(error.name), { name: error.name }),
                        });
                },
            };
        }
        case 'ses': {
            const ses = new SESv2Client({ region: emailEnv.AWS_REGION, maxAttempts: 2 });
            return {
                async send(message) {
                    await ses.send(
                        new SendEmailCommand({
                            FromEmailAddress: from,
                            Destination: { ToAddresses: [message.to] },
                            Content: {
                                Simple: {
                                    Subject: { Data: message.subject, Charset: 'UTF-8' },
                                    Body: {
                                        Html: { Data: message.html, Charset: 'UTF-8' },
                                        Text: { Data: message.text, Charset: 'UTF-8' },
                                    },
                                },
                            },
                        }),
                        { abortSignal: AbortSignal.timeout(15_000) },
                    );
                },
            };
        }
        case 'log':
            return {
                async send(message) {
                    // The verification link is in the text body; `docker compose logs web` shows it.
                    console.info(
                        `[email] To: ${message.to}\n[email] Subject: ${message.subject}\n${message.text
                            .split('\n')
                            .map((line) => `[email] ${line}`)
                            .join('\n')}`,
                    );
                },
            };
        default:
            throw new Error('EMAIL_ADAPTER must be smtp, resend, ses, or log.');
    }
}

let adapter: EmailAdapter | undefined;

/*
 * Throws when the settings can't send anybody a mail, for a job that must know it before it begins. The log of a
 * server that people use reaches none of them either.
 */
export function checkEmailSettings() {
    if (emailEnv.EMAIL_ADAPTER === 'log' && process.env.NODE_ENV === 'production')
        throw new Error('EMAIL_ADAPTER=log sends no mail.');
    validateEmailAdapter();
}

function escapeHtml(value: string) {
    return value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

/*
 * The templates were rendered at build time (scripts/render.tsx). Filling them is
 * substitution: values are escaped for the HTML variant because they sit in
 * hrefs and visible text, and left as they are for the plain-text variant.
 * One pass, with a function for each value: what a person typed is never read as
 * a replacement pattern ($& or $') or as another placeholder. A placeholder no
 * value fills refuses the message rather than sending the raw token.
 */
function fillTemplate(template: string, values: Record<string, string>, html: boolean) {
    return template.replace(/\{\{(\w+)\}\}/g, (_token, name: string) => {
        const value = Object.hasOwn(values, name) ? values[name] : undefined;
        if (value === undefined)
            throw Object.assign(new Error(`No value fills the email placeholder ${name}.`), {
                name: 'EmailPlaceholderError',
            });
        return html ? escapeHtml(value) : value;
    });
}

/*
 * One message from a rendered template. Every message ends with a hidden marker
 * of its own: Gmail folds the end of a message behind "•••" when it matches an
 * earlier one in the same thread, and in two notices that end was the button.
 */
export function compose(
    to: string,
    subject: string,
    template: { html: string; text: string },
    values: Record<string, string>,
): EmailMessage {
    const filled = { ...values, marker: randomUUID() };
    return {
        to,
        // A person's name is only trimmed where it is stored: a line break in it ends here.
        subject: subject.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' '),
        html: fillTemplate(template.html, filled, true),
        text: fillTemplate(template.text, filled, false),
    };
}

export async function deliver(message: EmailMessage) {
    adapter ??= createEmailAdapter();
    await adapter.send(message);
}

export const logoUrl = (base: string) => new URL('/email/hushos-logo-square.png', base).href;

export function composeVerificationEmail(
    to: string,
    verificationUrl: string,
    purpose: 'register' | 'recover' = 'register',
    /* The code to type where the sign-up asked. Never in the subject: a locked screen shows it. */
    code?: string,
) {
    const values = { verificationUrl, logoUrl: logoUrl(verificationUrl) };
    if (purpose === 'recover')
        return compose(to, 'Recover your account · HushOS', verifyEmail.recover, values);
    const subject = 'Verify your email · HushOS';
    return code
        ? compose(to, subject, verifyEmail['register-code'], { ...values, code })
        : compose(to, subject, verifyEmail.register, values);
}

export async function sendVerificationEmail(
    to: string,
    verificationUrl: string,
    purpose: 'register' | 'recover' = 'register',
    code?: string,
) {
    await deliver(composeVerificationEmail(to, verificationUrl, purpose, code));
}

export type AccountNoticeKind = keyof typeof accountNotice;

const accountNoticeSubjects: Record<AccountNoticeKind, string> = {
    exists: 'You already have an account · HushOS',
    none: 'No account uses this email · HushOS',
};

/*
 * Sign-up asked for an address that has an account (`exists`: sign in, or recover), or
 * recovery for one that has none (`none`: create one). Sent in place of a verification
 * link, which could only fail later; the page answered the same either way. `when` is
 * written by the caller, in UTC, as for a security notice.
 */
type AccountNoticeInput = { kind: AccountNoticeKind; when: string; appUrl: string };

export function composeAccountNotice(to: string, input: AccountNoticeInput) {
    const link = (path: string) => new URL(path, input.appUrl).href;
    return compose(to, accountNoticeSubjects[input.kind], accountNotice[input.kind], {
        ...(input.kind === 'exists'
            ? { signInUrl: link('/login'), recoverUrl: link('/recover') }
            : { registerUrl: link('/register') }),
        when: input.when,
        logoUrl: logoUrl(input.appUrl),
    });
}

export async function sendAccountNotice(to: string, input: AccountNoticeInput) {
    await deliver(composeAccountNotice(to, input));
}

type ShareInput = {
    granterName: string;
    granterEmail: string;
    role: 'viewer' | 'editor';
    sharedUrl: string;
};

/* Someone shared something with the recipient: who, what role, where to open it. Never the item's name. */
export function composeShareEmail(to: string, input: ShareInput) {
    return compose(
        to,
        `${input.granterName} shared something with you · HushOS`,
        shareNotice[input.role],
        {
            granterName: input.granterName,
            granterEmail: input.granterEmail,
            sharedUrl: input.sharedUrl,
            logoUrl: logoUrl(input.sharedUrl),
        },
    );
}

export async function sendShareEmail(to: string, input: ShareInput) {
    await deliver(composeShareEmail(to, input));
}

export type SecurityNoticeKind = keyof typeof securityNotice;

/*
 * Each subject carries when it happened, so two notices are two conversations:
 * Gmail threads mail from one sender by subject, and in a thread it hides what
 * a message shares with the one before.
 */
const securitySubjects: Record<SecurityNoticeKind, (when: string) => string> = {
    'new-device': (when) => `New sign-in to your account · ${when} · HushOS`,
    'device-removed': (when) => `A device was removed from your account · ${when} · HushOS`,
    'devices-removed': (when) => `Devices were removed from your account · ${when} · HushOS`,
    'password-attempts': (when) =>
        `Someone kept trying to confirm your password · ${when} · HushOS`,
    'two-step-on': (when) => `Two-step sign-in is on · ${when} · HushOS`,
    'two-step-off': (when) => `Two-step sign-in is off · ${when} · HushOS`,
    'two-step-app-added': (when) => `An authenticator app was added · ${when} · HushOS`,
    'two-step-app-removed': (when) => `An authenticator app was removed · ${when} · HushOS`,
    'backup-codes-made': (when) => `New backup codes were made · ${when} · HushOS`,
    'backup-code-used': (when) => `A backup code was used · ${when} · HushOS`,
    'phrase-used': (when) => `Your recovery phrase was used as your second step · ${when} · HushOS`,
    'phrase-replaced': (when) => `Your recovery phrase was replaced · ${when} · HushOS`,
    'password-reset': (when) =>
        `Your password was reset with your recovery phrase · ${when} · HushOS`,
    'account-key-rotated': (when) => `Your account key was rotated · ${when} · HushOS`,
    'step-failed': (when) =>
        `Someone used your password but didn’t pass the second step · ${when} · HushOS`,
    'change-step-failed': (when) =>
        `Someone tried to change your account but didn’t pass the second step · ${when} · HushOS`,
    'totp-frozen': (when) =>
        `Your authenticator app is paused on devices HushOS doesn’t recognise · ${when} · HushOS`,
    'two-step-key-added': (when) => `A passkey or security key was added · ${when} · HushOS`,
    'two-step-key-removed': (when) => `A passkey or security key was removed · ${when} · HushOS`,
    'key-counter': (when) => `One of your security keys may have been copied · ${when} · HushOS`,
    'two-step-device-added': (when) => `Approve on another device is on · ${when} · HushOS`,
    'two-step-device-removed': (when) => `Approve on another device is off · ${when} · HushOS`,
};

type SecurityInput = {
    kind: SecurityNoticeKind;
    when: string;
    /* Devices removed, or backup codes left. */
    count?: number;
    /* How the sign-in was made, or the kind of second step. Never a name anyone chose. */
    method?: string;
    accountUrl: string;
};

/*
 * A security notice about the account's devices or its two-step sign-in: when
 * it happened (written by the caller, in UTC), a count where one is shown, the
 * kind of method, and a link to the account. It carries nothing a device said
 * about itself, and no name anyone gave a method.
 */
export function composeSecurityNotice(to: string, input: SecurityInput) {
    return compose(to, securitySubjects[input.kind](input.when), securityNotice[input.kind], {
        when: input.when,
        count: String(input.count ?? 1),
        method: input.method ?? 'Your password',
        accountUrl: input.accountUrl,
        logoUrl: logoUrl(input.accountUrl),
    });
}

export async function sendSecurityNotice(to: string, input: SecurityInput) {
    await deliver(composeSecurityNotice(to, input));
}

type InvitationInput = {
    inviterName: string;
    inviterEmail: string;
    groupName: string;
    joinUrl: string;
};

/*
 * An invitation into a family: who sent it, the family's name, and the
 * one-time link (its token in the fragment). The name is the organiser's own
 * text: escaped like every value, and never in the subject, which leads with
 * the inviter.
 */
export function composeGroupInvitation(to: string, input: InvitationInput) {
    return compose(
        to,
        `${input.inviterName} invited you to join a family · HushOS`,
        groupInvitation,
        {
            inviterName: input.inviterName,
            inviterEmail: input.inviterEmail,
            groupName: input.groupName,
            joinUrl: input.joinUrl,
            logoUrl: logoUrl(input.joinUrl),
        },
    );
}

export async function sendGroupInvitation(to: string, input: InvitationInput) {
    await deliver(composeGroupInvitation(to, input));
}

/*
 * To the payer of a family plan HushOS set to end at the period's end, on `endsOn`
 * (written by the caller, in UTC): the family was dissolved, or its payer is no longer
 * in it (`reason`, which picks the words). Fixed words, so nothing anyone typed
 * (the family's name included) reaches the message; the date is in the subject so
 * a second notice, after the plan was resumed and cancelled again, is its own thread.
 */
export function composeFamilyPlanEnding(
    to: string,
    input: { endsOn: string; appUrl: string; reason?: 'dissolved' | 'payer-left' },
) {
    const template = familyPlanEnding[input.reason ?? 'dissolved'];
    return compose(to, `Your family plan ends on ${input.endsOn} · HushOS`, template, {
        endsOn: input.endsOn,
        logoUrl: logoUrl(input.appUrl),
    });
}

export async function sendFamilyPlanEnding(
    to: string,
    input: { endsOn: string; appUrl: string; reason?: 'dissolved' | 'payer-left' },
) {
    await deliver(composeFamilyPlanEnding(to, input));
}

/*
 * Older versions of files that go once a plan has ended, before any of them does: to somebody about their own files,
 * or to a manager about the family's folders. `deletedFrom` is written by the caller, in UTC. It is in the subject, so
 * that another plan's end is a thread of its own.
 */
type VersionsGoingInput = {
    kind: keyof typeof versionsGoing;
    deletedFrom: string;
    appUrl: string;
};
export function composeVersionsGoing(to: string, input: VersionsGoingInput) {
    const which = input.kind === 'own' ? 'of your files' : 'in your family’s folders';
    return compose(
        to,
        `Older versions ${which} will be deleted from ${input.deletedFrom} · HushOS`,
        versionsGoing[input.kind],
        {
            deletedFrom: input.deletedFrom,
            openUrl: new URL('/app', input.appUrl).toString(),
            logoUrl: logoUrl(input.appUrl),
        },
    );
}

export async function sendVersionsGoing(to: string, input: VersionsGoingInput) {
    await deliver(composeVersionsGoing(to, input));
}

export type FamilyDissolvedKind = keyof typeof familyDissolved;

type FamilyDissolvedInput =
    /* The last member: `deletesOn` is the day its folders are deleted, written by the caller in UTC. */
    | { kind: 'dissolved'; groupName: string; deletesOn: string; appUrl: string }
    /* Someone still joining it: accepted and not let in, or invited. */
    | { kind: 'accepted' | 'invited'; groupName: string; appUrl: string };

const dissolvedSubjects: Record<FamilyDissolvedKind, string> = {
    dissolved: 'Your family was dissolved · HushOS',
    accepted: 'The family you were joining no longer exists · HushOS',
    invited: 'The family you were invited to no longer exists · HushOS',
};

/*
 * A family was dissolved (its last member left): to that member, when its folders are
 * deleted; to whoever was still joining it, that it no longer exists. The family's name is
 * the organiser's text, escaped like every value and never in the subject.
 */
export function composeFamilyDissolved(to: string, input: FamilyDissolvedInput) {
    return compose(to, dissolvedSubjects[input.kind], familyDissolved[input.kind], {
        groupName: input.groupName,
        ...(input.kind === 'dissolved' ? { deletesOn: input.deletesOn } : {}),
        logoUrl: logoUrl(input.appUrl),
    });
}

export async function sendFamilyDissolved(to: string, input: FamilyDissolvedInput) {
    await deliver(composeFamilyDissolved(to, input));
}
