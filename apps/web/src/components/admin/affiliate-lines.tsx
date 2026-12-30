import { cn } from 'cn';
import type { AffiliateRow } from '@/lib/admin/affiliate-tree';

/*
 * The lines of the tree in one row, as in a file tree: down from under a person's mark, and right to
 * each of those below. The row is `relative` and says where things are: `--base`, where the marks of
 * the top level begin; `--step`, how far a level is moved in; `--mark`, half a mark's width; and
 * `--mid`, how far down the row the name is. Drawn only: who is below whom is said in words.
 */
const at = (level: number) => `calc(var(--base) + ${level} * var(--step) + var(--mark))`;
// A touch stronger than a divider: it is thin, and has to be followed.
const line = 'absolute border-[color-mix(in_oklab,var(--rule),var(--ink)_14%)]';

export function TreeLines({
    row: { depth, more, below, open },
    marked,
}: {
    row: AffiliateRow;
    /* Whether the row has a mark (a chevron, a radio) for its branch to end at, or only its name. */
    marked: boolean;
}) {
    return (
        <span aria-hidden="true" className="pointer-events-none absolute -inset-y-px start-0">
            {/* Beside the branch of somebody further up who has others after this one. */}
            {more
                .slice(0, -1)
                .map(
                    (goes, level) =>
                        goes && (
                            <span
                                key={level}
                                className={cn(line, 'inset-y-0 border-s')}
                                style={{ insetInlineStart: at(level) }}
                            />
                        ),
                )}
            {depth > 0 && (
                <span
                    className={cn(
                        line,
                        'top-0 h-(--mid) border-s border-b',
                        !more.at(-1) && 'rounded-es-lg',
                    )}
                    style={{
                        insetInlineStart: at(depth - 1),
                        width: marked
                            ? 'calc(var(--step) - var(--mark) - 1px)'
                            : 'calc(var(--step) + var(--mark) - 1px)',
                    }}
                />
            )}
            {depth > 0 && more.at(-1) && (
                <span
                    className={cn(line, 'top-(--mid) bottom-0 border-s')}
                    style={{ insetInlineStart: at(depth - 1) }}
                />
            )}
            {open && below > 0 && (
                <span
                    className={cn(line, 'top-[calc(var(--mid)+11px)] bottom-0 border-s')}
                    style={{ insetInlineStart: at(depth) }}
                />
            )}
        </span>
    );
}
