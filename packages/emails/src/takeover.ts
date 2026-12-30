import { familyTakeover } from './rendered/family-takeover';
import { compose, deliver, logoUrl } from './service';

/*
 * The mails about a family's stand-in taking over (docs/groups-design.md 3.7). They name two things people
 * typed, the family and the stand-in, and somebody who asks to take over chose their own name: it must not
 * be able to say more than a name.
 */

const NAME_MAX = 60;
const letters = new Intl.Segmenter('en', { granularity: 'grapheme' });
/*
 * A typed name as a mail shows it: one line, printable, in one direction, no longer than a name needs, and nothing
 * a mail app makes a link or a number to call of. It finds an address by a dot, colon, slash or @ that touches the
 * next word, and a number by its digits: a character without width goes behind each of them.
 */
export function typed(name: string) {
    const line = name.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}\s]+/gu, ' ').trim();
    if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(line)) return 'Someone';
    const parts = Array.from(letters.segment(line), ({ segment }) => segment);
    const short = parts.length > NAME_MAX ? `${parts.slice(0, NAME_MAX - 1).join('')}…` : line;
    const unlinked = short.replace(/([.:/@\\])(?=\S)/gu, '$1\u200b');
    return (unlinked.match(/\d/gu)?.length ?? 0) < 7
        ? unlinked
        : unlinked.replace(/\d(?=\S)/gu, '$&\u200b');
}

const day = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
});
const time = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'UTC',
});

export type TakeoverMail = {
    kind: 'asked' | 'soon' | 'ready' | 'done';
    /* To the stand-in themself, or to somebody who manages the family. */
    toStandIn: boolean;
    groupName: string;
    standIn: { name: string; email: string };
    readyAt: Date;
    appOrigin: string;
};

/* The family's name is never in the subject, as in every mail about a family. */
export function composeTakeoverMail(to: string, input: TakeoverMail) {
    const { kind, toStandIn, readyAt } = input;
    const name = typed(input.standIn.name);
    const from = day.format(readyAt);
    const [template, subject] = {
        asked: toStandIn
            ? (['asked-self', 'You asked to take over your family'] as const)
            : (['asked', `${name} asked to take over your family`] as const),
        soon: toStandIn
            ? (['soon-self', `You can take over your family from ${from}`] as const)
            : (['soon', `${name} can take over your family from ${from}`] as const),
        ready: ['ready', 'You can take over your family now'] as const,
        done: toStandIn
            ? (['done-self', 'You now manage your family'] as const)
            : (['done', `${name} now manages your family`] as const),
    }[kind];
    return compose(to, `${subject} · HushOS`, familyTakeover[template], {
        groupName: typed(input.groupName),
        standInName: name,
        standInEmail: input.standIn.email,
        day: from,
        when: `${from}, ${time.format(readyAt)} UTC`,
        appUrl: new URL('/app/family', input.appOrigin).href,
        logoUrl: logoUrl(input.appOrigin),
    });
}

export async function sendTakeoverMail(to: string, input: TakeoverMail) {
    await deliver(composeTakeoverMail(to, input));
}
