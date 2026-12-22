import { createFileRoute, getRouteApi } from '@tanstack/react-router';
import { EmailStep } from '@/components/auth/email-step';
import type { LinkInvite } from '@/components/auth/invite-code';
import { getSignupInviteServerFn } from '@/lib/billing/growth';

const layout = getRouteApi('/register');

export const Route = createFileRoute('/register/')({
    loaderDeps: ({ search }) => ({ code: search.ref }),
    // Whose invite it is, before the page is drawn. A lookup that fails never keeps anyone out.
    loader: async ({ deps: { code } }): Promise<LinkInvite | null> =>
        code
            ? {
                  code,
                  answer: await getSignupInviteServerFn({ data: { code } }).catch(
                      () => 'busy' as const,
                  ),
              }
            : null,
    component: RegisterEmail,
});

/* A plan picked on the pricing page, and a code from an invite, ride along with the email request. */
function RegisterEmail() {
    const { plan, currency, people } = layout.useSearch();
    const invite = Route.useLoaderData();
    const intent = plan
        ? {
              plan,
              ...(currency ? { currency } : {}),
              ...(people ? { people } : {}),
              source: 'pricing',
          }
        : undefined;
    return <EmailStep key={invite?.code} purpose="register" intent={intent} invite={invite} />;
}
