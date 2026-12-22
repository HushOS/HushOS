import { createFileRoute } from '@tanstack/react-router';
import { SignupCodeStep } from '@/components/auth/code-step';
export const Route = createFileRoute('/register/check-email')({
    component: SignupCodeStep,
});
