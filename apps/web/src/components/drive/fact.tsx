import type { ReactNode } from 'react';

/* An everyday fact in Info: the label on the left, the value beside it. */
export function Fact({ label, children }: { label: string; children: ReactNode }) {
    return (
        <>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 tabular-nums wrap-anywhere">{children}</dd>
        </>
    );
}
