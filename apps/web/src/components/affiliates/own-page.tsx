import type { AffiliatePage } from '@hushos/billing/api';
import { useQuery } from '@tanstack/react-query';
import { Navigate } from '@tanstack/react-router';
import { RotateCcwIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { SettingsPage } from '@/components/account/settings';
import { Spinner } from '@/components/shared/motion';
import { PageHeader } from '@/components/shared/page-header';
import { Button } from '@/components/ui/button';
import { ownAffiliateQueryOptions } from '@/lib/billing/own-affiliate';

/*
 * An affiliate's page and that of somebody below them are one read. Whoever is no affiliate has
 * neither, and goes Home.
 */
export function OwnAffiliatePage({
    title,
    children,
}: {
    title: string;
    children: (page: AffiliatePage, stale: ReactNode) => ReactNode;
}) {
    const page = useQuery(ownAffiliateQueryOptions);
    if ((page.error as { status?: number } | null)?.status === 404)
        return <Navigate to="/app" replace />;
    const again = (
        <Button variant="outline" disabled={page.isFetching} onClick={() => void page.refetch()}>
            <RotateCcwIcon />
            Try again
        </Button>
    );
    if (page.data)
        return children(
            page.data,
            page.isError && (
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                    <output className="text-sm text-muted-foreground">
                        This page couldn’t be updated.
                    </output>
                    {again}
                </div>
            ),
        );
    if (page.isPending)
        return (
            <div className="flex flex-1 items-center justify-center text-muted-foreground">
                <Spinner />
            </div>
        );
    return (
        <SettingsPage>
            <PageHeader title={title} />
            <div className="flex flex-col items-start gap-3 px-5 sm:px-8">
                <p role="alert" className="text-[15px]">
                    This page didn’t load.
                </p>
                {again}
            </div>
        </SettingsPage>
    );
}

/* The body of both, under the title. */
export const pageBody =
    'flex flex-col gap-8 px-5 [--setting-label:100%] sm:px-8 md:[--setting-label:12.5rem]';
