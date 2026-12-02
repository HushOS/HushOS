//! Table editing (`fixtures/table-edit-cases.json`, hand-written outcomes) as this
//! core gives it; `apps/web/src/lib/editor/table-edit.test.ts` holds the web to the
//! same file, and the phones' own tests hold them. A verdict the twins give
//! differently is a file one client opens as another table, or saves with bytes
//! changed that nobody touched.

use hushos_core::*;
use serde_json::Value;

fn cases() -> Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/table-edit-cases.json");
    serde_json::from_str(&std::fs::read_to_string(path).expect("fixture")).expect("JSON")
}

fn bytes_of(parts: &Value) -> Vec<u8> {
    let mut out = Vec::new();
    for part in parts.as_array().expect("parts") {
        let one: Vec<u8> = match (part["hex"].as_str(), part["utf8"].as_str()) {
            (Some(hex), _) => (0..hex.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).expect("hex"))
                .collect(),
            (_, Some(text)) => text.as_bytes().to_vec(),
            _ => panic!("a part is hex or utf8"),
        };
        for _ in 0..part["repeat"].as_u64().unwrap_or(1) {
            out.extend_from_slice(&one);
        }
    }
    out
}

fn ending(ending: LineEnding) -> &'static str {
    match ending {
        LineEnding::Lf => "lf",
        LineEnding::Crlf => "crlf",
    }
}

fn dialect(case: &Value) -> TableDialect {
    TableDialect {
        delimiter: case["delimiter"].as_str().unwrap_or(",").into(),
        quote: case["quote"].as_str().unwrap_or("\"").into(),
        record_break: LineEnding::Lf,
        cell_break: LineEnding::Lf,
        breaks_kept: true,
    }
}

/// A file as the editor opens it: its text, the session's format and its table.
fn opened(name: &str, mime: Option<&str>, bytes: &[u8]) -> Option<(TextFormat, String, TableOpened)> {
    let TextOpened::Editable { format, text } = text_open(bytes.to_vec()) else { return None };
    let table = table_open(name.into(), mime.map(str::to_owned), bytes.to_vec())?;
    Some((format, text, table))
}

#[test]
fn every_file_opens_as_the_fixture_says() {
    let cases = cases();
    let list = cases["open"].as_array().expect("open");
    assert!(list.len() >= 25 && list.iter().any(|case| case["table"].is_null()));
    for case in list {
        let name = &case["name"];
        let bytes = bytes_of(&case["bytes"]);
        let file = case["file"].as_str().expect("file");
        let size = bytes.len();
        let started = std::time::Instant::now();
        let (found, peak) = counting::peak_during(|| {
            table_open(file.into(), case["mime"].as_str().map(str::to_owned), bytes)
        });
        if let Some(within) = case["withinMs"].as_u64() {
            let took = started.elapsed().as_millis();
            assert!(took <= within as u128, "{name}: opened in {took} ms, more than {within}");
            // No cell index: the file, its text and its raw text, and little else.
            assert!(peak <= size * 6, "{name}: {peak} bytes held at once for a file of {size}");
        }
        let expected = &case["table"];
        let Some(found) = found else {
            assert!(expected.is_null(), "{name}: not a table");
            continue;
        };
        assert!(!expected.is_null(), "{name}: a table");
        assert_eq!(found.dialect.delimiter, expected["delimiter"].as_str().unwrap(), "{name}");
        assert_eq!(found.dialect.quote, expected["quote"].as_str().unwrap(), "{name}");
        assert_eq!(ending(found.dialect.record_break), expected["recordBreak"].as_str().unwrap(), "{name}");
        assert_eq!(ending(found.dialect.cell_break), expected["cellBreak"].as_str().unwrap(), "{name}");
        assert_eq!(found.dialect.breaks_kept, expected["breaksKept"].as_bool().unwrap(), "{name}");
        assert_eq!(found.by_name, expected["byName"].as_bool().unwrap(), "{name}");
        assert_eq!(found.fits, expected["fits"].as_bool().unwrap(), "{name}");
        assert_eq!(found.rows as u64, expected["rows"].as_u64().unwrap(), "{name}");
        assert_eq!(found.columns as u64, expected["columns"].as_u64().unwrap(), "{name}");
    }
}

/// The encoder, not the save state's shortcut: every table whose breaks are kept
/// is written back as its own bytes from its text alone.
#[test]
fn every_table_that_keeps_its_breaks_encodes_back_to_its_own_bytes() {
    let cases = cases();
    let mut kept = 0;
    for case in cases["open"].as_array().expect("open") {
        let bytes = bytes_of(&case["bytes"]);
        let Some((format, text, table)) =
            opened(case["file"].as_str().unwrap(), case["mime"].as_str(), &bytes)
        else {
            continue;
        };
        if table.dialect.breaks_kept {
            assert!(table_encode(format, table.dialect, text) == bytes, "{}", case["name"]);
            kept += 1;
        }
    }
    assert!(kept >= 20);
}

/// Every cell of every table in the fixture, changed alone: the saved bytes differ
/// from the file's only inside that cell's own bytes.
#[test]
fn a_one_cell_edit_changes_only_that_cells_bytes() {
    let cases = cases();
    let mut checked = 0;
    for case in cases["open"].as_array().expect("open") {
        let bytes = bytes_of(&case["bytes"]);
        let Some((format, text, table)) =
            opened(case["file"].as_str().unwrap(), case["mime"].as_str(), &bytes)
        else {
            continue;
        };
        if !table.dialect.breaks_kept || !table.fits || table.rows > 50 {
            continue;
        }
        let original = TableDocument::new(text.clone(), table.dialect.clone());
        for row in 0..original.rows() {
            for column in 0..original.width(row) {
                let doc = TableDocument::new(text.clone(), table.dialect.clone());
                let value = format!("{}, \"changed\"\n", doc.value(row, column));
                let change = doc.set(row, column, value).expect("a change");
                let saved = table_encode(format, table.dialect.clone(), doc.text());
                // The cell's bytes in the file: the encoding of the text before it, and up to its end.
                let before = &text[..utf8_at(&text, change.from)];
                let through = &text[..utf8_at(&text, change.to)];
                let start = table_encode(format, table.dialect.clone(), before.into()).len();
                let end = table_encode(format, table.dialect.clone(), through.into()).len();
                let same_start = saved.iter().zip(&bytes).take_while(|(a, b)| a == b).count();
                let same_end = saved.iter().rev().zip(bytes.iter().rev()).take_while(|(a, b)| a == b).count();
                assert!(
                    same_start >= start,
                    "{}: ({row}, {column}) changed bytes before the cell",
                    case["name"]
                );
                assert!(
                    same_end >= bytes.len() - end,
                    "{}: ({row}, {column}) changed bytes after the cell",
                    case["name"]
                );
                checked += 1;
            }
        }
    }
    assert!(checked >= 60, "{checked}");
}

/// A UTF-16 offset of `text` as a byte offset.
fn utf8_at(text: &str, utf16: u32) -> usize {
    let mut units = 0;
    for (at, c) in text.char_indices() {
        if units >= utf16 as usize {
            return at;
        }
        units += c.len_utf16();
    }
    text.len()
}

#[test]
fn every_text_reads_as_the_fixture_says() {
    let cases = cases();
    for case in cases["cells"].as_array().expect("cells") {
        let name = &case["name"];
        let doc = TableDocument::new(case["text"].as_str().unwrap().into(), dialect(case));
        let rows = case["rows"].as_array().unwrap();
        assert_eq!(doc.rows() as usize, rows.len(), "{name}");
        assert_eq!(doc.columns() as u64, case["columns"].as_u64().unwrap(), "{name}");
        let formulas: Vec<(u32, u32)> = case["formulas"]
            .as_array()
            .map(|list| {
                list.iter()
                    .map(|at| (at[0].as_u64().unwrap() as u32, at[1].as_u64().unwrap() as u32))
                    .collect()
            })
            .unwrap_or_default();
        for (row, values) in rows.iter().enumerate() {
            let cells = doc.row(row as u32);
            let values: Vec<&str> = values.as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
            assert_eq!(cells.iter().map(|cell| cell.value.as_str()).collect::<Vec<_>>(), values, "{name}");
            for (column, cell) in cells.iter().enumerate() {
                assert_eq!(
                    cell.formula,
                    formulas.contains(&(row as u32, column as u32)),
                    "{name} ({row}, {column})"
                );
            }
        }
    }
}

#[test]
fn every_formula_verdict_is_the_fixtures() {
    let cases = cases();
    for case in cases["formulas"].as_array().expect("formulas") {
        let value = case["value"].as_str().unwrap();
        assert_eq!(table_formula(value.into()), case["formula"].as_bool().unwrap(), "{value:?}");
    }
}

fn run(doc: &TableDocument, op: &str, args: &[Value]) -> Option<TableChange> {
    let at = |index: usize| args[index].as_u64().unwrap() as u32;
    match op {
        "set" => doc.set(at(0), at(1), args[2].as_str().unwrap().into()),
        "insertRow" => doc.insert_row(at(0)),
        "removeRow" => doc.remove_row(at(0)),
        "insertColumn" => doc.insert_column(at(0)),
        "removeColumn" => doc.remove_column(at(0)),
        "moveRow" => doc.move_row(at(0), at(1)),
        "moveColumn" => doc.move_column(at(0), at(1)),
        other => panic!("{other}"),
    }
}

#[test]
fn every_edit_changes_the_text_as_the_fixture_says() {
    let cases = cases();
    for case in cases["edits"].as_array().expect("edits") {
        let name = &case["name"];
        let text = case["text"].as_str().unwrap();
        let doc = TableDocument::new(text.into(), dialect(case));
        let change = run(&doc, case["op"].as_str().unwrap(), case["args"].as_array().unwrap());
        let expected = &case["change"];
        match change {
            None => assert!(expected.is_null(), "{name}: a change"),
            Some(change) => {
                assert_eq!(change.from as u64, expected["from"].as_u64().unwrap(), "{name}");
                assert_eq!(change.to as u64, expected["to"].as_u64().unwrap(), "{name}");
                assert_eq!(change.insert, expected["insert"].as_str().unwrap(), "{name}");
                // The change, made to the text a text view holds, gives the table's own text.
                let units: Vec<u16> = text.encode_utf16().collect();
                let mut made: Vec<u16> = units[..change.from as usize].to_vec();
                made.extend(change.insert.encode_utf16());
                made.extend(&units[change.to as usize..]);
                assert_eq!(String::from_utf16(&made).unwrap(), doc.text(), "{name}");
            }
        }
        assert_eq!(doc.text(), case["after"].as_str().unwrap(), "{name}");
    }
}

/// Every text of the fixture's characters up to its length, every row and every column
/// moved to every place: the table read from the text after is the table before with
/// that one row or column moved, and the same texts come out of the web's twin (the
/// digest, which its test works out the same way).
#[test]
fn every_move_reads_back_as_the_table_moved_and_is_the_webs() {
    let cases = cases();
    let moves = &cases["moves"];
    let characters: Vec<&str> =
        moves["characters"].as_array().unwrap().iter().map(|c| c.as_str().unwrap()).collect();
    let length = moves["length"].as_u64().unwrap() as usize;
    let mut texts = vec![String::new()];
    let mut at = 0;
    while texts[at].len() < length {
        for character in &characters {
            texts.push(texts[at].clone() + character);
        }
        at += 1;
    }
    let values = |doc: &TableDocument| -> Vec<Vec<String>> {
        (0..doc.rows()).map(|row| doc.row(row).into_iter().map(|cell| cell.value).collect()).collect()
    };
    fn shifted<T: Clone>(list: &[T], from: u32, to: u32) -> Vec<T> {
        let mut next = list.to_vec();
        let moved = next.remove(from as usize);
        next.insert(to as usize, moved);
        next
    }
    let (mut hash, mut made) = (0x811c_9dc5_u32, 0_u64);
    let mut add = |text: String| {
        for byte in text.bytes() {
            hash = (hash ^ byte as u32).wrapping_mul(0x0100_0193);
        }
        hash = hash.wrapping_mul(0x0100_0193);
    };
    for text in &texts {
        let open = || TableDocument::new(text.clone(), dialect(&Value::Null));
        let doc = open();
        let (rows, columns) = (doc.rows(), doc.columns());
        let before = values(&doc);
        let padded = |row: &[String]| {
            let mut row = row.to_vec();
            row.resize(columns as usize, String::new());
            row
        };
        for (from, to) in (0..rows).flat_map(|from| (0..rows).map(move |to| (from, to))) {
            let moved = open();
            made += moved.move_row(from, to).is_some() as u64;
            assert_eq!(values(&moved), shifted(&before, from, to), "{text:?}: row {from} to {to}");
            add(moved.text());
        }
        for (from, to) in (0..columns).flat_map(|from| (0..columns).map(move |to| (from, to))) {
            let moved = open();
            made += moved.move_column(from, to).is_some() as u64;
            let after = values(&moved);
            assert_eq!(after.len(), before.len(), "{text:?}: column {from} to {to}");
            for (row, was) in after.iter().zip(&before) {
                let wanted = shifted(&padded(was), from, to);
                assert_eq!(padded(row), wanted, "{text:?}: column {from} to {to}");
            }
            add(moved.text());
        }
    }
    assert_eq!(made, moves["changes"].as_u64().unwrap());
    assert_eq!(format!("{hash:08x}"), moves["digest"].as_str().unwrap());
}

/* A move as the fixture gives it: its name, the text, the session's format, the table's dialect, from and to. */
type Move = (String, String, TextFormat, TableDialect, u32, u32);

fn move_of(case: &Value) -> Move {
    let file = &case["file"];
    let ending = |name: &str| match file[name].as_str().unwrap() {
        "crlf" => LineEnding::Crlf,
        _ => LineEnding::Lf,
    };
    let format = TextFormat {
        encoding: match file["encoding"].as_str().unwrap() {
            "utf-8" => TextEncoding::Utf8,
            "utf-8-bom" => TextEncoding::Utf8Bom,
            "utf-16le" => TextEncoding::Utf16Le,
            "utf-16be" => TextEncoding::Utf16Be,
            other => panic!("{other}"),
        },
        line_ending: ending("lineEnding"),
        mixed: false,
    };
    let dialect = TableDialect {
        record_break: ending("recordBreak"),
        cell_break: ending("cellBreak"),
        breaks_kept: file["breaksKept"].as_bool().unwrap(),
        ..dialect(case)
    };
    let place = |at: usize| case["args"][at].as_u64().unwrap() as u32;
    (case["name"].as_str().unwrap().into(), text_of(&case["text"]), format, dialect, place(0), place(1))
}

/// A column move whose values land past short rows can write out far more than the file
/// has. It is refused by arithmetic: a move that doesn't fit holds nothing of the text
/// or the cells it would have made.
#[test]
fn a_column_move_past_the_limit_is_refused_before_anything_is_made() {
    let cases = cases();
    let list = cases["columnMoves"].as_array().expect("columnMoves");
    assert!(list.iter().any(|case| case["fits"] == false) && list.iter().any(|case| case["fits"] == true));
    for case in list {
        let (name, text, format, dialect, from, to) = move_of(case);
        let doc = TableDocument::new(text.clone(), dialect.clone());
        let fits = case["fits"].as_bool().unwrap();
        let (verdict, peak) = counting::peak_during(|| doc.column_move_fits(from, to, format));
        assert_eq!(verdict, fits, "{name}");
        assert!(peak < 1024, "{name}: {peak} bytes held to say whether it fits");
        // Past the text's own limit the move is refused by itself too, asked for without the check.
        if !case["textFits"].as_bool().unwrap() {
            let (change, peak) = counting::peak_during(|| doc.move_column(from, to));
            assert!(change.is_none(), "{name}");
            assert!(peak < 1024, "{name}: {peak} bytes held for a move that isn't made");
        }
        if fits {
            assert!(doc.move_column(from, to).is_some(), "{name}");
            assert_eq!(doc.text().len() as u64, case["bytes"].as_u64().unwrap(), "{name}");
            // Worked out, and as the encoder writes it.
            let saved = table_encode(format, dialect, doc.text()).len() as u64;
            assert_eq!(saved, case["saved"].as_u64().unwrap(), "{name}");
        } else {
            assert!(doc.text() == text, "{name}");
        }
    }
}

/// A row move adds next to nothing to the text, but a save after it can write a file the
/// editor wouldn't open again: each verdict is held to what the encoder writes.
#[test]
fn a_row_move_fits_as_the_file_it_saves_does() {
    let cases = cases();
    let list = cases["rowMoves"].as_array().expect("rowMoves");
    assert!(list.iter().any(|case| case["fits"] == false) && list.iter().any(|case| case["fits"] == true));
    for case in list {
        let (name, text, format, dialect, from, to) = move_of(case);
        let doc = TableDocument::new(text, dialect.clone());
        let fits = case["fits"].as_bool().unwrap();
        assert_eq!(doc.row_move_fits(from, to, format), fits, "{name}");
        assert!(doc.move_row(from, to).is_some(), "{name}");
        let saved = table_encode(format, dialect, doc.text()).len() as u64;
        if fits {
            assert_eq!(doc.text().len() as u64, case["bytes"].as_u64().unwrap(), "{name}");
            assert_eq!(saved, case["saved"].as_u64().unwrap(), "{name}");
        } else {
            assert!(saved > TABLE_MAX_BYTES, "{name}: {saved}");
        }
    }
}

#[test]
fn every_save_writes_what_the_fixture_says() {
    let cases = cases();
    let list = cases["saves"].as_array().expect("saves");
    assert!(list.len() >= 8);
    for case in list {
        let name = &case["name"];
        let (format, text, table) =
            opened(case["file"].as_str().unwrap(), None, &bytes_of(&case["bytes"])).expect("a table");
        let doc = TableDocument::new(text, table.dialect.clone());
        for op in case["ops"].as_array().unwrap() {
            let op = op.as_array().unwrap();
            run(&doc, op[0].as_str().unwrap(), &op[1..]).expect("a change");
        }
        let saved = table_encode(format, table.dialect, doc.text());
        assert!(saved == bytes_of(&case["saved"]), "{name}: {:?}", String::from_utf8_lossy(&saved));
    }
}

fn text_of(parts: &Value) -> String {
    let mut out = String::new();
    for part in parts.as_array().expect("parts") {
        for _ in 0..part["repeat"].as_u64().unwrap_or(1) {
            out.push_str(part["text"].as_str().expect("text"));
        }
    }
    out
}

/// Whether a text, as it is after an edit, still shows as a table: rows, width
/// and size, counted without indexing it.
#[test]
fn every_text_fits_as_the_fixture_says() {
    let cases = cases();
    let list = cases["fits"].as_array().expect("fits");
    assert!(list.len() >= 8 && list.iter().any(|case| case["fits"] == false));
    for case in list {
        let fits =
            table_fits(text_of(&case["text"]), dialect(case), case["maxColumns"].as_u64().unwrap() as u32);
        assert_eq!(fits, case["fits"].as_bool().unwrap(), "{}", case["name"]);
    }
}

/// What a test thread holds at most while it runs one call: an allocator that counts
/// each thread's live bytes, so a parse that indexes every cell shows however fast it is.
mod counting {
    use std::alloc::{GlobalAlloc, Layout, System};
    use std::cell::Cell;

    struct Counting;

    thread_local! {
        static LIVE: Cell<isize> = const { Cell::new(0) };
        static PEAK: Cell<isize> = const { Cell::new(0) };
    }

    fn moved(by: isize) {
        let live = LIVE.with(|live| {
            live.set(live.get() + by);
            live.get()
        });
        PEAK.with(|peak| peak.set(peak.get().max(live)));
    }

    unsafe impl GlobalAlloc for Counting {
        unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
            let at = unsafe { System.alloc(layout) };
            if !at.is_null() {
                moved(layout.size() as isize);
            }
            at
        }

        unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
            unsafe { System.dealloc(at, layout) };
            moved(-(layout.size() as isize));
        }
    }

    #[global_allocator]
    static COUNTING: Counting = Counting;

    /// What `run` returns, and the most it held at once above what was live before it.
    pub fn peak_during<T>(run: impl FnOnce() -> T) -> (T, usize) {
        let before = LIVE.with(Cell::get);
        PEAK.with(|peak| peak.set(before));
        let out = run();
        (out, (PEAK.with(Cell::get) - before).max(0) as usize)
    }
}
