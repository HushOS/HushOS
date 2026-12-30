import Foundation

/*
 * A file's earlier versions deleted for good, all of them in one request, or none (docs/version-history-design.md). The server holds
 * the request to what was read before it: the version that is the file, and the file's changes. Once either is another it deletes
 * nothing, and nothing here asks again with what is there by then.
 */

/* What stands at the top of a file's history, by its first page alone. */
public struct HistoryTop: Sendable, Equatable {
    /* The version that is the file. */
    public let currentVersionId: String?
    /* The number the server holds a delete of the rest to. */
    public let versionChanges: Int
    /* Whether that version is the only one. */
    public let alone: Bool
    /* How many there are beneath it; nil from a server that keeps none longer. */
    public let earlier: Int?

    public init(currentVersionId: String?, versionChanges: Int, alone: Bool, earlier: Int? = nil) {
        (self.currentVersionId, self.versionChanges, self.alone, self.earlier) = (currentVersionId, versionChanges, alone, earlier)
    }
}

extension HistoryPage {
    /*
     * Of the first page. Nil where this account isn't told of every version: what isn't listed says nothing then. Whoever is told of all
     * is told how often the file changed too, but by a server from before, which can't be held to it.
     */
    func top() throws -> HistoryTop? {
        guard whole else { return nil }
        guard let versionChanges else { throw HeldDeleteUnsupported() }
        return HistoryTop(currentVersionId: earlier?.currentVersionId ?? versions.first(where: \.current)?.id, versionChanges: versionChanges,
                          alone: versions.count == 1 && nextCursor == nil, earlier: earlier?.versions)
    }
}

/* What became of a delete of every earlier version. */
public enum HistoryPurge: Sendable, Equatable {
    case deleted
    /* None is. The file isn't as it was read: another version is current, or there was a save or a restore since. */
    case changed
    /* None is: one is somebody else's, or this account isn't told of all of them any more. */
    case notYours
    /* None is: refused, stopped here before it went, or no answer, and the history still has them. */
    case left
    /* None is: the server is from before it deleted them all at once. */
    case unsupported
}

/* A file's history as a delete of all that is beneath its current version reads it and asks for it. */
public struct VersionHistory: Sendable {
    public typealias Allowed = @Sendable () async -> Bool

    public let now: @Sendable () async throws -> HistoryTop?
    /* `allowed` is asked again as the request goes. */
    public let discard: @Sendable (_ beneath: String, _ versionChanges: Int, _ versions: Int?, _ allowed: @escaping Allowed) async throws -> Void

    public init(now: @escaping @Sendable () async throws -> HistoryTop?,
                discard: @escaping @Sendable (_ beneath: String, _ versionChanges: Int, _ versions: Int?, _ allowed: @escaping Allowed) async throws -> Void) {
        (self.now, self.discard) = (now, discard)
    }

    /* Through the vault, as every delete: its family's gate, and leave from who asked, right before the request. */
    public static func vault(_ vault: Vault, file: Opened) -> VersionHistory {
        VersionHistory(now: { try await vault.historyTop(of: file.ref) }, discard: { current, changes, versions, allowed in
            try await vault.discardHistory(of: file, beneath: current, versionChanges: changes, versions: versions, allowed: allowed)
        })
    }

    /*
     * Everything beneath `current`, held to the file's changes as they were read. `versions`: how many somebody was asked about. One
     * request and never a second: without an answer it may have landed, so the history is read again and says what is there.
     */
    public func purge(beneath current: String, versionChanges: Int, versions: Int? = nil, allowed: @escaping Allowed) async -> HistoryPurge {
        do {
            try await discard(current, versionChanges, versions, allowed)
            return .deleted
        } catch DriveAPIError.stale {
            return .changed
        } catch is HeldDeleteUnsupported {
            return .unsupported
        } catch DriveAPIError.forbidden, DriveAPIError.held {
            return .notYours
        } catch {
            guard await allowed(), let now = try? await now() else { return .left }
            return now.alone && now.currentVersionId == current ? .deleted : .left
        }
    }

    /*
     * The same for a save that just landed as `saved`: nothing goes unless that is the current one. `asked`: the file's changes as they
     * were when the person was asked. The save is the only one since, or none goes.
     */
    public func purge(keeping saved: String, asked: Int?, allowed: @escaping Allowed) async -> HistoryPurge {
        guard await allowed() else { return .left }
        let top: HistoryTop
        do {
            guard let now = try await now() else { return .notYours }
            top = now
        } catch is HeldDeleteUnsupported {
            return .unsupported
        } catch {
            return .left
        }
        guard top.currentVersionId == saved else { return .changed }
        if top.alone { return .deleted }
        guard let asked, top.versionChanges == asked + 1 else { return .changed }
        return await purge(beneath: saved, versionChanges: top.versionChanges, allowed: allowed)
    }
}

extension DriveAPI {
    func historyTop(of nodeId: String, workspaceId: String) async throws -> HistoryTop? {
        let query = [URLQueryItem(name: "workspaceId", value: workspaceId), URLQueryItem(name: "lists", value: "once")]
        do {
            return try await performPublic(try requestPublic("/nodes/\(nodeId)/history", query: query), as: HistoryPage.self, certain: true).top()
        } catch DriveAPIError.server(501, _) {
            // From before a file's history was asked for so: it has no delete of all of it either.
            throw HeldDeleteUnsupported()
        }
    }

    /* On a route of its own: a server from before has none, and deletes nothing (HeldDeleteUnsupported). */
    func discardHistory(of nodeId: String, beneath currentId: String, versionChanges: Int, versions: Int?, workspaceId: String) async throws {
        struct Done: Decodable { let discarded: Int }
        var body: [String: Any] = ["workspaceId": workspaceId, "versionChanges": versionChanges]
        if let versions { body["versions"] = versions }
        _ = try await performPublic(try mutationPublic("/nodes/\(nodeId)/history/beneath/\(currentId)", method: "DELETE", body: body), as: Done.self)
    }
}

extension Vault {
    /* Of exactly the file `ref` names (`history(of:)`). */
    public func historyTop(of ref: NodeRef) async throws -> HistoryTop? {
        let item = try await exactRow(ref)
        return try await api.historyTop(of: item.id, workspaceId: item.node.workspaceId)
    }

    public func discardHistory(of item: Opened, beneath currentId: String, versionChanges: Int, versions: Int?,
                               allowed: @escaping @Sendable () async -> Bool) async throws {
        let workspaceId = item.node.workspaceId
        try await deletingForGood(in: workspaceId, allowed) {
            try await api.discardHistory(of: item.id, beneath: currentId, versionChanges: versionChanges, versions: versions, workspaceId: workspaceId)
        }
    }
}
