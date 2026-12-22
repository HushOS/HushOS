import Foundation
import HushOSCore

/*
 * Text and code to read, and a CSV or TSV as a table: what a tap opens (the viewer's TextReader). The bytes are read as the
 * editor reads them (TextEditing, TableEditing), never into an editor: Edit opens that. Android's Reader does the same.
 */
public enum TextReading {
    public enum Shown: @unchecked Sendable {
        case words(String)
        case table(TableDocument, TextFormat)
    }

    /*
     * Whether a file of this name and type opens to read here: what the editor opens, less what is better shown another way
     * (Markdown has its own reader, an SVG is a picture). Its size is judged on the copy (`read`).
     */
    public static func takes(name: String, mime: String?) -> Bool {
        ItemKind.file(name: name, mime: mime) != .image && !MarkdownDocument.handles(name: name, mime: mime) && TextEditing.opens(name: name, mime: mime)
    }

    /* What the copy at `url` shows as; nil when it is past the editor's limit, isn't text this phone reads, or is a table past what the grid draws. */
    public static func read(fileAt url: URL, name: String, mime: String?) async -> Shown? {
        await Task.detached(priority: .userInitiated) { () -> Shown? in
            guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
            defer { try? handle.close() }
            // One byte past the limit is enough to know: a larger file is never read whole to find out.
            guard let data = try? handle.read(upToCount: Int(TextEditing.limit) + 1) ?? Data(), UInt64(data.count) <= TextEditing.limit else { return nil }
            switch TextEditing.open(data) {
            // A zero character is never text, whatever the name says (UTF-16 with its byte order mark is read as such before).
            case .readOnly(_, let text): return text.flatMap { $0.utf8.contains(0) ? nil : .words($0) }
            case .editable(let text, let format):
                guard let table = await TableEditing.opening(name: name, mime: mime, data: data, text: text) else { return .words(text) }
                return table.doc.map { .table($0, format) }
            }
        }.value
    }
}
