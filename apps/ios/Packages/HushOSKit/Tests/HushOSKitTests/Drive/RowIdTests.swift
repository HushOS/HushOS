import Foundation
import Testing
@testable import HushOSKit

/*
 * Ids of rows the server sends name folders on disk (kept files, opened copies), a version's before
 * its envelope was opened. One that is a path is refused as the row is decoded: without that, a
 * version named "../../../state" makes a preview return, or a kept file's clean-up delete, whatever
 * is there.
 */
@Suite struct RowIdTests {
    private static let id = "600e9d40-c3b4-49bd-8e63-9bd7b3f63dbc"

    private func node(id: String = Self.id, workspaceId: String = Self.id, version: String = Self.id) throws -> NodeView {
        let json: [String: Any] = [
            "id": id, "workspaceId": workspaceId, "kind": "file", "keyEpoch": 1, "parentKeyEpoch": 1, "keyEnvelope": "", "metadataVersion": 1, "metadataEnvelope": "",
            "currentVersion": ["id": version, "objectId": Self.id, "contentKeyEnvelope": "", "status": "ready", "contentSuite": 3, "chunkCount": 1, "contentNonce": ""],
        ]
        return try JSONDecoder().decode(NodeView.self, from: JSONSerialization.data(withJSONObject: json))
    }

    @Test(arguments: ["../../../state", "..", ".", "", "a/b", "/private", "a\u{0}b", String(repeating: "x", count: 65)])
    func anIdThatIsAPathIsRefused(bad: String) {
        #expect(throws: DecodingError.self) { try node(id: bad) }
        #expect(throws: DecodingError.self) { try node(workspaceId: bad) }
        #expect(throws: DecodingError.self) { try node(version: bad) }
    }

    /* The mirror keeps rows as they are encoded here: an id stays a plain string. */
    @Test func aRowIsEncodedAsItCame() throws {
        let row = try node()
        #expect(row.currentVersion?.id == Self.id)
        let again = try JSONSerialization.jsonObject(with: JSONEncoder().encode(row)) as? [String: Any]
        #expect(again?["id"] as? String == Self.id)
        #expect(try JSONDecoder().decode(NodeView.self, from: JSONEncoder().encode(row)) == row)
    }
}
