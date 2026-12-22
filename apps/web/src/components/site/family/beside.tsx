import { Link } from '@tanstack/react-router';
import { cn } from 'cn';
import { yearFor } from '@/components/site/family/seats';
import { container, H2, section, sectionHeading } from '@/components/site/site';
import { familyTierName, type YearlyFamily } from '@/lib/billing/plans';
import { formatMoney, formatQuota } from '@/lib/platform/format';
import { formatDate } from '@/lib/site/dates';
import {
    familyChecked,
    familyPlanPrice,
    otherFamilyPlans,
    privacyAnswer,
} from '@/lib/site/family-compare';

/*
 * The seats chosen above, on every family plan the page knows: ours from the catalogue, the
 * others' as read on their own pages. A plan that can't take that many people says how many it
 * does. One table on a wide screen; on a phone each plan is a block of the same cells.
 */

const dollars = (cents: number) => formatMoney(cents, 'usd');

type Row = { plan: string; storage: string; year: string | null; people: number; reads: string };

const cell = 'max-md:p-0 md:py-3 md:pr-6 md:align-top';

function Rows({ rows, ours }: { rows: (Row & { vs?: string })[]; ours?: boolean }) {
    return (
        <tbody
            className={cn(
                'max-md:block max-md:px-4 max-md:py-1.5',
                ours
                    ? 'max-md:rounded-2xl max-md:bg-[var(--id-raised,var(--card))] md:[&_:is(td,th)]:bg-[var(--id-raised,var(--card))] md:[&_tr:first-child>:first-child]:rounded-tl-2xl md:[&_tr:first-child>:last-child]:rounded-tr-2xl md:[&_tr:last-child>:first-child]:rounded-bl-2xl md:[&_tr:last-child>:last-child]:rounded-br-2xl'
                    : 'md:[&_tr:first-child>*]:pt-6',
            )}
        >
            {rows.map((row) => (
                <tr
                    key={row.plan}
                    className="max-md:grid max-md:grid-cols-[1fr_auto] max-md:gap-x-3 max-md:gap-y-0.5 max-md:py-3"
                >
                    <th scope="row" className={cn(cell, 'text-left font-bold md:pl-6')}>
                        {row.vs ? (
                            <Link
                                to="/vs/$slug"
                                params={{ slug: row.vs }}
                                className="underline-offset-4 hover:underline"
                            >
                                {row.plan}
                            </Link>
                        ) : (
                            row.plan
                        )}
                    </th>
                    <td className={cn(cell, 'text-muted-foreground max-md:order-3')}>
                        {row.storage}
                    </td>
                    <td
                        className={cn(
                            cell,
                            'text-muted-foreground tabular-nums max-md:order-2 max-md:text-right',
                        )}
                    >
                        {row.year ? (
                            <>
                                <b className="font-bold text-foreground">{row.year}</b>
                                {/* The column’s heading isn’t on a phone. */}
                                <span className="md:hidden"> a year</span>
                            </>
                        ) : (
                            `Up to ${row.people} people`
                        )}
                    </td>
                    <td
                        className={cn(
                            cell,
                            'text-muted-foreground max-md:order-4 max-md:col-span-2',
                        )}
                    >
                        <span className="md:hidden">Can they read the files? </span>
                        {row.reads}
                    </td>
                </tr>
            ))}
        </tbody>
    );
}

export function Beside({ families, people }: { families: YearlyFamily[]; people: number }) {
    const ours = families.map((family) => ({
        plan: `HushOS ${familyTierName(family.plan)}`,
        storage: formatQuota(family.plan.quotaBytes),
        people: family.plan.maxMembers,
        year: people <= family.plan.maxMembers ? dollars(yearFor(family, people)) : null,
        reads: 'No. Family folders too, once members have checked each other.',
    }));
    const others = otherFamilyPlans
        // For two: named under the table, since every row here is for a family.
        .filter((plan) => plan.people > 2)
        .map((plan) => ({
            plan: plan.plan,
            storage: plan.storage,
            people: plan.people,
            year: people <= plan.people ? dollars(plan.perYear) : null,
            reads: privacyAnswer[plan.privacy],
            vs: plan.vs,
        }));
    const heads = [
        ['Plan', 'md:w-[22%] md:pl-6'],
        ['Storage for everyone', 'md:w-[16%]'],
        ['A year', 'md:w-[14%]'],
        ['Can the company read the files?', ''],
    ];
    return (
        <section className={cn(section, 'bg-muted')}>
            <div className={container}>
                <H2 className={cn(sectionHeading, 'mb-5')}>
                    What {people} people pay, beside the others
                </H2>
                <table className="w-full border-collapse text-base max-md:block md:table-fixed">
                    <thead className="max-md:sr-only">
                        <tr>
                            {heads.map(([label, width]) => (
                                <th
                                    key={label}
                                    scope="col"
                                    className={cn(
                                        'py-3 pr-6 text-left align-top text-[15px] font-bold text-muted-foreground',
                                        width,
                                    )}
                                >
                                    {label}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <Rows rows={ours} ours />
                    <Rows rows={others} />
                </table>
                <p className="mt-4.5 max-w-[53em] text-[15px] text-pretty text-muted-foreground">
                    US dollars, before tax. Read on each company’s own pages on{' '}
                    <time dateTime={familyChecked}>{formatDate(familyChecked)}</time>. iCloud+ is
                    paid monthly. Proton Duo (2 TB, {familyPlanPrice('Proton Duo')}) is for two.
                    Google One and Dropbox Family are for up to six and can read the files; their
                    prices aren’t here because we couldn’t confirm them.{' '}
                    <a
                        href="https://github.com/HushOS/HushOS/issues"
                        target="_blank"
                        rel="noreferrer"
                        className="text-link"
                    >
                        Tell us
                    </a>{' '}
                    if something is out of date.
                </p>
                <p className="mt-5 max-w-[44em] text-pretty">
                    Proton Family gives each person a separate account, and people share from one to
                    another. Sync.com, Tresorit, Filen, Internxt and MEGA keep files private too,
                    but have no family plan: each person pays for their own account.
                </p>
            </div>
        </section>
    );
}
