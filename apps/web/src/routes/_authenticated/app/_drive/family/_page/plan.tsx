import { createFileRoute } from '@tanstack/react-router';
import { FamilyPlanTab } from '@/components/families/family-page';

export const Route = createFileRoute('/_authenticated/app/_drive/family/_page/plan')({
    head: () => ({ meta: [{ title: 'Family plan and storage · HushOS' }] }),
    component: FamilyPlanTab,
});
