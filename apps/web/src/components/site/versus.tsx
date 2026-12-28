import { cn } from 'cn';
import type { ReactNode } from 'react';
import type { Answer } from '@/lib/site/compare';

/*
 * Two services side by side, a question to a row. On a wide screen it is a table whose HushOS
 * column is one raised sheet; on a phone each question is a block with HushOS's answer on a card,
 * the other's under it, and both named. `brief` answers, a price or a word, stay side by side there.
 */

export type VersusRow = { topic: string; hushos: Answer; other: Answer; more?: ReactNode };

const cell = 'max-md:block max-md:text-left md:py-4.5 md:align-top';
const sheet = 'bg-[var(--id-raised,var(--card))]';

function Reply({ who, answer, more }: { who: string; answer: Answer; more?: ReactNode }) {
    return (
        <>
            {/* The column's heading isn't on a phone. */}
            <span className="block text-[15px] text-muted-foreground md:hidden">{who}</span>
            <span className="block text-[17px] leading-snug font-bold text-pretty">
                {answer.short}
            </span>
            {answer.detail && (
                <span className="mt-1 block text-base leading-normal text-pretty text-muted-foreground">
                    {answer.detail}
                </span>
            )}
            {more}
        </>
    );
}

export function Versus({
    name,
    label,
    rows,
    brief = false,
}: {
    name: string;
    label: string;
    rows: VersusRow[];
    brief?: boolean;
}) {
    return (
        <table className="w-full border-separate border-spacing-0 max-md:block md:table-fixed">
            <caption className="sr-only">{label}</caption>
            <thead className="max-md:sr-only">
                <tr className="text-left text-lg">
                    <th scope="col" className="w-[24%]">
                        <span className="sr-only">Question</span>
                    </th>
                    <th
                        scope="col"
                        className={cn(sheet, 'rounded-t-2xl px-6 pt-5 pb-1 font-extrabold')}
                    >
                        HushOS
                    </th>
                    <th scope="col" className="px-6 pt-5 pb-1 font-extrabold">
                        {name}
                    </th>
                </tr>
            </thead>
            <tbody className="max-md:block max-md:space-y-9">
                {rows.map(({ topic, hushos, other, more }, index) => (
                    <tr
                        key={topic}
                        className={
                            brief
                                ? 'max-md:grid max-md:grid-cols-2 max-md:[&>th]:col-span-2'
                                : 'max-md:block'
                        }
                    >
                        <th
                            scope="row"
                            className={cn(
                                cell,
                                'text-left text-[17px] leading-snug font-bold max-md:mb-3 max-md:text-xl md:pr-6',
                            )}
                        >
                            {topic}
                        </th>
                        <td
                            className={cn(
                                cell,
                                sheet,
                                'max-md:rounded-2xl max-md:p-4 md:px-6',
                                index === rows.length - 1 && 'md:rounded-b-2xl md:pb-6',
                            )}
                        >
                            <Reply who="HushOS" answer={hushos} more={more} />
                        </td>
                        <td
                            className={cn(
                                cell,
                                'max-md:px-4 max-md:pt-4 md:px-6',
                                brief && 'max-md:pb-4',
                            )}
                        >
                            <Reply who={name} answer={other} />
                        </td>
                    </tr>
                ))}
            </tbody>
        </table>
    );
}
