/*
 * The dialogs the account menu opens (and a phone's list of settings), mounted once by the app's
 * layout (AccountDialogs, user-menu.tsx) and asked for from wherever the choice is.
 */
export type AccountDialog = 'sign-out';
const openers = new Set<(which: AccountDialog) => void>();
export function openAccountDialog(which: AccountDialog) {
    for (const open of openers) open(which);
}
export function onAccountDialog(open: (which: AccountDialog) => void) {
    openers.add(open);
    return () => void openers.delete(open);
}
