import Foundation
import HushOSClient
import SQLite3
import Testing
@testable import HushOSKit

/*
 * A family's folders in the mirror, beside this account's drive: what lets a page in, what marks rows for the next launch,
 * and what takes them away. Two mirrors of one file are the app and the Files extension.
 */
@Suite final class FamilyMirrorTests {
    let base = FileManager.default.temporaryDirectory.appendingPathComponent("family-mirror-\(UUID().uuidString)", isDirectory: true)
    var file: URL { base.appendingPathComponent("mirror.sqlite") }
    let gate = TemporaryCopies.copyGate(familyWorkspace: nil, account: CopyEpoch())
    let folder = "aaaaaaaa-0000-4000-8000-000000000001", other = "aaaaaaaa-0000-4000-8000-000000000002"
    deinit { try? FileManager.default.removeItem(at: base) }

    func at(_ cursor: UInt64, whole: Bool = true) -> MirrorState { MirrorState(generation: 0, cursor: cursor, whole: whole, fillingFrom: nil) }
    var start: MirrorState { at(0, whole: false) }
    func batch(_ expect: MirrorState, _ next: MirrorState, _ ids: String...) -> MirrorBatch {
        let puts = ids.map { id in
            MirrorRow(shape: RowShape(id: id, parent: "top", kind: .file, changeSeq: next.cursor, trashed: false, keyEpoch: 1), body: #"{"id":"\#(id)"}"#)
        }
        return MirrorBatch(expect: expect, clear: false, puts: puts, deletes: [], next: next)
    }
    func fill(_ mirror: Mirror, _ workspace: String) {
        #expect(mirror.commit(workspace, batch(start, at(2), "photo"), letGoes: mirror.letGoes(of: workspace)) == .committed)
    }

    /*
     * The app signs out and another account of the same family signs in; the extension, still holding the first one's mirror, lets
     * go of the family late. Fails if the second account's rows or pictures go, or the first one's folder is written into its store.
     */
    @Test func aLetGoFromBeforeASignOutTakesNothingOfTheNextAccounts() throws {
        let files = try #require(Mirror(url: file))
        fill(files, folder)
        #expect(try #require(Mirror(url: file)).wipe())
        let next = try #require(Mirror(url: file))
        fill(next, folder)
        let count = next.letGoes(of: folder)
        let pictures = try #require(next.thumbnails)
        try pictures.keep("next", of: folder, Data([1]), gate: gate, asked: pictures.letGoes)
        #expect(files.letGo(of: [folder]), "nothing of its own is left")
        #expect(next.workspaces() == [folder] && next.letGoes(of: folder) == count)
        #expect(pictures.sealed("next") != nil)
    }

    /*
     * The app lets go of a family while the extension waits for a page of one of its folders: the page isn't kept, and only
     * that folder's rows and pictures went. Fails if the count goes with the rows, if it is asked outside the write, or if a
     * let-go takes another folder's.
     */
    @Test func nothingAskedForBeforeALetGoIsKeptAfterIt() throws {
        let files = try #require(Mirror(url: file)), app = try #require(Mirror(url: file))
        fill(files, folder)
        fill(files, other)
        let pictures = try #require(files.thumbnails)
        try pictures.keep("theirs", of: folder, Data([1]), gate: gate, asked: 0)
        try pictures.keep("others", of: other, Data([1]), gate: gate, asked: 0)
        let asked = try #require(files.letGoes(of: folder)), ofOther = try #require(files.letGoes(of: other))
        #expect(app.letGo(of: [folder.uppercased()]))
        #expect(files.commit(folder, batch(start, at(2), "photo"), letGoes: asked) == .letGo)
        #expect(files.workspaces() == [other] && pictures.sealed("theirs") == nil && pictures.sealed("others") != nil)
        #expect(files.commit(other, batch(at(2), at(3), "new"), letGoes: ofOther) == .committed)
        // A family joined again fills it anew.
        fill(files, folder)
        #expect(app.shapes(folder)?.rows.map(\.id) == ["photo"])
    }

    /*
     * Only rows a check read to the end of the feed are marked for the next launch. Fails if a page that landed after, from
     * any process, leaves the mark, if rows halfway through a pull take it, or if a folder let go of meanwhile does.
     */
    @Test func aPageTakesTheConfirmedMarkWithIt() throws {
        let app = try #require(Mirror(url: file)), files = try #require(Mirror(url: file))
        let asked = try #require(app.letGoes(of: folder))
        fill(app, folder)
        #expect(!app.confirmed(folder))
        #expect(app.confirm(folder, at: at(2), letGoes: asked) && files.confirmed(folder))
        #expect(files.commit(folder, batch(at(2), at(3, whole: false), "new"), letGoes: asked) == .committed)
        #expect(!app.confirmed(folder), "a page nobody confirmed")
        #expect(!app.confirm(folder, at: at(3, whole: false), letGoes: asked), "halfway")
        #expect(files.commit(folder, batch(at(3, whole: false), at(4)), letGoes: asked) == .committed)
        #expect(!app.confirm(folder, at: at(2), letGoes: asked), "the end of an earlier pull")
        files.letGo(of: [folder])
        #expect(files.commit(folder, batch(start, at(4), "photo"), letGoes: files.letGoes(of: folder)) == .committed)
        #expect(!app.confirm(folder, at: at(4), letGoes: asked), "a check from before it was let go of")
        #expect(!app.confirmed(folder))
    }

    /*
     * A mirror from before the mark, opened while another process writes for longer than it waits. Fails if its rows are lost,
     * count as confirmed, or can't be marked in this run.
     */
    @Test func aMirrorFromBeforeTheMarkIsUnconfirmedUntilMarked() throws {
        fill(try #require(Mirror(url: file)), folder)
        var db: OpaquePointer?
        try #require(sqlite3_open(file.path, &db) == SQLITE_OK)
        defer { sqlite3_close(db) }
        try #require(sqlite3_exec(db, "ALTER TABLE feed_states DROP COLUMN confirmed", nil, nil, nil) == SQLITE_OK)
        try #require(sqlite3_exec(db, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_OK)
        let mirror = try #require(Mirror(url: file))
        #expect(mirror.state(folder) == at(2) && !mirror.confirmed(folder))
        try #require(sqlite3_exec(db, "COMMIT", nil, nil, nil) == SQLITE_OK)
        #expect(mirror.confirm(folder, at: at(2), letGoes: 0) && mirror.confirmed(folder))
    }

    enum Leaving: CaseIterable { case wiped, anotherAccountSignsIn }

    /*
     * The account leaves the phone: signed out, removed from here or deleted (one wipe), or another account signs in. Nothing
     * of a family is left in any table of the file, and a page still on its way is refused. Fails if a table is forgotten.
     */
    @Test(arguments: Leaving.allCases) func everyWayAnAccountLeavesEmptiesEveryTable(leaving: Leaving) throws {
        let file = file
        let store = AccountStore(root: base.appendingPathComponent("group"), temporary: base.appendingPathComponent("tmp"),
                                 emptyMirror: { Mirror(url: file)?.wipe() ?? false })
        func owner() -> AccountOwner { AccountOwner(SharedKeychain.Session(origin: "https://hush.example", token: "t", userId: UUID().uuidString)) }
        try store.claim(owner())
        let mirror = try #require(Mirror(url: file))
        mirror.letGo(of: [other])
        fill(mirror, folder)
        #expect(mirror.confirm(folder, at: at(2), letGoes: 0))
        switch leaving {
        case .wiped: store.wipe()
        case .anotherAccountSignsIn: try store.claim(owner())
        }
        #expect(mirror.commit(folder, batch(start, at(2), "photo"), letGoes: 0) == .failed)
        var db: OpaquePointer?
        try #require(sqlite3_open(file.path, &db) == SQLITE_OK)
        defer { sqlite3_close(db) }
        func rows(_ sql: String) -> [String] {
            var (statement, out): (OpaquePointer?, [String]) = (nil, [])
            sqlite3_prepare_v2(db, sql, -1, &statement, nil)
            defer { sqlite3_finalize(statement) }
            while sqlite3_step(statement) == SQLITE_ROW { out.append(String(cString: sqlite3_column_text(statement, 0))) }
            return out
        }
        let tables = rows("SELECT name FROM sqlite_master WHERE type = 'table'")
        #expect(Set(tables).isSuperset(of: ["feed_rows", "feed_states", "documents"]))
        for table in tables { #expect(rows("SELECT COUNT(*) FROM \(table)") == ["0"], "\(table)") }
    }
}
