import { createFileRoute, Navigate, useRouter } from '@tanstack/react-router';
import { useState } from 'react';

/*
 * Plan and storage's old address: a checkout already open at Polar comes back to it, with its
 * `checkout_id`, and links with a `plan` name it.
 */
export const Route = createFileRoute('/_authenticated/app/billing')({
    validateSearch: (search: Record<string, unknown>): { checkout_id?: string; plan?: string } => ({
        ...(typeof search.checkout_id === 'string' ? { checkout_id: search.checkout_id } : {}),
        ...(typeof search.plan === 'string' ? { plan: search.plan } : {}),
    }),
    head: () => ({ meta: [{ title: 'Plan and storage · HushOS' }] }),
    component: OldBillingAddress,
});

function OldBillingAddress() {
    const router = useRouter();
    const asked = Route.useSearch();
    // Read once: this page is still here as the address changes, and would send itself on again.
    const [{ search, hash }] = useState(() => ({
        search: asked,
        hash: router.state.location.hash || undefined,
    }));
    return <Navigate to="/app/settings/storage" search={search} hash={hash} replace />;
}
