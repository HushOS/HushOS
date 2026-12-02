import Foundation
import HushOSCore
import Testing
@testable import HushOSKit
#if canImport(UIKit)
import UIKit
#endif

/*
 * Tables on the phone (TableEditing.swift), held to the web's verdicts (fixtures/table-edit-cases.json): which files open as
 * which table; each edit's change, made to the text view's own storage in UTF-16 units, gives exactly the table's text; and
 * a save of an edited table through the session's SaveState writes the fixture's bytes, every untouched cell and line break
 * as it was.
 */

private struct Part: Decodable { let hex: String?; let utf8: String?; let repeatCount: Int?
    enum CodingKeys: String, CodingKey { case hex, utf8; case repeatCount = "repeat" }
}
private struct Expected: Decodable {
    let delimiter: String; let quote: String; let recordBreak: String; let cellBreak: String
    let breaksKept: Bool; let byName: Bool; let fits: Bool; let rows: Int; let columns: Int
}
private struct OpenCase: Decodable { let name: String; let file: String; let mime: String?; let bytes: [Part]; let withinMs: Int?; let table: Expected? }
private struct Change: Decodable, Equatable { let from: Int; let to: Int; let insert: String }
private enum Arg: Decodable {
    case number(Int), text(String)
    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if let number = try? value.decode(Int.self) { self = .number(number) } else { self = .text(try value.decode(String.self)) }
    }
    var number: UInt32 { if case .number(let n) = self { UInt32(n) } else { 0 } }
    var text: String { if case .text(let t) = self { t } else { "" } }
}
private struct EditCase: Decodable {
    let name: String; let text: String; let delimiter: String; let quote: String
    let op: String; let args: [Arg]; let change: Change?; let after: String
}
private struct SaveCase: Decodable { let name: String; let file: String; let bytes: [Part]; let ops: [[Arg]]; let saved: [Part] }
private struct FormulaCase: Decodable { let value: String; let formula: Bool }
private struct TextPart: Decodable { let text: String; let repeatCount: Int?
    enum CodingKeys: String, CodingKey { case text; case repeatCount = "repeat" }
}
private struct FitsCase: Decodable {
    let name: String; let text: [TextPart]; let delimiter: String; let quote: String; let maxColumns: UInt32; let fits: Bool
}
private struct MoveFile: Decodable { let encoding: String; let lineEnding: String; let recordBreak: String; let cellBreak: String; let breaksKept: Bool }
private struct MoveCase: Decodable {
    let name: String; let text: [TextPart]; let args: [UInt32]; let file: MoveFile; let fits: Bool; let bytes: Int?; let saved: Int?
}
private struct Cases: Decodable {
    let columnMoves: [MoveCase]; let rowMoves: [MoveCase]
    let open: [OpenCase]; let edits: [EditCase]; let saves: [SaveCase]; let formulas: [FormulaCase]; let fits: [FitsCase]
}

private let cases: Cases = {
    let data = try! Data(contentsOf: Checkout.file("crates/hushos-core/fixtures/table-edit-cases.json"))
    return try! JSONDecoder().decode(Cases.self, from: data)
}()

private func bytes(_ parts: [Part]) -> Data {
    var out = Data()
    for part in parts {
        var one = Data()
        if let hex = part.hex {
            var index = hex.startIndex
            while index < hex.endIndex {
                let next = hex.index(index, offsetBy: 2)
                one.append(UInt8(hex[index ..< next], radix: 16)!)
                index = next
            }
        } else if let text = part.utf8 {
            one = Data(text.utf8)
        }
        for _ in 0 ..< (part.repeatCount ?? 1) { out.append(one) }
    }
    return out
}

private func word(_ ending: LineEnding) -> String { ending == .crlf ? "crlf" : "lf" }

@discardableResult
private func run(_ doc: TableDocument, _ op: String, _ args: [Arg]) -> TableChange? {
    switch op {
    case "set": doc.set(row: args[0].number, column: args[1].number, value: args[2].text)
    case "insertRow": doc.insertRow(at: args[0].number)
    case "removeRow": doc.removeRow(row: args[0].number)
    case "insertColumn": doc.insertColumn(at: args[0].number)
    case "removeColumn": doc.removeColumn(column: args[0].number)
    case "moveRow": doc.moveRow(from: args[0].number, to: args[1].number)
    case "moveColumn": doc.moveColumn(from: args[0].number, to: args[1].number)
    default: nil
    }
}

private func dialect(_ delimiter: String, _ quote: String) -> TableDialect {
    TableDialect(delimiter: delimiter, quote: quote, recordBreak: .lf, cellBreak: .lf, breaksKept: true)
}

@Test func everyFileOpensAsTheFixtureSays() {
    #expect(cases.open.count >= 25)
    for c in cases.open {
        let data = bytes(c.bytes)
        let started = ContinuousClock.now
        let found = TableEditing.open(name: c.file, mime: c.mime, data: data)
        if let within = c.withinMs {
            // A file that must fall back to Text is read without indexing its cells: quickly.
            #expect(ContinuousClock.now - started <= .milliseconds(within), "\(c.name)")
        }
        guard let expected = c.table else {
            #expect(found == nil, "\(c.name)")
            continue
        }
        guard let found else {
            Issue.record("\(c.name): not a table")
            continue
        }
        #expect(found.dialect.delimiter == expected.delimiter, "\(c.name)")
        #expect(found.dialect.quote == expected.quote, "\(c.name)")
        #expect(word(found.dialect.recordBreak) == expected.recordBreak, "\(c.name)")
        #expect(word(found.dialect.cellBreak) == expected.cellBreak, "\(c.name)")
        #expect(found.dialect.breaksKept == expected.breaksKept, "\(c.name)")
        #expect(found.byName == expected.byName && found.fits == expected.fits && Int(found.rows) == expected.rows, "\(c.name)")
        #expect(Int(found.columns) == expected.columns, "\(c.name)")
    }
}

@Test func everyFormulaVerdictIsTheFixtures() {
    for c in cases.formulas { #expect(tableFormula(value: c.value) == c.formula, "\(c.value)") }
}

/*
 * Each edit's change, made to a text storage as the text view makes it (UTF-16 ranges), is the table's own text: an
 * emoji or an accent before the cell never shifts it.
 */
@Test @MainActor func everyEditChangesTheTextViewsTextAsTheFixtureSays() {
    for c in cases.edits {
        let doc = TableDocument(text: c.text, dialect: dialect(c.delimiter, c.quote))
        let change = run(doc, c.op, c.args)
        #expect(change.map { Change(from: Int($0.from), to: Int($0.to), insert: $0.insert) } == c.change, "\(c.name)")
        #if canImport(UIKit)
        let storage = NSTextStorage(string: c.text)
        if let change { storage.replaceCharacters(in: TableEditing.range(of: change), with: change.insert) }
        #expect(TextEditing.same(storage.string, c.after), "\(c.name)")
        #else
        #expect(TextEditing.same(change.map { TableEditing.applied($0, to: c.text) } ?? c.text, c.after), "\(c.name)")
        #endif
        #expect(TextEditing.same(doc.text(), c.after), "\(c.name)")
    }
}

/* Through the session's own SaveState, as the editor saves: an edited table is the fixture's bytes, and an untouched one its own. */
@Test func everySaveWritesWhatTheFixtureSays() {
    #expect(cases.saves.count >= 8)
    for c in cases.saves {
        let original = bytes(c.bytes)
        guard let state = TextEditing.SaveState(opening: original),
              let table = TableEditing.open(name: c.file, mime: nil, data: original) else {
            Issue.record("\(c.name): not an editable table")
            continue
        }
        #expect(state.bytes(for: state.text, table: table.dialect) == original, "\(c.name)")
        var text = state.text
        for op in c.ops {
            let doc = TableDocument(text: text, dialect: table.dialect)
            let change = run(doc, op[0].text, Array(op.dropFirst()))
            #expect(change != nil, "\(c.name)")
            if let change { text = TableEditing.applied(change, to: text) }
        }
        #expect(state.bytes(for: text, table: table.dialect) == bytes(c.saved), "\(c.name)")
    }
}

/* The text editor's own encoder would rewrite an Excel file's LF inside a cell as CRLF on any edit: the table's never does. */
@Test func anExcelFileKeepsTheLineBreakInsideACell() {
    let original = Data("id,note\r\n1,\"one\ntwo\"\r\n2,x\r\n".utf8)
    let state = TextEditing.SaveState(opening: original)!
    let table = TableEditing.open(name: "notes.csv", mime: nil, data: original)!
    let edited = state.text.replacingOccurrences(of: "2,x", with: "2,y")
    #expect(state.bytes(for: edited) == Data("id,note\r\n1,\"one\r\ntwo\"\r\n2,y\r\n".utf8))
    #expect(state.bytes(for: edited, table: table.dialect) == Data("id,note\r\n1,\"one\ntwo\"\r\n2,y\r\n".utf8))
}

@Test func columnNamesRunAToZThenAA() {
    #expect([0, 25, 26, 27, 51, 52, 701, 702].map(TableEditing.columnName) == ["A", "Z", "AA", "AB", "AZ", "BA", "ZZ", "AAA"])
}

/*
 * A drag: the line nearest the finger, and the place a row dropped there takes. Dropped at either side of itself it stays;
 * past itself, the rows it passed have moved up. One off puts a row beside where its line was drawn.
 */
@Test func aDraggedRowDropsAtTheLineNearestTheFinger() {
    let line = { TableEditing.boundary(at: $0, size: 40, count: 4) }
    #expect([-30, 0, 19, 21, 59, 61, 159, 900].map(line) == [0, 0, 0, 1, 1, 2, 4, 4])
    let rows = ["a", "b", "c", "d"]
    for from in rows.indices {
        for boundary in 0 ... rows.count {
            let to = TableEditing.dropPlace(from: from, boundary: boundary)
            #expect((to == nil) == (boundary == from || boundary == from + 1))
            guard let to else { continue }
            var moved = rows
            moved.insert(moved.remove(at: from), at: to)
            let before = rows[..<boundary].filter { $0 != rows[from] }
            #expect(Array(moved.prefix(before.count + 1)) == before + [rows[from]])
        }
    }
}

/* A drag scrolls the grid toward the edge it nears, not between them, and no faster far past one. */
@Test func aDragScrollsTowardTheEdgeItNears() {
    let speed = { TableEditing.edgeScroll(at: $0, from: 44, to: 600) }
    #expect(speed(300) == 0)
    #expect(speed(590) > speed(560) && speed(560) > 0)
    #expect(speed(50) < 0)
    #expect(speed(5000) == speed(600) && speed(-5000) == speed(44))
}

/* A move past 8 MiB, as text or as the file a save would write, is refused: the app asks first. */
@Test(arguments: [true, false]) func everyMoveFitsAsTheFixtureSays(rows: Bool) {
    let list = rows ? cases.rowMoves : cases.columnMoves
    #expect(list.contains { !$0.fits } && list.contains { $0.fits })
    for c in list {
        let text = c.text.map { String(repeating: $0.text, count: $0.repeatCount ?? 1) }.joined()
        let ending = { (name: String) -> LineEnding in name == "crlf" ? .crlf : .lf }
        let encodings: [String: TextEncoding] = ["utf-8": .utf8, "utf-8-bom": .utf8Bom, "utf-16le": .utf16Le, "utf-16be": .utf16Be]
        let format = TextFormat(encoding: encodings[c.file.encoding]!, lineEnding: ending(c.file.lineEnding), mixed: false)
        let dialect = TableDialect(delimiter: ",", quote: "\"", recordBreak: ending(c.file.recordBreak),
                                   cellBreak: ending(c.file.cellBreak), breaksKept: c.file.breaksKept)
        let doc = TableDocument(text: text, dialect: dialect)
        let (from, to) = (c.args[0], c.args[1])
        let fits = rows ? doc.rowMoveFits(from: from, to: to, format: format) : doc.columnMoveFits(from: from, to: to, format: format)
        #expect(fits == c.fits, "\(c.name)")
        guard fits else { continue }
        #expect((rows ? doc.moveRow(from: from, to: to) : doc.moveColumn(from: from, to: to)) != nil, "\(c.name)")
        #expect(doc.text().utf8.count == c.bytes, "\(c.name)")
        #expect(tableEncode(format: format, dialect: dialect, text: doc.text()).count == c.saved, "\(c.name)")
    }
}

/* Whether a text, as it is after an edit, still shows as a table: rows, width and size, counted without indexing it. */
@Test func everyTextFitsAsTheFixtureSays() {
    #expect(cases.fits.count >= 8)
    for c in cases.fits {
        let text = c.text.map { String(repeating: $0.text, count: $0.repeatCount ?? 1) }.joined()
        #expect(tableFits(text: text, dialect: dialect(c.delimiter, c.quote), maxColumns: c.maxColumns) == c.fits, "\(c.name)")
    }
}

/* A restored draft's table is its own: none for a draft of plain text, whatever the version open now opened as. */
@Test func aRestoredDraftBringsItsOwnDialectOrNone() {
    let opened = TableEditing.open(name: "prices.csv", mime: nil, data: Data("a,b\nc,d\n".utf8))!
    #expect(TableEditing.restored(nil, over: opened) == nil)
    let own = dialect(";", "\"")
    #expect(TableEditing.restored(own, over: opened)?.dialect == own)
    #expect(TableEditing.restored(own, over: nil)?.dialect == own)
}
