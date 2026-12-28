import { createFileRoute, Link } from '@tanstack/react-router';
import { AuthActions, AuthLayout } from '@/components/auth/auth-layout';
import { buttonVariants } from '@/components/ui/button';
export const Route = createFileRoute('/account-deleted')({
    head: () => ({
        meta: [{ title: 'Account deleted · HushOS' }, { name: 'robots', content: 'noindex' }],
    }),
    component: () => (
        <AuthLayout
            title="Your account is deleted"
            art="BYE"
            description="Your account and your own files, shares and links are gone."
        >
            <AuthActions
                action={
                    <Link to="/" className={buttonVariants({ variant: 'outline', size: 'lg' })}>
                        Go to the HushOS home page
                    </Link>
                }
            />
        </AuthLayout>
    ),
});
