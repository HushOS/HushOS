/*
 * The image editor's one way from an edit to its save, when who can open the file decides how it goes
 * (docs/editing-design.md, "As built: the photo's details"): one question to the server at a time,
 * which Close, a lock or the next one lets go of. Its answer then does nothing, however late it comes.
 */
export class Deciding {
    private asked: object | null = null;

    get pending() {
        return this.asked !== null;
    }

    /* The answer, null when there is none to be had; undefined once let go of: nothing is to be done. */
    async ask<T>(question: () => Promise<T>): Promise<T | null | undefined> {
        const mine = (this.asked = {});
        const answer = await question().catch(() => null);
        if (this.asked !== mine) return undefined;
        this.asked = null;
        return answer;
    }

    /* Whether one was waited for. */
    letGo() {
        const was = this.pending;
        this.asked = null;
        return was;
    }
}
