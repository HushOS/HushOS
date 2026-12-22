import { createFileRoute } from '@tanstack/react-router';
import { FamilySharingTab } from '@/components/families/family-page';

export const Route = createFileRoute('/_authenticated/app/_drive/family/_page/sharing')({
    head: () => ({ meta: [{ title: 'Family sharing · HushOS' }] }),
    component: FamilySharingTab,
});
