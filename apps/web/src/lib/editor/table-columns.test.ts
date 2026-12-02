import { history, redo, undo, undoDepth } from '@codemirror/commands';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { expect, test } from 'vitest';
import { columnKeys, columnKeysChange, columnKeysHistory } from '@/lib/editor/table-columns';

/*
 * A column's width goes by its key, so Undo and Redo of a column edit must bring back the keys the
 * table had: one step off, and a width is on another column than the one it was given to. The history
 * drops its oldest steps in bulk once it is past its retention, so how deep it is says nothing about
 * which step is which.
 */

function session() {
    let state = EditorState.create({ doc: 'a,b,c\n', extensions: [history(), columnKeysHistory] });
    const dispatch = (spec: TransactionSpec) => {
        state = state.update(spec).state;
    };
    const run = (command: typeof undo) =>
        command({ state, dispatch: (transaction) => (state = transaction.state) });
    return {
        now: () => ({ keys: columnKeys(state), text: state.doc.toString() }),
        depth: () => undoDepth(state),
        /* An edit of a cell, a step of its own as the table's are. */
        edit: (text: string) =>
            dispatch({ changes: { from: 0, insert: text }, userEvent: 'input.table' }),
        /* A column edit: the text changes with the keys. */
        reshape: (after: string[]) =>
            dispatch({
                changes: { from: 0, insert: `[${after.join('')}]` },
                effects: columnKeysChange.of({ before: columnKeys(state), after }),
                userEvent: 'input.table',
            }),
        undo: () => run(undo),
        redo: () => run(redo),
    };
}

test('a column’s key comes back with the text it went with, past what the history keeps', () => {
    const { now, depth, edit, reshape, undo: back, redo: on } = session();
    const seen: ReturnType<typeof now>[] = [now()];
    const step = (make: () => void) => {
        make();
        seen.push(now());
    };
    // Column edits among cell edits, until the history has dropped its oldest steps, twice over.
    let dropped = 0;
    for (let at = 0; at < 300; at++) {
        const deep = depth();
        step(() =>
            at % 7 === 3
                ? reshape(at % 2 ? [`k${at}`, 'b', 'c'] : ['b', `k${at}`, 'c'])
                : edit(`${at};`),
        );
        if (depth() <= deep) dropped++;
    }
    expect(dropped).toBeGreaterThanOrEqual(2);
    const kept = depth();
    expect(kept).toBeGreaterThanOrEqual(100);
    for (let at = 1; at <= kept; at++) {
        expect(back()).toBe(true);
        expect(now()).toEqual(seen[300 - at]);
    }
    expect(back()).toBe(false);
    for (let at = kept - 1; at >= 0; at--) {
        expect(on()).toBe(true);
        expect(now()).toEqual(seen[300 - at]);
    }
});

test('a step undone and another made in its place leaves only the new one’s keys', () => {
    const { now, edit, reshape, undo: back, redo: on } = session();
    reshape(['b', 'a', 'c']);
    back();
    expect(now()).toEqual({ keys: null, text: 'a,b,c\n' });
    edit('x');
    expect(on()).toBe(false);
    back();
    expect(now().keys).toBeNull();
});
