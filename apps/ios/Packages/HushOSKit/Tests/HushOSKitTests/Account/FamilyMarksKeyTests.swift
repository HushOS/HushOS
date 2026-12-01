import Foundation
import Testing
@testable import HushOSKit

/*
 * What search judges its family results again on (FamilyVerdictBook.marksKey): the screen re-runs its
 * judging whenever the key changes, so a key that stays put while a verdict is dropped leaves an
 * integrity mark off the row until the query changes.
 */
@Suite struct FamilyMarksKeyTests {
    static let group = UUID().uuidString.lowercased()

    func row(changeSeq: Int, version: String? = nil) -> NodeView {
        let current = version.map {
            VersionView(id: $0, objectId: "o", contentKeyEnvelope: "e", status: "ready", contentSuite: 1, chunkCount: 1, contentNonce: "n",
                        plaintextSize: nil, ciphertextSize: "1", readyAt: "2026-11-02T10:00:00.000Z")
        }
        return NodeView(id: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222", parentId: "root", kind: "file",
                        keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "k", metadataVersion: 1, metadataEnvelope: "m", currentVersion: current,
                        trashedAt: nil, changeSeq: changeSeq, createdAt: "2026-11-01T10:00:00.000Z", updatedAt: "2026-11-01T10:00:00.000Z")
    }

    /*
     * The family's trust moved (a sync, a check, a contact change): its verdicts are gone, and the key moves so the row is
     * judged again. Fails if the key leaves the trust generation out (ids or rows alone stay the same).
     */
    @Test func aTrustMoveChangesTheKeyForTheSameRows() {
        var book = FamilyVerdictBook()
        let rows = [row(changeSeq: 3)]
        let before = book.marksKey(rows) { _ in Self.group }
        #expect(book.marksKey(rows) { _ in Self.group } == before)
        book.moved(Self.group)
        #expect(book.marksKey(rows) { _ in Self.group } != before)
        // Every family's trust moving does too.
        let again = book.marksKey(rows) { _ in Self.group }
        book.moved(nil)
        #expect(book.marksKey(rows) { _ in Self.group } != again)
    }

    /*
     * A new version of a result keeps its id, and its old verdict no longer matches (`verdict(of:node:)`): the key moves.
     * Fails if the key holds ids only.
     */
    @Test func aNewVersionOfTheSameIdChangesTheKey() {
        let book = FamilyVerdictBook()
        let before = book.marksKey([row(changeSeq: 3, version: "v1")]) { _ in Self.group }
        #expect(book.marksKey([row(changeSeq: 4, version: "v2")]) { _ in Self.group } != before)
    }
}
