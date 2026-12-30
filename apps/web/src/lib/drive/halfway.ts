import { RECORD_UNSURE } from '@hushos/drive/trust';

/*
 * What is said where the server stopped answering once `done` of them were made: they stay, and trying again makes
 * them once more. Everything else is said as it is.
 */
export function halfway(error: unknown, done: number, items: number) {
    if (!done || !(error instanceof Error) || error.message !== RECORD_UNSURE) return error;
    const words = `Stopped after ${countText(done)} of ${countText(items)} items. HushOS couldn’t check the rest.`;
    return new Error(words, { cause: error });
}
const countText = (count: number) => count.toLocaleString('en-US');
