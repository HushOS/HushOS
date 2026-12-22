import { createContext, useContext, useEffect, useLayoutEffect } from 'react';

import { useFamilyArea } from '@/components/drive/family-area';
import { markOpen } from '@/lib/drive/open-marks';

/*
 * The drive appears in one step. On the first open after sign-in, unlock or a reload, while
 * DriveShell still shows "Opening your files", the page beneath it is already mounted but
 * hidden (and takes no keys), and each placeholder it draws holds the shell's line up; once
 * none is left, or the line has said "Still opening", the page is shown as it is. Afterwards
 * this is null and a placeholder holds nothing, so moving between pages loads as before, and
 * coming back to Drive from Account or Billing shows the page at once.
 */
export const FirstPaintContext = createContext<(() => () => void) | null>(null);

/* Called by a page's loading placeholder: the first paint waits for it to go. */
export function useHoldFirstPaint() {
    const hold = useContext(FirstPaintContext);
    useLayoutEffect(() => hold?.(), [hold]);
}

/*
 * Called by a list as it draws: its first rows on a page that is shown, once per page load, are the drive's first rows
 * (open-marks.ts). Rows drawn under "Opening your files" wait for the page to show; a page shown by the line's
 * "Still opening" with placeholders waits for its rows. In a family's folder they are that folder's first rows too.
 */
export function useMarkFirstRows(count: number) {
    const shown = useContext(FirstPaintContext) === null;
    const family = useFamilyArea() !== null;
    useEffect(() => {
        if (!shown || count === 0) return;
        // At the frame that draws them, not the commit before it.
        const frame = requestAnimationFrame(() => {
            markOpen('open:first-rows');
            if (family) markOpen('open:family-rows');
        });
        return () => cancelAnimationFrame(frame);
    }, [shown, count, family]);
}
