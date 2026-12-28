/*
 * A file dropped where nothing takes it is opened by the browser in place of the app, with whatever
 * was unfinished on the page. While this runs such a drop does nothing. What takes files does so
 * before the window hears of them, and a field keeps the text dragged into it.
 */
const TEXT = ['text/plain', 'text/html', 'text/uri-list'];

function stray(event: DragEvent) {
    const { dataTransfer, target } = event;
    if (event.defaultPrevented || !dataTransfer?.types.includes('Files')) return;
    if (target instanceof Element) {
        // The browser's own file button takes files itself.
        if (target.closest('input[type=file]')) return;
        const editor = target.closest('[contenteditable]:not([contenteditable=false])');
        // A picture dragged from a page is text to a field, though it comes with a file too.
        const written = editor ?? target.closest('input, textarea');
        if (written && dataTransfer.types.some((type) => TEXT.includes(type))) return;
        // An editor answers for a file at the drop alone (CodeMirror): told no before, it never hears of it.
        if (editor && event.type !== 'drop') return;
    }
    event.preventDefault();
    if (event.type !== 'drop') dataTransfer.dropEffect = 'none';
}

export function stopStrayDrops() {
    const events = ['dragenter', 'dragover', 'drop'] as const;
    for (const type of events) window.addEventListener(type, stray);
    return () => {
        for (const type of events) window.removeEventListener(type, stray);
    };
}
