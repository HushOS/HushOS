import Foundation

/*
 * A family file's versions as its family judged them, for the versions list and an earlier
 * version's preview: FamilyVerdictBook's twin for versions. A verdict answers only for the exact
 * records it judged (the file's name record and the version's envelope, signature and re-key), so
 * a rename or a re-key on screen never borrows the old one. A family's trust moving drops that
 * family's verdicts only, and hands back the version lists still on screen to judge again; a
 * judgement begun before the move never lands.
 */
public struct FamilyVersionBook: Sendable {
    /* What is on screen: a file's versions, under its family. */
    public struct Shown: Sendable, Equatable {
        public let ref: NodeRef
        public let groupId: String
        public let node: NodeView
        public let versions: [VersionListView]

        public init(ref: NodeRef, groupId: String, node: NodeView, versions: [VersionListView]) {
            (self.ref, self.groupId, self.node, self.versions) = (ref, groupId, node, versions)
        }
    }

    private struct Entry: Sendable {
        let node: NodeView
        let version: VersionListView
        let verdict: FamilyVerdict
    }

    private var entries: [NodeRef: [String: Entry]] = [:]
    private var groups: [NodeRef: String] = [:]
    /* The lists last shown, newest last: the few still open are judged again when trust moves. */
    private var shown: [Shown] = []
    private var generations: [String: UInt64] = [:]
    private var epoch: UInt64 = 0
    static let shownKept = 4

    public init() {}

    /* The verdict for this version of this row as they are now; nil when not judged, or judged over other records. */
    public func verdict(of ref: NodeRef, node: NodeView, version: VersionListView) -> FamilyVerdict? {
        guard let entry = entries[ref]?[version.id], entry.node == node, entry.version == version else { return nil }
        return entry.verdict
    }

    public func capture(_ groupId: String) -> FamilyVerdictBook.Trust { FamilyVerdictBook.Trust(epoch: epoch, generation: generations[groupId.lowercased(), default: 0]) }

    /* A list on screen, to judge again when its family's trust moves. */
    public mutating func show(_ list: Shown) {
        shown.removeAll { $0.ref == list.ref }
        shown.append(Shown(ref: list.ref, groupId: list.groupId.lowercased(), node: list.node, versions: list.versions))
        if shown.count > Self.shownKept { shown.removeFirst(shown.count - Self.shownKept) }
    }

    /* A judgement begun under `trust`, published; false, and nothing changed, when the family's trust moved since. */
    @discardableResult
    public mutating func publish(_ groupId: String, trust: FamilyVerdictBook.Trust, ref: NodeRef, node: NodeView,
                                 _ judged: [(version: VersionListView, verdict: FamilyVerdict)]) -> Bool {
        guard trust == capture(groupId) else { return false }
        var list: [String: Entry] = [:]
        for row in judged { list[row.version.id] = Entry(node: node, version: row.version, verdict: row.verdict) }
        entries[ref] = list
        groups[ref] = groupId.lowercased()
        return true
    }

    /* A family's trust moved (nil: every family's): its verdicts go, and the lists of it still on screen come back to judge again. */
    @discardableResult
    public mutating func moved(_ groupId: String?) -> [Shown] {
        guard let groupId else {
            epoch += 1
            entries = [:]
            groups = [:]
            return shown
        }
        let id = groupId.lowercased()
        generations[id, default: 0] += 1
        for (ref, group) in groups where group == id { entries[ref] = nil; groups[ref] = nil }
        return shown.filter { $0.groupId == id }
    }

    /* A family cleared (removed, forked, refused): its verdicts and lists go, and nothing is judged again. */
    public mutating func cleared(_ groupId: String) {
        _ = moved(groupId)
        shown.removeAll { $0.groupId == groupId.lowercased() }
    }

    /* A session ended. */
    public mutating func reset() {
        epoch += 1
        entries = [:]
        groups = [:]
        shown = []
    }
}
