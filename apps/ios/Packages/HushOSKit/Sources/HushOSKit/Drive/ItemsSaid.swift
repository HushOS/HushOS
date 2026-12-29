import Foundation

/*
 * What an answer of the server says of items: each row or change it names, with the change it stands at, and what it refused as
 * gone or in the trash. Read from the answer as it came, whatever its route and shape, so that a route added later is heard too.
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

    init(served body: Data, to request: URLRequest) {
        let asked = Self.workspace(of: request)
        autoreleasepool {
            if let json = try? JSONSerialization.jsonObject(with: Self.short(body)) { read(json, in: asked) }
        }
    }

    init(gone request: URLRequest) {
        guard let workspace = Self.workspace(of: request) else { return }
        let ids = Self.asked(about: request)
        if !ids.isEmpty { workspaces[workspace] = Of(gone: ids) }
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
    private mutating func read(_ json: Any, in asked: String?) {
        if let list = json as? [Any] {
            for one in list { read(one, in: asked) }
        } else if let one = json as? [String: Any] {
            let workspace = (one["workspaceId"] as? String)?.lowercased() ?? asked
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

    /*
     * What a refusal may be about: the item or the version in the address, and what a write names besides, as the folder something
     * is moved into. The server says "this item" of either, so both are in doubt.
     */
    private static func asked(about request: URLRequest) -> Set<String> {
        let parts = request.url?.pathComponents ?? []
        var ids = zip(parts, parts.dropFirst()).filter { ["nodes", "versions"].contains($0.0) }.map(\.1)
        if let body = request.httpBody, let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any] {
            let named = [json] + (json["folders"] as? [[String: Any]] ?? [])
            ids += named.flatMap { [$0["parentId"], $0["nodeId"]] }.compactMap { $0 as? String }
        }
        return Set(ids.map { $0.lowercased() })
    }
}

/* Who hears it, before whoever asked is answered: the vault that answers for the Files app (Vault+FilesKept), and nobody otherwise. */
final class ItemsEar: @unchecked Sendable {
    private let lock = NSLock()
    private var ear: (@Sendable (ItemsSaid) async throws -> Void)?

    func set(_ ear: @escaping @Sendable (ItemsSaid) async throws -> Void) { lock.withLock { self.ear = ear } }

    func served(_ request: URLRequest, _ body: Data) async throws {
        if let ear = lock.withLock({ ear }) { try await tell(ear, ItemsSaid(served: body, to: request)) }
    }

    func refused(_ request: URLRequest, _ error: Error) async throws {
        if let ear = lock.withLock({ ear }), Offline.saysGone(error) { try await tell(ear, ItemsSaid(gone: request)) }
    }

    private func tell(_ ear: @Sendable (ItemsSaid) async throws -> Void, _ said: ItemsSaid) async throws {
        if !said.workspaces.isEmpty { try await ear(said) }
    }
}
