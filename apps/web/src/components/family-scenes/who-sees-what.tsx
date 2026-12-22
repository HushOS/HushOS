import { cn } from 'cn';
import { useState } from 'react';
import { SiteSwitch } from '@/components/site/site';

/*
 * The family post's first question: who can see what of yours. The answers are the server's and
 * the family's real limits, in the security page's terms, HushOS's own column included. Every
 * answer is in the page before anyone clicks; the switch only shows one column at a time.
 */

const viewers = [
    { value: 'member', label: 'A member' },
    { value: 'manager', label: 'A manager' },
    { value: 'hushos', label: 'HushOS' },
] as const;
type Viewer = (typeof viewers)[number]['value'];

const rows: { what: string; answers: Record<Viewer, string> }[] = [
    { what: 'What’s in your files', answers: { member: 'No', manager: 'No', hushos: 'No' } },
    { what: 'What they’re called', answers: { member: 'No', manager: 'No', hushos: 'No' } },
    {
        what: 'How many you have',
        answers: { member: 'No', manager: 'No', hushos: 'Yes, all locked' },
    },
    {
        what: 'How much space they take',
        answers: {
            member: 'Only the family’s total',
            manager: 'Yes, to the nearest GB up',
            hushos: 'Yes, roughly',
        },
    },
    {
        what: 'What’s in the family folders',
        answers: { member: 'Yes', manager: 'Yes', hushos: 'No, only locked copies' },
    },
    {
        what: 'Your name and email',
        answers: { member: 'Yes', manager: 'Yes', hushos: 'Yes' },
    },
];

const notes: Record<Viewer, string> = {
    member: 'Unless you share something with them. Then they see that, and nothing else.',
    manager: 'Paying for the plan doesn’t change any of this.',
    hushos: 'Checking each other’s twelve words makes sure of the family folders.',
};

export function WhoSeesWhat() {
    const [viewer, setViewer] = useState<Viewer>('member');
    return (
        <section
            aria-labelledby="who-sees-what-title"
            className="mt-6 grid gap-5 rounded-xl bg-muted/70 p-5 sm:p-6"
        >
            <div className="flex flex-wrap items-center justify-between gap-4">
                <p id="who-sees-what-title" className="text-lg font-bold">
                    Who’s looking?
                </p>
                <SiteSwitch
                    label="Who’s looking?"
                    options={[...viewers]}
                    value={viewer}
                    onChange={setViewer}
                    className="w-full sm:w-auto"
                />
            </div>
            <div aria-live="polite">
                {viewers.map(({ value, label }) => (
                    <div key={value} hidden={value !== viewer}>
                        <dl aria-label={label} className="m-0 flex flex-col">
                            {rows.map(({ what, answers }) => (
                                <div
                                    key={what}
                                    className="grid grid-cols-2 items-baseline gap-4 border-b border-rule py-3 text-[15px]"
                                >
                                    <dt className="text-muted-foreground">{what}</dt>
                                    <dd
                                        className={cn(
                                            'm-0 text-right',
                                            !answers[value].startsWith('No') && 'font-bold',
                                        )}
                                    >
                                        {answers[value]}
                                    </dd>
                                </div>
                            ))}
                        </dl>
                        <p className="mt-4 text-[15px] leading-relaxed text-pretty">
                            {notes[value]}
                        </p>
                    </div>
                ))}
            </div>
        </section>
    );
}
