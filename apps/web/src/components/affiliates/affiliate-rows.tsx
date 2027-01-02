import { cn } from 'cn';
import { ChevronRightIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { TreeLines } from '@/components/affiliates/affiliate-lines';
import { td } from '@/components/app/operator';
import { setBranchOpen } from '@/lib/billing/affiliate-open';
import type { TreeRow } from '@/lib/billing/affiliate-tree';
import { NOTHING } from '@/lib/billing/earnings';

/*
 * What the operators' tree and an affiliate's own have alike: one table on a wide screen. On a
 * narrower one the same cells lie in lines under the name, so nothing scrolls sideways.
 */
export const lines =
    'max-xl:grid max-xl:grid-cols-[auto_minmax(0,1fr)_auto] max-xl:items-center max-xl:gap-x-3 max-xl:border-b max-xl:border-rule max-xl:px-2 max-xl:py-2';
export const cell = cn(td, 'max-xl:h-auto max-xl:border-0 max-xl:p-0 xl:h-14 xl:py-2.5');
export const wide = 'max-xl:hidden';
export const number = 'text-right whitespace-nowrap tabular-nums max-xl:text-left';
/* What a column's heading says on a wide screen. */
export const said = 'font-normal text-muted-foreground xl:hidden';

/* On a narrow screen, a menu at the end of the line with the name. */
export const menuBeside =
    'max-xl:col-start-3 max-xl:row-start-1 max-xl:-mr-2 max-xl:justify-self-end';

/* Of whoever was invited, in the columns for money and orders; a narrower screen leaves them out. */
export const NoFigures = ({ columns }: { columns: number }) =>
    Array.from({ length: columns }, (_, column) => (
        <td key={column} className={cn(cell, number, wide, 'text-sm')}>
            {NOTHING}
        </td>
    ));

// Where the marks, the names and the lines between them are; see TreeLines. Without anybody below
// anybody there are no marks to leave room for.
const places =
    '[--base:4px] [--mark:12px] [--slot:26px] [--step:20px] xl:[--step:28px] [--mid:26px] pointer-coarse:[--mid:30px] xl:[--mid:50%]';
const flat = '[--base:8px] [--slot:0px]';
export const placesIn = (rows: Pick<TreeRow, 'below'>[]) =>
    cn(places, !rows.some(({ below }) => below > 0) && flat);
/* Where a name begins, for a heading or a sum above or below them. */
export const besideMarks = 'xl:ps-[calc(var(--base)+var(--slot))]';

/* A row's own part of that; `ends`: its branch ends here, and only there does a divider follow. */
export const treeRow = (ends: boolean) =>
    cn(
        lines,
        'max-xl:relative max-xl:ps-[calc(var(--base)+var(--depth)*var(--step)+var(--slot))]',
        !ends && 'max-xl:border-b-0 xl:[&>td]:border-b-0',
    );
export const depthOf = ({ depth }: Pick<TreeRow, 'depth'>) =>
    ({ '--depth': depth }) as React.CSSProperties;

/* Somebody's name in the tree, with the lines to it and the mark that opens or closes their branch. */
export function NameCell({
    row,
    name,
    above,
    state,
    children,
}: {
    row: TreeRow;
    /* As in "Show those below Ada". */
    name: string;
    /* Said, as the lines are only drawn. */
    above?: string;
    state?: string | null;
    /* The name as it stands there. */
    children: ReactNode;
}) {
    const { affiliate, depth, below, open } = row;
    return (
        <td
            className={cn(
                cell,
                // At its top, where the lines meet it, beside an amount in two currencies.
                'max-xl:col-span-2 max-xl:row-start-1 max-xl:self-start xl:relative xl:max-w-[280px] 2xl:max-w-[340px]',
                'xl:ps-[calc(var(--base)+var(--depth)*var(--step)+var(--slot))]',
            )}
        >
            <TreeLines row={row} marked={below > 0} />
            <span className="flex min-w-0 items-center gap-2 max-xl:min-h-9 max-xl:pointer-coarse:min-h-11">
                {below > 0 && (
                    <button
                        type="button"
                        aria-expanded={open}
                        aria-label={`Show those below ${name}`}
                        className="absolute start-[calc(var(--base)+var(--depth)*var(--step))] top-[calc(var(--mid)-12px)] flex size-6 items-center justify-center rounded-sm text-muted-foreground outline-none after:absolute after:-inset-1.5 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:after:-inset-y-2.5 pointer-coarse:after:-start-1 pointer-coarse:after:-end-4"
                        onClick={() => setBranchOpen(affiliate.id, !open)}
                    >
                        <ChevronRightIcon
                            aria-hidden="true"
                            className={cn(
                                'size-4 transition-transform duration-150 motion-reduce:transition-none',
                                open && 'rotate-90',
                            )}
                        />
                    </button>
                )}
                {children}
                {depth > 0 && above && <span className="sr-only">below {above}</span>}
                {(state || (below > 0 && !open)) && (
                    <span className="max-w-[60%] shrink-0 truncate text-xs text-muted-foreground">
                        {[state, below > 0 && !open && `${below} below`]
                            .filter(Boolean)
                            .join(' · ')}
                    </span>
                )}
            </span>
        </td>
    );
}
