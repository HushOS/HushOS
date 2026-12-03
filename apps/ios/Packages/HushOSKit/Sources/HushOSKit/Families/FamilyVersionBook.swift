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
            (self.ref, self.groupId, self.node, self.versions) = (ref, groupId.lowercased(), node, versions)
        }
    }

    private struct Entry: Sendable {
        let node: NodeView
        let version: VersionListView
        let verdict: FamilyVerdict
    }

    private var entries: [NodeRef: [String: Entry]] = [:]
    private var groups: [NodeRef: String] = [:]
    /* Versions that carried a warning when the family's trust moved, until they are judged again: never shown as if they had none. */
    private var rechecking: [NodeRef: Set<String>] = [:]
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

    /* Whether this version's warning was dropped to be judged again, and hasn't been yet. */
    public func isRechecking(_ ref: NodeRef, _ versionId: String) -> Bool { rechecking[ref]?.contains(versionId) ?? false }

    private mutating func recheck(_ ref: NodeRef) {
        let warned = (entries[ref] ?? [:]).filter { $0.value.verdict.provenance != nil }.map(\.key)
        if !warned.isEmpty { rechecking[ref, default: []].formUnion(warned) }
    }

    public func capture(_ groupId: String) -> FamilyVerdictBook.Trust { FamilyVerdictBook.Trust(epoch: epoch, generation: generations[groupId.lowercased(), default: 0]) }

    /* A list on screen, to judge again when its family's trust moves. */
    public mutating func show(_ list: Shown) {
        shown.removeAll { $0.ref == list.ref }
        shown.append(list)
        if shown.count > Self.shownKept { shown.removeFirst(shown.count - Self.shownKept) }
    }

    /*
     * Whether this very list is still on screen: one handed back by `moved` is judged again only while it is. Its family may
     * have been cleared meanwhile, or the file's versions listed afresh, and an older list never comes back over either.
     */
    public func shows(_ list: Shown) -> Bool { shown.contains(list) }

    /* A judgement of `list` begun under `trust`, its verdicts in the list's order; false, and nothing changed, when the family's trust moved or the list went since. */
    @discardableResult
    public mutating func publish(_ list: Shown, trust: FamilyVerdictBook.Trust, _ verdicts: [FamilyVerdict]) -> Bool {
        guard trust == capture(list.groupId), shows(list) else { return false }
        var judged: [String: Entry] = [:]
        for (version, verdict) in zip(list.versions, verdicts) { judged[version.id] = Entry(node: list.node, version: version, verdict: verdict) }
        entries[list.ref] = judged
        groups[list.ref] = list.groupId
        rechecking[list.ref] = nil
        return true
    }

    /* A family's trust moved (nil: every family's): its verdicts go, and the lists of it still on screen come back to judge again. */
    @discardableResult
    public mutating func moved(_ groupId: String?) -> [Shown] {
        guard let groupId else {
            epoch += 1
            for ref in entries.keys { recheck(ref) }
            entries = [:]
            groups = [:]
            return shown
        }
        let id = groupId.lowercased()
        generations[id, default: 0] += 1
        for (ref, group) in groups where group == id { recheck(ref); entries[ref] = nil; groups[ref] = nil }
        return shown.filter { $0.groupId == id }
    }

    /* A family cleared (removed, forked, refused): its verdicts and lists go, and nothing is judged again. */
    public mutating func cleared(_ groupId: String) {
        let gone = groups.filter { $0.value == groupId.lowercased() }.map(\.key) + shown.filter { $0.groupId == groupId.lowercased() }.map(\.ref)
        _ = moved(groupId)
        for ref in gone { rechecking[ref] = nil }
        shown.removeAll { $0.groupId == groupId.lowercased() }
    }

    /* A session ended. */
    public mutating func reset() {
        epoch += 1
        entries = [:]
        groups = [:]
        rechecking = [:]
        shown = []
    }
}
