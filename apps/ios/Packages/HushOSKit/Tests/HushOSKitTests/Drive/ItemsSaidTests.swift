import Foundation
import Testing
@testable import HushOSKit

/* What an answer names, whatever its shape: these are the server's (packages/drive/src/server.ts, packages/groups/src/server.ts). Fails if a row, a change or a refusal in one isn't heard. */
@Suite struct ItemsSaidTests {
    private let drive = "0a000000-0000-4000-8000-000000000001", other = "0a000000-0000-4000-8000-000000000002"

    private func request(_ path: String, _ method: String = "GET", _ body: String? = nil) -> URLRequest {
        var request = URLRequest(url: URL(string: "https://hushos.test/api/drive" + path.replacingOccurrences(of: "DRIVE", with: drive))!)
        request.httpMethod = method
        request.httpBody = body.map { Data($0.replacingOccurrences(of: "DRIVE", with: drive).utf8) }
        return request
    }
    private func node(_ id: String, _ seq: Int, in workspace: String? = nil) -> String {
        #"{"id":"\#(id)","workspaceId":"\#(workspace ?? drive)","kind":"file","currentVersion":{"id":"v-\#(id)","objectId":"o"},"changeSeq":\#(seq)}"#
    }

    @Test func everyShapeOfRowsAndChangesIsRead() {
        func said(_ body: String, _ request: URLRequest) -> [String: [String: UInt64]] { ItemsSaid(served: Data(body.utf8), to: request).workspaces.mapValues(\.rows) }
        let listing = #"{"folder":\#(node("f", 3)),"ancestors":[\#(node("top", 1))],"children":[\#(node("A", 7)),\#(node("b", 8))],"nextCursor":null}"#
        #expect(said(listing, request("/nodes/f/children?workspaceId=DRIVE")) == [drive: ["f": 3, "top": 1, "a": 7, "b": 8]])
        // The drive's own number isn't an item's.
        #expect(said(#"{"workspaceId":"\#(drive)","changeSeq":9,"grant":null,"root":\#(node("top", 1))}"#, request("/workspace")) == [drive: ["top": 1]])
        let feed = #"{"changes":[{"kind":"node","changeSeq":12,"node":\#(node("a", 11))},{"kind":"tombstone","changeSeq":13,"nodeId":"gone","parentId":"f"}],"resync":false,"nextCursor":13,"hasMore":false}"#
        #expect(said(feed, request("/workspaces/DRIVE/changes?since=0")) == [drive: ["a": 12, "gone": 13]])
        #expect(said(#"{"node":\#(node("a", 14))}"#, request("/nodes/a/trash", "POST", #"{"workspaceId":"DRIVE"}"#)) == [drive: ["a": 14]])
        #expect(said(#"{"status":"completed","node":\#(node("a", 15))}"#, request("/uploads/u/complete", "POST", #"{"workspaceId":"DRIVE"}"#)) == [drive: ["a": 15]])
        #expect(said(#"{"nodes":[\#(node("new", 16))]}"#, request("/folders", "POST", #"{"workspaceId":"DRIVE"}"#)) == [drive: ["new": 16]])
        let spaces = #"{"spaces":[{"space":{"kind":"group","groupId":"g"},"areas":[{"workspaceId":"\#(other)","changeSeq":40,"root":\#(node("r", 2, in: other))},{"workspaceId":"\#(drive)","changeSeq":41,"root":null}]}]}"#
        #expect(said(spaces, request("/spaces")) == [other: ["r": 2]])
        #expect(said(#"{"url":"https://store.test/x"}"#, request("/versions/v/url?workspaceId=DRIVE")).isEmpty)
        #expect(said("<html>", request("/workspaces/DRIVE/changes")).isEmpty)
    }

    /* A page of five hundred rows, as large as they come. Fails if it is read whole a second time, which the Files extension has no memory for, or if a long string hides or makes a row. */
    @Test func aLargePageIsReadWithoutItsEnvelopes() throws {
        let long = String(repeating: "x", count: 4_400) + #"\",\"id\":\"no\",\"changeSeq\":99,\\"#
        let rows = (1 ... 500).map { #"{"name":"\#(long)","id":"r\#($0)","sig":"\#(long)","changeSeq":\#($0)}"# }
        let body = Data(#"{"children":[\#(rows.joined(separator: ","))]}"#.utf8)
        try #require(body.count > 4 << 20 && (try? JSONSerialization.jsonObject(with: body)) != nil)
        #expect(ItemsSaid(served: body, to: request("/nodes/f/children?workspaceId=DRIVE")).workspaces[drive]?.rows == Dictionary(uniqueKeysWithValues: (1 ... 500).map { ("r\($0)", UInt64($0)) }))
        #expect(ItemsSaid.short(body).count < 64 << 10)
    }

    @Test(arguments: [
        ("/nodes/F/children?workspaceId=DRIVE", "GET", nil, ["f"]), ("/versions/V/url?workspaceId=DRIVE", "GET", nil, ["v"]),
        ("/nodes/a/trash", "POST", #"{"workspaceId":"DRIVE"}"#, ["a"]),
        // "This item no longer exists" may be the folder it goes to.
        ("/nodes/a/parent", "POST", #"{"workspaceId":"DRIVE","parentId":"p"}"#, ["a", "p"]),
        ("/folders", "POST", #"{"workspaceId":"DRIVE","folders":[{"id":"new","parentId":"p"}]}"#, ["p"]),
        ("/workspaces/DRIVE/changes?since=0", "GET", nil, []),
    ] as [(String, String, String?, Set<String>)]) func aRefusalIsOfWhatWasAskedAbout(path: String, method: String, body: String?, gone: Set<String>) {
        #expect(ItemsSaid(gone: request(path, method, body)).workspaces == (gone.isEmpty ? [:] : [drive: ItemsSaid.Of(gone: gone)]))
    }
}
