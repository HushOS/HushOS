import Foundation

/*
 * What an answer of the server says of items: each row or change it names, with the change it stands at, and what it refused as
 * gone or in the trash. Read from the answer as it came, whatever its route, shape and status, so that a route added later is
 * heard too, and a row that a refusal carries.
 */
struct ItemsSaid: Sendable, Equatable {
    /* By id, in lowercase: the item's, or of a refusal the version's where that was asked for. */
    struct Of: Sendable, Equatable {
        var rows: [String: UInt64] = [:]
        var gone: Set<String> = []

        mutating func merge(_ other: Of) {
            rows.merge(other.rows, uniquingKeysWith: max)
            gone.formUnion(other.gone)
        }
    }

    /* By workspace, in lowercase. */
    private(set) var workspaces: [String: Of] = [:]

    /* `named`: what the request is about where that isn't in it (`ItemsEar`). */
    init(_ status: Int, _ body: Data, to request: URLRequest, about named: Named? = nil) {
        let workspace = Self.workspace(of: request)
        autoreleasepool {
            guard let json = try? JSONSerialization.jsonObject(with: Self.short(body)) else { return }
            read(json, in: workspace)
            guard !(200 ..< 300).contains(status), let workspace, let said = json as? [String: Any] else { return }
            let gone = (named ?? Named(request)).gone(status, said)
            if !gone.isEmpty { workspaces[workspace, default: Of()].gone.formUnion(gone) }
        }
    }

    /* Items that a list of the server's doesn't have (`Vault.openListing`), or items and versions it says are gone. */
    init(gone ids: [String], in workspace: String) { workspaces = [workspace.lowercased(): Of(gone: Set(ids.map { $0.lowercased() }))] }

    /* What a request is about, and what a no to it says is gone. */
    struct Named: Sendable, Equatable {
        /* The item or the version in the address, or the file a new version is for. */
        var items: Set<String> = []
        /* What something is made in or moved into. */
        var folders: Set<String> = []
        /* The version of the file that the new one is to follow. */
        var follows: String?
        /* Nothing is changed by it. */
        let reads: Bool

        init(_ request: URLRequest) {
            let parts = request.url?.pathComponents ?? []
            reads = request.httpMethod ?? "GET" == "GET"
            items = Set(zip(parts, parts.dropFirst()).filter { ["nodes", "versions"].contains($0.0) }.map { $0.1.lowercased() })
            guard let body = request.httpBody, let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { return }
            let node = json["node"] as? [String: Any]
            func named(_ key: String, in some: [[String: Any]?]) -> [String] { some.compactMap { ($0?[key] as? String)?.lowercased() } }
            items.formUnion(named("nodeId", in: [json]) + (node?["existing"] as? Bool == true ? named("id", in: [node]) : []))
            folders = Set(named("parentId", in: [json, node] + (json["folders"] as? [[String: Any]] ?? [])))
            follows = named("expectedVersionId", in: [node]).first
        }

        /*
         * By the server's code, so that a folder isn't shut for the item that was to go into it. Its 404 says "this item" of either,
         * and both are in doubt. A new version refused because the file has another one by now names no change, and says that much.
         */
        func gone(_ status: Int, _ said: [String: Any]) -> Set<String> {
            // Without the server's words and code it is from something in between.
            guard let code = DriveAPIError.ownCode(said) else { return [] }
            if status == 404 { return items.union(folders) }
            // To a write it may say only that this person can't change the item, or for now, who may open it all the same.
            if status == 403, reads { return items }
            if status == 409, code == "trashed" { return items }
            // One that names no folder is about the item's own.
            if status == 409, code == "parent-trashed" { return folders.isEmpty ? items : folders }
            if status == 409, let now = (said["data"] as? [String: Any])?["currentVersionId"], (now as? String)?.lowercased() != follows { return items }
            return []
        }
    }

    /*
     * The answer without its long strings, the envelopes and signatures, which are nearly all of it: a folder's page can be 5 MB,
     * and read whole once more it would take the Files extension near the 20 MB it may have.
     */
    static func short(_ body: Data) -> Data {
        var out = Data(), from = 0, opened: Int?
        body.withUnsafeBytes { bytes in
            var at = 0
            while at < bytes.count {
                if bytes[at] == UInt8(ascii: "\\") { at += 1 } else if bytes[at] == UInt8(ascii: "\"") {
                    if let start = opened, at - start > 64 {
                        out.append(contentsOf: bytes[from ... start])
                        from = at
                    }
                    opened = opened == nil ? at : nil
                }
                at += 1
            }
            out.append(contentsOf: bytes[from...])
        }
        return out
    }

    /* A row says its `id`, the drive it is in and the change it stands at. A change of a feed names what it is of by `nodeId`, or has its row. */
    private mutating func read(_ json: Any, in outer: String?) {
        if let list = json as? [Any] {
            for one in list { read(one, in: outer) }
        } else if let one = json as? [String: Any] {
            let workspace = (one["workspaceId"] as? String)?.lowercased() ?? outer
            let id = one["id"] as? String ?? one["nodeId"] as? String ?? (one["node"] as? [String: Any])?["id"] as? String
            if let workspace, let id, let seq = (one["changeSeq"] as? NSNumber).flatMap({ UInt64(exactly: $0) }) {
                workspaces[workspace, default: Of()].merge(Of(rows: [id.lowercased(): seq]))
            }
            for inner in one.values { read(inner, in: workspace) }
        }
    }

    private static func workspace(of request: URLRequest) -> String? {
        let query = request.url.flatMap { URLComponents(url: $0, resolvingAgainstBaseURL: false)?.queryItems }
        return (DriveAPI.workspace(of: request) ?? query?.first { $0.name == "workspaceId" }?.value)?.lowercased()
    }
}

/* Who hears it, before whoever asked is answered: the vault that answers for the Files app (Vault+FilesKept), and nobody otherwise. */
final class ItemsEar: @unchecked Sendable {
    private let lock = NSLock()
    private var ear: (@Sendable (ItemsSaid) async throws -> Void)?
    /* What each upload begun here is of: only its beginning says that, and it can be refused at its end. */
    private var uploads: [String: ItemsSaid.Named] = [:]

    func set(_ ear: @escaping @Sendable (ItemsSaid) async throws -> Void) { lock.withLock { self.ear = ear } }

    func heard(_ request: URLRequest, _ status: Int, _ body: Data) async throws {
        guard let ear = lock.withLock({ ear }) else { return }
        let parts = request.url?.pathComponents ?? []
        if (200 ..< 300).contains(status), parts.last == "uploads", let begun = try? JSONDecoder().decode(Begun.self, from: body) {
            lock.withLock { uploads[begun.upload.id] = ItemsSaid.Named(request) }
        }
        // Its other requests are refused for the upload alone.
        let upload = zip(parts, parts.dropFirst()).first { $0.0 == "uploads" }?.1
        let named = parts.last == "complete" ? upload.flatMap { id in lock.withLock { uploads[id] } } : nil
        if let upload, let last = parts.last, Self.isOver(last, status, body) { lock.withLock { uploads[upload] = nil } }
        try await tell(ear, ItemsSaid(status, body, to: request, about: named))
    }

    /* Whether the server says that an upload is finished, let go of or not there, so that nothing more is asked of it. A page in its place says nothing, and it is asked again. */
    private static func isOver(_ last: String, _ status: Int, _ body: Data) -> Bool {
        guard ["complete", "abort"].contains(last), let said = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { return false }
        if status == 404 { return DriveAPIError.ownCode(said) == "not-found" }
        return (200 ..< 300).contains(status) && (last == "abort" ? said["aborted"] as? Bool == true : said["status"] as? String == "completed")
    }

    private struct Begun: Decodable {
        struct Upload: Decodable { let id: String }
        let upload: Upload
    }

    /* An item looked for in the server's own list of the folder it was last seen in, and not there. */
    func missing(_ id: String, in workspace: String) async throws {
        if let ear = lock.withLock({ ear }) { try await tell(ear, ItemsSaid(gone: [id], in: workspace)) }
    }

    private func tell(_ ear: @Sendable (ItemsSaid) async throws -> Void, _ said: ItemsSaid) async throws {
        if !said.workspaces.isEmpty { try await ear(said) }
    }
}
