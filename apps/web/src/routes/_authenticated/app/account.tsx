import { createFileRoute, Navigate, useRouter } from '@tanstack/react-router';
import { useState } from 'react';
import { oldAccountAddress } from '@/lib/account/settings-address';

/* Account's old address, in emails and notifications already sent: Settings, at the part it named. */
export const Route = createFileRoute('/_authenticated/app/account')({
    head: () => ({ meta: [{ title: 'Settings · HushOS' }] }),
    component: OldAccountAddress,
});

function OldAccountAddress() {
    const router = useRouter();
    // Read once: this page is still here as the address changes, and would send itself on again.
    const [to] = useState(() => oldAccountAddress(router.state.location.hash));
    return <Navigate {...to} replace />;
}
