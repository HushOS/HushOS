import { createFileRoute, Outlet, redirect } from '@tanstack/react-router';
import { cardMeta, publicOrigin } from '@/lib/site/social';
import { isInviteCode } from '@/lib/auth/invite-code';
import { ensureSessionUser } from '@/lib/auth/session';

export const Route = createFileRoute('/register')({
    /*
     * A plan from the pricing page, and a referral or affiliate code from an invite or a creator's
     * page. Every key is named, undefined where it is malformed: the router puts the address's own
     * value under a key left out, and the server refuses the sign-up email for it.
     */
    validateSearch: (
        search: Record<string, unknown>,
    ): { plan?: string; ref?: string; currency?: string; people?: number } => ({
        // The same shape as a code (`intentSchema`).
        plan: isInviteCode(search.plan) ? search.plan : undefined,
        // The currency a family tier was shown in on Pricing.
        currency:
            typeof search.currency === 'string' && /^[a-z]{3}$/.test(search.currency)
                ? search.currency
                : undefined,
        // How many people it was priced for there.
        people:
            typeof search.people === 'number' &&
            Number.isInteger(search.people) &&
            search.people >= 1 &&
            search.people <= 10_000
                ? search.people
                : undefined,
        ref: isInviteCode(search.ref) ? search.ref : undefined,
    }),
    headers: () => ({
        'Cache-Control': 'private, no-store',
        Vary: 'Cookie',
        'Referrer-Policy': 'no-referrer',
    }),
    beforeLoad: async ({ context, location, preload }) => {
        if (preload) return { user: null };
        const user = await ensureSessionUser(context.queryClient).catch(() => null);
        // The complete page holds a one-time link; it offers sign-out instead of bouncing.
        if (user && location.pathname !== '/register/complete') throw redirect({ to: '/app' });
        return { user };
    },
    loader: () => ({ origin: publicOrigin() }),
    head: ({ loaderData }) => ({
        meta: [
            { title: 'Create an account · HushOS' },
            ...(loaderData
                ? cardMeta({
                      origin: loaderData.origin,
                      card: 'register',
                      title: 'Your private drive starts here',
                      description: 'Everything is locked on your device first. We can’t open it.',
                  })
                : []),
            { name: 'referrer', content: 'no-referrer' },
            { name: 'robots', content: 'noindex' },
        ],
    }),
    component: Outlet,
});
