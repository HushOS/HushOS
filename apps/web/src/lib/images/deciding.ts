import { DriveApiError } from '@hushos/drive/api';

/*
 * The image editor's one way from an edit to its save, when who can open the file decides how it goes
 * (docs/editing-design.md, "As built: the photo's details"): one question to the server at a time,
 * which Close, a lock or the next one lets go of. Its answer then does nothing, however late it comes.
 */

/* The server no longer takes the session that asked: nothing that can't be told, but nothing to decide on either. */
const refusesSession = (error: unknown) => error instanceof DriveApiError && error.status === 401;

/* An answer that can't be had is null; a refused session is thrown on. */
export const orUnknown = <T>(answer: Promise<T>): Promise<T | null> =>
    answer.catch((error: unknown) => {
        if (refusesSession(error)) throw error;
        return null;
    });

export class Deciding {
    private asked: object | null = null;

    get pending() {
        return this.asked !== null;
    }

    /*
     * The answer, null when there is none to be had; undefined once let go of: nothing is to be done. Throws when
     * the server refused the session that asked, unless let go of.
     */
    async ask<T>(question: () => Promise<T>): Promise<T | null | undefined> {
        const mine = (this.asked = {});
        try {
            const answer = await orUnknown(question());
            return this.asked === mine ? answer : undefined;
        } catch (refusal) {
            if (this.asked === mine) throw refusal;
            return undefined;
        } finally {
            if (this.asked === mine) this.asked = null;
        }
    }

    /* Whether one was waited for. */
    letGo() {
        const was = this.pending;
        this.asked = null;
        return was;
    }
}
