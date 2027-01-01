/*
 * What a pull request's WebKit run tests on Linux: accounts, families and sharing, where the page
 * asks the server and shows its answer. The rest of the suite stays on Macs (webkit.yml): files and
 * photos, the editors and viewers, what the device keeps, dragging, the clipboard and the keyboard,
 * where Safari is more than its engine. Playwright's WebKit for Linux has the same engine version,
 * but other media formats, fonts, file names and modifier keys.
 *
 * Named as in durations.json: a spec file, or a block of one whose blocks are split. What isn't here
 * runs on a Mac, a new spec too. A test that fails on Linux goes back to the Macs by leaving this
 * list, and isn't skipped or loosened to pass there. `main` runs everything on Macs.
 */
export const WEBKIT_ON_LINUX = [
    'account.spec.ts',
    'admin-storage.spec.ts',
    'catalogue.spec.ts',
    'contacts.spec.ts',
    'create-folder.spec.ts',
    'families.spec.ts › a member’s account changes',
    'families.spec.ts › a member’s moves in a family folder',
    'families.spec.ts › an invitation to someone already in a family, and the family folders’ Trash',
    'families.spec.ts › declining a pending join',
    'families.spec.ts › deleting a family folder',
    'families.spec.ts › Family in the sidebar',
    'families.spec.ts › family plans, with the billing summary stubbed',
    'families.spec.ts › moving between My files and a family folder',
    'families.spec.ts › removal, leaving and key changes',
    'families.spec.ts › three people',
    'family-end.spec.ts',
    'family-fast-open.spec.ts',
    'family-share-list.spec.ts',
    'family-sharing.spec.ts',
    'first-use.spec.ts',
    'integrity.spec.ts',
    'kept-items.spec.ts',
    'palette.spec.ts',
    'recover.spec.ts',
    'referrals.spec.ts',
    'reports.spec.ts',
    'return.spec.ts',
    'sharing.spec.ts',
    'signup.spec.ts',
    'tools-harness.spec.ts',
    'two-step-device.spec.ts',
    'two-step.spec.ts',
    'typed-early.spec.ts',
    'writes-beside-uploads.spec.ts',
];
