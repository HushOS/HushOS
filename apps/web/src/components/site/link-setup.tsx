import { CheckIcon, XIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { SiteSwitch } from '@/components/site/site';
import { Checkbox } from '@/components/ui/checkbox';

/*
 * The tax papers post's hands-on piece: set a link's password and end date, and see who still gets
 * in on four days of the year that follows. It starts as a new link does in the app (no password,
 * never ends) and has the app's own end dates (EXPIRIES, drive/sharing/link-row.tsx). True to the
 * product: a link with a password asks everyone for it, and one that has ended opens for nobody,
 * the right person included. The people are made up; local state only.
 */

const ends = [
    { value: 'never', label: 'Never', days: Infinity },
    { value: '7', label: '7 days', days: 7 },
    { value: '30', label: '30 days', days: 30 },
    { value: '365', label: 'A year', days: 365 },
] as const;
type Ends = (typeof ends)[number]['value'];

/* `invited`: your accountant, who was told the password on the phone. */
const visits = [
    { day: 2, invited: true, what: 'Your accountant opens the folder.' },
    { day: 5, invited: false, what: 'Someone who was sent the link by mistake tries it.' },
    { day: 24, invited: true, what: 'Your accountant comes back to check one payslip.' },
    { day: 300, invited: false, what: 'Someone reading your accountant’s old email tries it.' },
];

function outcome(days: number, password: boolean, visit: (typeof visits)[number]) {
    if (visit.day > days) return { opens: false, says: 'Has ended' };
    if (password && !visit.invited) return { opens: false, says: 'No password' };
    return { opens: true, says: 'Gets in' };
}

function verdict(value: Ends, password: boolean) {
    if (value === '7')
        return password
            ? 'Nobody got in who shouldn’t have. Your accountant had one more question, though, and found the door shut. Give them longer.'
            : 'The wrong person got in, and later your accountant couldn’t. It needs a password, and longer.';
    if (value === '30')
        return password
            ? 'Your accountant got in both times, and nobody else ever did. This is the one.'
            : 'It ended in good time, but the wrong person had been in by then. It needs a password.';
    return password
        ? 'Only your accountant got in. But the link is still open long after the work is done, for no reason.'
        : 'Everyone who had the link got in. That’s how a new link starts, so it’s worth the two extra presses.';
}

export function LinkSetup() {
    const [value, setValue] = useState<Ends>('never');
    const [password, setPassword] = useState(false);
    const passwordId = useId();
    const { days } = ends.find((end) => end.value === value)!;
    return (
        <section
            aria-labelledby="link-setup-title"
            className="mt-6 grid gap-5 rounded-xl bg-muted/70 p-5 sm:p-6"
        >
            <p id="link-setup-title" className="text-lg font-bold">
                Set up the link
            </p>
            <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
                <SiteSwitch
                    label="The link ends"
                    options={ends.map((end) => ({ value: end.value, label: end.label }))}
                    value={value}
                    onChange={setValue}
                    className="w-full sm:w-auto [&>button]:px-2 sm:[&>button]:px-4"
                />
                <label
                    htmlFor={passwordId}
                    className="flex min-h-11 cursor-pointer items-center gap-2.5 text-[15px]"
                >
                    <Checkbox
                        id={passwordId}
                        checked={password}
                        onCheckedChange={(checked) => setPassword(checked === true)}
                    />
                    Ask for a password
                </label>
            </div>
            <ul className="m-0 grid list-none gap-0 p-0 text-[15px]">
                {visits.map((visit) => {
                    const { opens, says } = outcome(days, password, visit);
                    const Icon = opens ? CheckIcon : XIcon;
                    return (
                        <li
                            key={visit.day}
                            className="m-0 grid grid-cols-[1fr_auto] items-baseline gap-x-4 border-t border-rule p-0 py-3 sm:grid-cols-[4.5rem_1fr_8rem]"
                        >
                            <span className="col-span-2 text-sm text-muted-foreground tabular-nums sm:col-span-1">
                                Day {visit.day}
                            </span>
                            <span className="leading-snug">{visit.what}</span>
                            <span className="flex w-[7.75rem] items-baseline gap-1.5 leading-snug font-bold sm:w-auto">
                                <Icon aria-hidden="true" className="size-4 shrink-0 self-center" />
                                {says}
                            </span>
                        </li>
                    );
                })}
            </ul>
            <p
                aria-live="polite"
                className="m-0 min-h-[8.75rem] text-[17px] leading-relaxed text-pretty sm:min-h-[3.75rem]"
            >
                {verdict(value, password)}
            </p>
        </section>
    );
}
