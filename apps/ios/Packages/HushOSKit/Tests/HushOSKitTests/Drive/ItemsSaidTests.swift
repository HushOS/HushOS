import Foundation
import Synchronization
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
        func said(_ body: String, _ request: URLRequest) -> [String: [String: UInt64]] {
            ItemsSaid(200, Data(body.utf8), to: request).workspaces.mapValues(\.rows)
        }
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
        #expect(ItemsSaid(200, body, to: request("/nodes/f/children?workspaceId=DRIVE")).workspaces[drive]?.rows == Dictionary(uniqueKeysWithValues: (1 ... 500).map { ("r\($0)", UInt64($0)) }))
        #expect(ItemsSaid.short(body).count < 64 << 10)
    }

    private static let file = #"{"workspaceId":"DRIVE","node":{"existing":true,"id":"A","expectedVersionId":"V1"}}"#
    private static let made = #"{"workspaceId":"DRIVE","node":{"existing":false,"id":"new","parentId":"P"}}"#
    private static let move = #"{"workspaceId":"DRIVE","parentId":"P"}"#

    /*
     * What a no is about, with the bodies `DriveAPI` sends and the server's codes. Fails if a kept file stays open after the server said
     * it, or the folder it is in, is gone, or if a folder is shut for a trashed item that was to go into it.
     */
    @Test(arguments: [
        ("/nodes/F/children?workspaceId=DRIVE", nil, 404, "not-found", ["f"]), ("/versions/V/url?workspaceId=DRIVE", nil, 404, "not-found", ["v"]),
        ("/nodes/A/trash", #"{"workspaceId":"DRIVE"}"#, 404, "not-found", ["a"]),
        // "This item no longer exists" may be the folder it goes to. The other two say which.
        ("/nodes/A/parent", move, 404, "not-found", ["a", "p"]), ("/nodes/A/parent", move, 409, "trashed", ["a"]), ("/nodes/A/parent", move, 409, "parent-trashed", ["p"]),
        ("/nodes/A/restore", #"{"workspaceId":"DRIVE"}"#, 409, "parent-trashed", ["a"]),
        ("/folders", #"{"workspaceId":"DRIVE","folders":[{"id":"new","parentId":"P"}]}"#, 409, "parent-trashed", ["p"]),
        ("/uploads", file, 404, "not-found", ["a"]), ("/uploads", file, 409, "trashed", ["a"]),
        ("/uploads", made, 404, "not-found", ["p"]), ("/uploads", made, 409, "parent-trashed", ["p"]),
        // Whom the server doesn't let read it. A viewer who can't change it reads it all the same.
        ("/nodes/F/children?workspaceId=DRIVE", nil, 403, "forbidden", ["f"]), ("/versions/V/url?workspaceId=DRIVE", nil, 403, "forbidden", ["v"]),
        ("/nodes/A/parent", move, 403, "forbidden", []), ("/nodes/A/metadata", #"{"workspaceId":"DRIVE"}"#, 403, "held", []), ("/nodes/A/parent", move, 409, "stale", []), ("/nodes/A/parent", move, 503, "busy", []),
        ("/workspaces/DRIVE/changes?since=0", nil, 404, "not-found", []),
    ] as [(String, String?, Int, String, Set<String>)]) func aRefusalIsOfWhatTheServerSays(path: String, body: String?, status: Int, code: String, gone: Set<String>) {
        let said = ItemsSaid(status, Data(#"{"message":"No.","code":"\#(code)"}"#.utf8), to: request(path, body == nil ? "GET" : "POST", body))
        #expect(said.workspaces.mapValues(\.gone) == (gone.isEmpty ? [:] : [drive: gone]))
        // A proxy's or a hotel's page says nothing of anybody's items.
        #expect(ItemsSaid(status, Data("<html>".utf8), to: request(path, "POST", body)).workspaces.isEmpty)
        // Nor one with words, but no code of HushOS's.
        for method in ["GET", "POST"] {
            #expect(ItemsSaid(status, Data(#"{"message":"No.","data":{"currentVersionId":null}}"#.utf8), to: request(path, method, body)).workspaces.isEmpty)
        }
        #expect(ItemsSaid(status, Data("{}".utf8), to: request(path, "POST", body)).workspaces.isEmpty)
    }

    /* A new version is refused for the one the file has by now. Fails if the one before it stays the current one here, or goes where it still is. */
    @Test(arguments: [(#""v2""#, true), ("null", true), (#""v1""#, false)]) func aSaveRefusedForAnotherVersionSaysSo(now: String, another: Bool) {
        let said = ItemsSaid(409, Data(#"{"message":"No.","code":"stale","data":{"currentVersionId":\#(now)}}"#.utf8), to: request("/uploads", "POST", Self.file))
        #expect(said.workspaces[drive]?.gone == (another ? ["a"] : nil))
    }

    /*
     * An upload is refused at its end, by a request that names only the upload. Fails if what its beginning named isn't what is gone, if
     * a request that is about the upload alone shuts the folder, if one that is over is remembered, which adds up in an extension that goes on, or if a
     * page in the server's place (a Wi-Fi sign-in) is taken for its end: it is asked again, and refused then.
     */
    @Test func anUploadRefusedAtItsEndIsOfWhatItBeganWith() async throws {
        let ear = ItemsEar(), heard = Mutex<[Set<String>]>([])
        ear.set { said in heard.withLock { $0.append(Set(said.workspaces.values.flatMap(\.gone))) } }
        func begin() async throws { try await ear.heard(request("/uploads", "POST", Self.made), 200, Data(#"{"upload":{"id":"U"},"parts":[]}"#.utf8)) }
        func asked(_ path: String, _ status: Int, _ code: String, _ body: String? = nil) async throws -> [Set<String>] {
            try await ear.heard(request(path, "POST", #"{"workspaceId":"DRIVE"}"#), status, Data((body ?? #"{"message":"No.","code":"\#(code)"}"#).utf8))
            return heard.withLock { said in defer { said = [] }; return said }
        }
        try await begin()
        #expect(try await asked("/uploads/U/parts", 404, "not-found") == [])
        #expect(try await asked("/uploads/V/complete", 409, "parent-trashed") == [])
        // It may be finished once the folder is back.
        for _ in 1 ... 2 { #expect(try await asked("/uploads/U/complete", 409, "parent-trashed") == [["p"]]) }
        #expect(try await asked("/uploads/U/complete", 404, "not-found") == [["p"]])
        #expect(try await asked("/uploads/U/complete", 409, "parent-trashed") == [])
        for (last, over) in [("complete", #"{"status":"completed","node":null}"#), ("abort", #"{"aborted":true}"#)] {
            try await begin()
            for (status, page) in [(200, "<html>Sign in to the Wi-Fi</html>"), (200, "{}"), (404, "{}"), (404, #"{"message":"Not Found"}"#),
                                   (403, #"{"message":"Forbidden"}"#), (409, #"{"message":"Conflict","data":{"currentVersionId":null}}"#), (410, #"{"message":"Gone"}"#)] {
                #expect(try await asked("/uploads/U/\(last)", status, "", page) == [], "\(last): \(status) \(page)")
                #expect(try await asked("/uploads/U/complete", 409, "parent-trashed") == [["p"]], "\(last): \(status) \(page)")
            }
            #expect(try await asked("/uploads/U/\(last)", 200, "", over) == [])
            #expect(try await asked("/uploads/U/complete", 409, "parent-trashed") == [])
        }
    }
}
