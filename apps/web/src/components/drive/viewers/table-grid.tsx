import { redo, undo } from '@codemirror/commands';
import type { Text } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import {
    ArrowDownToLineIcon,
    ArrowLeftToLineIcon,
    ArrowRightToLineIcon,
    ArrowUpToLineIcon,
    ChevronDownIcon,
    Trash2Icon,
    TriangleAlertIcon,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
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
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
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
    rowAbove: 'Insert row above',
    rowBelow: 'Insert row below',
    deleteRow: 'Delete row',
    columnLeft: 'Insert column left',
    columnRight: 'Insert column right',
    deleteColumn: 'Delete column',
    grid: (name: string) => `Table of ${name}`,
    empty: 'This table has no rows.',
    tooLarge: TOO_LARGE_WORDS,
    formula: FORMULA_WORDS,
};

/* The row numbers' column: not one of the file's. */
const NUMBERS = 'rows';

/* The app's tokens for the grid's own variables, inline: its stylesheet's layer would win over a utility. */
const gridStyle = {
    '--rdg-color': 'var(--foreground)',
    '--rdg-background-color': 'var(--background)',
    '--rdg-header-background-color': 'var(--card)',
    '--rdg-border-color': 'var(--rule)',
    '--rdg-row-hover-background-color': 'var(--hover)',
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
}: {
    initial: string;
    keep: (value: string) => void;
    /* Each value as typed (null once it is kept or dropped): a save or a draft takes it in meanwhile. */
    onType: (value: string | null) => void;
    onClose: RenderEditCellContentProps<number>['onClose'];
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
                    settled.current = true;
                    onType(null);
                    keep(latest.current);
                    onClose(false, true);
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
    readOnly,
    name,
    pendingRef,
    onPending,
}: {
    /* The editor whose text this is. */
    view: EditorView | null;
    /* Its text now: the table is read again after each change. */
    text: Text | null;
    dialect: TableDialect;
    /* Nothing is changed (the restore offer up, Open theirs on its way, a copy that ended the session). */
    readOnly: boolean;
    name: string;
    /* Set to what the open cell editor would change, for the editor's save, draft and close. */
    pendingRef: PendingCell;
    /* The open cell editor's value changed (typed, kept or dropped). */
    onPending: () => void;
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

    /* An edit of the table, made to the editor's text as one change. */
    const apply = useCallback(
        (made: { change: TableChange; doc: TableDoc } | null) => {
            if (!made || !view || readOnly || view.state.readOnly) return false;
            view.dispatch({ changes: made.change, userEvent: 'input.table' });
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
            width: Math.max(44, 16 + String(table.rows).length * 8),
            cellClass: 'text-end text-muted-foreground bg-card',
            renderCell: ({ rowIdx }) => rowIdx + 1,
        };
        const data = Array.from(
            { length: Math.max(table.columns, 1) },
            (_, column): Column<number> => ({
                key: String(column),
                name: columnName(column),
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
                    />
                ),
            }),
        );
        return [numbers, ...data];
    }, [table, readOnly, setCell, typeInto]);

    const dataColumn = (column: CalculatedColumn<number> | undefined) =>
        column && column.key !== NUMBERS ? Number(column.key) : null;

    // Row and column edits act on the active cell's row and column; with none, at the end.
    const doc = table;
    const atRow = active?.row ?? null;
    const atColumn = active?.column ?? null;
    const canEdit = !readOnly && doc !== null;
    /*
     * After a row or column edit from a menu the keyboard goes back to the grid, on the cell the edit
     * made (never to the menu's button, where Enter would open the menu again).
     */
    const moveTo = (row: number, column: number) => {
        const idx = column + 1;
        requestAnimationFrame(() => {
            grid.current?.setActivePosition({ idx, rowIdx: row }, { shouldFocus: true });
            // The grid doesn't focus a cell that was already the active one (a row inserted above it).
            requestAnimationFrame(() =>
                grid.current?.element
                    ?.querySelector<HTMLElement>('[role="gridcell"][tabindex="0"]')
                    ?.focus(),
            );
        });
    };
    const rowEdit = (kind: 'above' | 'below' | 'delete') => {
        if (!doc) return;
        const row = atRow ?? (kind === 'above' ? 0 : doc.rows - 1);
        if (kind === 'delete') {
            if (row < 0 || !apply(doc.removeRow(row))) return;
            if (doc.rows > 1) moveTo(Math.min(row, doc.rows - 2), atColumn ?? 0);
            return;
        }
        const at = kind === 'above' ? Math.max(row, 0) : row + 1;
        if (apply(doc.insertRow(at))) moveTo(at, atColumn ?? 0);
    };
    const columnEdit = (kind: 'left' | 'right' | 'delete') => {
        if (!doc) return;
        const column = atColumn ?? (kind === 'left' ? 0 : Math.max(doc.columns - 1, 0));
        if (kind === 'delete') {
            if (apply(doc.removeColumn(column)))
                moveTo(atRow ?? 0, Math.max(0, Math.min(column, doc.columns - 2)));
            return;
        }
        const at = kind === 'left' ? column : column + 1;
        if (apply(doc.insertColumn(at))) moveTo(atRow ?? 0, at);
    };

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
        <div className="flex min-h-0 flex-1 flex-col" data-table-editor>
            <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-rule px-4 py-2">
                <DropdownMenu>
                    <DropdownMenuTrigger disabled={!canEdit} render={<Button variant="outline" />}>
                        {tableWords.row}
                        <ChevronDownIcon aria-hidden="true" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent className="w-56" finalFocus={false}>
                        <DropdownMenuItem onClick={() => rowEdit('above')}>
                            <ArrowUpToLineIcon aria-hidden="true" />
                            {tableWords.rowAbove}
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => rowEdit('below')}>
                            <ArrowDownToLineIcon aria-hidden="true" />
                            {tableWords.rowBelow}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                            disabled={table.rows === 0}
                            onClick={() => rowEdit('delete')}
                        >
                            <Trash2Icon aria-hidden="true" />
                            {tableWords.deleteRow}
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
                <DropdownMenu>
                    <DropdownMenuTrigger disabled={!canEdit} render={<Button variant="outline" />}>
                        {tableWords.column}
                        <ChevronDownIcon aria-hidden="true" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent className="w-56" finalFocus={false}>
                        <DropdownMenuItem
                            disabled={table.rows === 0}
                            onClick={() => columnEdit('left')}
                        >
                            <ArrowLeftToLineIcon aria-hidden="true" />
                            {tableWords.columnLeft}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                            disabled={table.rows === 0}
                            onClick={() => columnEdit('right')}
                        >
                            <ArrowRightToLineIcon aria-hidden="true" />
                            {tableWords.columnRight}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                            disabled={table.columns === 0}
                            onClick={() => columnEdit('delete')}
                        >
                            <Trash2Icon aria-hidden="true" />
                            {tableWords.deleteColumn}
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
                <span className="min-w-12 font-mono text-[13px] text-muted-foreground tabular-nums">
                    {atRow !== null && atColumn !== null
                        ? `${columnName(atColumn)}${atRow + 1}`
                        : ''}
                </span>
                {looksLikeFormula(activeValue) && (
                    <output className="flex min-w-0 items-center gap-1.5 text-[13px] text-warning">
                        <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
                        <span className="truncate">{tableWords.formula}</span>
                    </output>
                )}
            </div>
            {table.rows === 0 ? (
                <p className="px-6 py-10 text-center text-sm text-muted-foreground">
                    {tableWords.empty}
                </p>
            ) : (
                <div className="min-h-0 flex-1">
                    <DataGrid
                        ref={grid}
                        aria-label={tableWords.grid(name)}
                        columns={columns}
                        rows={rows}
                        rowHeight={32}
                        headerRowHeight={32}
                        style={gridStyle}
                        onActivePositionChange={({ rowIdx, column }) => {
                            const at = dataColumn(column);
                            setActive(
                                rowIdx >= 0 && at !== null ? { row: rowIdx, column: at } : null,
                            );
                        }}
                        onCellKeyDown={(args, event) => {
                            if (args.mode !== 'ACTIVE') return;
                            const mod = event.metaKey || event.ctrlKey;
                            const key = event.key.toLowerCase();
                            // Undo and Redo are the editor's: a table edit is one step of its history.
                            if (mod && (key === 'z' || key === 'y')) {
                                event.preventGridDefault();
                                event.preventDefault();
                                if (view && !readOnly) {
                                    if (key === 'y' || event.shiftKey) redo(view);
                                    else undo(view);
                                }
                                return;
                            }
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
                </div>
            )}
        </div>
    );
}

/* Whether an event came from inside the open cell's editor. */
const isEditing = (target: EventTarget) =>
    target instanceof HTMLElement && target.closest('textarea') !== null;

/* The grid's rows are row numbers: a change of them is never taken (see onCellPaste). */
const ignoreRows = () => {};
