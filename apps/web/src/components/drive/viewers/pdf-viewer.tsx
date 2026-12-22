import type { FileReader } from '@hushos/drive/downloads';
import type * as Pdfjs from 'pdfjs-dist';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { cn } from 'cn';
import { FileQuestionIcon, LockIcon } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Notice, Opening } from '@/components/drive/viewers/viewer-parts';
import { Button } from '@/components/ui/button';
import { PasswordInput } from '@/components/auth/password-input';
import { pdfAssetOptions, pdfAssetsReady } from '@/lib/viewers/pdf-assets';
import type { StandIn } from '@/lib/viewers/stand-in';
import {
    PREVIEW_LIMITS,
    readAll,
    type ReadProgress,
    rememberPreview,
} from '@/lib/viewers/previews';
import '@/components/drive/viewers/pdf-viewer.css';

/*
 * PDF through pdf.js in its own worker. A file up to PREVIEW_LIMITS.document is
 * read whole, remembered for the session and handed to pdf.js as bytes, so
 * opening it again costs nothing. A larger one is fed by range: pdf.js asks for
 * the byte ranges it needs and the reader decrypts the chunks that cover them,
 * so the first page shows before the file has finished downloading. Pages
 * render to a canvas as they scroll into view, with a text layer over each.
 * A PDF with a password asks for it in place; it is only handed to pdf.js.
 */

let pdfjsModule: Promise<typeof Pdfjs> | null = null;
export function loadPdfjs() {
    pdfjsModule ??= Promise.all([
        import('pdfjs-dist'),
        import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
    ]).then(([pdfjs, worker]) => {
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
        return pdfjs;
    });
    return pdfjsModule;
}

/*
 * pdf.js, its parsing worker's script and what that worker fetches by name,
 * fetched ahead of the first PDF (see lib/viewers/preload.ts). The worker itself starts
 * only with a document; its script is fetched here so that start does not ask
 * the server for anything new.
 */
export async function preloadPdf() {
    await loadPdfjs();
    const { default: workerUrl } = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
    await fetch(workerUrl, { cache: 'force-cache' }).then((response) => response.arrayBuffer());
    await pdfAssetsReady();
}

const MAX_RENDER_SCALE = 2;

export function PdfViewer({
    source,
    standIn,
    versionId,
    name,
    onDownload,
}: {
    /* The file to read, or its bytes when a previous open remembered them; null until it is being read. */
    source: FileReader | Uint8Array | null;
    /* Its thumbnail, on the first page until that is drawn; undefined for the moment that isn't known. */
    standIn: StandIn | null | undefined;
    versionId: string | null;
    name: string;
    onDownload: () => void;
}) {
    const [document, setDocument] = useState<PDFDocumentProxy | null>(null);
    const [broken, setBroken] = useState(false);
    const [progress, setProgress] = useState<ReadProgress | null>(null);
    /* pdf.js waits on this to be called with the password; `wrong` after a miss. */
    const [locked, setLocked] = useState<{
        answer: (password: string) => void;
        wrong: boolean;
    } | null>(null);
    const [firstPage, setFirstPage] = useState<{ width: number; height: number } | null>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const [width, setWidth] = useState(0);

    useEffect(() => {
        if (!source) return;
        let active = true;
        let loading: PDFDocumentLoadingTask | null = null;
        void (async () => {
            try {
                // All of pdf.js's assets before it reads, so what it fetches cannot describe
                // the file; fetched while the file is read and decrypted.
                const assetsReady = pdfAssetsReady();
                const pdfjs = await loadPdfjs();
                let data = source instanceof Uint8Array ? source : null;
                if (
                    !data &&
                    !(source instanceof Uint8Array) &&
                    source.size <= PREVIEW_LIMITS.document
                ) {
                    const { bytes } = await readAll(
                        source,
                        PREVIEW_LIMITS.document,
                        (value) => active && setProgress(value),
                    );
                    if (!active) return;
                    data = bytes;
                    if (versionId)
                        rememberPreview(versionId, {
                            kind: 'document',
                            data: bytes,
                            bytes: bytes.byteLength,
                        });
                }
                class ReaderTransport extends pdfjs.PDFDataRangeTransport {
                    requestDataRange(begin: number, end: number) {
                        if (!source || source instanceof Uint8Array) return;
                        source
                            .read(begin, end - begin)
                            .then((chunk) => this.onDataRange(begin, chunk))
                            .catch(() => this.abort());
                    }
                }
                await assetsReady;
                if (!active) return;
                const assets = pdfAssetOptions(window.location.origin);
                // pdf.js moves the buffer to its worker, so the remembered copy stays here.
                const task = data
                    ? pdfjs.getDocument({ ...assets, data: data.slice() })
                    : pdfjs.getDocument({
                          ...assets,
                          range: new ReaderTransport((source as FileReader).size, null),
                          rangeChunkSize: 256 * 1024,
                          disableAutoFetch: true,
                          disableStream: true,
                      });
                loading = task;
                task.onPassword = (answer: (password: string) => void, reason: number) => {
                    // 2 is pdf.js's INCORRECT_PASSWORD; 1, the first ask.
                    if (active) setLocked({ answer, wrong: reason === 2 });
                };
                const loaded = await task.promise;
                if (!active) return;
                const page = await loaded.getPage(1);
                const viewport = page.getViewport({ scale: 1 });
                if (!active) return;
                setFirstPage({ width: viewport.width, height: viewport.height });
                setDocument(loaded);
                setBroken(false);
            } catch (error) {
                if (!active) return;
                // What pdf.js said, for whoever opens the console; never the file's name or bytes.
                console.error('The PDF could not be opened.', error);
                setBroken(true);
            }
        })();
        return () => {
            active = false;
            void loading?.destroy();
            // What came of an earlier source goes with it.
            setDocument(null);
            setFirstPage(null);
            setProgress(null);
            setLocked(null);
            setBroken(false);
        };
    }, [source, versionId]);

    useEffect(() => {
        const element = containerRef.current;
        if (!element) return;
        const observer = new ResizeObserver(([entry]) => {
            if (entry) setWidth(entry.contentRect.width);
        });
        observer.observe(element);
        return () => observer.disconnect();
        // The card that says it can’t be shown takes the column away.
    }, [broken]);

    if (broken)
        return (
            <Notice
                icon={
                    <FileQuestionIcon
                        className="size-8 text-muted-foreground"
                        strokeWidth={1.6}
                        aria-hidden="true"
                    />
                }
                title="This PDF can’t be shown"
                text="It may be damaged. Download it to try another app."
                onDownload={onDownload}
            />
        );
    if (locked && !document)
        return (
            <PdfPassword
                wrong={locked.wrong}
                onSubmit={(password) => {
                    locked.answer(password);
                    setLocked(null);
                }}
            />
        );
    // Pages sit on a narrow column at reading width; the scale follows the column.
    const pageWidth = Math.min(Math.max(width - 48, 0), 960);
    const scale = firstPage && pageWidth ? pageWidth / firstPage.width : 1;
    return (
        <div ref={containerRef} className="flex-1 overflow-auto bg-background">
            {!document || !firstPage ? (
                standIn ? (
                    // As the first page below, so that nothing moves when it is there.
                    <div className="mx-auto flex flex-col items-center gap-4 px-6 py-6">
                        <output aria-label="Opening" className="sr-only" />
                        {pageWidth > 0 && (
                            <div
                                className="relative bg-white shadow-sheet"
                                style={{
                                    width: pageWidth,
                                    height: (pageWidth * standIn.height) / standIn.width,
                                }}
                            >
                                <StandInPage url={standIn.url} />
                            </div>
                        )}
                    </div>
                ) : (
                    standIn === null && (
                        <div className="flex h-full">
                            <Opening name={name} progress={progress} />
                        </div>
                    )
                )
            ) : (
                <div className="mx-auto flex flex-col items-center gap-4 px-6 py-6">
                    {Array.from({ length: document.numPages }, (_, index) => (
                        <PdfPage
                            key={index + 1}
                            document={document}
                            number={index + 1}
                            scale={scale}
                            standIn={index === 0 ? standIn?.url : undefined}
                            placeholder={{
                                width: firstPage.width * scale,
                                height: firstPage.height * scale,
                            }}
                        />
                    ))}
                    <p className="py-2 text-xs text-muted-foreground tabular-nums">
                        {document.numPages} {document.numPages === 1 ? 'page' : 'pages'}
                    </p>
                </div>
            )}
        </div>
    );
}

/* The thumbnail over a page of its shape; it fades off the page once that is drawn. */
function StandInPage({ url, gone = false }: { url: string; gone?: boolean }) {
    return (
        <div
            aria-hidden="true"
            data-stand-in
            className={cn(
                'pointer-events-none absolute inset-0 bg-size-[100%_100%] transition-opacity duration-150 ease-out motion-reduce:transition-none',
                gone && 'opacity-0',
            )}
            style={{ backgroundImage: `url("${url}")` }}
        />
    );
}

function PdfPassword({
    wrong,
    onSubmit,
}: {
    wrong: boolean;
    onSubmit: (password: string) => void;
}) {
    const id = useId();
    const [value, setValue] = useState('');
    return (
        <Notice
            icon={
                <LockIcon
                    className="size-8 text-muted-foreground"
                    strokeWidth={1.6}
                    aria-hidden="true"
                />
            }
            title="This PDF has a password"
            text="Enter it to open the PDF."
        >
            <form
                className="flex w-full flex-col gap-1.5 pt-1 text-left"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (value) onSubmit(value);
                }}
            >
                <span className="flex w-full gap-2">
                    <PasswordInput
                        id={id}
                        wrapperClassName="flex-1"
                        autoComplete="off"
                        // oxlint-disable-next-line jsx-a11y/no-autofocus -- the only thing to do here
                        autoFocus
                        value={value}
                        onChange={(event) => setValue(event.target.value)}
                        aria-label="PDF password"
                        aria-invalid={wrong}
                        aria-describedby={wrong ? `${id}-wrong` : undefined}
                        placeholder="Password"
                        className="flex-1 text-[15px]"
                    />
                    <Button type="submit" disabled={!value}>
                        Open
                    </Button>
                </span>
                {wrong && (
                    <span id={`${id}-wrong`} role="alert" className="text-[13px] text-destructive">
                        That password didn’t work. Try again.
                    </span>
                )}
            </form>
        </Notice>
    );
}

function PdfPage({
    document,
    number,
    scale,
    standIn,
    placeholder,
}: {
    document: PDFDocumentProxy;
    number: number;
    scale: number;
    /* Covers the page until it is drawn. */
    standIn?: string;
    placeholder: { width: number; height: number };
}) {
    const ref = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const textRef = useRef<HTMLDivElement>(null);
    const [visible, setVisible] = useState(false);
    const [size, setSize] = useState<{ width: number; height: number } | null>(null);
    const [drawn, setDrawn] = useState(false);

    useEffect(() => {
        const element = ref.current;
        if (!element) return;
        const observer = new IntersectionObserver(
            ([entry]) => {
                if (entry?.isIntersecting) setVisible(true);
            },
            { rootMargin: '600px 0px' },
        );
        observer.observe(element);
        return () => observer.disconnect();
    }, []);

    useEffect(() => {
        if (!visible) return;
        let active = true;
        let page: PDFPageProxy | null = null;
        let renderTask: { cancel(): void } | null = null;
        let textTask: { cancel(): void } | null = null;
        void (async () => {
            const pdfjs = await loadPdfjs();
            page = await document.getPage(number);
            if (!active) return;
            const viewport = page.getViewport({ scale });
            setSize({ width: viewport.width, height: viewport.height });
            const canvas = canvasRef.current;
            const textLayer = textRef.current;
            if (!canvas || !textLayer) return;
            const ratio = Math.min(window.devicePixelRatio || 1, MAX_RENDER_SCALE);
            canvas.width = Math.floor(viewport.width * ratio);
            canvas.height = Math.floor(viewport.height * ratio);
            const render = page.render({
                canvas,
                viewport: page.getViewport({ scale: scale * ratio }),
            });
            renderTask = render;
            textLayer.replaceChildren();
            textLayer.style.setProperty('--scale-factor', String(scale));
            textLayer.style.setProperty('--total-scale-factor', String(scale));
            const text = new pdfjs.TextLayer({
                textContentSource: page.streamTextContent(),
                container: textLayer,
                viewport,
            });
            textTask = text;
            await Promise.all([render.promise, text.render()]).catch((error: unknown) => {
                // Scrolling away or resizing cancels a render; anything else is worth seeing.
                const cancelled =
                    error instanceof pdfjs.RenderingCancelledException ||
                    error instanceof pdfjs.AbortException;
                if (active && !cancelled)
                    console.error(`Page ${number} of the PDF could not be drawn.`, error);
            });
            if (active) setDrawn(true);
        })();
        return () => {
            active = false;
            renderTask?.cancel();
            textTask?.cancel();
            page?.cleanup();
        };
    }, [visible, document, number, scale]);

    const box = size ?? placeholder;
    return (
        <div
            ref={ref}
            className="relative bg-white shadow-sheet"
            style={{ width: box.width, height: box.height }}
            aria-label={`Page ${number}`}
        >
            <canvas ref={canvasRef} className="block h-full w-full" />
            {standIn && <StandInPage url={standIn} gone={drawn} />}
            <div ref={textRef} className="textLayer" />
        </div>
    );
}
