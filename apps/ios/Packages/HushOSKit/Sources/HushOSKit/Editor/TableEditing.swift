import Foundation
import HushOSCore

/*
 * Tables on the phone (docs/editing-design.md section 1, "Tables: CSV and TSV"; the web's lib/editor/table-edit.ts): a CSV or
 * TSV opens with Table beside Text, both over the same text. The core reads the dialect once when the file opens (the
 * delimiter, the quote, each line break) and holds the table (TableDocument, table_edit.rs, held to the web by
 * fixtures/table-edit-cases.json). Every table edit is one change to the text view's text, so saving, the stale choices,
 * drafts and Undo stay the text editor's; a save writes the text in the dialect's line breaks (Excel's CRLF rows with LF
 * inside quoted cells kept as they are).
 */
public enum TableEditing {
    /* What the editor says of a table past 100,000 rows or 8 MiB, in the web's words. */
    public static let tooLarge = "This table is too large to show as a table. Edit it as text."
    /* What the editor says of a row's or a column's move that would take the table past that, in the web's words. */
    public static let moveTooLarge = "This can’t be moved there. The table would be too large."
    /* What a formula-looking cell says, in the web's words. */
    public static let formula = "Other spreadsheet apps may run this as a formula."
    /*
     * The most columns the phone's grid draws: its rows are drawn only as they scroll on screen, but each row draws every
     * cell it has. Past this, Text edits the file.
     */
    public static let columnsDrawn: UInt32 = 256

    /* The table these bytes open as (they opened for editing), or nil for a file of another kind, or text that isn't one. */
    public static func open(name: String, mime: String?, data: Data) -> TableOpened? {
        tableOpen(name: name, mime: mime, bytes: data)
    }

    /* Whether `text`, as it is now, is within what this phone's grid shows: counted by the core without indexing it. */
    public static func fits(_ text: String, _ dialect: TableDialect) -> Bool {
        tableFits(text: text, dialect: dialect, maxColumns: columnsDrawn)
    }

    /* A file's table as the editor opens it: its dialect, and its grid when the text is within what the grid shows. */
    public struct Opening: @unchecked Sendable {
        public let opened: TableOpened
        public let doc: TableDocument?
    }

    /*
     * The table of bytes just opened as `text`, found off the main actor (the dialect, the limits and the grid each read
     * the whole file): nil for a file that isn't one.
     */
    public static func opening(name: String, mime: String?, data: Data, text: String) async -> Opening? {
        await Task.detached(priority: .userInitiated) {
            guard let opened = open(name: name, mime: mime, data: data) else { return nil }
            let doc = opened.fits && fits(text, opened.dialect) ? TableDocument(text: text, dialect: opened.dialect) : nil
            return Opening(opened: opened, doc: doc)
        }.value
    }

    /*
     * The table a restored draft opens as: the draft's own dialect (its limits asked again of the draft's text), or none
     * for a draft kept without one (plain text, or kept before tables), whatever the version open now is: a save then
     * writes the draft's text as plain text in the draft's format, never in another version's dialect.
     */
    public static func restored(_ dialect: TableDialect?, over current: TableOpened?) -> TableOpened? {
        guard let dialect else { return nil }
        return TableOpened(dialect: dialect, byName: current?.byName ?? true, fits: true, rows: 0, columns: 0)
    }

    /* Column letters as spreadsheets name them: A to Z, then AA, AB and on. */
    public static func columnName(_ column: Int) -> String {
        var name = ""
        var left = column + 1
        while left > 0 {
            let digit = (left - 1) % 26
            name = String(UnicodeScalar(UInt8(65 + digit))) + name
            left = (left - 1) / 26
        }
        return name
    }

    /*
     * Where a row or a column dragged in the grid would go (the web's lib/editor/table-place.ts). A boundary is the line before
     * a row or column: 0 before the first, `count` after the last. All are `size` long, the first one starting at 0.
     */
    public static func boundary(at along: CGFloat, size: CGFloat, count: Int) -> Int {
        min(count, max(0, Int((along / size).rounded())))
    }

    /* The place a row or column dropped at a boundary takes, or nil when that is where it is. */
    public static func dropPlace(from: Int, boundary: Int) -> Int? {
        let to = boundary > from ? boundary - 1 : boundary
        return to == from ? nil : to
    }

    /* How far the grid scrolls in a sixtieth of a second while a drag is at `along`, between its edges `start` and `end`. */
    public static func edgeScroll(at along: CGFloat, from start: CGFloat, to end: CGFloat) -> CGFloat {
        let edge: CGFloat = 56, fastest: CGFloat = 12
        func into(_ distance: CGFloat) -> CGFloat { min(1, max(0, (edge - distance) / edge)) }
        return (into(end - along) - into(along - start)) * fastest
    }

    /* A change in UTF-16 units, as NSString and the text view count them, made to `text`. */
    public static func applied(_ change: TableChange, to text: String) -> String {
        (text as NSString).replacingCharacters(in: range(of: change), with: change.insert)
    }

    public static func range(of change: TableChange) -> NSRange {
        NSRange(location: Int(change.from), length: Int(change.to) - Int(change.from))
    }
}

extension TextEditing.SaveState {
    /*
     * What a save writes for `text` in a table's session: the bytes last opened or saved while the text is still theirs,
     * else the text in the session's encoding and the dialect's line breaks (each row's and each cell's kept). Without a
     * table, the text editor's own bytes(for:).
     */
    public func bytes(for text: String, table: TableDialect?) -> Data {
        guard let table else { return bytes(for: text) }
        return TextEditing.same(text, self.text) ? bytes : tableEncode(format: format, dialect: table, text: text)
    }
}
