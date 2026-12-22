/*
 * One list of Drive's keyboard shortcuts, so the command palette and the menus
 * say the same thing. `mod` renders as ⌘ or Ctrl.
 */
export type Shortcut = { id: string; keys: string[]; label: string };

export const shortcuts: Shortcut[] = [
    { id: 'palette', keys: ['Mod', 'K'], label: 'Command palette' },
    { id: 'new-folder', keys: ['Shift', 'N'], label: 'New folder' },
    { id: 'rename', keys: ['F2'], label: 'Rename' },
    { id: 'move', keys: ['M'], label: 'Move' },
    { id: 'copy', keys: ['C'], label: 'Copy' },
    { id: 'download', keys: ['D'], label: 'Download' },
    { id: 'tags', keys: ['T'], label: 'Tags' },
    { id: 'trash', keys: ['Backspace'], label: 'Move to trash' },
    { id: 'open', keys: ['Enter'], label: 'Open' },
    { id: 'select-all', keys: ['Mod', 'A'], label: 'Select all' },
    { id: 'clear', keys: ['Escape'], label: 'Clear selection' },
];

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

export function keyLabel(key: string) {
    switch (key) {
        case 'Mod':
            return isMac ? '⌘' : 'Ctrl';
        case 'Shift':
            return isMac ? '⇧' : 'Shift';
        case 'Alt':
            return isMac ? '⌥' : 'Alt';
        case 'Backspace':
            return isMac ? '⌫' : 'Backspace';
        case 'Enter':
            return isMac ? '↩' : 'Enter';
        case 'Escape':
            return 'Esc';
        default:
            return key;
    }
}

/*
 * Whether a key press lands in a field the person types into. The row Enter hotkeys
 * register with `ignoreInputs: false`, because since @tanstack/hotkeys 0.18 the default
 * also skips Enter on a focused button or link, and a selected row's name is a button
 * whose Enter they handle themselves; this keeps them out of text fields as before.
 */
export function isTyping(target: EventTarget | null) {
    if (target instanceof HTMLInputElement)
        return !['button', 'submit', 'reset'].includes(target.type.toLowerCase());
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
    return target instanceof HTMLElement && target.isContentEditable;
}

/*
 * Whether a key press lands in something open over the page (a dialog, a menu): never the
 * page's to act on, whoever opened it.
 */
export function inLayer(target: EventTarget | null) {
    return (
        target instanceof Element &&
        target.closest('[role=dialog], [role=alertdialog], [role=menu], [role=listbox]') !== null
    );
}
