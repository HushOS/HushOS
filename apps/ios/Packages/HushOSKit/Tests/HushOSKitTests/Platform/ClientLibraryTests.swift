import Foundation
import HushOSClient
import HushOSCore
import Testing

/*
 * The client crate through its Swift, from the one library it shares with the core: a first sync, step
 * by step. What the steps decide is tested in Rust (crates/hushos-client); this is that they cross.
 */
@Suite struct ClientLibraryTests {
    private static func node(_ id: String, in parent: String?, _ kind: String, at seq: Int) -> String {
        let parent = parent.map { "\"\($0)\"" } ?? "null"
        // `later` is a field this version doesn't know: the row has to come back with it.
        return """
            {"id":"\(id)","workspaceId":"w","parentId":\(parent),"kind":"\(kind)","trashedAt":null,"changeSeq":\(seq),"keyEpoch":1,"later":{"é":[1, 2]}}
            """
    }

    @Test func aFirstSyncComesThroughWhole() throws {
        let rows = [Self.node("top", in: nil, "folder", at: 1), Self.node("photo", in: "top", "file", at: 2)]
        let changes = rows.enumerated().map { #"{"kind":"node","changeSeq":\#($0 + 1),"node":\#($1)}"# }.joined(separator: ",")
        let feed = Feed(workspaceId: "w")

        #expect(try feed.begin(nowMs: 1_800_000_000_000) == .readState)
        #expect(throws: FeedError.Busy) { try feed.begin(nowMs: 1_800_000_000_000) }
        let empty = MirrorState(generation: 0, cursor: 0, whole: false, fillingSince: nil)
        #expect(try feed.answer(answer: .state(empty)) == .ask(since: 0, limit: 500))
        // An answer to another step is a fault in the app, and changes nothing.
        #expect(throws: FeedError.Unexpected) { try feed.answer(answer: .committed) }

        guard case .commit(let batch) = try feed.answer(answer: .page(#"{"changes":[\#(changes)],"nextCursor":2,"hasMore":false,"resync":false}"#)) else {
            Issue.record("a page is kept before anything else")
            return
        }
        #expect(batch.expect == empty)
        #expect(batch.next.cursor == 2 && batch.next.whole)
        #expect(Dictionary(uniqueKeysWithValues: batch.puts.map { ($0.shape.id, $0.body) }) == ["top": rows[0], "photo": rows[1]])

        var step = try feed.answer(answer: .committed)
        if step == .readRows { step = try feed.answer(answer: .rows(state: batch.next, rows: batch.puts.map(\.shape))) }
        #expect(step == .open(rows: [OpenRow(id: "top", changeSeq: 1), OpenRow(id: "photo", changeSeq: 2)]))
        guard case .finished(let report) = try feed.answer(answer: .opened(failed: ["photo"])) else {
            Issue.record("nothing is left to do")
            return
        }
        #expect(report.built && report.reachedHead && !report.partial && report.failure == nil)
        #expect(feed.children(folder: "top") == ["photo"])
        #expect(feed.place(id: "photo") == Place(parent: "top", changeSeq: 2, standing: .live, opened: false))
        #expect(feed.place(id: "nowhere") == nil)
    }
}
