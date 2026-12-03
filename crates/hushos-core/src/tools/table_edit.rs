//! The table editor's model on the phones: the twin of
//! `apps/web/src/lib/editor/table-edit.ts` (docs/editing-design.md section 1,
//! "Tables: CSV and TSV"), held to it by `fixtures/table-edit-cases.json`.
//!
//! A table is the editor's own text (no byte order mark, every line break as LF),
//! read as rows of cells, each cell kept as its raw source text: quotes, doubled
//! quotes and junk after a closing quote included. Nothing is ever written from
//! the model: an edit replaces one cell's raw text (or, for a row or a column,
//! the delimiters and cells it adds or removes) in the text, so every cell the
//! person didn't touch keeps its bytes, and a changed cell is quoted only when it
//! now needs it. Rows of uneven width stay as they are; the grid pads them.
//!
//! The dialect is found once, when the file opens, and kept: the delimiter
//! (comma, semicolon, tab or pipe), the quote character, and the line breaks.
//! A file whose rows end one way and whose cells break lines another (Excel's
//! CRLF rows with LF inside quoted cells) is written back that way
//! (`table_encode`); any other mix is written as the text editor writes it, the
//! majority, and the editor says so.

use std::sync::{Mutex, MutexGuard};

use super::text_edit::{
    decoded_as_is, encode_in, text_open, LineEnding, TextEncoding, TextFormat, TextOpened, TEXT_EDIT_LIMIT,
};

/// Above this many rows the Table tab is unavailable and the Text tab edits the file.
pub const TABLE_MAX_ROWS: u32 = 100_000;
/// ... and above this many bytes (the text editor's limit, 8 MiB).
pub const TABLE_MAX_BYTES: u64 = TEXT_EDIT_LIMIT;
/// ... and above this many cells in a row: a grid lays out each column it has, so
/// one row of hundreds of thousands of cells would stall it before anything shows.
pub const TABLE_MAX_COLUMNS: u32 = 1_000;
/// How many rows from the start the delimiter and quote are found from.
const SAMPLE_RECORDS: usize = 100;
/// A file not named as a table is offered the Table tab only when this many rows
/// or more parse to one width (two lines of prose with one comma each are not a table).
const SNIFF_RECORDS: usize = 3;

/// How a delimited file is written, found once when it opens and kept.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct TableDialect {
    /// One of `,` `;` tab `|`.
    pub delimiter: String,
    /// `"`, or `'` for a file that quotes only with it.
    pub quote: String,
    /// The break that ends a row.
    pub record_break: LineEnding,
    /// The break inside a quoted cell (the row's when the file has none).
    pub cell_break: LineEnding,
    /// Every row ends with `record_break` and every break inside a cell is
    /// `cell_break`: a save writes each break that way. Otherwise a save writes
    /// the text editor's majority, as for any text file that mixes them.
    pub breaks_kept: bool,
}

/// A file the editor opens as a table.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct TableOpened {
    pub dialect: TableDialect,
    /// Named or typed as CSV or TSV: it opens on the Table tab. A file found to
    /// be a table only by reading it opens on Text, with Table beside it.
    pub by_name: bool,
    /// At most 100,000 rows, 1,000 cells in a row and 8 MiB: otherwise the Table
    /// tab is unavailable.
    pub fits: bool,
    pub rows: u32,
    /// The widest row's cells.
    pub columns: u32,
}

/// One edit of the text, in UTF-16 code units (what a phone's text view counts):
/// replace `from..to` with `insert`. A table edit is always one such change, so it
/// is one step of the text view's undo.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct TableChange {
    pub from: u32,
    pub to: u32,
    pub insert: String,
}

/// A cell as the grid shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
pub struct TableCell {
    /// Its value: quotes taken off, doubled quotes single, line breaks as LF.
    pub value: String,
    /// Starts with `=`, `+`, `-` or `@` and isn't a plain number: other
    /// spreadsheet apps may run it as a formula. It is never rewritten.
    pub formula: bool,
}

/// The most rows a table may have for the Table tab.
///
/// ```
/// assert_eq!(hushos_core::table_max_rows(), 100_000);
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn table_max_rows() -> u32 {
    TABLE_MAX_ROWS
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// Named or typed as a table; `tab` for TSV.
    Named {
        tab: bool,
    },
    /// Plain text that may be a table if it reads as one.
    Sniffed,
    Not,
}

fn kind_of(name: &str, mime: Option<&str>) -> Kind {
    let lower = name.to_lowercase();
    let ext = match lower.rfind('.') {
        Some(at) if at > 0 => &lower[at + 1..],
        _ => "",
    };
    let essence = mime.unwrap_or("").split(';').next().unwrap_or("").trim().to_lowercase();
    match ext {
        "tsv" | "tab" => return Kind::Named { tab: true },
        "csv" => return Kind::Named { tab: false },
        _ => {}
    }
    match essence.as_str() {
        "text/tab-separated-values" => return Kind::Named { tab: true },
        "text/csv" => return Kind::Named { tab: false },
        _ => {}
    }
    let plain = matches!(essence.as_str(), "" | "text/plain" | "application/octet-stream");
    let unnamed = matches!(lower.as_str(), "dockerfile" | "makefile") || lower.starts_with('.');
    if plain && !unnamed && matches!(ext, "" | "txt" | "text" | "dat") {
        Kind::Sniffed
    } else {
        Kind::Not
    }
}

/// Whether a file of this name and type may open as a table, decided by its bytes
/// after that (`table_open`).
///
/// ```
/// use hushos_core::table_kind;
/// assert!(table_kind("sales.csv".into(), None));
/// assert!(table_kind("notes.txt".into(), Some("text/plain".into())));
/// assert!(!table_kind("main.rs".into(), None));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn table_kind(name: String, mime: Option<String>) -> bool {
    kind_of(&name, mime.as_deref()) != Kind::Not
}

#[derive(Debug, Clone, Copy)]
struct Cell {
    start: usize,
    end: usize,
}

#[derive(Debug, Clone, Copy)]
struct Record {
    start: usize,
    /// Where the row's cells end: before its line break.
    end: usize,
    /// After its line break; `end` when it has none (the last row, no final newline).
    next: usize,
    first: usize,
    count: usize,
}

#[derive(Debug, Default)]
struct Parsed {
    records: Vec<Record>,
    cells: Vec<Cell>,
    width: usize,
    /// The last cell's quote is never closed: the text ends inside it.
    open_end: bool,
}

/* One row as the scan finds it: where it starts, where its cells end, where the next starts, how many cells. */
#[derive(Debug, Clone, Copy)]
struct Span {
    start: usize,
    end: usize,
    next: usize,
    count: usize,
}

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
fn scan(
    text: &[u8],
    delimiter: u8,
    quote: u8,
    mut cell: impl FnMut(usize, usize, bool),
    mut row: impl FnMut(Span) -> bool,
) -> bool {
    let n = text.len();
    let mut at = 0;
    let mut open;
    if n == 0 {
        return false;
    }
    loop {
        let start = at;
        let mut count = 0;
        let end;
        loop {
            let first = at;
            open = false;
            let quoted = at < n && text[at] == quote;
            if quoted {
                at += 1;
                loop {
                    match text[at..].iter().position(|&byte| byte == quote) {
                        None => {
                            at = n;
                            open = true;
                            break;
                        }
                        Some(found) => {
                            at += found + 1;
                            if at < n && text[at] == quote {
                                at += 1;
                                continue;
                            }
                            break;
                        }
                    }
                }
            }
            let unquoted = at;
            while at < n && text[at] != delimiter && text[at] != b'\n' {
                at += 1;
            }
            let mut stop_at = at;
            if at < n && text[at] == b'\n' && at > unquoted && text[at - 1] == b'\r' {
                stop_at = at - 1;
            }
            cell(first, stop_at, quoted && !open && stop_at == unquoted);
            count += 1;
            if at < n && text[at] == delimiter {
                at += 1;
                continue;
            }
            end = stop_at;
            break;
        }
        let next = if at < n { at + 1 } else { end };
        let go_on = row(Span { start, end, next, count });
        if at >= n {
            return open;
        }
        at += 1;
        // Ended by its final line break (outside any quote), or stopped.
        if at == n || !go_on {
            return false;
        }
    }
}

/* The rows and cells of a text, indexed (`stop`: only the sample's first rows). */
fn parse(text: &[u8], delimiter: u8, quote: u8, stop: Option<usize>) -> Parsed {
    let mut cells = Vec::new();
    let mut records = Vec::new();
    let mut width = 0;
    let mut seen = 0;
    let open_end = scan(
        text,
        delimiter,
        quote,
        |start, end, _| cells.push(Cell { start, end }),
        |span| {
            width = width.max(span.count);
            records.push(Record {
                start: span.start,
                end: span.end,
                next: span.next,
                first: seen,
                count: span.count,
            });
            seen += span.count;
            stop.is_none_or(|rows| records.len() < rows)
        },
    );
    Parsed { records, cells, width, open_end }
}

/*
 * How many rows a text has and how wide its widest is, counted without indexing it, stopped as soon
 * as either passes its bound: what decides whether a text shows as a table.
 */
fn measure(text: &[u8], delimiter: u8, quote: u8, max_rows: usize, max_columns: usize) -> (usize, usize) {
    let (mut rows, mut width) = (0, 0);
    scan(
        text,
        delimiter,
        quote,
        |_, _, _| {},
        |span| {
            rows += 1;
            width = width.max(span.count);
            rows <= max_rows && width <= max_columns
        },
    );
    (rows, width)
}

/// A cell's value from its raw text: the quotes taken off and doubled ones made
/// single, anything after the closing quote kept as it is.
fn value_of(raw: &str, quote: char) -> String {
    let Some(rest) = raw.strip_prefix(quote) else { return raw.to_owned() };
    let mut out = String::with_capacity(rest.len());
    let mut chars = rest.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        if c != quote {
            out.push(c);
            continue;
        }
        if chars.peek().map(|&(_, next)| next) == Some(quote) {
            out.push(quote);
            chars.next();
            continue;
        }
        out.push_str(&rest[at + c.len_utf8()..]);
        return out;
    }
    out
}

/// Line breaks as the editor keeps them (CRLF and a lone CR as LF).
fn line_feeds(value: &str) -> String {
    if value.contains('\r') {
        value.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        value.to_owned()
    }
}

/// A value as a cell's raw text: quoted (quotes doubled) only when it holds the
/// delimiter, the quote or a line break.
fn encode_value(value: &str, delimiter: char, quote: char) -> String {
    let value = line_feeds(value);
    if value.contains(delimiter) || value.contains(quote) || value.contains('\n') {
        let mut out = String::with_capacity(value.len() + 2);
        out.push(quote);
        for c in value.chars() {
            if c == quote {
                out.push(quote);
            }
            out.push(c);
        }
        out.push(quote);
        out
    } else {
        value
    }
}

/// A plain number, which spreadsheets read as one even with a sign in front.
fn number(value: &str) -> bool {
    let body = value.strip_prefix(['+', '-']).unwrap_or(value);
    let (mantissa, exponent) = match body.find(['e', 'E']) {
        Some(at) => (&body[..at], Some(&body[at + 1..])),
        None => (body, None),
    };
    let mut digits = 0;
    let mut separators = 0;
    for c in mantissa.chars() {
        match c {
            '0'..='9' => digits += 1,
            '.' | ',' => separators += 1,
            _ => return false,
        }
    }
    if digits == 0 || separators > 1 {
        return false;
    }
    match exponent {
        None => true,
        Some(exponent) => {
            let exponent = exponent.strip_prefix(['+', '-']).unwrap_or(exponent);
            !exponent.is_empty() && exponent.chars().all(|c| c.is_ascii_digit())
        }
    }
}

/// Whether other spreadsheet apps may run a value as a formula: it starts with
/// `=`, `+`, `-` or `@`, and is more than that sign alone and not a plain number.
///
/// ```
/// use hushos_core::table_formula;
/// assert!(table_formula("=SUM(A1:A3)".into()));
/// assert!(!table_formula("-12.5".into()));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn table_formula(value: String) -> bool {
    let first = value.chars().next();
    matches!(first, Some('=' | '+' | '-' | '@')) && value.chars().count() > 1 && !number(&value)
}

fn ending(crlf: bool) -> LineEnding {
    if crlf {
        LineEnding::Crlf
    } else {
        LineEnding::Lf
    }
}

/// The majority of `counts` (LF, CRLF), the first seen on a tie, `fallback` when none.
fn majority(lf: usize, crlf: usize, first: Option<LineEnding>, fallback: LineEnding) -> LineEnding {
    if crlf > lf {
        LineEnding::Crlf
    } else if lf > crlf {
        LineEnding::Lf
    } else {
        first.unwrap_or(fallback)
    }
}

/* What one pass over the file as it is finds: its rows, its widest row, and its line breaks. */
struct Shape {
    rows: usize,
    width: usize,
    record_break: LineEnding,
    cell_break: LineEnding,
    breaks_kept: bool,
}

/*
 * One pass over the file as it is (its decoded text with every CR), nothing indexed: how many rows
 * and how wide the widest, and whether rows end with one style and cells break lines with one
 * (perhaps another), or the file mixes them some other way.
 */
fn shape_of(raw: &str, delimiter: u8, quote: u8, fallback: LineEnding) -> Shape {
    let bytes = raw.as_bytes();
    let (mut rows, mut width) = (0, 0);
    let (mut row_lf, mut row_crlf, mut row_first) = (0, 0, None);
    let (mut cell_lf, mut cell_crlf, mut cell_first) = (0, 0, None);
    scan(
        bytes,
        delimiter,
        quote,
        |_, _, _| {},
        |span| {
            rows += 1;
            width = width.max(span.count);
            if span.next > span.end {
                let crlf = span.next - span.end == 2;
                if crlf {
                    row_crlf += 1
                } else {
                    row_lf += 1
                }
                row_first.get_or_insert(ending(crlf));
            }
            let mut from = span.start;
            // Every LF before the row's own break is inside a cell: delimiters are never LF.
            while let Some(found) = bytes[from..span.end].iter().position(|&byte| byte == b'\n') {
                let at = from + found;
                let crlf = at > span.start && bytes[at - 1] == b'\r';
                if crlf {
                    cell_crlf += 1
                } else {
                    cell_lf += 1
                }
                cell_first.get_or_insert(ending(crlf));
                from = at + 1;
            }
            true
        },
    );
    let record_break = majority(row_lf, row_crlf, row_first, fallback);
    let cell_break = majority(cell_lf, cell_crlf, cell_first, record_break);
    let breaks_kept = (row_lf == 0 || row_crlf == 0) && (cell_lf == 0 || cell_crlf == 0);
    Shape { rows, width, record_break, cell_break, breaks_kept }
}

const CANDIDATES: [u8; 4] = *b",;\t|";

/// How well one delimiter reads the sample: how many rows have the width most
/// rows have (two cells or more), and how many rows were read (blank lines aside).
#[derive(Debug, Clone, Copy)]
struct Fit {
    delimiter: u8,
    agree: usize,
    rows: usize,
}

fn fit(text: &[u8], delimiter: u8, quote: u8) -> Option<Fit> {
    // Streamed, nothing indexed: a first row of millions of delimiters costs one pass, not a cell index.
    let mut tally: Vec<(usize, usize)> = Vec::new();
    let (mut read, mut rows) = (0, 0);
    scan(
        text,
        delimiter,
        quote,
        |_, _, _| {},
        |span| {
            read += 1;
            if span.end > span.start {
                rows += 1;
                match tally.iter_mut().find(|(seen, _)| *seen == span.count) {
                    Some((_, count)) => *count += 1,
                    None => tally.push((span.count, 1)),
                }
            }
            read < SAMPLE_RECORDS
        },
    );
    let (width, agree) = tally.into_iter().max_by_key(|&(width, count)| (count, width))?;
    (width >= 2).then_some(Fit { delimiter, agree, rows })
}

/// Every comma in the text, quoted ones aside, sits between two digits: a decimal
/// comma, so semicolons are the delimiter when both read the sample equally.
fn decimal_commas(sample: &[u8], quote: u8) -> bool {
    let mut quoted = false;
    let mut any = false;
    for (at, &byte) in sample.iter().enumerate() {
        if byte == quote {
            quoted = !quoted;
        } else if byte == b',' && !quoted {
            any = true;
            let before = at > 0 && sample[at - 1].is_ascii_digit();
            let after = sample.get(at + 1).is_some_and(u8::is_ascii_digit);
            if !(before && after) {
                return false;
            }
        }
    }
    any
}

/// The delimiter that reads the most rows to one width (two or more cells): ties
/// go to semicolons over decimal commas, then to the file's kind (tab first for
/// TSV, else comma, semicolon, tab, pipe).
fn delimiter_of(text: &[u8], quote: u8, tab: bool) -> Option<Fit> {
    let order: Vec<u8> = if tab {
        std::iter::once(b'\t').chain(CANDIDATES.iter().copied().filter(|&c| c != b'\t')).collect()
    } else {
        CANDIDATES.to_vec()
    };
    let fits: Vec<Fit> = order.iter().filter_map(|&delimiter| fit(text, delimiter, quote)).collect();
    let score = |fit: &Fit| fit.agree as f64 / fit.rows as f64;
    let best = fits.iter().map(score).fold(f64::NAN, f64::max);
    let tied: Vec<Fit> = fits.into_iter().filter(|fit| score(fit) == best).collect();
    if tied.iter().any(|fit| fit.delimiter == b',')
        && tied.iter().any(|fit| fit.delimiter == b';')
        && decimal_commas(text, quote)
    {
        return tied.into_iter().find(|fit| fit.delimiter == b';');
    }
    tied.into_iter().next()
}

/// `'` only for a file whose sample has cells quoted with it, every one closed,
/// and none quoted with `"`.
fn quote_of(text: &[u8], tab: bool) -> u8 {
    // Streamed over the sample like `fit`: no cell is kept, however many a row has.
    let sample = |delimiter: u8, quote: u8, cell: &mut dyn FnMut(usize, bool)| {
        let mut read = 0;
        scan(
            text,
            delimiter,
            quote,
            |start, _, whole| cell(start, whole),
            |_| {
                read += 1;
                read < SAMPLE_RECORDS
            },
        );
    };
    let double = delimiter_of(text, b'"', tab).map_or(b',', |fit| fit.delimiter);
    let mut doubled = false;
    sample(double, b'"', &mut |start, _| doubled |= text.get(start) == Some(&b'"'));
    if doubled {
        return b'"';
    }
    let single = delimiter_of(text, b'\'', tab).map_or(double, |fit| fit.delimiter);
    let (mut quoted, mut closed) = (0, true);
    sample(single, b'\'', &mut |start, whole| {
        if text.get(start) == Some(&b'\'') {
            quoted += 1;
            closed &= whole;
        }
    });
    if quoted > 0 && closed {
        b'\''
    } else {
        b'"'
    }
}

/// Whether bytes that open for editing open as a table, and how it is written.
/// `None` for a file of another kind, one that doesn't open for editing, and
/// plain text that doesn't read as a table (three rows or more of one width,
/// two cells or more, every row of the sample).
///
/// ```
/// use hushos_core::{table_open, LineEnding};
/// let opened = table_open("prices.csv".into(), None, b"\xef\xbb\xbfName;Price\r\nApple;1,50\r\n".to_vec()).unwrap();
/// assert_eq!((opened.dialect.delimiter.as_str(), opened.dialect.record_break), (";", LineEnding::Crlf));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn table_open(name: String, mime: Option<String>, bytes: Vec<u8>) -> Option<TableOpened> {
    let kind = kind_of(&name, mime.as_deref());
    let tab = match kind {
        Kind::Not => return None,
        Kind::Named { tab } => tab,
        Kind::Sniffed => false,
    };
    let TextOpened::Editable { format, text } = text_open(bytes.clone()) else { return None };
    let raw = decoded_as_is(&bytes, format.encoding)?;
    let sample = text.as_bytes();
    let quote = quote_of(sample, tab);
    let found = delimiter_of(sample, quote, tab);
    let delimiter = match (kind, found) {
        (Kind::Sniffed, Some(fit)) if fit.agree == fit.rows && fit.rows >= SNIFF_RECORDS => fit.delimiter,
        (Kind::Sniffed, _) => return None,
        (_, Some(fit)) => fit.delimiter,
        (_, None) if tab => b'\t',
        (_, None) => b',',
    };
    let shape = shape_of(&raw, delimiter, quote, format.line_ending);
    let fits = shape.rows <= TABLE_MAX_ROWS as usize
        && shape.width <= TABLE_MAX_COLUMNS as usize
        && bytes.len() as u64 <= TABLE_MAX_BYTES;
    Some(TableOpened {
        dialect: TableDialect {
            delimiter: (delimiter as char).to_string(),
            quote: (quote as char).to_string(),
            record_break: shape.record_break,
            cell_break: shape.cell_break,
            breaks_kept: shape.breaks_kept,
        },
        by_name: matches!(kind, Kind::Named { .. }),
        fits,
        rows: shape.rows.min(u32::MAX as usize) as u32,
        columns: shape.width.min(u32::MAX as usize) as u32,
    })
}

/// Whether the editor's text, as it is now, shows as a table at most
/// `max_columns` wide (the phones' grids draw fewer than the 1,000 the web's
/// does): 100,000 rows or fewer and 8 MiB of UTF-8 or less. Counted without
/// indexing the text, and stopped as soon as a bound is passed, so an edit
/// that takes a table past its limits is caught cheaply before a grid is built.
///
/// ```
/// use hushos_core::{table_fits, LineEnding, TableDialect};
/// let dialect = TableDialect { delimiter: ",".into(), quote: "\"".into(), record_break: LineEnding::Lf, cell_break: LineEnding::Lf, breaks_kept: true };
/// assert!(table_fits("a,b\n".into(), dialect.clone(), 2));
/// assert!(!table_fits("a,b,c\n".into(), dialect, 2));
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn table_fits(text: String, dialect: TableDialect, max_columns: u32) -> bool {
    if text.len() as u64 > TABLE_MAX_BYTES {
        return false;
    }
    let (delimiter, quote) = (byte_of(&dialect.delimiter, b','), byte_of(&dialect.quote, b'"'));
    let max_columns = max_columns.min(TABLE_MAX_COLUMNS) as usize;
    let (rows, width) = measure(text.as_bytes(), delimiter, quote, TABLE_MAX_ROWS as usize, max_columns);
    rows <= TABLE_MAX_ROWS as usize && width <= max_columns
}

fn break_str(ending: LineEnding) -> &'static str {
    match ending {
        LineEnding::Lf => "\n",
        LineEnding::Crlf => "\r\n",
    }
}

/// The editor's text written as a table file: when the dialect keeps its breaks,
/// each row's break as `record_break` and each break inside a cell as
/// `cell_break`; otherwise as the text editor writes it (`text_encode`, the
/// majority). The encoding and byte order mark are the session's.
///
/// ```
/// use hushos_core::{table_encode, LineEnding, TableDialect, TextEncoding, TextFormat};
/// let format = TextFormat { encoding: TextEncoding::Utf8, line_ending: LineEnding::Crlf, mixed: true };
/// let dialect = TableDialect { delimiter: ",".into(), quote: "\"".into(), record_break: LineEnding::Crlf, cell_break: LineEnding::Lf, breaks_kept: true };
/// assert_eq!(table_encode(format, dialect, "a,\"b\nc\"\nd,e\n".into()), b"a,\"b\nc\"\r\nd,e\r\n".to_vec());
/// ```
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn table_encode(format: TextFormat, dialect: TableDialect, text: String) -> Vec<u8> {
    if !dialect.breaks_kept {
        return super::text_edit::text_encode(format, text);
    }
    let text = line_feeds(&text);
    let (delimiter, quote) = (byte_of(&dialect.delimiter, b','), byte_of(&dialect.quote, b'"'));
    let (row, cell) = (break_str(dialect.record_break), break_str(dialect.cell_break));
    let mut out = String::with_capacity(text.len() + text.len() / 16);
    scan(
        text.as_bytes(),
        delimiter,
        quote,
        |_, _, _| {},
        |span| {
            // Every LF before the row's own break is inside a cell: delimiters are never LF.
            for (index, piece) in text[span.start..span.end].split('\n').enumerate() {
                if index > 0 {
                    out.push_str(cell);
                }
                out.push_str(piece);
            }
            if span.next > span.end {
                out.push_str(row);
            }
            true
        },
    );
    encode_in(format.encoding, out)
}

fn byte_of(text: &str, fallback: u8) -> u8 {
    match text.as_bytes() {
        [byte] if byte.is_ascii() => *byte,
        _ => fallback,
    }
}

fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

struct Doc {
    text: String,
    parsed: Parsed,
    delimiter: u8,
    quote: u8,
}

/* How the session writes the file a table is: what a save's size is worked out from. */
struct Written<'a> {
    format: TextFormat,
    dialect: &'a TableDialect,
}

impl Doc {
    fn new(text: String, delimiter: u8, quote: u8) -> Self {
        let parsed = parse(text.as_bytes(), delimiter, quote, None);
        Doc { text, parsed, delimiter, quote }
    }

    fn record(&self, row: u32) -> Option<Record> {
        self.parsed.records.get(row as usize).copied()
    }

    fn raw(&self, record: &Record, column: usize) -> Option<&str> {
        (column < record.count).then(|| {
            let cell = self.parsed.cells[record.first + column];
            &self.text[cell.start..cell.end]
        })
    }

    fn value(&self, row: u32, column: u32) -> String {
        match self.record(row).and_then(|record| self.raw(&record, column as usize).map(str::to_owned)) {
            Some(raw) => value_of(&raw, self.quote as char),
            None => String::new(),
        }
    }

    /*
     * Applies edits (sorted, not overlapping, byte offsets into the text) as one change: from the
     * first edit's start to the last one's end, in UTF-16 units of the text before it.
     */
    fn apply(&mut self, edits: Vec<(usize, usize, String)>) -> Option<TableChange> {
        let (first, last) = (edits.first()?.0, edits.last()?.1);
        let mut middle = String::new();
        let mut at = first;
        for (from, to, insert) in &edits {
            middle.push_str(&self.text[at..*from]);
            middle.push_str(insert);
            at = *to;
        }
        let from = utf16_len(&self.text[..first]);
        let to = from + utf16_len(&self.text[first..last]);
        let mut next = String::with_capacity(self.text.len() + middle.len());
        next.push_str(&self.text[..first]);
        next.push_str(&middle);
        next.push_str(&self.text[last..]);
        *self = Doc::new(next, self.delimiter, self.quote);
        Some(TableChange { from: from as u32, to: to as u32, insert: middle })
    }

    /* An empty cell written so its row stays one: `""` where an empty row would vanish. */
    fn empty_cell(&self) -> String {
        let quote = self.quote as char;
        format!("{quote}{quote}")
    }

    /*
     * What goes before anything written at `position`: at the end of a text that ends inside a quote
     * never closed, the quote is closed first (the cell keeps its value), so what is added is new
     * cells or rows, never more of that cell.
     */
    fn closing(&self, position: usize) -> String {
        if self.parsed.open_end && position == self.text.len() {
            (self.quote as char).to_string()
        } else {
            String::new()
        }
    }

    fn set(&mut self, row: u32, column: u32, value: &str) -> Option<TableChange> {
        let record = self.record(row)?;
        let value = line_feeds(value);
        if value == self.value(row, column) {
            return None;
        }
        let mut encoded = encode_value(&value, self.delimiter as char, self.quote as char);
        let column = column as usize;
        let last_unended = record.next == record.end;
        if column < record.count {
            let cell = self.parsed.cells[record.first + column];
            if encoded.is_empty() && record.count == 1 && last_unended {
                encoded = self.empty_cell();
            }
            self.apply(vec![(cell.start, cell.end, encoded)])
        } else {
            let pad = (self.delimiter as char).to_string().repeat(column - record.count + 1);
            self.apply(vec![(record.end, record.end, self.closing(record.end) + &pad + &encoded)])
        }
    }

    fn insert_row(&mut self, at: u32) -> Option<TableChange> {
        let rows = self.parsed.records.len();
        let at = (at as usize).min(rows);
        let cells = (self.delimiter as char).to_string().repeat(self.parsed.width.max(1) - 1);
        if rows == 0 {
            return self.apply(vec![(0, self.text.len(), "\n".to_owned())]);
        }
        if at < rows {
            let start = self.parsed.records[at].start;
            return self.apply(vec![(start, start, cells + "\n")]);
        }
        let end = self.text.len();
        let last = self.parsed.records[rows - 1];
        if last.next > last.end {
            self.apply(vec![(end, end, cells + "\n")])
        } else {
            // No final newline, and none added: the new row is the last, its cells written.
            let row = if cells.is_empty() { self.empty_cell() } else { cells };
            self.apply(vec![(end, end, format!("{}\n{row}", self.closing(end)))])
        }
    }

    fn remove_row(&mut self, row: u32) -> Option<TableChange> {
        let record = self.record(row)?;
        let edit = if record.next > record.end {
            (record.start, record.next, String::new())
        } else if row > 0 {
            // The last row, with no final newline: the break before it goes with it, so none is added.
            let before = self.parsed.records[row as usize - 1];
            if before.end == before.start {
                // A blank row before it would go too (a blank last row is no row): written as `""`.
                (before.start, record.end, self.empty_cell())
            } else {
                (before.end, record.end, String::new())
            }
        } else {
            (record.start, record.end, String::new())
        };
        self.apply(vec![edit])
    }

    /* The same for a move, which may give the text it started from (a blank row past a blank one): no change. */
    fn apply_changed(&mut self, edits: Vec<(usize, usize, String)>) -> Option<TableChange> {
        let edits =
            edits.into_iter().filter(|(from, to, insert)| self.text[*from..*to] != **insert).collect();
        self.apply(edits)
    }

    /*
     * What a move of rows adds: the quote never closed of the last row moved past, and the `""` a
     * blank row is written as where it ends a text with no final newline.
     */
    fn row_move_adds(&self, from: usize, to: usize) -> (String, String) {
        let records = &self.parsed.records;
        let last = records[from.max(to)];
        // The row that is the last of these after the move.
        let bottom = records[if from < to { from } else { from - 1 }];
        let blank = last.next == last.end && bottom.start == bottom.end;
        (self.closing(last.end), if blank { self.empty_cell() } else { String::new() })
    }

    /*
     * Whether row `from` can be moved to `to`: not when the file a save then writes is one the editor
     * wouldn't open again. A move adds three characters at most, but a file whose breaks were mixed
     * is written with one kind from its first edit on.
     */
    fn row_move_fits(&self, from: u32, to: u32, file: Written) -> bool {
        let (from, to) = (from as usize, to as usize);
        let rows = self.parsed.records.len();
        if from == to || from >= rows || to >= rows {
            return true;
        }
        let (closing, kept) = self.row_move_adds(from, to);
        self.fits((closing.len() + kept.len()) as u64, Some(file))
    }

    /*
     * Row `from` moved so it is row `to`, its text verbatim: the rows between shift by one, every
     * other row keeps its bytes. With no final newline none is added, whichever row is last after it;
     * a blank row made the last one is written as `""`, where a blank line would be no row at all.
     */
    fn move_row(&mut self, from: u32, to: u32) -> Option<TableChange> {
        let (from, to) = (from as usize, to as usize);
        let records = &self.parsed.records;
        if from == to || from >= records.len() || to >= records.len() {
            return None;
        }
        let (first, last) = (records[from.min(to)], records[from.max(to)]);
        let (closing, kept) = self.row_move_adds(from, to);
        let rows = |a: usize, b: usize| &self.text[records[a].start..records[b].end];
        let moved = rows(from, from);
        let (above, below) =
            if from < to { (rows(from + 1, to), moved) } else { (moved, rows(to, from - 1)) };
        let end = if last.next > last.end { "\n" } else { "" };
        let insert = format!("{above}{closing}\n{below}{kept}{end}");
        self.apply_changed(vec![(first.start, last.next, insert)])
    }

    /*
     * Blank lines are left alone by column edits: they hold no cells to move. Unless the table is
     * nothing else: each is then its one empty cell, which a column is added beside.
     */
    fn insert_column(&mut self, at: u32) -> Option<TableChange> {
        let at = at as usize;
        let delimiter = (self.delimiter as char).to_string();
        let mut edits = Vec::new();
        let blank = self.text.bytes().all(|byte| byte == b'\n');
        for record in &self.parsed.records {
            if (record.end == record.start && !blank) || record.count < at {
                continue;
            }
            let position =
                if at < record.count { self.parsed.cells[record.first + at].start } else { record.end };
            edits.push((position, position, self.closing(position) + &delimiter));
        }
        self.apply(edits)
    }

    /*
     * What moving column `from` to `to` does to a row: how many bytes longer it gets (delimiters and
     * a quote never closed, closed), worked out from where its cells are; nothing is written. Zero
     * for a row the move doesn't touch. A value that lands past the row's end is the one that can
     * make it much longer: every cell up to there is then written.
     */
    fn column_move_growth(&self, record: &Record, from: usize, to: usize) -> usize {
        let count = record.count;
        if count <= from.min(to) {
            return 0;
        }
        let cells = &self.parsed.cells[record.first..record.first + count];
        let last = cells[count - 1];
        // The last cell's quote, closed when the cell is no longer the last.
        let open = self.closing(last.end).len();
        if from < to {
            let moved = cells[from];
            let past = if to >= count && moved.end > moved.start { to - count + 1 } else { 0 };
            past + if from < count - 1 { open } else { 0 }
        } else if from < count {
            if from == count - 1 {
                open
            } else {
                0
            }
        } else {
            (last.end > last.start) as usize
        }
    }

    /*
     * Whether column `from` can be moved to `to`: not when that writes out so many short rows that the
     * text is past TABLE_MAX_BYTES, nor, saved in the session's encoding and line breaks (`file`), a
     * file the editor wouldn't open again. Worked out before anything of the move is made.
     */
    fn column_move_fits(&self, from: u32, to: u32, file: Option<Written>) -> bool {
        let (from, to) = (from as usize, to as usize);
        if from == to || from >= self.parsed.width || to >= self.parsed.width {
            return true;
        }
        let growth: u64 =
            self.parsed.records.iter().map(|record| self.column_move_growth(record, from, to) as u64).sum();
        self.fits(growth, file)
    }

    /*
     * Whether this text, `growth` ASCII characters longer, is within both limits. One no longer is as
     * large as it was, but not its file where a save writes every break as CRLF, the LF ones too.
     */
    fn fits(&self, growth: u64, file: Option<Written>) -> bool {
        let rewritten = file
            .as_ref()
            .is_some_and(|file| !file.dialect.breaks_kept && file.format.line_ending == LineEnding::Crlf);
        if growth == 0 && !rewritten {
            return true;
        }
        self.text.len() as u64 + growth <= TABLE_MAX_BYTES
            && file.is_none_or(|file| self.saved_size(&file, growth) <= TEXT_EDIT_LIMIT)
    }

    /* The bytes a save writes (table_encode) of this text with `growth` ASCII characters more. */
    fn saved_size(&self, file: &Written, growth: u64) -> u64 {
        let breaks = self.text.bytes().filter(|byte| *byte == b'\n').count() as u64;
        let ended = self.parsed.records.iter().filter(|record| record.next > record.end).count() as u64;
        let written = |ending: LineEnding, count: u64| if ending == LineEnding::Crlf { count } else { 0 };
        // Each break written as CRLF is a character more: a row's and a cell's own, or the file's one way.
        let returns = if file.dialect.breaks_kept {
            written(file.dialect.record_break, ended) + written(file.dialect.cell_break, breaks - ended)
        } else {
            written(file.format.line_ending, breaks)
        };
        let added = growth + returns;
        match file.format.encoding {
            TextEncoding::Utf8 => self.text.len() as u64 + added,
            TextEncoding::Utf8Bom => 3 + self.text.len() as u64 + added,
            TextEncoding::Utf16Le | TextEncoding::Utf16Be => 2 + (utf16_len(&self.text) as u64 + added) * 2,
        }
    }

    /*
     * Column `from` moved so it is column `to`, each cell's text verbatim. A row keeps the number of
     * cells it has, the ones it is short of counting as empty: only where a value lands past its end
     * is the row written out that far. So a row too short for both columns, and a blank line, keep
     * their bytes.
     */
    fn move_column(&mut self, from: u32, to: u32) -> Option<TableChange> {
        if !self.column_move_fits(from, to, None) {
            return None;
        }
        let (from, to) = (from as usize, to as usize);
        if from == to || from >= self.parsed.width || to >= self.parsed.width {
            return None;
        }
        let delimiter = (self.delimiter as char).to_string();
        let mut edits = Vec::new();
        for record in &self.parsed.records {
            let count = record.count;
            if count <= from.min(to) {
                continue;
            }
            let cells = &self.parsed.cells[record.first..record.first + count];
            let (start, end) = (cells[from.min(to)].start, cells[from.max(to).min(count - 1)].end);
            // A quote never closed ends the text: closed when its cell is no longer the last.
            let closing = self.closing(end);
            let insert = if from < to {
                let moved = &self.text[cells[from].start..cells[from].end];
                // The cells after it, up to where it goes or the row's end, as they are.
                let passed = if from < count - 1 {
                    format!("{}{closing}{delimiter}", &self.text[cells[from + 1].start..end])
                } else {
                    String::new()
                };
                // Past the row's end only a value is written, after the cells it is short of.
                let past = if to >= count && !moved.is_empty() { to - count + 1 } else { 0 };
                passed + &delimiter.repeat(past) + moved
            } else if from < count {
                let moved = &self.text[cells[from].start..cells[from].end];
                format!("{moved}{closing}{delimiter}{}", &self.text[start..cells[from - 1].end])
            } else {
                // A cell the row doesn't have comes in empty, in the place of an empty last one if it has one.
                let last = cells[count - 1];
                if last.end > last.start {
                    format!("{delimiter}{}", &self.text[start..end])
                } else if count - 1 == to {
                    String::new()
                } else {
                    format!("{delimiter}{}", &self.text[start..end - 1])
                }
            };
            edits.push((start, end, insert));
        }
        self.apply_changed(edits)
    }

    fn remove_column(&mut self, column: u32) -> Option<TableChange> {
        let column = column as usize;
        let mut edits = Vec::new();
        for record in &self.parsed.records {
            if record.end == record.start || record.count <= column {
                continue;
            }
            let cells = &self.parsed.cells[record.first..record.first + record.count];
            let (from, to) = if record.count == 1 {
                (cells[0].start, cells[0].end)
            } else if column > 0 {
                (cells[column - 1].end, cells[column].end)
            } else {
                (cells[0].start, cells[1].start)
            };
            // The last row, with no final newline, left with nothing would be no row at all: `""` keeps it.
            if record.next == record.end && (record.end - record.start) == to - from {
                edits.push((record.start, record.end, self.empty_cell()));
            } else {
                edits.push((from, to, String::new()));
            }
        }
        self.apply(edits)
    }
}

/// One table on screen: the editor's text read as rows and cells, and its edits.
/// Every edit changes this table's text and returns the same change for the text
/// view, so the two never differ. A text changed elsewhere (the Text tab, Undo,
/// a draft restored) is read into a new one.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct TableDocument {
    doc: Mutex<Doc>,
    dialect: TableDialect,
}

impl std::fmt::Debug for TableDocument {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TableDocument").finish_non_exhaustive()
    }
}

impl TableDocument {
    fn doc(&self) -> MutexGuard<'_, Doc> {
        self.doc.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl TableDocument {
    /// The editor's text (LF breaks, no byte order mark) in `dialect`.
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new(text: String, dialect: TableDialect) -> std::sync::Arc<Self> {
        let doc =
            Doc::new(line_feeds(&text), byte_of(&dialect.delimiter, b','), byte_of(&dialect.quote, b'"'));
        std::sync::Arc::new(TableDocument { doc: Mutex::new(doc), dialect })
    }

    pub fn text(&self) -> String {
        self.doc().text.clone()
    }

    pub fn rows(&self) -> u32 {
        self.doc().parsed.records.len() as u32
    }

    /// The widest row's cells: the grid's columns.
    pub fn columns(&self) -> u32 {
        self.doc().parsed.width as u32
    }

    /// How many cells `row` has (fewer than `columns` in an uneven file).
    pub fn width(&self, row: u32) -> u32 {
        self.doc().record(row).map_or(0, |record| record.count as u32)
    }

    /// `row`'s cells, only those it has.
    pub fn row(&self, row: u32) -> Vec<TableCell> {
        let doc = self.doc();
        let Some(record) = doc.record(row) else { return Vec::new() };
        (0..record.count)
            .map(|column| {
                let value = value_of(doc.raw(&record, column).unwrap_or(""), doc.quote as char);
                let formula = table_formula(value.clone());
                TableCell { value, formula }
            })
            .collect()
    }

    /// The value of a cell; empty for one the row doesn't have.
    pub fn value(&self, row: u32, column: u32) -> String {
        self.doc().value(row, column)
    }

    /// A cell's new value, or `None` when it already holds it. A cell past its
    /// row's end is reached with empty cells.
    pub fn set(&self, row: u32, column: u32, value: String) -> Option<TableChange> {
        self.doc().set(row, column, &value)
    }

    /// An empty row before row `at` (at the end for `rows`), as wide as the widest.
    pub fn insert_row(&self, at: u32) -> Option<TableChange> {
        self.doc().insert_row(at)
    }

    pub fn remove_row(&self, row: u32) -> Option<TableChange> {
        self.doc().remove_row(row)
    }

    /// Whether row `from` can be moved to `to`. Not when the file a save writes in the
    /// session's `format` (and this table's line breaks) is one the editor wouldn't open
    /// again. The app asks before it moves one, and says why not: `move_row` doesn't ask.
    ///
    /// ```
    /// use hushos_core::{table_open, text_open, TableDocument, TextOpened};
    /// let bytes = b"Name,Price\nApple,1\nPear,2\n".to_vec();
    /// let TextOpened::Editable { format, text } = text_open(bytes.clone()) else { unreachable!() };
    /// let opened = table_open("prices.csv".into(), None, bytes).unwrap();
    /// let table = TableDocument::new(text, opened.dialect);
    /// if table.row_move_fits(2, 1, format) {
    ///     table.move_row(2, 1);
    /// }
    /// assert_eq!(table.text(), "Name,Price\nPear,2\nApple,1\n");
    /// ```
    pub fn row_move_fits(&self, from: u32, to: u32, format: TextFormat) -> bool {
        self.doc().row_move_fits(from, to, Written { format, dialect: &self.dialect })
    }

    /// Row `from` moved so it is row `to`, its text verbatim, or `None` when that
    /// changes nothing.
    pub fn move_row(&self, from: u32, to: u32) -> Option<TableChange> {
        self.doc().move_row(from, to)
    }

    /// An empty column before column `at` (after the last for `columns`), in every
    /// row that reaches it.
    pub fn insert_column(&self, at: u32) -> Option<TableChange> {
        self.doc().insert_column(at)
    }

    pub fn remove_column(&self, column: u32) -> Option<TableChange> {
        self.doc().remove_column(column)
    }

    /// Whether column `from` can be moved to `to`. Not when so many short rows would be
    /// written out for their values that the text is past the table's 8 MiB, or that the
    /// file a save writes in the session's `format` (and this table's line breaks) is one
    /// the editor wouldn't open again. The app asks before it moves one, and says why not.
    pub fn column_move_fits(&self, from: u32, to: u32, format: TextFormat) -> bool {
        self.doc().column_move_fits(from, to, Some(Written { format, dialect: &self.dialect }))
    }

    /// Column `from` moved so it is column `to`, each cell's text verbatim, or `None`
    /// when that changes nothing (or its text is past 8 MiB, see `column_move_fits`). A row is
    /// written out past its end only for a value that lands there.
    pub fn move_column(&self, from: u32, to: u32) -> Option<TableChange> {
        self.doc().move_column(from, to)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn doc(text: &str) -> std::sync::Arc<TableDocument> {
        let dialect = TableDialect {
            delimiter: ",".into(),
            quote: "\"".into(),
            record_break: LineEnding::Lf,
            cell_break: LineEnding::Lf,
            breaks_kept: true,
        };
        TableDocument::new(text.into(), dialect)
    }

    #[test]
    fn a_change_counts_utf16_units_before_it() {
        let table = doc("é😀,b\nc,d\n");
        let change = table.set(0, 1, "x".into()).unwrap();
        // "é😀," is 1 + 2 + 1 units.
        assert_eq!((change.from, change.to, change.insert.as_str()), (4, 5, "x"));
        assert_eq!(table.text(), "é😀,x\nc,d\n");
    }

    #[test]
    fn a_column_edit_is_one_change_from_its_first_edit_to_its_last() {
        let table = doc("a,b\nc,d\ne,f\n");
        let change = table.remove_column(0).unwrap();
        assert_eq!((change.from, change.to, change.insert.as_str()), (0, 10, "b\nd\n"));
        assert_eq!(table.text(), "b\nd\nf\n");
    }
}
