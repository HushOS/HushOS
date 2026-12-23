import { type RefObject, useLayoutEffect, useRef } from 'react';

/*
 * Whether the editor went from the page, by the time that page moves on. The router drops an editor's
 * guard only after the move that comes with its end (a family’s folder closed, on to the Family page):
 * asked then, a guard with unsaved changes would hold that move for an answer nobody is there to give.
 */
export function useUnmounted(): RefObject<boolean> {
    const gone = useRef(false);
    useLayoutEffect(() => {
        gone.current = false;
        return () => void (gone.current = true);
    }, []);
    return gone;
}

/* Whether a page is one of Drive's, so what stands with its shell stands over it still. */
export const keepsDrive = ({ routeId }: { routeId: string }) =>
    routeId.startsWith('/_authenticated/app/_drive/');
