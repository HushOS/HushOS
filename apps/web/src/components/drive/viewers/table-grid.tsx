import { redo, undo } from '@codemirror/commands';
import type { StateEffect, Text } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import {
    ArrowDownIcon,
    ArrowDownToLineIcon,
    ArrowLeftIcon,
    ArrowLeftToLineIcon,
    ArrowRightIcon,
    ArrowRightToLineIcon,
    ArrowUpIcon,
    ArrowUpToLineIcon,
    Columns3Icon,
    Rows3Icon,
    Trash2Icon,
    TriangleAlertIcon,
} from 'lucide-react';
import {
    createContext,
    Fragment,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
    type CSSProperties,
} from 'react';
import {
    DataGrid,
    type CalculatedColumn,
    type Column,
    type DataGridHandle,
    type RenderEditCellContentProps,
} from 'react-data-grid';
import 'react-data-grid/lib/styles.css';
import { Button } from '@/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
} from '@/components/ui/dropdown-menu';
import {
    columnKeys,
    columnKeysChange,
    columnKeysKept,
    newColumnKey,
} from '@/lib/editor/table-columns';
import type { TextFormat } from '@/lib/editor/text-edit';
import { cn } from '@/lib/utils';
import { boundaryAt, boundaryStart } from '@/lib/editor/table-place';
import {
    handleProps,
    layoutOf,
    ROW_HEIGHT,
    TableHandles,
    type Axis,
} from '@/components/drive/viewers/table-handles';
import {
    columnName,
    FORMULA_WORDS,
    looksLikeFormula,
    TABLE_MAX_COLUMNS,
    TABLE_MAX_ROWS,
    tableFits,
    TableDoc,
    TOO_LARGE_WORDS,
    type TableChange,
    type TableDialect,
} from '@/lib/editor/table-edit';

/*
 * The Table tab (docs/editing-design.md section 1, "Tables: CSV and TSV"): the editor's text read as
 * a grid. The text stays CodeMirror's, under the grid: every edit here is a change to it (one
 * transaction, `input.table`), so saving, Save on top and the other stale choices, drafts and Undo
 * are the text editor's, unchanged, and the Text tab always shows the same bytes. The model is ours
 * (lib/editor/table-edit.ts, rows of raw cell text); react-data-grid only draws it: rows and
 * columns virtualised, so only the cells on screen are rendered, and the ARIA grid pattern with its
 * keyboard (arrows, Home and End, Page Up and Down, Enter or F2 or typing to edit).
 *
 * Part of the editor's fixed set (editorAssets in text-editor.tsx): fetched with the first Edit of any
 * file, never only for a table, so what a device fetched says only that someone edits.
 */

export const tableWords = {
    table: 'Table',
    text: 'Text',
    row: 'Row',
    column: 'Column',
    insertRow: 'Insert row',
    insertColumn: 'Insert column',
    rowAbove: 'Insert row above',
    rowBelow: 'Insert row below',
    rowUp: 'Move row up',
    rowDown: 'Move row down',
    deleteRow: 'Delete row',
    columnLeft: 'Insert column left',
    columnRight: 'Insert column right',
    moveLeft: 'Move column left',
    moveRight: 'Move column right',
    deleteColumn: 'Delete column',
    rowMenu: (row: string) => `Row ${row}`,
    columnMenu: (column: string) => `Column ${column}`,
    grid: (name: string) => `Table of ${name}`,
    empty: 'This table has no rows.',
    tooLarge: TOO_LARGE_WORDS,
    formula: FORMULA_WORDS,
};

/* The cell the person is in, as the corner names it. */
const Reference = createContext('');
/* The corner over the row numbers: where spreadsheets say which cell it is (the grid tells a screen reader itself). */
function Corner() {
    return (
        <span
            aria-hidden="true"
            data-table-reference
            className="block truncate px-1 text-center font-mono text-xs font-normal text-muted-foreground tabular-nums"
        >
            {useContext(Reference)}
        </span>
    );
}

/* The row numbers' column: not one of the file's. */
const NUMBERS = 'rows';

/* The app's tokens for the grid's own variables, inline: its stylesheet's layer would win over a utility. */
const gridStyle = {
    '--rdg-color': 'var(--foreground)',
    '--rdg-background-color': 'var(--background)',
    '--rdg-header-background-color': 'var(--card)',
    '--rdg-border-color': 'var(--rule)',
    // Solid, as the row numbers take it too, and the cells scroll under them.
    '--rdg-row-hover-background-color':
        'color-mix(in oklab, var(--foreground) 6%, var(--background))',
    '--rdg-selection-color': 'var(--ring)',
    '--rdg-font-size': '13px',
    '--rdg-frozen-column-shadow-color': 'transparent',
    blockSize: '100%',
    fontVariantNumeric: 'tabular-nums',
} as CSSProperties;

/*
 * A cell's editor: a text area, so a value may hold line breaks (Shift or Alt+Enter). Enter keeps
 * it, Escape drops it; leaving it any other way (Tab, a click elsewhere, the grid scrolling it away)
 * keeps what was typed.
 */
function CellEditor({
    initial,
    keep,
    onType,
    onClose,
    settleRef,
}: {
    initial: string;
    keep: (value: string) => void;
    /* Each value as typed (null once it is kept or dropped): a save or a draft takes it in meanwhile. */
    onType: (value: string | null) => void;
    onClose: RenderEditCellContentProps<number>['onClose'];
    /* Set to what keeps the value and closes the editor, as Enter does: a row or column edit asks it first. */
    settleRef: { current: (() => void) | null };
}) {
    const [value, setValue] = useState(initial);
    const latest = useRef(value);
    const settled = useRef(false);
    const area = useRef<HTMLTextAreaElement>(null);
    // Its value chosen once, as it opens: a key typed on the cell replaces it, and typing goes on from there.
    useEffect(() => area.current?.select(), []);
    const keeping = useRef(keep);
    useEffect(() => {
        keeping.current = keep;
    });
    const typing = useRef(onType);
    useEffect(() => {
        typing.current = onType;
    });
    useEffect(() => {
        // Closed by the grid (Tab, a click outside, scrolled away): what was typed is kept.
        return () => {
            typing.current(null);
            if (!settled.current) keeping.current(latest.current);
        };
    }, []);
    const finish = () => {
        if (settled.current) return;
        settled.current = true;
        onType(null);
        keep(latest.current);
        onClose(false, true);
    };
    const finishing = useRef(finish);
    useEffect(() => {
        finishing.current = finish;
    });
    useEffect(() => {
        const now = () => finishing.current();
        settleRef.current = now;
        return () => {
            if (settleRef.current === now) settleRef.current = null;
        };
    }, [settleRef]);
    const type = (next: string) => {
        latest.current = next;
        setValue(next);
        onType(next);
    };
    return (
        <textarea
            // oxlint-disable-next-line jsx-a11y/no-autofocus -- the grid opens it to be typed into
            autoFocus
            ref={area}
            aria-label="Cell value"
            value={value}
            rows={1}
            spellCheck={false}
            className="block size-full resize-none bg-background px-2 py-[7px] text-[13px] leading-[18px] text-foreground outline-2 -outline-offset-2 outline-ring"
            onChange={(event) => type(event.target.value)}
            onKeyDown={(event) => {
                // An input method composing (Enter picks a candidate, Escape cancels it): its keys are
                // its own, never the grid's, and nothing stops its default.
                if (event.nativeEvent.isComposing || event.keyCode === 229) {
                    event.stopPropagation();
                    return;
                }
                // Shift or Alt+Enter is a line break in the cell, never the grid's Enter (which closes it).
                if (event.key === 'Enter' && (event.shiftKey || event.altKey)) {
                    event.preventDefault();
                    event.stopPropagation();
                    const target = event.currentTarget;
                    const [from, to] = [target.selectionStart, target.selectionEnd];
                    const next = latest.current.slice(0, from) + '\n' + latest.current.slice(to);
                    type(next);
                    requestAnimationFrame(() => target.setSelectionRange(from + 1, from + 1));
                } else if (event.key === 'Enter') {
                    event.preventDefault();
                    event.stopPropagation();
                    finish();
                } else if (event.key === 'Escape') {
                    event.preventDefault();
                    event.stopPropagation();
                    settled.current = true;
                    onType(null);
                    onClose(false, true);
                }
            }}
        />
    );
}

/*
 * The table of each text read, by CodeMirror's text (a change is a new one): an edit made here hands
 * its own table over, and no text is read twice.
 */
const tables = new WeakMap<Text, { dialect: TableDialect; table: TableDoc }>();
function tableOf(text: Text, dialect: TableDialect) {
    const known = tables.get(text);
    if (known?.dialect === dialect) return known.table;
    const table = new TableDoc(text.toString(), dialect);
    tables.set(text, { dialect, table });
    return table;
}

/*
 * The table of a text, or null when it is past the Table tab's limits: counted first without indexing
 * it (tableFits), so a text grown to millions of rows or a row of hundreds of thousands of cells is
 * never laid out as columns.
 */
function shownTable(text: Text, dialect: TableDialect) {
    const known = tables.get(text);
    if (known?.dialect === dialect) {
        const { table } = known;
        return table.rows <= TABLE_MAX_ROWS && table.columns <= TABLE_MAX_COLUMNS ? table : null;
    }
    return tableFits(text.toString(), dialect) ? tableOf(text, dialect) : null;
}

/* A cell's value being typed, not yet kept: what a save, a draft or a close takes in meanwhile. */
export type PendingCell = { current: (() => TableChange | null) | null };

export function TableGrid({
    view,
    text,
    dialect,
    format,
    readOnly,
    name,
    pendingRef,
    onPending,
    onRefused,
}: {
    /* The editor whose text this is. */
    view: EditorView | null;
    /* Its text now: the table is read again after each change. */
    text: Text | null;
    dialect: TableDialect;
    /* How the session writes the file: its encoding and line breaks. */
    format: TextFormat;
    /* Nothing is changed (the restore offer up, Open theirs on its way, a copy that ended the session). */
    readOnly: boolean;
    name: string;
    /* Set to what the open cell editor would change, for the editor's save, draft and close. */
    pendingRef: PendingCell;
    /* The open cell editor's value changed (typed, kept or dropped). */
    onPending: () => void;
    /* A row or column of `text` can't be moved where it was asked to (rowMoveFits, columnMoveFits): nothing of it was changed. */
    onRefused: (text: Text) => void;
}) {
    const table = useMemo(() => (text ? shownTable(text, dialect) : null), [text, dialect]);
    const tooLarge = text !== null && table === null;
    /* The cell being typed into and its value, until it is kept or dropped. */
    const typed = useRef<{ row: number; column: number; value: string } | null>(null);
    useEffect(() => {
        pendingRef.current = () => {
            const cell = typed.current;
            if (!cell || !view || readOnly || view.state.readOnly) return null;
            return (
                tableOf(view.state.doc, dialect).set(cell.row, cell.column, cell.value)?.change ??
                null
            );
        };
        return () => {
            pendingRef.current = null;
        };
    }, [pendingRef, view, readOnly, dialect]);
    const typedRef = useRef(onPending);
    useEffect(() => {
        typedRef.current = onPending;
    });
    const typeInto = useCallback((row: number, column: number, value: string | null) => {
        typed.current = value === null ? null : { row, column, value };
        typedRef.current();
    }, []);

    const grid = useRef<DataGridHandle>(null);
    const [active, setActive] = useState<{ row: number; column: number } | null>(null);
    /* The last cell of the file's the person was in, while a row number or a column letter has the keyboard. */
    const last = useRef<{ row: number; column: number } | null>(null);
    /* Keeps the cell being typed into and closes its editor (CellEditor). */
    const settleRef = useRef<(() => void) | null>(null);
    const firstRow = useRef<HTMLButtonElement>(null);
    const root = useRef<HTMLDivElement>(null);

    /* An edit of the table, made to the editor's text as one change. */
    const apply = useCallback(
        (
            made: { change: TableChange; doc: TableDoc } | null,
            effects: StateEffect<unknown>[] = [],
        ) => {
            if (!made || !view || readOnly || view.state.readOnly) return false;
            view.dispatch({ changes: made.change, effects, userEvent: 'input.table' });
            tables.set(view.state.doc, { dialect, table: made.doc });
            return true;
        },
        [view, readOnly, dialect],
    );
    /* A cell's new value, against the text as it is when it lands (an editor closing late included). */
    const setCell = useCallback(
        (row: number, column: number, value: string) => {
            if (view) apply(tableOf(view.state.doc, dialect).set(row, column, value));
        },
        [apply, view, dialect],
    );

    /* Each column's key in the grid, which its width goes by: the editor's, with its history (table-columns.ts). */
    const keyed = view && table ? columnKeys(view.state, Math.max(table.columns, 1)) : [];
    // The same keys are the same columns: one string to know them by, so nothing is drawn again for them.
    const keys = keyed.join(' ');

    const rows = useMemo(
        () => Array.from({ length: table?.rows ?? 0 }, (_, index) => index),
        [table?.rows],
    );
    const columns = useMemo((): Column<number>[] => {
        if (!table) return [];
        const numbers: Column<number> = {
            key: NUMBERS,
            name: '',
            frozen: true,
            resizable: false,
            width: Math.max(48, 24 + String(table.rows).length * 8),
            headerCellClass: 'p-0!',
            renderHeaderCell: () => <Corner />,
            cellClass: cn('bg-card text-end text-muted-foreground', !readOnly && 'p-0!'),
            renderCell: ({ rowIdx, tabIndex }) =>
                readOnly ? (
                    rowIdx + 1
                ) : (
                    <button
                        type="button"
                        tabIndex={tabIndex}
                        aria-haspopup="menu"
                        className={cn(handleClass, 'text-end')}
                        {...handleProps('row', rowIdx)}
                    >
                        {rowIdx + 1}
                    </button>
                ),
        };
        const keyed = keys.split(' ');
        const data = Array.from(
            { length: Math.max(table.columns, 1) },
            (_, column): Column<number> => ({
                key: keyed[column]!,
                name: columnName(column),
                headerCellClass: readOnly ? undefined : 'p-0!',
                renderHeaderCell: ({ tabIndex }) =>
                    readOnly ? (
                        columnName(column)
                    ) : (
                        <button
                            type="button"
                            tabIndex={tabIndex}
                            aria-haspopup="menu"
                            className={cn(handleClass, 'text-start font-bold')}
                            {...handleProps('column', column)}
                        >
                            {columnName(column)}
                        </button>
                    ),
                width: 160,
                minWidth: 48,
                resizable: true,
                editable: !readOnly,
                cellClass: (row) => (column >= table.width(row) ? 'bg-foreground/4' : undefined),
                renderCell: ({ row }) => {
                    if (column >= table.width(row)) return null;
                    const value = table.value(row, column);
                    const shown = value.includes('\n') ? value.replaceAll('\n', ' ↵ ') : value;
                    if (!looksLikeFormula(value)) return shown;
                    return (
                        <span
                            className="flex min-w-0 items-center gap-1.5"
                            title={tableWords.formula}
                        >
                            <TriangleAlertIcon
                                aria-hidden="true"
                                className="size-3.5 shrink-0 text-warning"
                            />
                            <span className="truncate">{shown}</span>
                            <span className="sr-only">{tableWords.formula}</span>
                        </span>
                    );
                },
                renderEditCell: ({ row, onClose }) => (
                    <CellEditor
                        initial={table.value(row, column)}
                        keep={(value) => setCell(row, column, value)}
                        onType={(value) => typeInto(row, column, value)}
                        onClose={onClose}
                        settleRef={settleRef}
                    />
                ),
            }),
        );
        return [numbers, ...data];
    }, [table, readOnly, keys, setCell, typeInto]);

    const dataColumn = (column: CalculatedColumn<number> | undefined) =>
        column && column.key !== NUMBERS ? column.idx - 1 : null;

    const atRow = active?.row ?? null;
    const atColumn = active?.column ?? null;
    const canEdit = !readOnly && table !== null;
    /*
     * After a row or column edit the keyboard goes back to the grid, on the row or column the edit made
     * or moved: in the cell's own other place, or the one the person was last in while it shows, else the
     * first that does (so the grid never jumps sideways for a row). Always a cell of the table as the edit
     * left it, which may be narrower or shorter than the one that place was in.
     */
    const goTo = (axis: Axis, at: number, other: number | null) => {
        const element = grid.current?.element;
        const across: Axis = axis === 'row' ? 'column' : 'row';
        let beside = other ?? last.current?.[across] ?? 0;
        if (element && other === null) {
            const { ends, origin, from, to } = layoutOf(element, rows.length)[across];
            const shows = (index: number) =>
                boundaryStart(ends, index) >= from - origin - 1 &&
                boundaryStart(ends, index + 1) <= to - origin + 1;
            if (beside >= ends.length || !shows(beside)) {
                const near = boundaryAt(ends, from - origin);
                const first = boundaryStart(ends, near) < from - origin - 1 ? near + 1 : near;
                beside = Math.min(first, ends.length - 1);
            }
        }
        const now = view && shownTable(view.state.doc, dialect);
        if (!now) return;
        const [row, column] = axis === 'row' ? [at, beside] : [beside, at];
        const cell = {
            row: Math.max(0, Math.min(row, now.rows - 1)),
            column: Math.max(0, Math.min(column, now.columns - 1)),
        };
        requestAnimationFrame(() => {
            grid.current?.setActivePosition(
                { idx: cell.column + 1, rowIdx: cell.row },
                { shouldFocus: true },
            );
            // The grid doesn't focus a cell that was already the active one (a row inserted above it).
            requestAnimationFrame(() =>
                grid.current?.element
                    ?.querySelector<HTMLElement>('[role="gridcell"][tabindex="0"]')
                    ?.focus(),
            );
        });
    };
    /* The table as its text is now, the cell being typed into kept first: what a row or column edit is made to. */
    const current = () => {
        if (!canEdit || !view || view.state.readOnly) return null;
        settleRef.current?.();
        return tableOf(view.state.doc, dialect);
    };
    /* What a column edit does to the columns' keys, in its own transaction: nothing for a row's. */
    const reshaping = (axis: Axis, count: number, change: (keys: string[]) => void) => {
        if (axis === 'row' || !view) return [];
        const after = columnKeys(view.state, count);
        change(after);
        return [columnKeysChange.of({ before: columnKeysKept(view.state), after })];
    };
    const insert = (axis: Axis, at: number, other: number | null = null) => {
        const doc = current();
        if (!doc) return;
        const keyed = reshaping(axis, doc.columns, (list) => list.splice(at, 0, newColumnKey()));
        if (apply(axis === 'row' ? doc.insertRow(at) : doc.insertColumn(at), keyed))
            goTo(axis, at, other);
    };
    const move = (axis: Axis, from: number, to: number, other: number | null = null) => {
        const doc = current();
        if (!doc) return;
        // Said where the editor says what a save couldn't do; the keyboard stays with the row or column.
        const file = { format, dialect };
        const fits =
            axis === 'row' ? doc.rowMoveFits(from, to, file) : doc.columnMoveFits(from, to, file);
        if (view && !fits) return onRefused(view.state.doc);
        const keyed = reshaping(axis, doc.columns, (list) =>
            list.splice(to, 0, ...list.splice(from, 1)),
        );
        apply(axis === 'row' ? doc.moveRow(from, to) : doc.moveColumn(from, to), keyed);
        // Past one the same, nothing changes, and the keyboard still goes on to it.
        goTo(axis, to, other);
    };
    const remove = (axis: Axis, at: number, other: number | null = null) => {
        const doc = current();
        if (!doc) return;
        const keyed = reshaping(axis, doc.columns, (list) => list.splice(at, 1));
        if (!apply(axis === 'row' ? doc.removeRow(at) : doc.removeColumn(at), keyed)) return;
        const left = (axis === 'row' ? doc.rows : doc.columns) - 1;
        // The last row gone: the button that adds one is all there is.
        if (axis === 'row' && left === 0) requestAnimationFrame(() => firstRow.current?.focus());
        else goTo(axis, Math.max(0, Math.min(at, left - 1)), other);
    };
    /* Undo and Redo are the editor's: a table edit is one step of its history. */
    const history = (redoing: boolean) => {
        if (!view || !canEdit) return;
        if (!(redoing ? redo : undo)(view)) return;
        // What had the keyboard may be gone with it (a row taken back, a column drawn anew): the cell there now.
        const now = shownTable(view.state.doc, dialect);
        if (!now) return;
        const { rows: height, columns: width } = now;
        const { row, column } = last.current ?? { row: 0, column: 0 };
        // The next key is the table's until then: Undo pressed again at once isn't lost with the cell.
        queueMicrotask(() => {
            if (!root.current?.contains(document.activeElement)) root.current?.focus();
        });
        requestAnimationFrame(() => {
            if (grid.current?.element?.contains(document.activeElement)) return;
            if (height === 0) firstRow.current?.focus();
            else goTo('row', Math.min(row, height - 1), Math.max(0, Math.min(column, width - 1)));
        });
    };

    /* The menu of a row, a column or a cell (both): where it opened, kept while it closes. */
    const [menu, setMenu] = useState<(Place & { open: boolean; at: DOMRect }) | null>(null);
    const openMenu = (place: Place, at: DOMRect) => setMenu({ ...place, open: true, at });

    if (tooLarge)
        return (
            <p className="px-6 py-10 text-center text-sm text-muted-foreground">
                {tableWords.tooLarge}
            </p>
        );
    if (!table) return null;
    const activeValue =
        atRow !== null && atColumn !== null && atColumn < table.width(atRow)
            ? table.value(atRow, atColumn)
            : '';
    return (
        // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- what the grid's cells, and the button of an empty one, pass up
        <div
            ref={root}
            tabIndex={-1}
            // No wider than its room: a wide table scrolls sideways inside it.
            className="flex min-h-0 min-w-0 flex-1 flex-col outline-none"
            data-table-editor
            onKeyDown={(event) => {
                const key = event.key.toLowerCase();
                if (!(event.metaKey || event.ctrlKey) || (key !== 'z' && key !== 'y')) return;
                // In a cell being typed into they are the text area's own.
                if (isEditing(event.target)) return;
                event.preventDefault();
                history(key === 'y' || event.shiftKey);
            }}
        >
            {table.rows === 0 ? (
                <div className="flex flex-col items-center gap-4 px-6 py-10 text-center text-sm text-muted-foreground">
                    <p>{tableWords.empty}</p>
                    {canEdit && (
                        <Button
                            ref={firstRow}
                            variant="outline"
                            className="text-foreground"
                            onClick={() => insert('row', 0)}
                        >
                            {tableWords.insertRow}
                        </Button>
                    )}
                </div>
            ) : (
                // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- what the grid's own cells pass up
                <div
                    className="flex min-h-0 flex-1 flex-col"
                    onKeyDown={(event) => {
                        const place = placeOf(event.target);
                        if (!place || !canEdit) return;
                        if (event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey))
                            return;
                        event.preventDefault();
                        openMenu(place, place.cell.getBoundingClientRect());
                    }}
                    onContextMenu={(event) => {
                        const place = placeOf(event.target);
                        if (!place || !canEdit) return;
                        event.preventDefault();
                        openMenu(place, new DOMRect(event.clientX, event.clientY));
                    }}
                >
                    <TableHandles
                        grid={grid}
                        rows={table.rows}
                        disabled={!canEdit}
                        version={table}
                        words={{ row: tableWords.insertRow, column: tableWords.insertColumn }}
                        onInsert={insert}
                        onMove={move}
                        onMenu={(axis, index, handle) =>
                            openMenu(
                                {
                                    row: axis === 'row' ? index : null,
                                    column: axis === 'column' ? index : null,
                                },
                                handle.getBoundingClientRect(),
                            )
                        }
                    >
                        <Reference
                            value={active ? `${columnName(active.column)}${active.row + 1}` : ''}
                        >
                            <DataGrid
                                ref={grid}
                                aria-label={tableWords.grid(name)}
                                columns={columns}
                                rows={rows}
                                rowHeight={ROW_HEIGHT}
                                headerRowHeight={ROW_HEIGHT}
                                style={gridStyle}
                                onActivePositionChange={({ rowIdx, column }) => {
                                    const at = dataColumn(column);
                                    const cell =
                                        rowIdx >= 0 && at !== null
                                            ? { row: rowIdx, column: at }
                                            : null;
                                    if (cell) last.current = cell;
                                    setActive(cell);
                                }}
                                onCellKeyDown={(args, event) => {
                                    if (args.mode !== 'ACTIVE') return;
                                    // Tab leaves the grid, as the text editor's does: the keyboard never gets stuck in it.
                                    if (event.key === 'Tab') {
                                        event.preventGridDefault();
                                        return;
                                    }
                                    const column = dataColumn(args.column);
                                    if (
                                        (event.key === 'Delete' || event.key === 'Backspace') &&
                                        column !== null
                                    ) {
                                        event.preventGridDefault();
                                        event.preventDefault();
                                        setCell(args.rowIdx, column, '');
                                    }
                                }}
                                onCellCopy={({ row, column }, event) => {
                                    const at = dataColumn(column);
                                    // Inside the cell's editor a copy is the browser's, of what is selected there.
                                    if (at === null || isEditing(event.target)) return;
                                    event.clipboardData.setData('text/plain', table.value(row, at));
                                    event.preventDefault();
                                }}
                                onCellPaste={({ row, column }, event) => {
                                    const at = dataColumn(column);
                                    // Inside the cell's editor a paste is the text area's own.
                                    if (at === null || isEditing(event.target)) return row;
                                    event.preventDefault();
                                    setCell(row, at, event.clipboardData.getData('text/plain'));
                                    return row;
                                }}
                                // The grid hands a paste to onCellPaste only with this, its change contract; the
                                // rows themselves never change (they are row numbers), so there is nothing to take.
                                onRowsChange={ignoreRows}
                            />
                        </Reference>
                    </TableHandles>
                </div>
            )}
            {looksLikeFormula(activeValue) && (
                // Under the grid, and only for such a cell: nothing above it moves.
                <output className="flex shrink-0 items-center gap-1.5 border-t border-rule bg-card px-3 py-2 text-[13px] text-warning">
                    <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
                    <span className="min-w-0">{tableWords.formula}</span>
                </output>
            )}
            <DropdownMenu
                open={menu?.open ?? false}
                onOpenChange={(open) => !open && setMenu((was) => was && { ...was, open })}
            >
                {menu && (
                    <DropdownMenuContent
                        className="w-56"
                        aria-label={menuName(menu)}
                        anchor={{ getBoundingClientRect: () => menu.at }}
                        // Back to the cell the grid has the keyboard on, the one an edit went to included.
                        finalFocus={() =>
                            grid.current?.element?.querySelector<HTMLElement>(
                                '[role="row"] [tabindex="0"]',
                            ) ?? false
                        }
                        // The menu key let go over its own menu opens no other.
                        onContextMenu={(event) => event.preventDefault()}
                    >
                        {(['row', 'column'] as const).map((axis) => {
                            const at = menu[axis];
                            if (at === null) return null;
                            const items = (
                                <EditItems
                                    axis={axis}
                                    at={at}
                                    count={axis === 'row' ? table.rows : Math.max(table.columns, 1)}
                                    other={menu[axis === 'row' ? 'column' : 'row']}
                                    edit={{ insert, move, remove }}
                                />
                            );
                            // A row number's and a column letter's menu are its edits; a cell has both, one inside each.
                            if (menu.row === null || menu.column === null)
                                return <Fragment key={axis}>{items}</Fragment>;
                            return (
                                <DropdownMenuSub key={axis}>
                                    <DropdownMenuSubTrigger>
                                        {axis === 'row' ? (
                                            <Rows3Icon aria-hidden="true" />
                                        ) : (
                                            <Columns3Icon aria-hidden="true" />
                                        )}
                                        {tableWords[axis]}
                                    </DropdownMenuSubTrigger>
                                    <DropdownMenuSubContent className="w-56">
                                        {items}
                                    </DropdownMenuSubContent>
                                </DropdownMenuSub>
                            );
                        })}
                    </DropdownMenuContent>
                )}
            </DropdownMenu>
        </div>
    );
}

/* A row (its number), a column (its letter), or a cell of both. */
type Place = { row: number | null; column: number | null };

/* The cell, row number or column letter an event came from, or null for the corner and a cell being typed into. */
function placeOf(target: EventTarget) {
    if (!(target instanceof HTMLElement) || isEditing(target)) return null;
    const cell = target.closest<HTMLElement>('[role="gridcell"], [role="columnheader"]');
    const row = cell?.closest('[role="row"]');
    if (!cell || !row) return null;
    // The grid counts its header as the first row and the row numbers as the first column, from 1.
    const at = {
        cell,
        row: cell.role === 'columnheader' ? null : Number(row.ariaRowIndex) - 2,
        column: cell.ariaColIndex === '1' ? null : Number(cell.ariaColIndex) - 2,
    };
    return at.row === null && at.column === null ? null : at;
}

const menuName = ({ row, column }: Place) => {
    if (row === null) return tableWords.columnMenu(columnName(column ?? 0));
    return column === null
        ? tableWords.rowMenu(String(row + 1))
        : `${columnName(column)}${row + 1}`;
};

type Edit = (axis: Axis, at: number, other: number | null) => void;

/* A row's or a column's five edits, as menu items. */
function EditItems({
    axis,
    at,
    count,
    other,
    edit,
}: {
    axis: Axis;
    at: number;
    count: number;
    /* The cell's other place, when the menu is a cell's. */
    other: number | null;
    edit: {
        insert: Edit;
        remove: Edit;
        move: (axis: Axis, from: number, to: number, other: number | null) => void;
    };
}) {
    const row = axis === 'row';
    const [InsertBefore, InsertAfter] = row
        ? [ArrowUpToLineIcon, ArrowDownToLineIcon]
        : [ArrowLeftToLineIcon, ArrowRightToLineIcon];
    const [MoveBack, MoveOn] = row ? [ArrowUpIcon, ArrowDownIcon] : [ArrowLeftIcon, ArrowRightIcon];
    return (
        <>
            <DropdownMenuItem onClick={() => edit.insert(axis, at, other)}>
                <InsertBefore aria-hidden="true" />
                {row ? tableWords.rowAbove : tableWords.columnLeft}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => edit.insert(axis, at + 1, other)}>
                <InsertAfter aria-hidden="true" />
                {row ? tableWords.rowBelow : tableWords.columnRight}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
                disabled={at === 0}
                onClick={() => edit.move(axis, at, at - 1, other)}
            >
                <MoveBack aria-hidden="true" />
                {row ? tableWords.rowUp : tableWords.moveLeft}
            </DropdownMenuItem>
            <DropdownMenuItem
                disabled={at >= count - 1}
                onClick={() => edit.move(axis, at, at + 1, other)}
            >
                <MoveOn aria-hidden="true" />
                {row ? tableWords.rowDown : tableWords.moveRight}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={() => edit.remove(axis, at, other)}>
                <Trash2Icon aria-hidden="true" />
                {row ? tableWords.deleteRow : tableWords.deleteColumn}
            </DropdownMenuItem>
        </>
    );
}

/* A row number or a column letter: a click opens its menu, a drag moves it (table-handles.tsx). */
const handleClass =
    'block size-full cursor-grab touch-manipulation px-2 outline-none select-none [-webkit-touch-callout:none] hover:bg-hover';

/* Whether an event came from inside the open cell's editor. */
const isEditing = (target: EventTarget) =>
    target instanceof HTMLElement && target.closest('textarea') !== null;

/* The grid's rows are row numbers: a change of them is never taken (see onCellPaste). */
const ignoreRows = () => {};
