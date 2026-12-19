import Foundation

/*
 * Items whose keys are still to change since a share or link of theirs was stopped: written down before the request that
 * stops it goes out, and crossed off when the change is done, so one the app couldn't make then (the server out of reach,
 * whom to trust not loaded, the app ended) is made later, never left half done and forgotten. Ids alone, in `state/`: out
 * of backups, and gone with the account at sign-out.
 */
struct RotationsOwed {
    struct Entry: Codable, Equatable {
        let workspaceId: String
        let nodeId: String
        /* Each stop's own: a change that began before a later stop of the same item doesn't answer for that one. */
        let token: UUID
    }

    static let file = "rotations-owed.json"
    private static let lock = NSLock()
    /* Nothing is written once the account's session ended here: its sign-out took the file. */
    let session: CopySession

    /* Oldest first. */
    func entries(in workspaceId: String) -> [Entry] {
        Self.lock.withLock { Self.read() }.filter { $0.workspaceId == workspaceId.lowercased() }
    }

    func add(_ nodeId: String, in workspaceId: String) -> UUID {
        let token = UUID()
        change { $0.append(Entry(workspaceId: workspaceId.lowercased(), nodeId: nodeId.lowercased(), token: token)) }
        return token
    }

    func remove(_ tokens: Set<UUID>) {
        guard !tokens.isEmpty else { return }
        change { $0.removeAll { tokens.contains($0.token) } }
    }

    private func change(_ edit: (inout [Entry]) -> Void) {
        session.whileOpen {
            Self.lock.withLock {
                var entries = Self.read()
                edit(&entries)
                Unbacked.write(entries.isEmpty ? nil : entries, Self.file)
            }
        }
    }

    private static func read() -> [Entry] { Unbacked.read([Entry].self, file) ?? [] }
}

/*
 * When work this device owes is tried again: at once when the server next answers, then after the web's pauses
 * (rotation.ts RETRY_DELAYS_MS), the last one for as long as it stays owed.
 */
public struct OwedRetry: Sendable {
    static let pauses: [TimeInterval] = [0, 30, 120, 600]
    private var failures = 0
    private var next: Date?

    public init() {}

    public func due(_ now: Date = Date()) -> Bool { next.map { now >= $0 } ?? true }

    public mutating func failed(_ now: Date = Date()) {
        next = now.addingTimeInterval(Self.pauses[min(failures, Self.pauses.count - 1)])
        failures += 1
    }

    public mutating func done() { self = OwedRetry() }
}

/* A share or link was stopped, and the keys under it couldn't be changed yet: said in place of "Couldn't stop sharing", which it isn't. */
public struct KeysStillToChange: WordedError {
    let name: String
    public init(_ name: String) { self.name = name }
    public var errorDescription: String? {
        "Access to “\(name)” is stopped, but changing its keys didn’t finish. HushOS tries again shortly, or the next time you open it."
    }
}
