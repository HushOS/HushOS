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

    private func list(_ group: String, _ file: NodeView, _ versions: [VersionListView]) -> FamilyVersionBook.Shown {
        .init(ref: NodeRef(workspaceId: file.workspaceId, nodeId: file.id), groupId: group, node: file, versions: versions)
    }

    private func judged(_ book: inout FamilyVersionBook, _ group: String, _ file: NodeView, _ versions: [VersionListView]) {
        let shown = list(group, file, versions)
        book.show(shown)
        book.publish(shown, trust: book.capture(group), versions.map { _ in Self.warning })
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

    /*
     * A warned version while its family is checked again: being rechecked until the new judgement lands, then whatever that says.
     * One that carried none is never said to be. Fails if a version that can't be verified reads as a clean one meanwhile.
     */
    @Test func aWarnedVersionIsRecheckedNotCleanWhileItsFamilySyncs() {
        var book = FamilyVersionBook()
        let file = node("photo", in: "family-a")
        let clean = FamilyVerdict(mark: nil, changedBy: nil, writtenBy: nil, replacedBy: [], verifiedBy: nil)
        let shown = list("a", file, [version("bad"), version("good")])
        book.show(shown)
        book.publish(shown, trust: book.capture("a"), [Self.warning, clean])
        #expect(!book.isRechecking(shown.ref, "bad"))
        // Published, then moved again by the recheck that follows it: still not clean.
        book.moved("a")
        book.moved("a")
        #expect(book.isRechecking(shown.ref, "bad") && !book.isRechecking(shown.ref, "good"))
        book.publish(shown, trust: book.capture("a"), [Self.warning, clean])
        #expect(!book.isRechecking(shown.ref, "bad") && book.verdict(of: shown.ref, node: file, version: version("bad")) != nil)
        book.moved("a")
        book.cleared("a")
        #expect(!book.isRechecking(shown.ref, "bad"))
    }

    /* A judgement begun before the family's trust moved never lands over what is judged after it. */
    @Test func aJudgementBegunBeforeAMoveNeverLands() {
        var book = FamilyVersionBook()
        let file = node("photo", in: "family-a")
        let shown = list("a", file, [version("v1")])
        book.show(shown)
        let before = book.capture("a")
        book.moved("a")
        let landed = book.publish(shown, trust: before, [Self.warning])
        #expect(!landed)
        #expect(book.verdict(of: shown.ref, node: file, version: version("v1")) == nil)
    }

    /* A family cleared (removed, forked) takes its lists off the screen: nothing of it is judged again. */
    @Test func aClearedFamilysListsAreNotJudgedAgain() {
        var book = FamilyVersionBook()
        judged(&book, "a", node("photo", in: "family-a"), [version("v1")])
        book.cleared("a")
        let again = book.moved("a")
        #expect(again.isEmpty)
    }

    /*
     * Lists handed back to judge again, one at a time: the family is cleared before this one's turn. It is no longer on
     * screen, nothing is published for it and it doesn't come back with the family's next move. Fails if a recheck
     * puts a list back that was cleared under it.
     */
    @Test func aListClearedDuringARecheckIsNotPutBack() throws {
        var book = FamilyVersionBook()
        let file = node("photo", in: "family-a")
        judged(&book, "A", file, [version("v1")])
        let again = try #require(book.moved("a").first)
        #expect(book.shows(again))
        book.cleared("a")
        #expect(!book.shows(again))
        let landed = book.publish(again, trust: book.capture("a"), [Self.warning])
        #expect(!landed && book.verdict(of: again.ref, node: file, version: version("v1")) == nil)
        let next = book.moved("a")
        #expect(next.isEmpty)
    }

    /* The file's versions listed afresh while the list from before is judged again: the older one's verdicts never replace the newer one's. */
    @Test func anOlderListNeverReplacesTheOneOnScreen() throws {
        var book = FamilyVersionBook()
        let file = node("photo", in: "family-a")
        judged(&book, "a", file, [version("v1")])
        let again = try #require(book.moved("a").first)
        judged(&book, "a", file, [version("v2"), version("v1")])
        let landed = book.publish(again, trust: book.capture("a"), [Self.warning])
        #expect(!landed)
        #expect(book.verdict(of: again.ref, node: file, version: version("v2")) != nil)
    }
}
