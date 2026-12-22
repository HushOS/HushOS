import { Radio } from '@base-ui/react/radio';
import { RadioGroup } from '@base-ui/react/radio-group';
import { Link, useRouteContext } from '@tanstack/react-router';
import { cn } from 'cn';
import { type CSSProperties, useId, useState } from 'react';
import { StandingAction } from '@/components/site/family/standing-action';
import { familyCost } from '@/components/site/pricing/fit-answer';
import { SiteSwitch } from '@/components/site/site';
import { buttonVariants } from '@/components/ui/button';
import type { YearlyFamily } from '@/lib/billing/plans';
import { useVisitorStanding } from '@/lib/families/visitor-standing';
import { formatMoney, formatQuota } from '@/lib/platform/format';
import { otherFamilyPlans } from '@/lib/site/family-compare';

/*
 * The family page's opening: a row of seats, and what that many people pay a year. Pressing a
 * seat fills the row up to it, one after another, and the price changes in place. The seats are a
 * radio group, so arrow keys walk them; the table further down reads the same number.
 */

/* Every other family plan the page lists stops here. */
const OTHERS_STOP = 6;
const others = ['Proton Family', 'iCloud+ 2 TB', 'Microsoft 365 Family'].map((name) =>
    otherFamilyPlans.find(({ plan }) => plan === name)!,
);
const dollars = (cents: number) => formatMoney(cents, 'usd');

export const yearFor = ({ plan, price }: YearlyFamily, people: number) =>
    familyCost({ ...price, includedMembers: plan.includedMembers }, people);

export function Seats({
    families,
    people,
    onPeople,
}: {
    families: YearlyFamily[];
    people: number;
    onPeople: (people: number) => void;
}) {
    const { hasSession } = useRouteContext({ from: '__root__' });
    const standing = useVisitorStanding(hasSession);
    const [size, setSize] = useState(families[0]!.plan.id);
    const chosen = families.find(({ plan }) => plan.id === size) ?? families[0]!;
    /* Where the row was filled to before the last press: the wave starts there. */
    const [from, setFrom] = useState(people);
    const titleId = useId();
    const most = Math.max(...families.map(({ plan }) => plan.maxMembers));
    const year = yearFor(chosen, people);
    const each = year / 12 / people;
    const past = people - OTHERS_STOP;
    const step = Math.min(45, 300 / Math.max(1, Math.abs(people - from)));
    const delay = (seat: number) => {
        const [low, high] = [Math.min(from, people), Math.max(from, people)];
        if (seat <= low || seat > high) return 0;
        return (people > from ? seat - low - 1 : high - seat) * step;
    };
    const button = cn(buttonVariants({ size: 'lg' }), 'max-sm:w-full');
    return (
        <div className="mt-7 rounded-2xl bg-[var(--id-raised,var(--card))] p-4 text-foreground shadow-overlay max-sm:-mx-2 sm:mt-10 sm:rounded-[20px] sm:p-6.5">
            <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1">
                <h2
                    id={titleId}
                    className="text-[27px] leading-[1.06] font-extrabold tracking-[-0.03em] sm:text-[34px]"
                >
                    More than six of you?
                </h2>
                <p className="text-muted-foreground">Press the last seat you need.</p>
            </div>
            <RadioGroup
                aria-labelledby={titleId}
                value={people}
                onValueChange={(value) => {
                    setFrom(people);
                    onPeople(value as number);
                }}
                className="mt-4.5 mb-6 grid grid-cols-5 gap-1.5 sm:mt-5.5 sm:grid-cols-10 md:mb-10 md:grid-cols-[repeat(var(--seats),minmax(0,1fr))]"
                style={{ '--seats': most - 1 } as CSSProperties}
            >
                {Array.from({ length: most - 1 }, (_, index) => index + 2).map((seat) => (
                    <span key={seat} className="relative">
                        <Radio.Root
                            value={seat}
                            aria-label={`${seat} people`}
                            data-taken={seat <= people || undefined}
                            style={{ '--wait': `${delay(seat)}ms` } as CSSProperties}
                            className="seat relative isolate grid h-11.5 w-full cursor-pointer place-items-center overflow-hidden rounded-t-[14px] rounded-b-md bg-muted text-base font-bold text-muted-foreground tabular-nums outline-none focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-foreground data-taken:text-primary-foreground md:h-16"
                        >
                            {seat}
                        </Radio.Root>
                        {seat === OTHERS_STOP && (
                            <span
                                aria-hidden="true"
                                className="pointer-events-none absolute -top-1.5 -right-1 -bottom-6.5 hidden items-end border-r-2 border-foreground pr-2 text-sm font-semibold whitespace-nowrap md:flex"
                            >
                                The others stop here
                            </span>
                        )}
                    </span>
                ))}
            </RadioGroup>
            <div className="grid items-start gap-x-14 gap-y-7 lg:grid-cols-[7fr_5fr]">
                <div>
                    <p
                        aria-live="polite"
                        aria-atomic="true"
                        className="text-2xl leading-[1.2] font-bold tracking-[-0.02em] text-pretty tabular-nums sm:min-h-[2.4em] sm:text-[30px]"
                    >
                        {people} people, {formatQuota(chosen.plan.quotaBytes)}: {dollars(year)} a
                        year. That’s {Number.isInteger(each) ? '' : 'about '}
                        {dollars(Math.round(each))} a month each.
                    </p>
                    {families.length > 1 && (
                        <SiteSwitch
                            label="Room for everyone"
                            options={families.map(({ plan }) => ({
                                value: plan.id,
                                label: formatQuota(plan.quotaBytes),
                            }))}
                            value={chosen.plan.id}
                            onChange={setSize}
                            className="mt-5 w-fit"
                        />
                    )}
                    {/* Its place is kept while a signed-in visitor's families are read. */}
                    <div className="mt-5 min-h-11">
                        {standing?.kind === 'none' ? (
                            <Link
                                to="/app/family"
                                search={{ create: chosen.plan.id, currency: 'usd', people }}
                                className={button}
                            >
                                Start your family
                            </Link>
                        ) : standing?.kind === 'signed-out' ? (
                            <Link
                                to="/register"
                                search={{ plan: chosen.plan.id, currency: 'usd', people }}
                                className={button}
                            >
                                Start your family
                            </Link>
                        ) : (
                            <StandingAction standing={standing} className={button} />
                        )}
                    </div>
                </div>
                <div>
                    <p className="mb-1.5 font-semibold">The others, for up to six</p>
                    <ul>
                        {others.map((other) => (
                            <li key={other.plan} className="flex justify-between gap-4 py-[7px]">
                                <span>{other.plan}</span>
                                <b
                                    className={cn(
                                        'text-right font-bold tabular-nums',
                                        past > 0 && 'text-muted-foreground',
                                    )}
                                >
                                    {past > 0
                                        ? `No room for ${past === 1 ? 'one' : past} of you`
                                        : `${dollars(other.perYear)}, ${other.storage}`}
                                </b>
                            </li>
                        ))}
                    </ul>
                </div>
            </div>
        </div>
    );
}
