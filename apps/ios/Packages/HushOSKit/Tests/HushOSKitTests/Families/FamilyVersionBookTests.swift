import Testing
@testable import HushOSKit

/*
 * The family's verdicts on a file's versions (FamilyVersionBook): one answers only for the exact
 * records it judged, a family's trust moving drops that family's alone and hands back what is on
 * screen to judge again, and a judgement begun before a move never lands. Each fails on its defect.
 */
@Suite struct FamilyVersionBookTests {
    private static let warning = FamilyVerdict(mark: FamilyMark(label: "Keys don’t match", lines: [], danger: true, retry: false, check: nil),
                                               changedBy: nil, writtenBy: nil, replacedBy: [], verifiedBy: nil)

    private func node(_ id: String, in workspace: String, metadataVersion: UInt64 = 1) -> NodeView {
        NodeView(id: id, workspaceId: workspace, parentId: "top", kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "AA",
                 metadataVersion: metadataVersion, metadataEnvelope: "name-\(metadataVersion)", currentVersion: nil, trashedAt: nil, changeSeq: 1,
                 createdAt: nil, updatedAt: nil)
    }

    private func version(_ id: String, signature: String = "signed") -> VersionListView {
        VersionListView(id: id, objectId: "object-\(id)", contentKeyEnvelope: "envelope-\(id)", status: "ready", contentSuite: 3, contentNonce: "AA",
                        plaintextSize: nil, ciphertextSize: nil, current: false, supersededAt: nil, createdAt: "2026-10-18T10:00:00.000Z",
                        signer: Signer(id: "maya"), signature: signature)
    }

    private func judged(_ book: inout FamilyVersionBook, _ group: String, _ file: NodeView, _ versions: [VersionListView]) {
        let ref = NodeRef(workspaceId: file.workspaceId, nodeId: file.id)
        book.show(.init(ref: ref, groupId: group, node: file, versions: versions))
        book.publish(group, trust: book.capture(group), ref: ref, node: file, versions.map { ($0, Self.warning) })
    }

    /* A rename or a re-signed version on screen never borrows the verdict of the records judged before. */
    @Test func aVerdictAnswersOnlyForTheRecordsItJudged() {
        var book = FamilyVersionBook()
        let file = node("photo", in: "family-a")
        let earlier = version("v1")
        judged(&book, "a", file, [earlier])
        let ref = NodeRef(workspaceId: "family-a", nodeId: "photo")

        #expect(book.verdict(of: ref, node: file, version: earlier)?.mark?.danger == true)
        #expect(book.verdict(of: ref, node: node("photo", in: "family-a", metadataVersion: 2), version: earlier) == nil)
        #expect(book.verdict(of: ref, node: file, version: version("v1", signature: "swapped")) == nil)
    }

    /* Another family's sync leaves this one's warnings standing; its own sync hands its open lists back to judge again. */
    @Test func aFamilysTrustMovingDropsItsOwnVerdictsAndHandsBackItsListsOnScreen() {
        var book = FamilyVersionBook()
        let mine = node("photo", in: "family-a")
        let theirs = node("note", in: "family-b")
        judged(&book, "a", mine, [version("v1")])
        judged(&book, "b", theirs, [version("v2")])

        let again = book.moved("b")
        #expect(again.map(\.ref.nodeId) == ["note"])
        #expect(book.verdict(of: NodeRef(workspaceId: "family-a", nodeId: "photo"), node: mine, version: version("v1")) != nil)
        #expect(book.verdict(of: NodeRef(workspaceId: "family-b", nodeId: "note"), node: theirs, version: version("v2")) == nil)
        // Every family's trust (signers refreshed): every open list comes back.
        let all = book.moved(nil)
        #expect(Set(all.map(\.ref.nodeId)) == ["photo", "note"])
    }

    /* A judgement begun before the family's trust moved never lands over what is judged after it. */
    @Test func aJudgementBegunBeforeAMoveNeverLands() {
        var book = FamilyVersionBook()
        let file = node("photo", in: "family-a")
        let ref = NodeRef(workspaceId: "family-a", nodeId: "photo")
        let before = book.capture("a")
        book.moved("a")
        let landed = book.publish("a", trust: before, ref: ref, node: file, [(version("v1"), Self.warning)])
        #expect(!landed)
        #expect(book.verdict(of: ref, node: file, version: version("v1")) == nil)
    }

    /* A family cleared (removed, forked) takes its lists off the screen: nothing of it is judged again. */
    @Test func aClearedFamilysListsAreNotJudgedAgain() {
        var book = FamilyVersionBook()
        judged(&book, "a", node("photo", in: "family-a"), [version("v1")])
        book.cleared("a")
        let again = book.moved("a")
        #expect(again.isEmpty)
    }
}
