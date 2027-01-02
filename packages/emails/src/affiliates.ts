import { affiliateMail } from './rendered/affiliate-mail';
import { compose, deliver, logoUrl } from './service';
import { typed } from './takeover';

/*
 * The mails to an affiliate from whoever is above them, or from HushOS. `name` is what that person,
 * or an operator, typed: shown as a name and nothing more, and never in an invitation's subject.
 */

const day = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
});
const percent = (bps: number) => `${bps / 100}%`;

type Discount = {
    percentOff: number;
    duration: 'once' | 'forever' | 'repeating';
    durationMonths: number | null;
};
const off = ({ percentOff, duration, durationMonths }: Discount) =>
    duration === 'forever'
        ? `${percentOff}% off, for as long as they stay`
        : duration === 'repeating' && (durationMonths ?? 1) > 1
          ? `${percentOff}% off for ${durationMonths} months`
          : duration === 'repeating'
            ? `${percentOff}% off for one month`
            : `${percentOff}% off their first payment`;

export type AffiliateInvitationMail = {
    name: string;
    code: string;
    commissionBps: number;
    mayBringIn: boolean;
    /* Null where the code takes nothing off. */
    discount: Discount | null;
    expiresAt: Date;
    /* With the one-time link in its fragment. */
    inviteUrl: string;
};
export function composeAffiliateInvitation(to: string, input: AffiliateInvitationMail) {
    const which = `${input.discount ? 'invited' : 'invited-no-discount'}${input.mayBringIn ? '-may-add' : ''}`;
    return compose(
        to,
        'You’re invited to earn with HushOS',
        affiliateMail[which as keyof typeof affiliateMail],
        {
            name: typed(input.name),
            code: input.code,
            commission: percent(input.commissionBps),
            discount: input.discount ? off(input.discount) : '',
            openUntil: day.format(input.expiresAt),
            openUrl: input.inviteUrl,
            logoUrl: logoUrl(input.inviteUrl),
        },
    );
}
export async function sendAffiliateInvitation(to: string, input: AffiliateInvitationMail) {
    await deliver(composeAffiliateInvitation(to, input));
}

export type AffiliateChangeMail = { appOrigin: string } &
    /* `name` null: an operator did it, and HushOS stands there. */
    (
        | { kind: 'lowered'; name: string | null; beforeBps: number; commissionBps: number }
        /* Because one further up was: who that is, and who did it, isn't said. */
        | { kind: 'lowered-along'; beforeBps: number; commissionBps: number }
        | {
              kind: 'paused' | 'removed' | 'removed-no-commission';
              name: string | null;
              code: string;
          }
    );
export function composeAffiliateChange(to: string, input: AffiliateChangeMail) {
    const above = 'name' in input && input.name !== null ? typed(input.name) : '';
    const name = above || ('name' in input ? 'HushOS' : '');
    const gone = `You’re no longer an affiliate with ${name}`;
    const subject = {
        lowered: 'Your commission changed',
        'lowered-along': 'Your commission changed',
        paused: 'Your code is paused',
        removed: gone,
        'removed-no-commission': gone,
    }[input.kind];
    return compose(
        to,
        subject.endsWith('HushOS') ? subject : `${subject} · HushOS`,
        affiliateMail[input.kind],
        {
            name,
            code: 'code' in input ? input.code : '',
            before: 'beforeBps' in input ? percent(input.beforeBps) : '',
            commission: 'beforeBps' in input ? percent(input.commissionBps) : '',
            openUrl: new URL('/app/affiliate', input.appOrigin).href,
            logoUrl: logoUrl(input.appOrigin),
        },
    );
}
export async function sendAffiliateChange(to: string, input: AffiliateChangeMail) {
    await deliver(composeAffiliateChange(to, input));
}
