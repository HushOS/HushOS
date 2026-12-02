import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import {
    columnName,
    decodedAsIs,
    encodeTable,
    looksLikeFormula,
    openTable,
    restoredTable,
    TABLE_MAX_COLUMNS,
    tableFits,
    TableDoc,
    type TableChange,
    type TableDialect,
} from '@/lib/editor/table-edit';
import { openText, TEXT_EDIT_LIMIT, type TextFormat } from '@/lib/editor/text-edit';

/*
 * The table editor's model, held to the core's (crates/hushos-core/fixtures/table-edit-cases.json,
 * crates/hushos-core/tests/table_edit.rs): a case that differs is a file one client opens as
 * another table than the phones do, or saves with bytes changed that nobody touched.
 */

type Part = { hex?: string; utf8?: string; repeat?: number };
type Expected = {
    delimiter: string;
    quote: string;
    recordBreak: string;
    cellBreak: string;
    breaksKept: boolean;
    byName: boolean;
    fits: boolean;
    rows: number;
    columns: number;
};
const cases = JSON.parse(
    readFileSync(
        join(
            import.meta.dirname,
            '../../../../../crates/hushos-core/fixtures/table-edit-cases.json',
        ),
        'utf8',
    ),
) as {
    open: {
        name: string;
        file: string;
        mime?: string;
        bytes: Part[];
        withinMs?: number;
        table: Expected | null;
    }[];
    cells: {
        name: string;
        text: string;
        delimiter?: string;
        quote?: string;
        rows: string[][];
        columns: number;
        formulas?: [number, number][];
    }[];
    formulas: { value: string; formula: boolean }[];
    edits: {
        name: string;
        text: string;
        delimiter: string;
        quote: string;
        op: string;
        args: (number | string)[];
        change: TableChange | null;
        after: string;
    }[];
    saves: {
        name: string;
        file: string;
        bytes: Part[];
        ops: (number | string)[][];
        saved: Part[];
    }[];
    fits: {
        name: string;
        text: { text: string; repeat?: number }[];
        delimiter: string;
        quote: string;
        maxColumns: number;
        fits: boolean;
    }[];
    columnMoves: MoveCase[];
    rowMoves: MoveCase[];
    moves: { characters: string[]; length: number; changes: number; digest: string };
};

type MoveCase = {
    name: string;
    text: { text: string; repeat?: number }[];
    args: [number, number];
    file: Pick<TextFormat, 'encoding' | 'lineEnding'> &
        Pick<TableDialect, 'recordBreak' | 'cellBreak' | 'breaksKept'>;
    fits: boolean;
    textFits: boolean;
    bytes: number | null;
    saved: number | null;
};

const utf8 = (text: string) => new TextEncoder().encode(text).length;
const textOf = (c: MoveCase) => c.text.map((part) => part.text.repeat(part.repeat ?? 1)).join('');
const fileOf = ({ file: { encoding, lineEnding, ...breaks } }: MoveCase) => ({
    format: { encoding, lineEnding, mixed: false },
    dialect: { ...dialectOf(), ...breaks },
});

function bytesOf(parts: Part[]) {
    const pieces = parts.map((part) => {
        const one =
            part.hex !== undefined
                ? Uint8Array.from(part.hex.match(/../g) ?? [], (pair) => parseInt(pair, 16))
                : new TextEncoder().encode(part.utf8);
        const out = new Uint8Array(one.length * (part.repeat ?? 1));
        for (let at = 0; at < out.length; at += one.length) out.set(one, at);
        return out;
    });
    const all = new Uint8Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
    let at = 0;
    for (const piece of pieces) {
        all.set(piece, at);
        at += piece.length;
    }
    return all;
}

const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

/* A file as the editor opens it: its text, the session's format and its table. */
function opened(file: string, mime: string | undefined, bytes: Uint8Array) {
    const text = openText(bytes);
    if (!text.editable) return null;
    const table = openTable(
        file,
        mime,
        text.format,
        text.text,
        decodedAsIs(bytes, text.format),
        bytes.length,
    );
    return table && { format: text.format, text: text.text, table };
}

const dialectOf = (delimiter = ',', quote = '"') => ({ delimiter, quote });

function run(doc: TableDoc, op: string, args: (number | string)[]) {
    const [a, b, c] = args;
    switch (op) {
        case 'set':
            return doc.set(a as number, b as number, c as string);
        case 'insertRow':
            return doc.insertRow(a as number);
        case 'removeRow':
            return doc.removeRow(a as number);
        case 'insertColumn':
            return doc.insertColumn(a as number);
        case 'removeColumn':
            return doc.removeColumn(a as number);
        case 'moveRow':
            return doc.moveRow(a as number, b as number);
        case 'moveColumn':
            return doc.moveColumn(a as number, b as number);
    }
    throw new Error(op);
}

describe('opening', () => {
    // A file that must fall back to Text is read without a cell index: no typed array the size of its
    // cells is made while it opens (the index parse keeps is made of them), however fast that would be.
    test('a file of millions of cells is read without indexing them', () => {
        const heavy = cases.open.filter((c) => c.withinMs !== undefined);
        expect(heavy.length).toBeGreaterThan(0);
        const Real = globalThis.Int32Array;
        let largest = 0;
        globalThis.Int32Array = new Proxy(Real, {
            construct(target, args) {
                const made = Reflect.construct(target, args) as Int32Array;
                largest = Math.max(largest, made.length);
                return made;
            },
        });
        try {
            for (const c of heavy) opened(c.file, c.mime, bytesOf(c.bytes));
        } finally {
            globalThis.Int32Array = Real;
        }
        expect(largest).toBeLessThanOrEqual(64);
    });

    test.each(cases.open.map((c) => [c.name, c] as const))('%s', (_, c) => {
        const bytes = bytesOf(c.bytes);
        const started = performance.now();
        const found = opened(c.file, c.mime, bytes);
        const took = performance.now() - started;
        if (c.withinMs !== undefined)
            expect(took, `opened in ${took} ms`).toBeLessThanOrEqual(c.withinMs);
        if (!c.table) return expect(found).toBeNull();
        expect(found).not.toBeNull();
        const { dialect, byName, fits, rows, columns } = found!.table;
        expect({ ...dialect, byName, fits, rows, columns }).toEqual(c.table);
    });

    // Every table whose breaks are kept, written back from its text alone (the encoder, not the
    // save state's shortcut), is its own bytes: the bytes a save after Undo writes, and the ground
    // every edit stands on.
    test('every table that keeps its breaks encodes back to its own bytes', () => {
        let kept = 0;
        for (const c of cases.open) {
            const bytes = bytesOf(c.bytes);
            const found = opened(c.file, c.mime, bytes);
            if (!found?.table.dialect.breaksKept) continue;
            expect(
                same(encodeTable(found.format, found.table.dialect, found.text), bytes),
                c.name,
            ).toBe(true);
            kept++;
        }
        expect(kept).toBeGreaterThanOrEqual(20);
    });
});

describe('a one-cell edit changes only that cell', () => {
    // Every cell of every small table in the fixture, changed alone (to a value that needs quoting):
    // the saved bytes differ from the file's only inside that cell's own bytes.
    test('across the fixture', () => {
        let checked = 0;
        for (const c of cases.open) {
            const bytes = bytesOf(c.bytes);
            const found = opened(c.file, c.mime, bytes);
            if (
                !found ||
                !found.table.dialect.breaksKept ||
                !found.table.fits ||
                found.table.rows > 50
            )
                continue;
            const { format, text, table } = found;
            const encode = (part: string) => encodeTable(format, table.dialect, part);
            const original = new TableDoc(text, table.dialect);
            for (let row = 0; row < original.rows; row++)
                for (let column = 0; column < original.width(row); column++) {
                    const edited = original.set(
                        row,
                        column,
                        `${original.value(row, column)}, "changed"\n`,
                    );
                    expect(edited).not.toBeNull();
                    const saved = encode(edited!.doc.text);
                    const start = encode(text.slice(0, edited!.change.from)).length;
                    const end = encode(text.slice(0, edited!.change.to)).length;
                    let head = 0;
                    while (head < saved.length && saved[head] === bytes[head]) head++;
                    let tail = 0;
                    while (
                        tail < saved.length &&
                        tail < bytes.length &&
                        saved[saved.length - 1 - tail] === bytes[bytes.length - 1 - tail]
                    )
                        tail++;
                    expect(head, `${c.name} (${row}, ${column}) before`).toBeGreaterThanOrEqual(
                        start,
                    );
                    expect(tail, `${c.name} (${row}, ${column}) after`).toBeGreaterThanOrEqual(
                        bytes.length - end,
                    );
                    checked++;
                }
        }
        expect(checked).toBeGreaterThanOrEqual(60);
    });
});

describe('cells', () => {
    test.each(cases.cells.map((c) => [c.name, c] as const))('%s', (_, c) => {
        const doc = new TableDoc(c.text, dialectOf(c.delimiter, c.quote));
        expect(doc.rows).toBe(c.rows.length);
        expect(doc.columns).toBe(c.columns);
        const formulas = new Set((c.formulas ?? []).map(([row, column]) => `${row}/${column}`));
        c.rows.forEach((values, row) => {
            const cells = doc.row(row);
            expect(cells.map((cell) => cell.value)).toEqual(values);
            cells.forEach((cell, column) =>
                expect(cell.formula, `${row}/${column}`).toBe(formulas.has(`${row}/${column}`)),
            );
        });
    });

    test.each(cases.formulas.map((c) => [c.value, c.formula] as const))(
        'formula %j: %s',
        (value, formula) => expect(looksLikeFormula(value)).toBe(formula),
    );
});

describe('edits', () => {
    test.each(cases.edits.map((c) => [c.name, c] as const))('%s', (_, c) => {
        const doc = new TableDoc(c.text, dialectOf(c.delimiter, c.quote));
        const edited = run(doc, c.op, c.args);
        expect(edited?.change ?? null).toEqual(c.change);
        // The change, made to the editor's text, is the table's own text.
        if (edited) {
            const { from, to, insert } = edited.change;
            expect(c.text.slice(0, from) + insert + c.text.slice(to)).toBe(edited.doc.text);
        }
        expect(edited?.doc.text ?? c.text).toBe(c.after);
    });
});

/*
 * Every text of the fixture's characters up to its length (quotes open, closed and doubled, blank
 * lines, uneven rows, no final newline), every row and every column moved to every place: the table
 * read from the text after is the table before with that one row or column moved, and the same texts
 * come out of the core (the digest, which its test works out the same way).
 */
describe('moves', () => {
    const { characters, length, changes, digest } = cases.moves;
    const texts = [''];
    for (let at = 0; texts[at]!.length < length; at++)
        for (const character of characters) texts.push(texts[at]! + character);
    const values = (doc: TableDoc) =>
        Array.from({ length: doc.rows }, (_, row) => doc.row(row).map((cell) => cell.value));
    const shifted = <T>(list: T[], from: number, to: number) => {
        const next = [...list];
        next.splice(to, 0, ...next.splice(from, 1));
        return next;
    };
    const padded = (row: string[], columns: number) => [
        ...row,
        ...Array<string>(columns - row.length).fill(''),
    ];

    // Refused by arithmetic, or the tab has frozen: no cell index is made, and no text to write, by a
    // move that doesn't fit. (A check made after them would give the same answer, too late.)
    test.each(cases.columnMoves.map((c) => [c.name, c] as const))('%s', (_, c) => {
        const text = textOf(c);
        const doc = new TableDoc(text, dialectOf());
        const [from, to] = c.args;
        const file = fileOf(c);
        let indexed = 0;
        const Real = globalThis.Int32Array;
        globalThis.Int32Array = new Proxy(Real, {
            construct(target, args) {
                indexed++;
                return Reflect.construct(target, args) as Int32Array;
            },
        });
        const written = [vi.spyOn(String.prototype, 'repeat'), vi.spyOn(Array.prototype, 'join')];
        let made: ReturnType<TableDoc['moveColumn']>;
        let fits: boolean;
        let pieces: number;
        try {
            fits = doc.columnMoveFits(from, to, file);
            // Past the text's own limit a move asked for all the same is refused as cheaply.
            made = fits || !c.textFits ? doc.moveColumn(from, to) : null;
            pieces = written.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
        } finally {
            globalThis.Int32Array = Real;
            for (const spy of written) spy.mockRestore();
        }
        expect(fits).toBe(c.fits);
        expect(made && utf8(made.doc.text)).toBe(c.bytes);
        expect(doc.text === text).toBe(true);
        expect(indexed > 0).toBe(c.fits);
        expect(pieces > 0).toBe(c.fits);
        // Worked out, and as the encoder writes it.
        expect(made && encodeTable(file.format, file.dialect, made.doc.text).length).toBe(c.saved);
    });

    test.each(cases.rowMoves.map((c) => [c.name, c] as const))('a row: %s', (_, c) => {
        const doc = new TableDoc(textOf(c), dialectOf());
        const file = fileOf(c);
        expect(doc.rowMoveFits(...c.args, file)).toBe(c.fits);
        const after = doc.moveRow(...c.args)!.doc.text;
        const saved = encodeTable(file.format, file.dialect, after).length;
        if (c.fits) expect([utf8(after), saved]).toEqual([c.bytes, c.saved]);
        // One refused is one the editor wouldn't open again.
        else expect(saved).toBeGreaterThan(TEXT_EDIT_LIMIT);
    });

    test('read back as the table with one row or column moved, as the core writes them', () => {
        let [hash, made] = [0x811c9dc5, 0];
        // Even rows of two cells or more: the move and then the move back is the text it began as.
        const back = (text: string, even: boolean, undone: string | undefined, name: string) => {
            if (even && !text.includes('"') && undone !== text) expect.fail(`${name}, and back`);
        };
        const add = (text: string) => {
            for (let at = 0; at < text.length; at++)
                hash = Math.imul(hash ^ text.charCodeAt(at), 0x01000193) >>> 0;
            hash = Math.imul(hash, 0x01000193) >>> 0;
        };
        for (const text of texts) {
            const doc = new TableDoc(text, dialectOf());
            const before = values(doc);
            const { rows, columns } = doc;
            const even = columns > 1 && before.every((row) => row.length === columns);
            for (let from = 0; from < rows; from++)
                for (let to = 0; to < rows; to++) {
                    const after = doc.moveRow(from, to)?.doc ?? doc;
                    if (after !== doc) made++;
                    add(after.text);
                    if (JSON.stringify(values(after)) !== JSON.stringify(shifted(before, from, to)))
                        expect.fail(`${JSON.stringify(text)}: row ${from} to ${to}`);
                    const undone = (after.moveRow(to, from)?.doc ?? after).text;
                    back(text, even, undone, `${JSON.stringify(text)}: row ${from} to ${to}`);
                }
            for (let from = 0; from < columns; from++)
                for (let to = 0; to < columns; to++) {
                    const after = doc.moveColumn(from, to)?.doc ?? doc;
                    if (after !== doc) made++;
                    add(after.text);
                    const name = `${JSON.stringify(text)}: column ${from} to ${to}`;
                    const read = values(after);
                    if (read.length !== rows) expect.fail(name);
                    back(text, even, (after.moveColumn(to, from)?.doc ?? after).text, name);
                    read.forEach((row, at) => {
                        const wanted = shifted(padded(before[at]!, columns), from, to);
                        if (JSON.stringify(padded(row, columns)) !== JSON.stringify(wanted))
                            expect.fail(name);
                        // Never shorter, and longer only to reach a cell that has something in it.
                        const grown = row.length - before[at]!.length;
                        const needless = row.at(-1) === '' && !text.includes('"');
                        if (grown < 0 || (grown > 0 && needless))
                            expect.fail(`${name}: ${row.length} cells`);
                    });
                }
        }
        expect(made).toBe(changes);
        expect(hash.toString(16).padStart(8, '0')).toBe(digest);
    });
});

describe('saves', () => {
    test.each(cases.saves.map((c) => [c.name, c] as const))('%s', (_, c) => {
        const found = opened(c.file, undefined, bytesOf(c.bytes))!;
        let doc = new TableDoc(found.text, found.table.dialect);
        for (const [op, ...args] of c.ops) {
            const edited = run(doc, op as string, args)!;
            doc = edited.doc;
        }
        const saved = encodeTable(found.format, found.table.dialect, doc.text);
        expect(new TextDecoder().decode(saved)).toBe(new TextDecoder().decode(bytesOf(c.saved)));
        expect(same(saved, bytesOf(c.saved))).toBe(true);
    });

    // The text editor's encoder writes every break as the majority: in an Excel file with line
    // breaks inside cells, that rewrote every other cell's breaks on any edit.
    test('an Excel file with line breaks in cells keeps them where the text encoder would not', () => {
        const bytes = new TextEncoder().encode('id,note\r\n1,"one\ntwo"\r\n2,x\r\n');
        const found = opened('notes.csv', undefined, bytes)!;
        const dialect: TableDialect = { ...found.table.dialect, breaksKept: false };
        expect(new TextDecoder().decode(encodeTable(found.format, dialect, found.text))).toBe(
            'id,note\r\n1,"one\r\ntwo"\r\n2,x\r\n',
        );
        expect(same(encodeTable(found.format, found.table.dialect, found.text), bytes)).toBe(true);
    });
});

// Whether a text, as it is after an edit, still shows as a table: rows, width and size, counted
// without indexing it.
describe('fits', () => {
    test.each(cases.fits.map((c) => [c.name, c] as const))('%s', (_, c) => {
        const text = c.text.map((part) => part.text.repeat(part.repeat ?? 1)).join('');
        expect(tableFits(text, dialectOf(c.delimiter, c.quote), c.maxColumns)).toBe(c.fits);
    });
});

test('column names run A to Z, then AA', () => {
    expect([0, 25, 26, 27, 51, 52, 701, 702].map(columnName)).toEqual([
        'A',
        'Z',
        'AA',
        'AB',
        'AZ',
        'BA',
        'ZZ',
        'AAA',
    ]);
});

describe('restoring a draft', () => {
    const lf = { encoding: 'utf-8', lineEnding: 'lf', mixed: false } as const;
    const csv = openTable('prices.csv', null, lf, 'a,b\nc,d\n', 'a,b\nc,d\n', 8)!;

    test('a draft of plain text restores no table, whatever the version open now is', () => {
        // Saved on top of a version that opened as a table: written as the draft's plain text.
        expect(restoredTable(undefined, csv, 'line one\r\nline two')).toBeNull();
        expect(restoredTable(null, csv, 'line one\r\nline two')).toBeNull();
    });

    test('a table draft restores its own dialect, its limits asked of its own text', () => {
        const own = { ...csv.dialect, delimiter: ';', recordBreak: 'crlf' as const };
        const restored = restoredTable(own, csv, 'a;b\nc;d\n');
        expect(restored?.dialect).toEqual(own);
        expect(restored?.fits).toBe(true);
        const wide = restoredTable(own, csv, ';'.repeat(TABLE_MAX_COLUMNS) + '\n');
        expect(wide?.fits).toBe(false);
    });
});
