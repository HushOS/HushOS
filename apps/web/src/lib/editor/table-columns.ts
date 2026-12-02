import { invertedEffects } from '@codemirror/commands';
import { StateEffect, StateField, type EditorState } from '@codemirror/state';

/*
 * Which column of the Table tab's grid is which, through the editor's history. The grid keeps the width
 * a column was given by its key, so a moved column takes its key along and an added one gets its own:
 * the edit's transaction carries the new keys as an effect, and the effect's inverse is part of what
 * the history undoes and redoes with the text. Whatever the history drops or keeps, a step that
 * brings a table back brings back the keys it had.
 */

/* The keys as they were before and are after; null until a column is first moved, added or removed. */
export const columnKeysChange = StateEffect.define<{
    before: readonly string[] | null;
    after: readonly string[] | null;
}>();

const field = StateField.define<readonly string[] | null>({
    create: () => null,
    update(keys, transaction) {
        for (const effect of transaction.effects)
            if (effect.is(columnKeysChange)) keys = effect.value.after;
        return keys;
    },
});

/* Part of the editor's own extensions, beside its history. */
export const columnKeysHistory = [
    field,
    invertedEffects.of((transaction) =>
        transaction.effects
            .filter((effect) => effect.is(columnKeysChange))
            .map(({ value }) => columnKeysChange.of({ before: value.after, after: value.before }))
            .reverse(),
    ),
];

/* The grid's column keys as the text is now. */
export const columnKeys = (state: EditorState) => state.field(field, false) ?? null;
