import type { AffiliatePeriods } from '@hushos/billing/api';
import { Link, useNavigate } from '@tanstack/react-router';
import { cn } from 'cn';
import { useState } from 'react';
import { Segmented, SettingsGroup } from '@/components/account/settings';
import { InvitationMenu } from '@/components/affiliates/invitation-menu';
import { type PersonActions, PersonMenu } from '@/components/affiliates/person-actions';
import { AffiliateCode } from '@/components/affiliates/affiliate-code';
import {
    besideMarks,
    cell,
    depthOf,
    lines,
    menuBeside,
    NameCell,
    NoFigures,
    number,
    placesIn,
    treeRow,
    wide,
} from '@/components/affiliates/affiliate-rows';
import { OperatorTable, th } from '@/components/app/operator';
import { useOpenBranches } from '@/lib/billing/affiliate-open';
import { type TreeRow, treeRows } from '@/lib/billing/affiliate-tree';
import { NOTHING } from '@/lib/billing/earnings';
import { describeCommission } from '@/lib/billing/percent';
import { earnedLines, type Line, type Period, PERIODS } from '@/lib/billing/affiliate-people';

/*
 * People as the tree they are, with what each brought the reader in one period: a table on a wide
 * screen, and lines under each name on a narrower one. `total`: all of it together.
 */
export function AffiliatePeople({
    title,
    people,
    root,
    total,
    actions,
}: {
    title: string;
    people: Line[];
    /* Whoever is on top: their branch starts open however many there are. */
    root: string;
    total?: AffiliatePeriods;
    /* For whoever may be changed from their row, where the screen is wide enough for a menu in it. */
    actions?: PersonActions;
}) {
    const [period, setPeriod] = useState<Period>('all');
    const isOpen = useOpenBranches(people.length, root);
    const rows = treeRows(people, undefined, isOpen);
    const places = placesIn(rows);
    const sum = total?.[period];
    const menu =
        people.some(({ person, invitation }) => person?.canChange || invitation) && actions;
    return (
        <SettingsGroup
            title={title}
            action={
                // A long name beside it wraps, not the choice.
                <div className="shrink-0">
                    <Segmented
                        label="Period"
                        options={PERIODS}
                        value={period}
                        onChange={setPeriod}
                    />
                </div>
            }
        >
            <OperatorTable>
                <thead className={wide}>
                    <tr className={places}>
                        <th scope="col" className={cn(th, besideMarks)}>
                            Person
                        </th>
                        <th scope="col" className={th}>
                            Code
                        </th>
                        <th scope="col" className={th}>
                            Commission
                        </th>
                        <th scope="col" className={cn(th, 'text-right')}>
                            Brought in
                        </th>
                        <th scope="col" className={cn(th, 'text-right')}>
                            Paid orders
                        </th>
                        <th scope="col" className={cn(th, 'text-right')}>
                            You earned
                        </th>
                        {menu && (
                            <th scope="col" className={cn(th, 'w-14')}>
                                <span className="sr-only">More</span>
                            </th>
                        )}
                    </tr>
                </thead>
                <tbody className="max-xl:block">
                    {rows.map((row, index) => (
                        <Row
                            key={row.affiliate.id}
                            row={row}
                            ends={!rows[index + 1]?.depth}
                            above={people.find(({ id }) => id === row.affiliate.parentId)}
                            period={period}
                            menu={menu}
                            className={places}
                        />
                    ))}
                </tbody>
                {sum && (
                    <tfoot className="max-xl:block">
                        <tr
                            className={cn(
                                lines,
                                'font-semibold max-xl:border-b-0',
                                places,
                                'max-xl:ps-[calc(var(--base)+var(--slot))]',
                            )}
                        >
                            <th
                                scope="row"
                                colSpan={3}
                                className={cn(
                                    cell,
                                    'border-0 text-left text-sm max-xl:col-span-2',
                                    besideMarks,
                                )}
                            >
                                Total
                            </th>
                            <Figures figures={sum} className="border-0 xl:font-semibold" />
                        </tr>
                    </tfoot>
                )}
            </OperatorTable>
        </SettingsGroup>
    );
}

/* One person. A click anywhere in the row that isn't on a control of its own goes to their page. */
function Row({
    row,
    ends,
    above,
    period,
    menu,
    className,
}: {
    row: TreeRow<Line>;
    ends: boolean;
    above: Line | undefined;
    period: Period;
    menu: PersonActions | false | undefined;
    className: string;
}) {
    const navigate = useNavigate();
    const { affiliate: line, depth } = row;
    const you = line.name === 'You' && !line.person;
    // Whoever is on top of their own page is there already.
    const to = line.person && depth > 0 ? line.person.id : null;
    const go = to && ({ to: '/app/affiliate/$personId', params: { personId: to } } as const);
    return (
        <tr
            data-person={line.code ?? line.id}
            style={depthOf(row)}
            className={cn(go && 'cursor-pointer hover:bg-hover', treeRow(ends), className)}
            onClick={(event) => {
                const { target, currentTarget } = event;
                // Also not from a menu or a question, which are the row's in React alone.
                if (!go || !(target instanceof Element) || !currentTarget.contains(target)) return;
                if (target.closest('a, button') || getSelection()?.toString()) return;
                void navigate(go);
            }}
        >
            <NameCell
                row={row}
                name={you ? 'you' : line.name}
                above={above && (above.person ? above.name : 'you')}
                state={line.state}
            >
                {go ? (
                    <Link
                        {...go}
                        className="shrink truncate text-sm font-semibold hover:underline max-xl:text-[15px]"
                    >
                        {line.name}
                    </Link>
                ) : (
                    <span className="shrink truncate text-sm font-semibold max-xl:text-[15px]">
                        {line.name}
                    </span>
                )}
            </NameCell>
            <td className={cn(cell, 'text-sm max-xl:row-start-2', !line.code && wide)}>
                {line.code && (
                    <AffiliateCode
                        affiliate={{
                            code: line.code,
                            live: line.works,
                            url: line.url ?? '',
                            whose: you ? 'your' : `${line.name}’s`,
                        }}
                    />
                )}
            </td>
            <td
                className={cn(
                    cell,
                    'text-sm max-xl:col-span-2 max-xl:row-start-2',
                    line.commissionBps === null && !line.person && wide,
                )}
            >
                {line.commissionBps !== null
                    ? describeCommission(line.commissionBps)
                    : line.person && 'No commission'}
                {line.keepBps !== null && (
                    <span className="text-muted-foreground max-xl:before:content-['_·_'] xl:block xl:text-xs">
                        You keep {describeCommission(line.keepBps)}
                    </span>
                )}
            </td>
            {line.figures ? <Figures figures={line.figures[period]} /> : <NoFigures columns={3} />}
            {menu && (
                <td
                    className={cn(
                        cell,
                        'ps-2 text-right',
                        // Whoever is invited has no page yet: on a phone their menu is in the row.
                        line.invitation ? menuBeside : wide,
                    )}
                >
                    {line.person && depth > 0 && <PersonMenu person={line.person} actions={menu} />}
                    {line.invitation && (
                        <InvitationMenu
                            email={line.invitation.email}
                            busy={menu.busy === line.id}
                            onTakeBack={() => void menu.takeBack(line.invitation!)}
                        />
                    )}
                </td>
            )}
        </tr>
    );
}

/* What came of somebody: three columns, or the money beside the name and the counts beneath. */
function Figures({
    figures: { brought, orders, earned },
    className,
}: {
    figures: AffiliatePeriods['all'];
    className?: string;
}) {
    const amounts = earnedLines(earned);
    return (
        <>
            <td
                className={cn(
                    cell,
                    number,
                    'text-sm font-normal max-xl:col-span-3 max-xl:row-start-3 max-xl:text-muted-foreground',
                    className,
                )}
            >
                {brought}
                <span className="xl:hidden">
                    {' '}
                    brought in · {orders} paid {orders === 1 ? 'order' : 'orders'}
                </span>
            </td>
            <td className={cn(cell, number, wide, 'text-sm', className)}>{orders}</td>
            <td
                className={cn(
                    cell,
                    number,
                    'text-sm max-xl:col-start-3 max-xl:row-start-1 max-xl:text-right max-xl:text-[15px]',
                    amounts[0] !== NOTHING && 'font-semibold',
                    className,
                )}
            >
                {amounts.map((amount) => (
                    <span key={amount} className="block">
                        {amount}
                    </span>
                ))}
            </td>
        </>
    );
}
