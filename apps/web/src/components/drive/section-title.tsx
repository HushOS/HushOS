import type { ReactNode } from 'react';

/* A section of a Drive page: its heading, and one way on at the right (Home's Recent and From others). */
export function SectionTitle({
    id,
    action,
    children,
}: {
    id?: string;
    action?: ReactNode;
    children: ReactNode;
}) {
    return (
        <div className="flex shrink-0 items-baseline justify-between gap-4 px-5 pb-3 sm:px-8">
            <h2
                id={id}
                className="min-w-0 truncate text-lg leading-tight font-bold tracking-[-0.015em] sm:text-[20px]"
            >
                {children}
            </h2>
            {action}
        </div>
    );
}
