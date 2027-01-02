import Foundation
import HushOSCore

/*
 * What somebody was told waits in what they delete, link by link, as every request of that deletion sends it. An empty list says
 * nothing was said to wait. `until` stays the server's own text, to the microsecond: made into a date and back, it is refused.
 */
extension [WaitingTold] {
    var wire: [[String: Any]] { map { ["linkId": $0.linkId, "files": Int($0.files), "until": $0.until] } }
    public var fileCount: Int { reduce(0) { $0 + Int($1.files) } }
}

/* How many files wait for one link, for what is said before something goes that takes them with it. */
public struct WaitingCount: Sendable, Equatable, Decodable {
    public let linkId: String
    public let workspaceId: String
    public let nodeId: String
    /* Its folder and those above it, and as many of them as are in the Trash. */
    public let path: [String]
    public let trashed: [String]
    public let files: Int
    public let until: String

    /* Whether its link is on this folder or one inside it. */
    public func isIn(_ folder: NodeRef) -> Bool { workspaceId.lowercased() == folder.workspaceId.lowercased() && Self.any(path, of: [folder.nodeId.lowercased()]) }
    /* Whether deleting one of these from the Trash takes it. `ids`: lowercase. */
    public func goesWith(_ ids: Set<String>) -> Bool { Self.any(trashed, of: ids) }
    private static func any(_ path: [String], of ids: Set<String>) -> Bool { path.contains { ids.contains($0.lowercased()) } }

    public var told: WaitingTold { WaitingTold(linkId: linkId, files: UInt32(clamping: files), until: until) }
}

/*
 * The server's refusal `files-waiting` (409): more files came in through links than was told, so nothing of that request happened.
 * `waiting`: what waits in it now. `planStopped`: a leave or an account's deletion had stopped its plan by then, as `says` tells.
 * It is never answered by sending again: whoever asked is asked once more, with the new number.
 */
public struct FilesWaiting: Error, LocalizedError, Sendable, Equatable {
    public let waiting: [WaitingTold]
    public let planStopped: Bool
    public let says: String?

    static let code = "files-waiting"

    init(_ waiting: [WaitingTold], planStopped: Bool = false, says: String? = nil) { (self.waiting, self.planStopped, self.says) = (waiting, planStopped, says) }

    /* Nil for any other refusal, and for one that doesn't say what waits: that one is a refusal like the rest. */
    init?(status: Int, code: String?, data: [String: Any]?, says: String?) {
        guard status == 409, code == Self.code, let links = data?["waiting"] as? [[String: Any]] else { return nil }
        let told = links.compactMap { link -> WaitingTold? in
            guard let id = link["linkId"] as? String, let files = (link["files"] as? Int).flatMap(UInt32.init(exactly:)), let until = link["until"] as? String else { return nil }
            return WaitingTold(linkId: id, files: files, until: until)
        }
        guard told.count == links.count else { return nil }
        self.init(told, planStopped: data?["planStopped"] as? Bool == true, says: says)
    }

    init?(status: Int, body: [String: Any]?) {
        self.init(status: status, code: body?["code"] as? String, data: body?["data"] as? [String: Any], says: body?["message"] as? String)
    }

    public var errorDescription: String? { says ?? AddLinkWords.moreCame }

    /* Those of several requests as one: each link once, as said last. */
    static func together(_ refusals: [FilesWaiting]) -> FilesWaiting {
        var last: [String: WaitingTold] = [:]
        for one in refusals.flatMap(\.waiting) { last[one.linkId] = one }
        return FilesWaiting(last.values.sorted { $0.linkId < $1.linkId })
    }
}

extension DriveAPI {
    /* What waits, link by link; only what emptying a drive's Trash takes, with `trash` and `upTo`. A page that isn't HushOS's is no answer. */
    func waitingCounts(trash: String?, upTo: String?) async throws -> [WaitingCount] {
        struct Reply: Decodable { let links: [WaitingCount] }
        let query = [trash.map { URLQueryItem(name: "trash", value: $0) }, upTo.map { URLQueryItem(name: "upTo", value: $0) }].compactMap(\.self)
        return try await performPublic(try requestPublic("/add-links/waiting/counts", query: query), as: Reply.self, certain: true).links
    }
}

extension Vault {
    /*
     * How many wait for each link, this account's or somebody else's, in folders it may delete for good; only what emptying a drive's
     * Trash takes, with `trash` and `upTo`. Nil where the server has no such links, or can't be asked about them: nothing is known to
     * wait. No answer is thrown, and is never none.
     */
    public func waitingCounts(trash: String? = nil, upTo: String? = nil) async throws -> [WaitingCount]? {
        guard try await addLinksOffered() else { return nil }
        // One from before it could say, or with them switched off by now.
        do { return try await api.waitingCounts(trash: trash, upTo: upTo) } catch DriveAPIError.notFound { return nil } catch DriveAPIError.server(501, _) { return nil }
    }

    /* The same of this account's own Trash, by the mark its emptying goes by: a folder put in since is in neither. */
    public func waitingInTrash(upTo shown: TrashShown) async throws -> [WaitingCount]? {
        try await waitingCounts(trash: try await displayWorkspaceId().lowercased(), upTo: shown.upTo)
    }
}
