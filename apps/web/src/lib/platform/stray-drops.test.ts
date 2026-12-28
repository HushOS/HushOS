import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { stopStrayDrops } from './stray-drops';

/* What the browser does with a drop nobody took is its default, which only a prevented event stops. */
let stop: () => void;
beforeEach(() => {
    stop = stopStrayDrops();
    document.body.innerHTML = `
        <main><p id="page">A page</p></main>
        <input id="name" /><input id="pick" type="file" />
        <div id="editor" contenteditable="true"><p id="line">Text</p></div>
        <div id="read" contenteditable="false">Text</div>`;
});
afterEach(() => stop());

function drag(type: 'dragover' | 'drop', on: string, types: string[]) {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const dataTransfer = { types, dropEffect: 'copy' };
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
    document.getElementById(on)!.dispatchEvent(event);
    return { opens: !event.defaultPrevented, effect: dataTransfer.dropEffect };
}

describe('a file dropped where nothing takes it', () => {
    test('stays out of the browser, over a page, a field or something only read', () => {
        for (const on of ['page', 'name', 'read']) {
            expect(drag('dragover', on, ['Files'])).toEqual({ opens: false, effect: 'none' });
            expect(drag('drop', on, ['Files']).opens).toBe(false);
        }
    });

    test('is still the file button’s own, and an editor hears of it before it is stopped', () => {
        expect(drag('dragover', 'pick', ['Files']).opens).toBe(true);
        expect(drag('drop', 'pick', ['Files']).opens).toBe(true);
        expect(drag('dragover', 'line', ['Files']).effect).toBe('copy');
        expect(drag('drop', 'line', ['Files']).opens).toBe(false);
    });

    test('is not mistaken for text dragged into a field, or a row being moved', () => {
        expect(drag('drop', 'name', ['text/plain']).opens).toBe(true);
        expect(drag('drop', 'name', ['text/uri-list', 'Files']).opens).toBe(true);
        expect(drag('dragover', 'page', ['text/plain'])).toEqual({ opens: true, effect: 'copy' });
    });

    test('is left to what took it', () => {
        const page = document.getElementById('page')!;
        page.addEventListener('dragover', (event) => event.preventDefault());
        expect(drag('dragover', 'page', ['Files']).effect).toBe('copy');
    });
});
