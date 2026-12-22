import { useCallback, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Opening } from '@/components/drive/viewers/viewer-parts';

/*
 * The viewers' code, fetched ahead by lib/viewers/preload.ts or with the first file that needs it.
 *
 * Not React.lazy: that shows its placeholder even for code already here, and React then keeps the
 * viewer back until the placeholder has stood for 300 ms. Every first file of a kind waited for that
 * after each page load, a PDF before it even asked for its bytes. Here code that has arrived draws at
 * once, and until it has, the one spinner in the middle that the file's own read shows stays there.
 */
class LateModule<M> {
    #fetch: () => Promise<M>;
    #loading: Promise<M> | null = null;
    #module: M | null = null;
    constructor(fetch: () => Promise<M>) {
        this.#fetch = fetch;
    }
    here = () => this.#module;
    /* A fetch that failed is made again by whoever needs the viewer next. */
    load = () =>
        (this.#loading ??= this.#fetch().then(
            (module) => (this.#module = module),
            (error: unknown) => {
                this.#loading = null;
                throw error;
            },
        ));
}

export const pdfViewer = new LateModule(() => import('@/components/drive/viewers/pdf-viewer'));
export const officeViewer = new LateModule(
    () => import('@/components/drive/viewers/office-viewer'),
);
// The Markdown pipeline and the highlighter's core arrive with the first text preview, not with the
// folder view.
export const richText = new LateModule(() => import('@/components/drive/viewers/rich-text'));
export const jsonView = new LateModule(() => import('@/components/drive/viewers/json-view'));
export const archiveView = new LateModule(() => import('@/components/drive/viewers/archive-view'));

/* Draws with a viewer's module once it is here; a fetch that failed goes to the error boundary. */
export function Late<M>({
    from,
    children,
}: {
    from: LateModule<M>;
    children: (module: M) => ReactNode;
}) {
    const [failed, setFailed] = useState<{ error: unknown } | null>(null);
    const subscribe = useCallback(
        (arrived: () => void) => {
            from.load().then(arrived, (error: unknown) => setFailed({ error }));
            return () => {};
        },
        [from],
    );
    const module = useSyncExternalStore(subscribe, from.here, from.here);
    if (module) return children(module);
    if (failed) throw failed.error;
    return <Opening />;
}
