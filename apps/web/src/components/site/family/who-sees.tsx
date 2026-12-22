import { fileTypeHue } from '@hushos/drive/colour';
import { cn } from 'cn';
import { useState, type ReactNode } from 'react';
import { FolderMark } from '@/components/marks/folder-mark';
import { SheetMark } from '@/components/marks/sheet-mark';
import { Dots } from '@/components/site/dots';
import { PageLink } from '@/components/site/page-link';
import { container, H2, section, sectionHeading, SiteSwitch } from '@/components/site/site';

/*
 * "Who can see what?": your own files and the family folders, as someone in the family, whoever
 * manages it, and HushOS see them. The numbers are a made-up family's; what each side sees is what
 * the server stores and sends (/security/exact#sees).
 */

type Who = 'member' | 'manager' | 'hushos';

const people: Record<Who, { name: string; sees: string; seen: string; note: ReactNode }> = {
    member: {
        name: 'Someone in the family',
        sees: 'What they see',
        seen: 'Nothing',
        note: 'Unless you share something with them. Then they see that, and nothing else.',
    },
    manager: {
        name: 'Whoever manages it',
        sees: 'What they see',
        seen: '61 GB used',
        note: 'Paying for the plan doesn’t change any of this.',
    },
    hushos: {
        name: 'HushOS',
        sees: 'What we see',
        seen: '412 files, about 61 GB',
        note: (
            <>
                If someone who can open an item reports it, we can open that item too. Checking each
                other’s twelve words makes sure of the family folders. Until two of you have,
                whoever runs the server could hand in keys of its own when someone joins.{' '}
                <PageLink to="/security/exact#sees" className="text-link">
                    How checking works
                </PageLink>
            </>
        ),
    },
};
const order: Who[] = ['member', 'manager', 'hushos'];

/* `open` marks the answers where that side does learn something, so they read apart from the rest. */
type Answer = string | { open: string };
const facts: { what: string; answers: Record<Who, Answer> }[] = [
    {
        what: 'What your files are called',
        answers: { member: 'No', manager: 'No', hushos: 'No' },
    },
    { what: 'What’s in them', answers: { member: 'No', manager: 'No', hushos: 'No' } },
    {
        what: 'How many you have',
        answers: {
            member: 'No',
            manager: 'No',
            hushos: { open: 'Yes. We store each one, locked' },
        },
    },
    {
        what: 'How much space they take',
        answers: {
            member: 'Only the family’s total',
            manager: { open: 'Yes, rounded up to the GB' },
            hushos: { open: 'Yes, roughly' },
        },
    },
    {
        what: 'What’s in the family folders',
        answers: {
            member: { open: 'Yes' },
            manager: { open: 'Yes' },
            hushos: 'No, only locked copies',
        },
    },
    {
        what: 'Your name and email address',
        answers: { member: { open: 'Yes' }, manager: { open: 'Yes' }, hushos: { open: 'Yes' } },
    },
];

const files = [
    { name: 'Diary.md', label: 'MD' },
    { name: 'History essay.md', label: 'MD' },
    { name: 'Tram ride.mp4', label: 'MP4' },
];
const folders = ['Lisbon 2026', 'Household', 'Vaccination cards'];

const room = 'relative overflow-hidden rounded-[14px] p-3 sm:p-4';
const roomTitle = 'mb-2.5 block text-[15px] font-bold';
const item = 'flex min-h-8 items-center gap-2.5 text-sm leading-tight sm:text-[15px]';

function Locked({ title, seen, seed, wide }: Record<'title' | 'seen', string> & Shape) {
    return (
        <div className={cn(room, 'id-navy', wide ? 'col-span-2 min-h-30' : 'min-h-49 sm:min-h-55')}>
            <p className={roomTitle}>{title}</p>
            <Dots
                seed={seed}
                cols={wide ? 100 : 26}
                rows={wide ? 7 : 18}
                className="absolute inset-x-0 top-11 bottom-0 h-[calc(100%-44px)] w-full text-[#dfe5fa] opacity-55 hc:text-foreground"
            />
            <p className="absolute bottom-3 left-3 rounded-sm bg-[inherit] px-1.5 py-0.5 text-sm">
                {seen}
            </p>
        </div>
    );
}
type Shape = { seed: number; wide?: boolean };

export function WhoSees() {
    const [who, setWho] = useState<Who>('member');
    const side = people[who];
    return (
        <section id="who" className={cn(section, 'scroll-mt-14')}>
            <div className={container}>
                <div className="mb-7 flex flex-wrap items-center justify-between gap-x-8 gap-y-5">
                    <H2 className={sectionHeading}>Who can see what?</H2>
                    <SiteSwitch
                        label="Who’s looking?"
                        options={order.map((value) => ({ value, label: people[value].name }))}
                        value={who}
                        onChange={setWho}
                        className="max-sm:w-full max-sm:[&_button]:h-auto max-sm:[&_button]:min-h-11 max-sm:[&_button]:px-2 max-sm:[&_button]:leading-tight max-sm:[&_button]:whitespace-normal"
                    />
                </div>
                <div className="grid items-start gap-x-14 gap-y-8 md:grid-cols-2">
                    <div aria-hidden="true" className="grid grid-cols-2 gap-3">
                        <div className={cn(room, 'min-h-49 bg-muted sm:min-h-55')}>
                            <p className={roomTitle}>What you see</p>
                            <p className="text-[15px] text-muted-foreground">Your own files</p>
                            <ul>
                                {files.map(({ name, label }) => (
                                    <li key={name} className={item}>
                                        <SheetMark box={26} label={label} hue={fileTypeHue(name)} />
                                        {name}
                                    </li>
                                ))}
                            </ul>
                        </div>
                        <Locked title={side.sees} seen={side.seen} seed={order.indexOf(who) + 7} />
                        {who === 'hushos' ? (
                            <Locked title="Family folders" seen="Locked copies" seed={21} wide />
                        ) : (
                            <div className={cn(room, 'col-span-2 min-h-30 bg-muted')}>
                                <p className={roomTitle}>Family folders, for everyone</p>
                                <ul className="flex flex-wrap gap-x-7 gap-y-1">
                                    {folders.map((name) => (
                                        <li key={name} className={item}>
                                            <FolderMark box={26} />
                                            {name}
                                        </li>
                                    ))}
                                </ul>
                            </div>
                        )}
                    </div>
                    <div aria-live="polite">
                        <dl>
                            {facts.map(({ what, answers }) => {
                                const answer = answers[who];
                                const open = typeof answer !== 'string';
                                return (
                                    <div
                                        key={what}
                                        className="flex justify-between gap-3.5 py-2.5 text-base sm:gap-5 sm:text-[17px]"
                                    >
                                        <dt className="text-muted-foreground">{what}</dt>
                                        <dd
                                            className={cn(
                                                'text-right font-bold',
                                                open && 'text-[var(--id-open,var(--foreground))]',
                                            )}
                                        >
                                            {open ? answer.open : answer}
                                        </dd>
                                    </div>
                                );
                            })}
                        </dl>
                        <p className="mt-4 min-h-[4.8em] text-pretty text-muted-foreground">
                            {side.note}
                        </p>
                    </div>
                </div>
            </div>
        </section>
    );
}
