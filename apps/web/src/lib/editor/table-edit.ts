import {
    encodeAsIs,
    encodeText,
    TEXT_EDIT_LIMIT,
    utf8Length,
    writable,
    type LineEnding,
    type SaveState,
    type TextFormat,
} from '@/lib/editor/text-edit';
import { extensionOf } from '@/lib/viewers/previews';

/*
 * The table editor's model (docs/editing-design.md section 1, "Tables: CSV and TSV"). The phones
 * ask the same of the core (crates/hushos-core/src/tools/table_edit.rs), and all are held to
 * crates/hushos-core/fixtures/table-edit-cases.json.
 *
 * A table is the editor's own text (no byte order mark, every line break as LF), read as rows of
 * cells, each cell kept as its raw source text: quotes, doubled quotes and anything after a closing
 * quote included. Nothing is ever written from the model: an edit replaces one cell's raw text (or,
 * for a row or a column, the delimiters and cells it adds or removes) in the text, so every cell
 * the person didn't touch keeps its bytes, and a changed cell is quoted only when it now needs it.
 * Rows of uneven width stay as they are; the grid pads them.
 *
 * The dialect is found once, when the file opens, and kept: the delimiter (comma, semicolon, tab or
 * pipe), the quote character, and the line breaks. A file whose rows end one way and whose cells
 * break lines another (Excel's CRLF rows with LF inside quoted cells) is written back that way
 * (encodeTable); any other mix is written as the text editor writes it, the majority, and the
 * editor says so.
 */

/* Above this many rows, or TABLE_MAX_BYTES, the Table tab is unavailable and the Text tab edits the file. */
export const TABLE_MAX_ROWS = 100_000;
export const TABLE_MAX_BYTES = TEXT_EDIT_LIMIT;
/*
 * ... and above this many cells in a row: a grid lays out each column it has, so one row of hundreds
 * of thousands of cells would stall it before anything shows.
 */
export const TABLE_MAX_COLUMNS = 1_000;
/* How many rows from the start the delimiter and quote are found from. */
const SAMPLE_RECORDS = 100;
/*
 * A file not named as a table is offered the Table tab only when this many rows or more parse to
 * one width (two lines of prose with one comma each are not a table).
 */
const SNIFF_RECORDS = 3;

export type TableDialect = {
    /* One of `,` `;` tab `|`. */
    delimiter: string;
    /* `"`, or `'` for a file that quotes only with it. */
    quote: string;
    /* The break that ends a row. */
    recordBreak: LineEnding;
    /* The break inside a quoted cell (the row's when the file has none). */
    cellBreak: LineEnding;
    /*
     * Every row ends with recordBreak and every break inside a cell is cellBreak: a save writes each
     * break that way. Otherwise a save writes the text editor's majority, as for any text file that
     * mixes them.
     */
    breaksKept: boolean;
};

export type TableOpened = {
    dialect: TableDialect;
    /* Named or typed as CSV or TSV: it opens on the Table tab; found by reading it, on Text. */
    byName: boolean;
    /* At most 100,000 rows, 1,000 cells in a row and 8 MiB: otherwise the Table tab is unavailable. */
    fits: boolean;
    rows: number;
    /* The widest row's cells. */
    columns: number;
};

/*
 * Whether the editor's text, as it is now, shows as a table at most `maxColumns` wide (at most
 * TABLE_MAX_COLUMNS): 100,000 rows or fewer and 8 MiB of UTF-8 or less. Counted without indexing
 * the text, and stopped as soon as a bound is passed, so an edit that takes a table past its limits
 * is caught cheaply before a grid is built.
 */
export function tableFits(
    text: string,
    dialect: Pick<TableDialect, 'delimiter' | 'quote'>,
    maxColumns: number = TABLE_MAX_COLUMNS,
) {
    // UTF-8 takes at least one byte per UTF-16 unit and at most three: counted only when it could go either way.
    if (text.length > TABLE_MAX_BYTES) return false;
    if (text.length * 3 > TABLE_MAX_BYTES && utf8Length(text) > TABLE_MAX_BYTES) return false;
    const max = Math.min(maxColumns, TABLE_MAX_COLUMNS);
    let [rows, width] = [0, 0];
    scan(text, dialect.delimiter.charCodeAt(0), dialect.quote.charCodeAt(0), null, ({ count }) => {
        rows++;
        width = Math.max(width, count);
        return rows <= TABLE_MAX_ROWS && width <= max;
    });
    return rows <= TABLE_MAX_ROWS && width <= max;
}

/*
 * The table a restored draft opens as: the draft's own dialect, its limits asked of the draft's
 * text. None for a draft kept without one (plain text, or kept before tables), whatever the version
 * open now is: a save then writes the draft's text as plain text in the draft's format, never in
 * another version's dialect.
 */
export function restoredTable(
    dialect: TableDialect | null | undefined,
    current: TableOpened | null,
    text: string,
): TableOpened | null {
    if (!dialect) return null;
    return {
        dialect,
        byName: current?.byName ?? true,
        fits: tableFits(text, dialect),
        rows: current?.rows ?? 0,
        columns: current?.columns ?? 0,
    };
}

/* One edit of the text, in UTF-16 code units: replace from..to with insert. Always one change, so one step of undo. */
export type TableChange = { from: number; to: number; insert: string };

/* How the session writes the file a table is: what a save's size is worked out from. */
export type TableFile = { format: TextFormat; dialect: TableDialect };

/* What the grid says of a formula-looking cell. */
export const FORMULA_WORDS = 'Other spreadsheet apps may run this as a formula.';
/* What the editor says of a row's or a column's move that would take the table past them (rowMoveFits, columnMoveFits). */
export const MOVE_TOO_LARGE_WORDS = 'This can’t be moved there. The table would be too large.';
/* What the editor says when a table is past its limits. */
export const TOO_LARGE_WORDS = 'This table is too large to show as a table. Edit it as text.';

type Kind = { named: true; tab: boolean } | { named: false; sniffed: boolean };

function kindOf(name: string, mime: string | null | undefined): Kind {
    const lower = name.toLowerCase();
    const ext = extensionOf(name);
    const essence = (mime ?? '').split(';')[0]!.trim().toLowerCase();
    if (ext === 'tsv' || ext === 'tab') return { named: true, tab: true };
    if (ext === 'csv') return { named: true, tab: false };
    if (essence === 'text/tab-separated-values') return { named: true, tab: true };
    if (essence === 'text/csv') return { named: true, tab: false };
    const plain =
        essence === '' || essence === 'text/plain' || essence === 'application/octet-stream';
    const unnamed = lower === 'dockerfile' || lower === 'makefile' || lower.startsWith('.');
    return { named: false, sniffed: plain && !unnamed && ['', 'txt', 'text', 'dat'].includes(ext) };
}

/* Whether a file of this name and type may open as a table, decided by its bytes after that (openTable). */
export function tableKind(name: string, mime: string | null | undefined) {
    const kind = kindOf(name, mime);
    return kind.named || kind.sniffed;
}

/*
 * The parsed text: per row its start, the end of its cells (before its line break), where the next
 * row starts (its end when it has no break: the last row, no final newline), and its cells' range in
 * `cells`, which holds each cell's start and end in turn. Typed arrays: an 8 MiB file of commas is
 * millions of cells.
 */
type Parsed = {
    rows: number;
    starts: Int32Array;
    ends: Int32Array;
    nexts: Int32Array;
    firsts: Int32Array;
    counts: Int32Array;
    cells: Int32Array;
    width: number;
    /* The last cell's quote is never closed: the text ends inside it. */
    openEnd: boolean;
};

class Grow {
    data = new Int32Array(64);
    length = 0;
    push(value: number) {
        if (this.length === this.data.length) {
            const next = new Int32Array(this.data.length * 2);
            next.set(this.data);
            this.data = next;
        }
        this.data[this.length++] = value;
    }
    done() {
        return this.data.subarray(0, this.length);
    }
}

/* One row as the scan finds it: where it starts, where its cells end, where the next starts, how many cells. */
type Span = { start: number; end: number; next: number; count: number };

/*
 * Rows and cells as RFC 4180 reads them, as Excel does: a quote is special only at a cell's start;
 * inside a quoted cell a doubled quote is one quote and line breaks belong to the cell; whatever
 * follows the closing quote up to the next delimiter is kept in the cell. A row ends at LF (a CR
 * before it belongs to the break); the text's final line break ends the last row and starts none.
 * A quote never closed runs to the end. Each cell goes to `cell` with whether it is quoted whole
 * (opened and closed by a quote, nothing after it; `'a''` is not: its last quote is half of a
 * doubled one), each row to `row`, which says whether to go on; nothing is kept, so a text can be
 * counted, and its dialect found, without being indexed. Returns whether the text ends inside a
 * quote never closed.
 */
function scan(
    text: string,
    delimiter: number,
    quote: number,
    cell: ((start: number, end: number, whole: boolean) => void) | null,
    row: (span: Span) => boolean,
) {
    const n = text.length;
    const quoteChar = String.fromCharCode(quote);
    let at = 0;
    if (n === 0) return false;
    for (;;) {
        const start = at;
        let count = 0;
        let open = false;
        let end: number;
        for (;;) {
            const first = at;
            open = false;
            const quoted = at < n && text.charCodeAt(at) === quote;
            if (quoted) {
                at++;
                for (;;) {
                    const found = text.indexOf(quoteChar, at);
                    if (found < 0) {
                        at = n;
                        open = true;
                        break;
                    }
                    at = found + 1;
                    if (at < n && text.charCodeAt(at) === quote) {
                        at++;
                        continue;
                    }
                    break;
                }
            }
            const unquoted = at;
            while (at < n) {
                const code = text.charCodeAt(at);
                if (code === delimiter || code === 10) break;
                at++;
            }
            let stopAt = at;
            if (
                at < n &&
                text.charCodeAt(at) === 10 &&
                at > unquoted &&
                text.charCodeAt(at - 1) === 13
            )
                stopAt = at - 1;
            cell?.(first, stopAt, quoted && !open && stopAt === unquoted);
            count++;
            if (at < n && text.charCodeAt(at) === delimiter) {
                at++;
                continue;
            }
            end = stopAt;
            break;
        }
        const next = at < n ? at + 1 : end;
        const goOn = row({ start, end, next, count });
        if (at >= n) return open;
        at++;
        // Ended by its final line break (outside any quote), or stopped.
        if (at === n || !goOn) return false;
    }
}

/* The rows and cells of a text, indexed (`stop`: only the sample's first rows). */
function parse(text: string, delimiter: number, quote: number, stop?: number): Parsed {
    const starts = new Grow();
    const ends = new Grow();
    const nexts = new Grow();
    const firsts = new Grow();
    const counts = new Grow();
    const cells = new Grow();
    let width = 0;
    let seen = 0;
    const openEnd = scan(
        text,
        delimiter,
        quote,
        (start, end) => {
            cells.push(start);
            cells.push(end);
        },
        (span) => {
            width = Math.max(width, span.count);
            starts.push(span.start);
            ends.push(span.end);
            nexts.push(span.next);
            firsts.push(seen);
            counts.push(span.count);
            seen += span.count;
            return stop === undefined || starts.length < stop;
        },
    );
    return {
        rows: starts.length,
        starts: starts.done(),
        ends: ends.done(),
        nexts: nexts.done(),
        firsts: firsts.done(),
        counts: counts.done(),
        cells: cells.done(),
        width,
        openEnd,
    };
}

/* A cell's value from its raw text: the quotes taken off and doubled ones made single, anything after the closing quote kept. */
function valueOf(raw: string, quote: string) {
    if (!raw.startsWith(quote)) return raw;
    let out = '';
    let at = 1;
    for (;;) {
        const found = raw.indexOf(quote, at);
        if (found < 0) return out + raw.slice(at);
        out += raw.slice(at, found);
        if (raw[found + 1] === quote) {
            out += quote;
            at = found + 2;
            continue;
        }
        return out + raw.slice(found + 1);
    }
}

/* Line breaks as the editor keeps them (CRLF and a lone CR as LF). */
const lineFeeds = (value: string) => (value.includes('\r') ? value.replace(/\r\n?/g, '\n') : value);

/* A value as a cell's raw text: quoted (quotes doubled) only when it holds the delimiter, the quote or a line break. */
function encodeValue(value: string, delimiter: string, quote: string) {
    const text = lineFeeds(value);
    if (text.includes(delimiter) || text.includes(quote) || text.includes('\n'))
        return quote + text.replaceAll(quote, quote + quote) + quote;
    return text;
}

/* A plain number, which spreadsheets read as one even with a sign in front (one decimal point or comma, an exponent). */
function number(value: string) {
    const body = value[0] === '+' || value[0] === '-' ? value.slice(1) : value;
    const e = body.search(/[eE]/);
    const mantissa = e < 0 ? body : body.slice(0, e);
    let digits = 0;
    let separators = 0;
    for (const c of mantissa) {
        if (c >= '0' && c <= '9') digits++;
        else if (c === '.' || c === ',') separators++;
        else return false;
    }
    if (digits === 0 || separators > 1) return false;
    if (e < 0) return true;
    const exponent = body.slice(e + 1).replace(/^[+-]/, '');
    return /^[0-9]+$/.test(exponent);
}

/*
 * Whether other spreadsheet apps may run a value as a formula: it starts with `=`, `+`, `-` or `@`,
 * and is more than that sign alone and not a plain number. It is never rewritten.
 */
export function looksLikeFormula(value: string) {
    const first = value[0];
    return (
        (first === '=' || first === '+' || first === '-' || first === '@') &&
        value.length > 1 &&
        !number(value)
    );
}

const ending = (crlf: boolean): LineEnding => (crlf ? 'crlf' : 'lf');

function majority(lf: number, crlf: number, first: LineEnding | null, fallback: LineEnding) {
    if (crlf > lf) return 'crlf';
    if (lf > crlf) return 'lf';
    return first ?? fallback;
}

/*
 * One pass over the file as it is (its decoded text with every CR), nothing indexed: how many rows
 * and how wide the widest, and whether rows end with one style and cells break lines with one
 * (perhaps another), or the file mixes them some other way.
 */
function shapeOf(raw: string, delimiter: number, quote: number, fallback: LineEnding) {
    let [rows, width, rowLf, rowCrlf, cellLf, cellCrlf] = [0, 0, 0, 0, 0, 0];
    let rowFirst: LineEnding | null = null;
    let cellFirst: LineEnding | null = null;
    scan(raw, delimiter, quote, null, ({ start, end, next, count }) => {
        rows++;
        width = Math.max(width, count);
        if (next > end) {
            const crlf = next - end === 2;
            if (crlf) rowCrlf++;
            else rowLf++;
            rowFirst ??= ending(crlf);
        }
        // Every LF before the row's own break is inside a cell: delimiters are never LF.
        for (
            let at = raw.indexOf('\n', start);
            at >= 0 && at < end;
            at = raw.indexOf('\n', at + 1)
        ) {
            const crlf = at > start && raw.charCodeAt(at - 1) === 13;
            if (crlf) cellCrlf++;
            else cellLf++;
            cellFirst ??= ending(crlf);
        }
        return true;
    });
    const recordBreak = majority(rowLf, rowCrlf, rowFirst, fallback);
    const cellBreak = majority(cellLf, cellCrlf, cellFirst, recordBreak);
    const breaksKept = (rowLf === 0 || rowCrlf === 0) && (cellLf === 0 || cellCrlf === 0);
    return { rows, width, dialect: { recordBreak, cellBreak, breaksKept } };
}

const CANDIDATES = [',', ';', '\t', '|'];

type Fit = { delimiter: string; agree: number; rows: number };

/*
 * How well one delimiter reads the sample: how many rows have the width most rows have (two or
 * more), of how many read (blank lines aside). Streamed, nothing indexed: a first row of millions
 * of delimiters costs one pass, not a cell index.
 */
function fit(text: string, delimiter: string, quote: string): Fit | null {
    const tally = new Map<number, number>();
    let [read, rows] = [0, 0];
    scan(text, delimiter.charCodeAt(0), quote.charCodeAt(0), null, ({ start, end, count }) => {
        read++;
        if (end > start) {
            rows++;
            tally.set(count, (tally.get(count) ?? 0) + 1);
        }
        return read < SAMPLE_RECORDS;
    });
    let best: [number, number] | null = null;
    for (const [width, count] of tally)
        if (!best || count > best[1] || (count === best[1] && width > best[0]))
            best = [width, count];
    return best && best[0] >= 2 ? { delimiter, agree: best[1], rows } : null;
}

/* Every comma in the text, quoted ones aside, sits between two digits: a decimal comma. */
function decimalCommas(text: string, quote: string) {
    let quoted = false;
    let any = false;
    const digit = (at: number) => {
        const code = text.charCodeAt(at);
        return code >= 48 && code <= 57;
    };
    for (let at = 0; at < text.length; at++) {
        const c = text[at];
        if (c === quote) quoted = !quoted;
        else if (c === ',' && !quoted) {
            any = true;
            if (!(at > 0 && digit(at - 1) && digit(at + 1))) return false;
        }
    }
    return any;
}

/*
 * The delimiter that reads the most rows to one width (two cells or more): ties go to semicolons
 * over decimal commas, then to the file's kind (tab first for TSV, else comma, semicolon, tab, pipe).
 */
function delimiterOf(text: string, quote: string, tab: boolean) {
    const order = tab ? ['\t', ...CANDIDATES.filter((c) => c !== '\t')] : CANDIDATES;
    const fits = order.map((d) => fit(text, d, quote)).filter((f): f is Fit => f !== null);
    const score = (f: Fit) => f.agree / f.rows;
    const best = Math.max(...fits.map(score));
    const tied = fits.filter((f) => score(f) === best);
    if (
        tied.some((f) => f.delimiter === ',') &&
        tied.some((f) => f.delimiter === ';') &&
        decimalCommas(text, quote)
    )
        return tied.find((f) => f.delimiter === ';') ?? null;
    return tied[0] ?? null;
}

/*
 * `'` only for a file whose sample has cells quoted with it, every one closed, and none quoted with
 * `"`. Streamed over the sample like fit: no cell is kept, however many a row has.
 */
function quoteOf(text: string, tab: boolean) {
    const sample = (
        delimiter: string,
        quote: string,
        cell: (start: number, whole: boolean) => void,
    ) => {
        let read = 0;
        scan(
            text,
            delimiter.charCodeAt(0),
            quote.charCodeAt(0),
            (start, _end, whole) => cell(start, whole),
            () => ++read < SAMPLE_RECORDS,
        );
    };
    const double = delimiterOf(text, '"', tab)?.delimiter ?? ',';
    let doubled = false;
    sample(double, '"', (start) => {
        doubled ||= text[start] === '"';
    });
    if (doubled) return '"';
    const single = delimiterOf(text, "'", tab)?.delimiter ?? double;
    let [quoted, closed] = [0, true];
    sample(single, "'", (start, whole) => {
        if (text[start] !== "'") return;
        quoted++;
        closed &&= whole;
    });
    return quoted > 0 && closed ? "'" : '"';
}

/*
 * Whether a file that opened for editing opens as a table, and how it is written: `text`, the
 * editor's text, and `raw`, the same decoded with every line break as it is in the file. Null for a
 * file of another kind, and for plain text that doesn't read as a table (three rows or more of one
 * width, two cells or more, every row of the sample).
 */
export function openTable(
    name: string,
    mime: string | null | undefined,
    format: TextFormat,
    text: string,
    raw: string,
    size: number,
): TableOpened | null {
    const kind = kindOf(name, mime);
    if (!kind.named && !kind.sniffed) return null;
    const tab = kind.named && kind.tab;
    const quote = quoteOf(text, tab);
    const found = delimiterOf(text, quote, tab);
    let delimiter: string;
    if (!kind.named) {
        if (!found || found.agree !== found.rows || found.rows < SNIFF_RECORDS) return null;
        delimiter = found.delimiter;
    } else delimiter = found?.delimiter ?? (tab ? '\t' : ',');
    const shape = shapeOf(raw, delimiter.charCodeAt(0), quote.charCodeAt(0), format.lineEnding);
    return {
        dialect: { delimiter, quote, ...shape.dialect },
        byName: kind.named,
        fits:
            shape.rows <= TABLE_MAX_ROWS &&
            shape.width <= TABLE_MAX_COLUMNS &&
            size <= TABLE_MAX_BYTES,
        rows: shape.rows,
        columns: shape.width,
    };
}

/*
 * The text of bytes that opened for editing, without the byte order mark and with every line break
 * as it is in the file (what openTable reads each break's style from).
 */
export function decodedAsIs(bytes: Uint8Array, format: TextFormat) {
    if (format.encoding === 'utf-8')
        return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
    if (format.encoding === 'utf-8-bom')
        return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes.subarray(3));
    return new TextDecoder(format.encoding, { ignoreBOM: true }).decode(bytes.subarray(2));
}

/*
 * The editor's text written as a table file: when the dialect keeps its breaks, each row's break as
 * recordBreak and each break inside a cell as cellBreak; otherwise as the text editor writes it
 * (encodeText, the majority). The encoding and byte order mark are the session's.
 */
export function encodeTable(format: TextFormat, dialect: TableDialect, text: string) {
    if (!dialect.breaksKept) return encodeText(format, text);
    const lines = lineFeeds(text);
    const row = dialect.recordBreak === 'crlf' ? '\r\n' : '\n';
    const cell = dialect.cellBreak === 'crlf' ? '\r\n' : '\n';
    const pieces: string[] = [];
    scan(lines, dialect.delimiter.charCodeAt(0), dialect.quote.charCodeAt(0), null, (span) => {
        // Every LF before the row's own break is inside a cell: delimiters are never LF.
        const body = lines.slice(span.start, span.end);
        pieces.push(cell === '\n' ? body : body.replaceAll('\n', cell));
        if (span.next > span.end) pieces.push(row);
        return true;
    });
    return encodeAsIs(format.encoding, pieces.join(''));
}

/*
 * What a save of a table's session writes for `text`: the bytes last opened or saved while the text
 * is still theirs, otherwise the text in the session's encoding and the dialect's line breaks
 * (saveBytes, for a table). Null for half of a character, which is never written.
 */
export function tableSaveBytes(state: SaveState, dialect: TableDialect, text: string) {
    if (text === state.text) return state.bytes;
    return writable(text) ? encodeTable(state.format, dialect, text) : null;
}

/*
 * One table on screen: the editor's text read as rows and cells, and its edits. Every edit returns
 * the change to make to the editor's text, and reads the changed text again, so the two never
 * differ. A text changed elsewhere (the Text tab, Undo, a draft restored) is read into a new one.
 */
export class TableDoc {
    readonly text: string;
    readonly delimiter: string;
    readonly quote: string;
    private readonly parsed: Parsed;

    constructor(text: string, dialect: Pick<TableDialect, 'delimiter' | 'quote'>) {
        this.text = lineFeeds(text);
        this.delimiter = dialect.delimiter;
        this.quote = dialect.quote;
        this.parsed = parse(this.text, this.delimiter.charCodeAt(0), this.quote.charCodeAt(0));
    }

    get rows() {
        return this.parsed.rows;
    }

    /* The widest row's cells: the grid's columns. */
    get columns() {
        return this.parsed.width;
    }

    /* How many cells `row` has (fewer than `columns` in an uneven file). */
    width(row: number) {
        return this.parsed.counts[row] ?? 0;
    }

    private raw(row: number, column: number) {
        if (row < 0 || row >= this.parsed.rows || column < 0 || column >= this.width(row))
            return null;
        const at = (this.parsed.firsts[row]! + column) * 2;
        return this.text.slice(this.parsed.cells[at], this.parsed.cells[at + 1]);
    }

    /* The value of a cell; empty for one the row doesn't have. */
    value(row: number, column: number) {
        const raw = this.raw(row, column);
        return raw === null ? '' : valueOf(raw, this.quote);
    }

    /* `row`'s cells, only those it has. */
    row(row: number) {
        return Array.from({ length: this.width(row) }, (_, column) => {
            const value = this.value(row, column);
            return { value, formula: looksLikeFormula(value) };
        });
    }

    /* The edits (sorted, not overlapping) as one change: from the first one's start to the last one's end. */
    private change(
        edits: [number, number, string][],
    ): { change: TableChange; doc: TableDoc } | null {
        if (edits.length === 0) return null;
        const first = edits[0]![0];
        const last = edits.at(-1)![1];
        const pieces: string[] = [];
        let at = first;
        for (const [from, to, insert] of edits) {
            pieces.push(this.text.slice(at, from), insert);
            at = to;
        }
        const insert = pieces.join('');
        const text = this.text.slice(0, first) + insert + this.text.slice(last);
        return {
            change: { from: first, to: last, insert },
            doc: new TableDoc(text, this),
        };
    }

    /* The same for a move, which may give the text it started from (a blank row past a blank one): no change. */
    private changed(edits: [number, number, string][]) {
        return this.change(
            edits.filter(([from, to, insert]) => this.text.slice(from, to) !== insert),
        );
    }

    private cellAt(row: number, column: number) {
        const at = (this.parsed.firsts[row]! + column) * 2;
        return [this.parsed.cells[at]!, this.parsed.cells[at + 1]!] as const;
    }

    /* An empty cell written so its row stays one: `""` where an empty row would vanish. */
    private get emptyCell() {
        return this.quote + this.quote;
    }

    /*
     * What goes before anything written at `position`: at the end of a text that ends inside a quote
     * never closed, the quote is closed first (the cell keeps its value), so what is added is new
     * cells or rows, never more of that cell.
     */
    private closing(position: number) {
        return this.parsed.openEnd && position === this.text.length ? this.quote : '';
    }

    /* A cell's new value, or null when it already holds it. A cell past its row's end is reached with empty cells. */
    set(row: number, column: number, value: string) {
        if (row < 0 || row >= this.rows || column < 0) return null;
        const text = lineFeeds(value);
        if (text === this.value(row, column)) return null;
        let encoded = encodeValue(text, this.delimiter, this.quote);
        const count = this.width(row);
        const end = this.parsed.ends[row]!;
        const unended = this.parsed.nexts[row] === end;
        if (column < count) {
            const [start, stop] = this.cellAt(row, column);
            if (encoded === '' && count === 1 && unended) encoded = this.emptyCell;
            return this.change([[start, stop, encoded]]);
        }
        const pad = this.delimiter.repeat(column - count + 1);
        return this.change([[end, end, this.closing(end) + pad + encoded]]);
    }

    /* An empty row before row `at` (at the end for `rows`), as wide as the widest. */
    insertRow(at: number) {
        const rows = this.rows;
        const before = Math.min(Math.max(at, 0), rows);
        const cells = this.delimiter.repeat(Math.max(this.columns, 1) - 1);
        if (rows === 0) return this.change([[0, this.text.length, '\n']]);
        if (before < rows) {
            const start = this.parsed.starts[before]!;
            return this.change([[start, start, cells + '\n']]);
        }
        const end = this.text.length;
        const last = rows - 1;
        if (this.parsed.nexts[last]! > this.parsed.ends[last]!)
            return this.change([[end, end, cells + '\n']]);
        // No final newline, and none added: the new row is the last, its cells written.
        const added = cells === '' ? this.emptyCell : cells;
        return this.change([[end, end, `${this.closing(end)}\n${added}`]]);
    }

    removeRow(row: number) {
        if (row < 0 || row >= this.rows) return null;
        const [start, end, next] = [
            this.parsed.starts[row]!,
            this.parsed.ends[row]!,
            this.parsed.nexts[row]!,
        ];
        if (next > end) return this.change([[start, next, '']]);
        // The last row, with no final newline: the break before it goes with it, so none is added.
        if (row > 0) {
            const [before, beforeEnd] = [this.parsed.starts[row - 1]!, this.parsed.ends[row - 1]!];
            // A blank row before it would go too (a blank last row is no row): written as `""`.
            if (before === beforeEnd) return this.change([[before, end, this.emptyCell]]);
            return this.change([[beforeEnd, end, '']]);
        }
        return this.change([[start, end, '']]);
    }

    /*
     * What a move of rows adds: the quote never closed of the last row moved past, and the `""` a
     * blank row is written as where it ends a text with no final newline.
     */
    private rowMoveAdds(from: number, to: number) {
        const { starts, ends, nexts } = this.parsed;
        const last = Math.max(from, to);
        // The row that is the last of these after the move.
        const bottom = from < to ? from : from - 1;
        const blank = nexts[last] === ends[last] && starts[bottom] === ends[bottom];
        return { closing: this.closing(ends[last]!), kept: blank ? this.emptyCell : '' };
    }

    /*
     * Whether row `from` can be moved to `to`: not when the file a save then writes in the session's
     * encoding and line breaks is one the editor wouldn't open again. A move adds three characters at
     * most, but a file whose breaks were mixed is written with one kind from its first edit on.
     */
    rowMoveFits(from: number, to: number, file: TableFile) {
        const rows = this.rows;
        if (from === to || from < 0 || to < 0 || from >= rows || to >= rows) return true;
        const { closing, kept } = this.rowMoveAdds(from, to);
        return this.fits(closing.length + kept.length, file);
    }

    /*
     * Row `from` moved so it is row `to`, its text verbatim: the rows between shift by one, every
     * other row keeps its bytes. With no final newline none is added, whichever row is last after it;
     * a blank row made the last one is written as `""`, where a blank line would be no row at all.
     * Null for no move, or one that gives the same text.
     */
    moveRow(from: number, to: number) {
        const rows = this.rows;
        if (from === to || from < 0 || to < 0 || from >= rows || to >= rows) return null;
        const { starts, ends, nexts } = this.parsed;
        const [first, last] = [Math.min(from, to), Math.max(from, to)];
        const { closing, kept } = this.rowMoveAdds(from, to);
        const moved = this.text.slice(starts[from], ends[from]);
        const others =
            from < to
                ? this.text.slice(starts[from + 1], ends[to])
                : this.text.slice(starts[to], ends[from - 1]);
        const [above, below] = from < to ? [others, moved] : [moved, others];
        const insert = `${above}${closing}\n${below}${kept}${nexts[last]! > ends[last]! ? '\n' : ''}`;
        return this.changed([[starts[first]!, nexts[last]!, insert]]);
    }

    /* An empty column before column `at` (after the last for `columns`), in every row that reaches it. Blank lines are left alone, unless the table is nothing else: each is then its one empty cell. */
    insertColumn(at: number) {
        if (at < 0) return null;
        const edits: [number, number, string][] = [];
        const blank = this.columns === 1 && !/[^\n]/.test(this.text);
        for (let row = 0; row < this.rows; row++) {
            const count = this.width(row);
            const [start, end] = [this.parsed.starts[row]!, this.parsed.ends[row]!];
            if ((end === start && !blank) || count < at) continue;
            const position = at < count ? this.cellAt(row, at)[0] : end;
            edits.push([position, position, this.closing(position) + this.delimiter]);
        }
        return this.change(edits);
    }

    /*
     * What moving column `from` to `to` does to a row: how many UTF-16 units longer it gets (a quote
     * never closed, closed, included), worked out from where its cells are; nothing is written. Zero
     * for a row the move doesn't touch. A value that lands past the row's end is the one that can
     * make it much longer: every cell up to there is then written.
     */
    private columnMoveGrowth(row: number, from: number, to: number) {
        const count = this.width(row);
        if (count <= Math.min(from, to)) return 0;
        const last = this.cellAt(row, count - 1);
        // The last cell's quote, closed when the cell is no longer the last.
        const open = this.closing(last[1]).length;
        if (from < to) {
            const [start, end] = this.cellAt(row, from);
            return (
                (to >= count && end > start ? to - count + 1 : 0) + (from < count - 1 ? open : 0)
            );
        }
        if (from < count) return from === count - 1 ? open : 0;
        return last[1] > last[0] ? 1 : 0;
    }

    /*
     * Whether column `from` can be moved to `to`: not when that writes out so many short rows that the
     * text is past TABLE_MAX_BYTES, nor, saved in the session's encoding and line breaks (`file`), a
     * file the editor wouldn't open again. Worked out before anything of the move is made.
     */
    columnMoveFits(from: number, to: number, file?: TableFile) {
        if (from === to || from < 0 || to < 0 || from >= this.columns || to >= this.columns)
            return true;
        // Delimiters and quotes: one byte each.
        let growth = 0;
        for (let row = 0; row < this.rows; row++) growth += this.columnMoveGrowth(row, from, to);
        return this.fits(growth, file);
    }

    /*
     * Whether this text, `growth` ASCII characters longer, is within both limits. One no longer is as
     * large as it was, but not its file where a save writes every break as CRLF, the LF ones too.
     */
    private fits(growth: number, file?: TableFile) {
        const rewritten = file && !file.dialect.breaksKept && file.format.lineEnding === 'crlf';
        if (growth === 0 && !rewritten) return true;
        // UTF-8 takes at most three bytes per UTF-16 unit: counted only when it could go either way.
        const units = this.text.length;
        const bytes =
            units * 3 + growth <= TABLE_MAX_BYTES && !file ? units * 3 : utf8Length(this.text);
        if (bytes + growth > TABLE_MAX_BYTES) return false;
        return !file || this.savedSize(file, bytes, growth) <= TEXT_EDIT_LIMIT;
    }

    /* The bytes a save writes (encodeTable) of this text, `bytes` in UTF-8, with `growth` ASCII characters more. */
    private savedSize({ format, dialect }: TableFile, bytes: number, growth: number) {
        let [breaks, ended] = [0, 0];
        for (let at = this.text.indexOf('\n'); at >= 0; at = this.text.indexOf('\n', at + 1))
            breaks++;
        for (let row = 0; row < this.rows; row++)
            if (this.parsed.nexts[row]! > this.parsed.ends[row]!) ended++;
        // Each break written as CRLF is a character more: a row's and a cell's own, or the file's one way.
        let returns = format.lineEnding === 'crlf' ? breaks : 0;
        if (dialect.breaksKept)
            returns =
                (dialect.recordBreak === 'crlf' ? ended : 0) +
                (dialect.cellBreak === 'crlf' ? breaks - ended : 0);
        const added = growth + returns;
        if (format.encoding === 'utf-8') return bytes + added;
        if (format.encoding === 'utf-8-bom') return 3 + bytes + added;
        return 2 + (this.text.length + added) * 2;
    }

    /*
     * Column `from` moved so it is column `to`, each cell's text verbatim. A row keeps the number of
     * cells it has, the ones it is short of counting as empty: only where a value lands past its end
     * is the row written out that far. So a row too short for both columns, and a blank line, keep
     * their bytes. Null for no move, one that gives the same text, or one that doesn't fit
     * (columnMoveFits, which the grid asks to say so).
     */
    moveColumn(from: number, to: number) {
        if (from === to || from < 0 || to < 0 || from >= this.columns || to >= this.columns)
            return null;
        if (!this.columnMoveFits(from, to)) return null;
        const { delimiter } = this;
        const first = Math.min(from, to);
        const edits: [number, number, string][] = [];
        for (let row = 0; row < this.rows; row++) {
            const count = this.width(row);
            if (count <= first) continue;
            const start = this.cellAt(row, first)[0];
            const end = this.cellAt(row, Math.min(Math.max(from, to), count - 1))[1];
            // A quote never closed ends the text: closed when its cell is no longer the last.
            const closing = this.closing(end);
            let insert: string;
            if (from < to) {
                const moved = this.raw(row, from)!;
                // The cells after it, up to where it goes or the row's end, as they are.
                const passed =
                    from < count - 1
                        ? this.text.slice(this.cellAt(row, from + 1)[0], end) + closing + delimiter
                        : '';
                // Past the row's end only a value is written, after the cells it is short of.
                const past = to >= count && moved !== '' ? to - count + 1 : 0;
                insert = passed + delimiter.repeat(past) + moved;
            } else if (from < count) {
                const passed = this.text.slice(start, this.cellAt(row, from - 1)[1]);
                insert = this.raw(row, from)! + closing + delimiter + passed;
            } else {
                // A cell the row doesn't have comes in empty, in the place of an empty last one if it has one.
                const [lastStart, lastEnd] = this.cellAt(row, count - 1);
                if (lastEnd > lastStart) insert = delimiter + this.text.slice(start, end);
                else insert = count - 1 === to ? '' : delimiter + this.text.slice(start, end - 1);
            }
            edits.push([start, end, insert]);
        }
        return this.changed(edits);
    }

    removeColumn(column: number) {
        if (column < 0) return null;
        const edits: [number, number, string][] = [];
        for (let row = 0; row < this.rows; row++) {
            const count = this.width(row);
            const [start, end] = [this.parsed.starts[row]!, this.parsed.ends[row]!];
            if (end === start || count <= column) continue;
            let [from, to] = this.cellAt(row, 0);
            if (count > 1 && column > 0)
                [from, to] = [this.cellAt(row, column - 1)[1], this.cellAt(row, column)[1]];
            else if (count > 1) to = this.cellAt(row, 1)[0];
            // The last row, with no final newline, left with nothing would be no row at all: `""` keeps it.
            if (this.parsed.nexts[row] === end && end - start === to - from)
                edits.push([start, end, this.emptyCell]);
            else edits.push([from, to, '']);
        }
        return this.change(edits);
    }
}

/* Column letters as spreadsheets name them: A to Z, then AA, AB and on. */
export function columnName(column: number) {
    let name = '';
    for (let left = column + 1; left > 0; left = Math.floor((left - 1) / 26))
        name = String.fromCharCode(65 + ((left - 1) % 26)) + name;
    return name;
}
