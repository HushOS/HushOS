import { createFileRoute, Outlet } from '@tanstack/react-router';

/*
 * A family's folders at their old address (/app/s/<family>): they are /app/family/folders now,
 * for the one family the account is in. Links already shared keep working (./index, ./f.$folderId,
 * ./trash).
 */
export const Route = createFileRoute('/_authenticated/app/_drive/s/$groupId')({
    component: Outlet,
});
