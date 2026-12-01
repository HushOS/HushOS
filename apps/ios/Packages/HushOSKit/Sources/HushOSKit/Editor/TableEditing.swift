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
