import { cn } from 'cn';
import { ArrowRightIcon } from 'lucide-react';
import { Spinner } from '@/components/shared/motion';
import { OperatorPage, OperatorTable, td, th } from '@/components/app/operator';
import { buttonVariants } from '@/components/ui/button';
import { adminOverviewQueryOptions } from '@/lib/admin/admin';
import { formatBytes, formatWhen } from '@/lib/drive/drive';
import { formatMoney } from '@/lib/platform/format';
import { useBillingEnabled } from '@/lib/billing/queries';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute, Link, redirect } from '@tanstack/react-router';

/*
 * The management area's first page: what the instance holds and what the
 * store audit found. Each count with a list behind it opens that list; no
 * page here shows a file's name or content. A member who types the address
 * is sent to Drive; the API answers a member with 404 regardless.
 */
export const Route = createFileRoute('/_authenticated/app/admin/')({
    beforeLoad: ({ context }) => {
        if (context.user.role !== 'admin') throw redirect({ to: '/app/drive' });
    },
    head: () => ({ meta: [{ title: 'Management · HushOS' }] }),
    component: AdminPage,
});

type Stat = {
    label: string;
    value: string;
    tone?: 'danger';
    /* Where the count opens: the list behind it, or the table below. */
    to?: {
        to: '/app/admin/accounts' | '/app/admin/workspaces' | '/app/admin/reports';
        search?: Record<string, string>;
    };
    anchor?: string;
};

/*
 * The counts, as tiles. The grid draws every line: the tiles sit a pixel apart on a ground of
 * the rule's colour inside one bordered, clipped box, so no tile has a border of its own to
 * miss or double. One column on a phone, two on a tablet, four on a desk; the last tile
 * stretches over whatever its row has left, so the box is always whole, whatever the count.
 */
const lastSpan: Record<number, string> = {
    2: 'lg:col-span-2',
    3: 'lg:col-span-3',
    4: 'lg:col-span-4',
};
function lastTileSpan(count: number) {
    const wide = count % 4 === 0 ? '' : lastSpan[4 - (count % 4) + 1];
    return cn(count % 2 === 1 && 'sm:max-lg:col-span-2', wide);
}

function StatGrid({ stats }: { stats: Stat[] }) {
    return (
        <dl className="grid shrink-0 grid-cols-1 gap-px overflow-hidden rounded-xl border border-rule bg-rule sm:grid-cols-2 lg:grid-cols-4">
            {stats.map((stat, index) => {
                const body = (
                    <>
                        <dt className="text-xs text-muted-foreground">{stat.label}</dt>
                        <dd
                            className={cn(
                                'font-mono text-xl font-semibold tabular-nums',
                                stat.tone === 'danger' && 'text-destructive',
                            )}
                        >
                            {stat.value}
                        </dd>
                    </>
                );
                const box = cn(
                    'flex min-w-0 flex-col gap-1 bg-panel px-3 py-2.5',
                    index === stats.length - 1 && lastTileSpan(stats.length),
                );
                if (stat.to)
                    return (
                        <Link
                            key={stat.label}
                            to={stat.to.to}
                            search={stat.to.search}
                            className={cn(box, 'group hover:bg-hover-solid')}
                        >
                            {body}
                            <span className="sr-only">, open the list</span>
                        </Link>
                    );
                if (stat.anchor)
                    return (
                        <a
                            key={stat.label}
                            href={stat.anchor}
                            className={cn(box, 'hover:bg-hover-solid')}
                        >
                            {body}
                        </a>
                    );
                return (
                    <div key={stat.label} className={box}>
                        {body}
                    </div>
                );
            })}
        </dl>
    );
}

const count = (value: number) => value.toLocaleString();

/* Why a family's plan change is stuck, by the reason billing records. */
const stuckReasons: Record<string, string> = {
    'not-kept': 'Polar accepted the change five times and kept none of it.',
    'dissolved-refused':
        'Its family was dissolved, and Polar refused to cancel the plan at the end of its period. Cancel it in Polar.',
    'dissolved-inactive':
        'Its family was dissolved, and the plan isn’t active (unpaid, incomplete or paused), so it can’t be set to end, and Polar refused HushOS’s revoke. It may still be paid or resume. Revoke it in Polar.',
    'dissolved-paid-period':
        'Its family was dissolved, and the plan is marked unpaid, but Polar shows a payment for its current period, so HushOS didn’t revoke it. Don’t revoke it now: that throws away a paid period. Check it in Polar; once Polar shows it active, HushOS sets it to end at its period’s end.',
    'dissolved-unknown-status':
        'Its family was dissolved, and Polar gives the plan a status HushOS doesn’t know, so nothing was asked. Look at it in Polar and decide.',
    'dissolved-failing':
        'Its family was dissolved, and HushOS has failed for over a day, or close to its renewal, to cancel the plan at the end of its period. The worker’s log has Polar’s answer; check the access token. Cancel it in Polar.',
    'revert-unavailable':
        'An upgrade unpaid for over a week, and the plan it was paid for is no longer offered, so it can’t be moved back. The family keeps the smaller storage meanwhile.',
};

/* Why a lapsed family plan wasn't revoked, by the refusal billing records. */
const lapsedRefusals: Record<string, string> = {
    'paid-period':
        'Marked unpaid, but Polar shows a payment for its current period. Don’t revoke it: that throws away a paid period. Check it in Polar; it should turn active.',
    locked: 'Polar is working on a change to it (a renewal under way). HushOS asks again when next asked; if it stays, look at it in Polar.',
    refused:
        'Polar refused the revoke. Check the subscription in Polar and revoke it there if it should end.',
    unavailable:
        'Polar couldn’t be reached, or didn’t answer. The revoke may have landed: check it in Polar before doing anything.',
};

type StoredObject = {
    objectId: string;
    workspaceId: string;
    ciphertextSize: string;
    replicatedAt: string | null;
    copyFits: boolean | null;
    at: string | null;
};
/* Only a copy that was compared with what the writer signed is known to be good, or not to be. */
function replicaOf({ replicatedAt, copyFits }: StoredObject) {
    if (copyFits === false) return 'damaged';
    if (!replicatedAt) return 'absent';
    return copyFits ? 'good' : 'present';
}
function ObjectTable({ when, rows }: { when: string; rows: StoredObject[] }) {
    return (
        <OperatorTable>
            <thead>
                <tr>
                    <th className={th}>Object</th>
                    <th className={th}>Workspace</th>
                    <th className={cn(th, 'text-right')}>Size</th>
                    <th className={th}>Replica</th>
                    <th className={th}>{when}</th>
                </tr>
            </thead>
            <tbody className="font-mono">
                {rows.map((row) => (
                    <tr key={row.objectId} className="hover:bg-hover">
                        <td className={td}>{row.objectId}</td>
                        <td className={td}>{row.workspaceId}</td>
                        <td className={cn(td, 'text-right tabular-nums')}>
                            {formatBytes(row.ciphertextSize)}
                        </td>
                        <td
                            className={cn(
                                td,
                                !row.replicatedAt && 'font-semibold text-destructive',
                                'whitespace-nowrap',
                            )}
                        >
                            {replicaOf(row)}
                        </td>
                        <td className={cn(td, 'tabular-nums')}>
                            {row.at ? formatWhen(row.at) : '–'}
                        </td>
                    </tr>
                ))}
            </tbody>
        </OperatorTable>
    );
}

function AdminPage() {
    const overview = useQuery(adminOverviewQueryOptions);
    const billing = useBillingEnabled();
    const data = overview.data;
    return (
        <OperatorPage
            title="Management"
            actions={
                <>
                    <Link
                        to="/app/admin/reports"
                        className={buttonVariants({ variant: 'outline', size: 'sm' })}
                    >
                        Reports
                        <ArrowRightIcon />
                    </Link>
                    {billing && (
                        <Link
                            to="/app/admin/affiliates"
                            className={buttonVariants({ variant: 'outline', size: 'sm' })}
                        >
                            Affiliates
                            <ArrowRightIcon />
                        </Link>
                    )}
                </>
            }
        >
            {overview.isPending && (
                <div className="flex flex-1 items-center justify-center py-24 text-muted-foreground">
                    <Spinner />
                </div>
            )}
            {overview.isError && (
                <p
                    role="alert"
                    className="rounded-md bg-destructive-soft px-4 py-3 text-sm text-destructive"
                >
                    The counts didn’t load.{' '}
                    {overview.error instanceof Error ? overview.error.message : 'Try again.'}
                </p>
            )}
            {data && (
                <>
                    <StatGrid
                        stats={[
                            {
                                label: 'Accounts',
                                value: count(data.people.total),
                                to: { to: '/app/admin/accounts' },
                            },
                            {
                                label: 'Admins',
                                value: count(data.people.admins),
                                to: { to: '/app/admin/accounts', search: { role: 'admin' } },
                            },
                            {
                                label: 'Workspaces',
                                value: count(data.workspaces.total),
                                to: { to: '/app/admin/workspaces', search: { sort: 'created' } },
                            },
                            {
                                label: 'Stored',
                                value: formatBytes(data.workspaces.usedBytes),
                                to: { to: '/app/admin/workspaces' },
                            },
                            { label: 'Objects ready', value: count(data.objects.ready) },
                            {
                                label: 'Objects missing',
                                value: count(data.objects.missing),
                                tone: data.objects.missing > 0 ? 'danger' : undefined,
                                anchor: '#missing-objects',
                            },
                            {
                                label: 'Objects damaged',
                                value: count(data.objects.damaged),
                                tone: data.objects.damaged > 0 ? 'danger' : undefined,
                                anchor: data.objects.damaged > 0 ? '#damaged-objects' : undefined,
                            },
                            { label: 'Awaiting replica', value: count(data.objects.unreplicated) },
                            { label: 'Deletions queued', value: count(data.outbox.pending) },
                            ...(data.outbox.failed > 0
                                ? [
                                      {
                                          label: 'Deletions failing',
                                          value: count(data.outbox.failed),
                                          tone: 'danger' as const,
                                      },
                                  ]
                                : []),
                            {
                                label: 'Open reports',
                                value: count(data.reports.open),
                                tone: data.reports.open > 0 ? 'danger' : undefined,
                                to: { to: '/app/admin/reports' },
                            },
                            {
                                label: 'Plan changes stuck',
                                value: count(data.stuckPlanChanges.length),
                                tone: data.stuckPlanChanges.length > 0 ? 'danger' : undefined,
                                anchor: '#stuck-plan-changes',
                            },
                            {
                                label: 'Refunds owed',
                                value: count(data.refundsOwed.length),
                                tone: data.refundsOwed.length > 0 ? 'danger' : undefined,
                                anchor: '#refunds-owed',
                            },
                            {
                                label: 'Lapsed plans not ended',
                                value: count(data.lapsedRevokeRefusals.length),
                                tone: data.lapsedRevokeRefusals.length > 0 ? 'danger' : undefined,
                                anchor: '#lapsed-not-ended',
                            },
                            {
                                label: 'Family plans not listed',
                                value: count(data.unlistedFamilies.length),
                                tone: data.unlistedFamilies.length > 0 ? 'danger' : undefined,
                                anchor: '#plans-not-listed',
                            },
                            {
                                label: 'Plans revoked to refund',
                                value: count(data.orphanedPlans.length),
                                tone: data.orphanedPlans.length > 0 ? 'danger' : undefined,
                                anchor: '#orphaned-plans',
                            },
                            {
                                label: 'More than one plan',
                                value: count(data.doubleCharges.length),
                                tone: data.doubleCharges.length > 0 ? 'danger' : undefined,
                                anchor: '#double-charges',
                            },
                            {
                                label: 'On hold',
                                value: count(data.reports.held),
                                to: { to: '/app/admin/reports', search: { status: 'held' } },
                            },
                        ]}
                    />
                    <p className="pt-3 font-mono text-xs text-muted-foreground tabular-nums">
                        Last store audit{' '}
                        {data.objects.lastAuditedAt
                            ? formatWhen(data.objects.lastAuditedAt)
                            : 'has not run yet'}
                        . {count(data.objects.cold)} objects in the cold class,{' '}
                        {count(data.objects.pending)} still uploading.
                        {data.objects.listsLost > 0 &&
                            ` ${count(data.objects.listsLost)} without their list of hashes.`}
                    </p>
                    <h2
                        id="missing-objects"
                        className="scroll-mt-20 pt-6 pb-2 text-[15px] font-bold"
                    >
                        Missing objects
                    </h2>
                    {data.missing.length === 0 ? (
                        <p className="rounded-md bg-success-soft px-4 py-3 text-sm text-success">
                            None. Every audited object was found at the store with its recorded
                            size.
                        </p>
                    ) : (
                        <ObjectTable
                            when="Audited"
                            rows={data.missing.map(({ auditedAt, ...row }) => ({
                                ...row,
                                at: auditedAt,
                            }))}
                        />
                    )}
                    <p className="max-w-2xl pt-3 text-[13px] text-muted-foreground">
                        A missing object is one the audit couldn’t find at the primary store with
                        its recorded size. When a replica holds a copy, the next audit copies it
                        back. Otherwise the file shows as unavailable to its owner until it is
                        recovered by hand.
                    </p>
                    {data.damaged.length > 0 && (
                        <>
                            <h2
                                id="damaged-objects"
                                className="scroll-mt-20 pt-6 pb-2 text-[15px] font-bold"
                            >
                                Damaged objects
                            </h2>
                            <ObjectTable
                                when="Found"
                                rows={data.damaged.map(({ damagedAt, ...row }) => ({
                                    ...row,
                                    at: damagedAt,
                                }))}
                            />
                            <p className="max-w-2xl pt-3 text-[13px] text-muted-foreground">
                                The primary copy isn’t what its writer signed, so the file doesn’t
                                open. If the replica has a good one, the next nightly repair copies
                                it back. Otherwise restore it by hand: see the self-hosting guide.
                            </p>
                        </>
                    )}
                    {data.stuckPlanChanges.length > 0 && (
                        <>
                            <h2
                                id="stuck-plan-changes"
                                className="scroll-mt-20 pt-6 pb-2 text-[15px] font-bold"
                            >
                                Plan changes stuck
                            </h2>
                            <OperatorTable>
                                <thead>
                                    <tr>
                                        <th className={th}>Family</th>
                                        <th className={th}>Polar subscription</th>
                                        <th className={th}>Wanted at renewal</th>
                                        <th className={th}>Why</th>
                                        <th className={th}>Since</th>
                                    </tr>
                                </thead>
                                <tbody className="font-mono">
                                    {data.stuckPlanChanges.map((row) => (
                                        <tr key={row.subscriptionId} className="hover:bg-hover">
                                            <td className={td}>{row.groupId}</td>
                                            <td className={td}>{row.subscriptionId}</td>
                                            <td className={td}>{row.wanted ?? '–'}</td>
                                            <td className={cn(td, 'font-sans')}>
                                                {stuckReasons[row.reason ?? ''] ??
                                                    row.reason ??
                                                    '–'}
                                            </td>
                                            <td className={cn(td, 'tabular-nums')}>
                                                {row.since ? formatWhen(row.since) : '–'}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </OperatorTable>
                            <p className="max-w-2xl pt-3 text-[13px] text-muted-foreground">
                                HushOS can’t make these plan changes itself. Set the change on the
                                subscription in Polar’s dashboard; the row goes once the plan is as
                                it should be.
                            </p>
                        </>
                    )}
                    {data.refundsOwed.length > 0 && (
                        <>
                            <h2
                                id="refunds-owed"
                                className="scroll-mt-20 pt-6 pb-2 text-[15px] font-bold"
                            >
                                Refunds owed
                            </h2>
                            <OperatorTable>
                                <thead>
                                    <tr>
                                        <th className={th}>Polar order</th>
                                        <th className={th}>Account or family</th>
                                        <th className={cn(th, 'text-right')}>Before tax</th>
                                        <th className={cn(th, 'text-right')}>Failed tries</th>
                                        <th className={th}>Since</th>
                                    </tr>
                                </thead>
                                <tbody className="font-mono">
                                    {data.refundsOwed.map((row) => (
                                        <tr key={row.orderId} className="hover:bg-hover">
                                            <td className={td}>{row.orderId}</td>
                                            <td className={td}>
                                                {row.groupId ? `family ${row.groupId}` : row.userId}
                                            </td>
                                            <td className={cn(td, 'text-right tabular-nums')}>
                                                {formatMoney(row.amount, row.currency)}
                                            </td>
                                            <td className={cn(td, 'text-right tabular-nums')}>
                                                {count(row.failures)}
                                            </td>
                                            <td className={cn(td, 'tabular-nums')}>
                                                {row.since ? formatWhen(row.since) : '–'}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </OperatorTable>
                            <p className="max-w-2xl pt-3 text-[13px] text-muted-foreground">
                                The unused part of a personal plan that ended when its owner’s files
                                joined a family, or a payment Polar took for a lapsed plan (a
                                person’s or a family’s) HushOS had already revoked (refunded whole).
                                HushOS keeps trying; to settle one now, refund the order in Polar’s
                                dashboard for the amount shown (Polar adds the tax), and the row
                                goes at the next try.
                            </p>
                        </>
                    )}
                    {data.lapsedRevokeRefusals.length > 0 && (
                        <>
                            <h2
                                id="lapsed-not-ended"
                                className="scroll-mt-20 pt-6 pb-2 text-[15px] font-bold"
                            >
                                Lapsed plans not ended
                            </h2>
                            <OperatorTable>
                                <thead>
                                    <tr>
                                        <th className={th}>Family</th>
                                        <th className={th}>Polar subscription</th>
                                        <th className={th}>Why</th>
                                        <th className={th}>Since</th>
                                    </tr>
                                </thead>
                                <tbody className="font-mono">
                                    {data.lapsedRevokeRefusals.map((row) => (
                                        <tr key={row.subscriptionId} className="hover:bg-hover">
                                            <td className={td}>{row.groupId}</td>
                                            <td className={td}>
                                                {row.subscriptionId} ({row.status})
                                            </td>
                                            <td className={cn(td, 'font-sans')}>
                                                {lapsedRefusals[row.refusal ?? ''] ??
                                                    row.refusal ??
                                                    '–'}
                                            </td>
                                            <td className={cn(td, 'tabular-nums')}>
                                                {row.since ? formatWhen(row.since) : '–'}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </OperatorTable>
                            <p className="max-w-2xl pt-3 text-[13px] text-muted-foreground">
                                A family plan whose payment failed, or that is paused, which HushOS
                                set out to revoke (before a new plan, or before its payer left, was
                                removed or deleted their account) and couldn’t. What asked for it is
                                refused until the plan ends. The row goes once a revoke lands.
                            </p>
                        </>
                    )}
                    {data.unlistedFamilies.length > 0 && (
                        <>
                            <h2
                                id="plans-not-listed"
                                className="scroll-mt-20 pt-6 pb-2 text-[15px] font-bold"
                            >
                                Family plans not listed
                            </h2>
                            <OperatorTable>
                                <thead>
                                    <tr>
                                        <th className={th}>Family</th>
                                        <th className={th}>Since</th>
                                    </tr>
                                </thead>
                                <tbody className="font-mono">
                                    {data.unlistedFamilies.map((row) => (
                                        <tr key={row.groupId} className="hover:bg-hover">
                                            <td className={td}>{row.groupId}</td>
                                            <td className={cn(td, 'tabular-nums')}>
                                                {row.since ? formatWhen(row.since) : '–'}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </OperatorTable>
                            <p className="max-w-2xl pt-3 text-[13px] text-muted-foreground">
                                Polar’s list of these families’ plans couldn’t be read, so a plan
                                HushOS has no record of may be charging. The daily reconcile asks
                                again; a dissolved family is kept until it can. Check the family’s
                                customer in Polar’s dashboard if the row stays.
                            </p>
                        </>
                    )}
                    {data.doubleCharges.length > 0 && (
                        <>
                            <h2
                                id="double-charges"
                                className="scroll-mt-20 pt-6 pb-2 text-[15px] font-bold"
                            >
                                More than one plan
                            </h2>
                            <OperatorTable>
                                <thead>
                                    <tr>
                                        <th className={th}>Family or account</th>
                                        <th className={th}>Polar subscriptions</th>
                                    </tr>
                                </thead>
                                <tbody className="font-mono">
                                    {data.doubleCharges.map((row) => (
                                        <tr
                                            key={`${row.kind}:${row.id}`}
                                            className="hover:bg-hover"
                                        >
                                            <td className={td}>
                                                {row.kind === 'family'
                                                    ? `family ${row.id}`
                                                    : row.id}
                                            </td>
                                            <td className={td}>
                                                {row.subscriptions
                                                    .map((sub) => `${sub.id} (${sub.status})`)
                                                    .join(', ')}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </OperatorTable>
                            <p className="max-w-2xl pt-3 text-[13px] text-muted-foreground">
                                Each of these has more than one plan that can still charge: live, or
                                unpaid, incomplete or paused and able to come back. A new plan
                                revokes a lapsed one first, so a row here is a double charge or one
                                waiting to happen. Check the subscriptions in Polar’s dashboard,
                                revoke the one that shouldn’t run, and refund what it took.
                            </p>
                        </>
                    )}
                    {data.orphanedPlans.length > 0 && (
                        <>
                            <h2
                                id="orphaned-plans"
                                className="scroll-mt-20 pt-6 pb-2 text-[15px] font-bold"
                            >
                                Plans revoked to refund
                            </h2>
                            <OperatorTable>
                                <thead>
                                    <tr>
                                        <th className={th}>Family</th>
                                        <th className={th}>Polar subscription</th>
                                        <th className={th}>Why</th>
                                        <th className={th}>Plan</th>
                                        <th className={cn(th, 'text-right')}>Refunded</th>
                                        <th className={cn(th, 'text-right')}>Payments to refund</th>
                                        <th className={th}>Since</th>
                                    </tr>
                                </thead>
                                <tbody className="font-mono">
                                    {data.orphanedPlans.map((row) => (
                                        <tr key={row.subscriptionId} className="hover:bg-hover">
                                            <td className={td}>{row.groupId}</td>
                                            <td className={td}>{row.subscriptionId}</td>
                                            <td className={cn(td, 'font-sans')}>
                                                {row.why === 'second-plan'
                                                    ? 'Second plan'
                                                    : 'Family deleted'}
                                            </td>
                                            <td
                                                className={cn(
                                                    td,
                                                    !row.revoked &&
                                                        'font-semibold text-destructive',
                                                )}
                                            >
                                                {row.revoked
                                                    ? 'revoked'
                                                    : `${row.status}, not revoked`}
                                            </td>
                                            <td className={cn(td, 'text-right tabular-nums')}>
                                                {formatMoney(row.refunded, row.currency)}
                                            </td>
                                            <td className={cn(td, 'text-right tabular-nums')}>
                                                {count(row.toRefund)}
                                            </td>
                                            <td className={cn(td, 'tabular-nums')}>
                                                {formatWhen(row.since)}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </OperatorTable>
                            <p className="max-w-2xl pt-3 text-[13px] text-muted-foreground">
                                Family plans nothing can be given for: one Polar billed after its
                                family was deleted (reinstated or resumed after it ended), or a
                                family’s second plan (two checkouts both paid). HushOS revokes it
                                and refunds whole every charge made after that plan’s own end, or
                                what a second plan took while the family had its plan; a refund that
                                keeps failing is also under Refunds owed. A plan still marked not
                                revoked is tried again at every delivery and the daily reconcile:
                                revoke it in Polar’s dashboard if it stays.
                            </p>
                        </>
                    )}
                    {data.unrefundable.length > 0 && (
                        <>
                            <h2
                                id="unrefundable"
                                className="scroll-mt-20 pt-6 pb-2 text-[15px] font-bold"
                            >
                                Not refundable through Polar
                            </h2>
                            <OperatorTable>
                                <thead>
                                    <tr>
                                        <th className={th}>Polar subscription</th>
                                        <th className={th}>Account or family</th>
                                        <th className={cn(th, 'text-right')}>Before tax</th>
                                        <th className={th}>Seen</th>
                                    </tr>
                                </thead>
                                <tbody className="font-mono">
                                    {data.unrefundable.map((row) => (
                                        <tr key={row.subscriptionId} className="hover:bg-hover">
                                            <td className={td}>{row.subscriptionId}</td>
                                            <td className={td}>
                                                {row.groupId ? `family ${row.groupId}` : row.userId}
                                            </td>
                                            <td className={cn(td, 'text-right tabular-nums')}>
                                                {formatMoney(row.amount, row.currency)}
                                            </td>
                                            <td className={cn(td, 'tabular-nums')}>
                                                {formatWhen(row.since)}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </OperatorTable>
                            <p className="max-w-2xl pt-3 text-[13px] text-muted-foreground">
                                The part of an ended personal plan’s unused days that neither its
                                orders nor the customer’s earlier card payments can take back, and
                                the share of any disputed charge, which a lost dispute returns in
                                full. HushOS refunded the rest; refund this by hand if you decide
                                to, after any dispute is settled.
                            </p>
                        </>
                    )}
                </>
            )}
        </OperatorPage>
    );
}
