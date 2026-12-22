import { fileTypeHue } from '@hushos/drive/colour';
import { cn } from 'cn';
import { useState } from 'react';
import { FolderMark } from '@/components/marks/folder-mark';
import { SheetMark } from '@/components/marks/sheet-mark';
import { Dots } from '@/components/site/dots';
import { PageLink } from '@/components/site/page-link';
import { container, H2, section, sectionHeading, SiteSwitch } from '@/components/site/site';

/*
 * "Who can see what?": your own files and the family folders, as someone in the family, whoever
 * manages it, and HushOS see them. The answers are about names and contents; what each side does
 * learn is said in full under them, from what the server stores and sends (/security/exact#sees).
 */

type Who = 'member' | 'manager' | 'hushos';

const people: Record<
    Who,
    { name: string; theirs: string; label: string; folders: 'Yes' | 'No'; learns: string }
> = {
    member: {
        name: 'Someone in the family',
        theirs: 'What they see',
        label: 'Nothing',
        folders: 'Yes',
        learns: 'They do see how much the whole family stores, your name and email address, and anything you share with them.',
    },
    manager: {
        name: 'Whoever manages it',
        theirs: 'What they see',
        label: 'Nothing',
        folders: 'Yes',
        learns: 'They do see how much space you use, to the GB, your name and email address, and what you share with them or from the family folders.',
    },
    hushos: {
        name: 'HushOS',
        theirs: 'What we have',
        label: 'Locked',
        folders: 'No',
        learns: 'We do know how many files you have, about how big they are, when you save them, who you share them with, and your name and email address.',
    },
};
const order: Who[] = ['member', 'manager', 'hushos'];

const files = [
    { name: 'Diary.md', label: 'MD' },
    { name: 'History essay.md', label: 'MD' },
    { name: 'Tram ride.mp4', label: 'MP4' },
];
const folders = ['Lisbon 2026', 'Household', 'Vaccination cards'];

const room = 'relative overflow-hidden rounded-[14px] p-3 sm:p-4';
const roomTitle = 'mb-1 block text-[15px] font-bold';
const roomAbout = 'mb-1.5 text-[15px] text-muted-foreground';
const item = 'flex min-h-8 items-center gap-2.5 text-sm leading-tight sm:text-[15px]';

/* Something locked, as whoever can't open it has it: dots, and a word for what that leaves them. */
function Locked({
    title,
    about,
    label,
    seed,
    wide,
}: {
    title: string;
    about?: string;
    label: string;
    seed: number;
    wide?: boolean;
}) {
    return (
        <div className={cn(room, 'id-navy', wide && 'h-full')}>
            <p className={roomTitle}>{title}</p>
            {about && <p className={roomAbout}>{about}</p>}
            <Dots
                seed={seed}
                cols={wide ? 100 : 26}
                rows={wide ? 7 : 16}
                className={cn(
                    'absolute inset-x-0 bottom-0 w-full text-[#dfe5fa] opacity-55 hc:text-foreground',
                    wide ? 'top-11 h-[calc(100%-44px)]' : 'top-17 h-[calc(100%-68px)]',
                )}
            />
            <p className="absolute bottom-3 left-3 rounded-sm bg-[inherit] px-1.5 py-0.5 text-sm">
                {label}
            </p>
        </div>
    );
}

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
                            <p className={roomAbout}>Your own files</p>
                            <ul>
                                {files.map(({ name, label }) => (
                                    <li key={name} className={item}>
                                        <SheetMark box={26} label={label} hue={fileTypeHue(name)} />
                                        {name}
                                    </li>
                                ))}
                            </ul>
                        </div>
                        <Locked
                            title={side.theirs}
                            about="Your own files"
                            label={side.label}
                            seed={order.indexOf(who) + 7}
                        />
                        {/* One on the other, so the picture is as tall for every side. */}
                        <div className="col-span-2 grid *:[grid-area:1/1]">
                            <div className={cn(room, 'bg-muted', who === 'hushos' && 'invisible')}>
                                <p className={cn(roomTitle, 'mb-2.5')}>Family folders</p>
                                <ul className="flex flex-wrap gap-x-7 gap-y-1">
                                    {folders.map((name) => (
                                        <li key={name} className={item}>
                                            <FolderMark box={26} />
                                            {name}
                                        </li>
                                    ))}
                                </ul>
                            </div>
                            {who === 'hushos' && (
                                <Locked title="Family folders" label="Locked" seed={21} wide />
                            )}
                        </div>
                    </div>
                    <div>
                        <div aria-live="polite">
                            <dl className="text-base sm:text-[17px]">
                                {[
                                    ['What your files are called', 'No'],
                                    ['What’s in them', 'No'],
                                    ['What’s in the family folders', side.folders],
                                ].map(([what, answer]) => (
                                    <div key={what} className="flex justify-between gap-5 py-2.5">
                                        <dt>{what}</dt>
                                        <dd className="font-bold">{answer}</dd>
                                    </div>
                                ))}
                            </dl>
                            {/* All three share one place, so switching moves nothing under them. */}
                            <div className="mt-3 grid text-base text-pretty *:[grid-area:1/1] sm:text-[17px]">
                                {order.map((value) => (
                                    <p key={value} className={cn(value !== who && 'invisible')}>
                                        {people[value].learns}
                                    </p>
                                ))}
                            </div>
                        </div>
                        <p className="mt-4 text-[15px] text-pretty text-muted-foreground sm:text-base">
                            If someone who can open an item reports it, we can open that item too.
                            Until two of you have checked each other’s twelve words, whoever runs
                            the server could hand in keys of its own when someone joins.{' '}
                            <PageLink to="/security/exact#sees" className="text-link">
                                Everything we know
                            </PageLink>
                        </p>
                    </div>
                </div>
            </div>
        </section>
    );
}
