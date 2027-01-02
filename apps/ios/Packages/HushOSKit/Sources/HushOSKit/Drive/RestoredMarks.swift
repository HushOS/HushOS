import Foundation

/*
 * Items this device put right after someone's move or rename (Vault+Kept), until the person has looked: said on the item's row
 * and in its Info, and nowhere else. Ids and times alone, in `state/`: out of backups, and gone with the account at sign-out.
 * A mark goes once the item or its Info is opened, after 30 days, or with the item when it is deleted for good.
 */
public struct RestoredMarks: Sendable {
    struct Mark: Codable, Equatable, Sendable {
        let workspaceId: String
        let nodeId: String
        /* Whose change it was, when it was one person's. */
        let by: String?
        let at: Date
        var ref: NodeRef { NodeRef(workspaceId: workspaceId, nodeId: nodeId) }
    }

    static let file = "restored.json"
    static let most = 2000
    static let days: TimeInterval = 30 * 24 * 60 * 60

    let session: CopySession
    var folder: URL? = nil
    private(set) var marks: [Mark] { didSet { byRef = Self.index(marks) } }
    /* The same by item: a row asks on every draw. */
    private var byRef: [NodeRef: Mark] = [:]

    private static func index(_ marks: [Mark]) -> [NodeRef: Mark] { Dictionary(marks.map { ($0.ref, $0) }, uniquingKeysWith: { _, last in last }) }

    public init(_ vault: Vault, now: Date = Date()) { self.init(session: vault.copySession, now: now) }

    init(session: CopySession, folder: URL? = nil, now: Date = Date()) {
        (self.session, self.folder) = (session, folder)
        let url = (folder ?? Unbacked.state).appendingPathComponent(Self.file)
        let kept = session.stands ? (try? Data(contentsOf: url)).flatMap { try? JSONDecoder().decode([Mark].self, from: $0) } : nil
        marks = (kept ?? []).filter { now.timeIntervalSince($0.at) < Self.days }
        byRef = Self.index(marks)
    }

    public var isEmpty: Bool { marks.isEmpty }

    /* Whether the item has a mark, whatever its folders say. */
    public func has(_ ref: NodeRef) -> Bool { byRef[ref] != nil }

    /* A family folder this phone no longer has takes its marks with it. */
    public mutating func remove(in workspaces: Set<String>) {
        let gone = Set(workspaces.map { $0.lowercased() })
        guard marks.contains(where: { gone.contains($0.workspaceId) }) else { return }
        marks.removeAll { gone.contains($0.workspaceId) }
        save()
    }

    public mutating func add(_ item: RestoredItem, now: Date = Date()) {
        // Twice is once, at its latest; past the most, the oldest goes.
        let mark = Mark(workspaceId: item.ref.workspaceId, nodeId: item.ref.nodeId, by: item.by?.lowercased(), at: now)
        marks = Array((marks.filter { $0.ref != item.ref } + [mark]).suffix(Self.most))
        save()
    }

    /* Looked at, or deleted for good. */
    public mutating func remove(_ refs: Set<NodeRef>) {
        guard marks.contains(where: { refs.contains($0.ref) }) else { return }
        marks.removeAll { refs.contains($0.ref) }
        save()
    }

    /*
     * The Trash was emptied: of those it `listed` before, only what is gone for good, which is what neither stands anywhere by now nor is
     * in the Trash as read since. What was put back or changed meanwhile was spared, and still says what it did.
     */
    public mutating func emptied(_ listed: [NodeRef], still: Set<NodeRef>, standings: [NodeRef: RowStanding]) {
        remove(Set(listed.filter { !still.contains($0) && standings[$0] == .removed }))
    }

    private func save() { session.whileOpen { _ = Unbacked.write(marks.isEmpty ? nil : marks, Self.file, in: folder) } }

    /*
     * What an item's row and Info say, or nil. Nothing inside a folder that says it itself (`above`, its folders): the folder
     * was what was put back. `name`: what this person calls someone, from their contacts or the family's member list.
     */
    public func words(for ref: NodeRef, above: some Sequence<String>, me: String, now: Date = Date(), name: (String) -> String?) -> String? {
        guard let mark = byRef[ref], now.timeIntervalSince(mark.at) < Self.days else { return nil }
        if above.contains(where: { byRef[NodeRef(workspaceId: ref.workspaceId, nodeId: $0)] != nil }) { return nil }
        guard let by = mark.by else { return Self.someoneElse }
        if by == me.lowercased() { return "Restored after a change" }
        // A contact with no name goes by their address, or as “Someone”: that names nobody.
        guard let full = name(by), full != "Someone", !full.contains("@"), let first = full.split(separator: " ").first else { return Self.someoneElse }
        return "Restored after \(first)’s change"
    }

    private static let someoneElse = "Restored after a change by someone else"
}
