import { openAddPage, type AddPage } from '@hushos/drive/add-links-client';
import { DriveApiError, type AddPageApi, type OpenAddLinkView } from '@hushos/drive/api';
import type { Rpc } from '@hushos/drive/client';
import { OFFLINE_WORDS } from '@/lib/platform/network';
import { isLineError, PasswordNeeded } from './sender';

/*
 * A "Can add files" link as its page opens it: first with its address, and again when the server has
 * ended the visit (docs/editable-links-design.md 3). The password is kept by the page alone, for that.
 */
export type LinkAddress = { token: string; secret: string };

export const WRONG_PASSWORD = 'That password didn’t work. Check it and try again.';

/* Whether the address opened nothing with this password: found on this device, or as it was being changed. */
const isWrongPassword = (error: unknown) =>
    error instanceof DriveApiError ? error.status === 403 : !isLineError(error);

/* Why a link didn't open, for whoever is at it; null where it no longer works. */
export function openingError(error: unknown, hasPassword: boolean) {
    if (error instanceof DriveApiError && error.status === 404) return null;
    if (hasPassword && isWrongPassword(error)) return WRONG_PASSWORD;
    if (isLineError(error)) return OFFLINE_WORDS;
    return error instanceof DriveApiError && error.status < 500
        ? error.message
        : 'Something went wrong. Try again in a moment.';
}

export type LinkOpener = ReturnType<typeof createLinkOpener>;
export function createLinkOpener(rpc: Rpc, api: AddPageApi, address: LinkAddress) {
    let known: string | null = null;
    return {
        /*
         * `served`: what the server said of the link just now. Without it the server is asked, since a
         * password may have come or gone meanwhile: PasswordNeeded where one is missing.
         */
        async open(password: string | null, served?: OpenAddLinkView): Promise<AddPage> {
            const view = served ?? (await api.open(address.token));
            if (view.link.hasPassword && password === null) throw new PasswordNeeded();
            const used = view.link.hasPassword ? password : null;
            const page = await openAddPage(rpc, api, { ...address, password: used }, view);
            known = used;
            return page;
        },
        /* With the password it was opened with; PasswordNeeded where the link has another now. */
        async again(): Promise<AddPage> {
            const served = await api.open(address.token);
            const { hasPassword } = served.link;
            if (hasPassword && known === null) throw new PasswordNeeded();
            try {
                return await openAddPage(
                    rpc,
                    api,
                    { ...address, password: hasPassword ? known : null },
                    served,
                );
            } catch (error) {
                if (hasPassword && isWrongPassword(error)) throw new PasswordNeeded();
                throw error;
            }
        },
    };
}
