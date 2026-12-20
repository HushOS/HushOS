import Foundation
import HushOSCore
@testable import HushOSKit

/*
 * As packages/db's `stillAsMade`, for the stand-in servers: whether `top` and all below it, of the `items` the server has,
 * are what `made` says, and in the Trash since it says (`trashedAt`: the server's own time for it).
 */
func stillMade(_ top: String, _ said: MadeAndTrashed?, _ trashedAt: String?, among items: [MadeItem]) -> Bool {
    guard let said, said.trashedAt == trashedAt else { return false }
    var below = items.filter { $0.id == top }
    var at = 0
    while at < below.count {
        let id = below[at].id
        below += items.filter { $0.parentId == id }
        at += 1
    }
    let nothing = Made(key: said.made.key, count: 0, digest: String(repeating: "0", count: 64))
    return (try? below.reduce(nothing) { try madeWith(made: $0, item: $1) }) == said.made
}

/*
 * A purge-batch saying what was made of each item, answered over `nodes` as the server does: one in the Trash (`trashed`: when)
 * and still as made goes, with everything inside it; one that isn't is `changed` and stays.
 */
func purgeMadeAnswer(_ body: [String: Any], nodes: inout [String: NodeView], trashed: (NodeView) -> String?) -> (Int, Any) {
    // Plain ids from a clean-up are a delete without looking: never what one sends.
    guard let made = body["made"] as? [[String: Any]] else { return (422, ["message": "Expected what was made."]) }
    let items = nodes.values.map {
        MadeItem(id: $0.id, parentId: $0.parentId ?? "", metadataVersion: UInt32($0.metadataVersion), versionId: $0.currentVersion?.id)
    }
    var results: [[String: Any]] = []
    for said in made {
        let id = said["id"] as? String ?? ""
        let refused = { (reason: String) in ["id": id, "status": "refused", "reason": reason, "message": "It stays."] }
        guard let node = nodes[id] else { results.append(refused("not-found")); continue }
        guard let at = trashed(node) else { results.append(refused("not-trashed")); continue }
        let what = Made(key: said["key"] as? String ?? "", count: (said["count"] as? NSNumber)?.uint32Value ?? 0, digest: said["digest"] as? String ?? "")
        guard stillMade(id, MadeAndTrashed(made: what, trashedAt: said["trashedAt"] as? String ?? ""), at, among: items) else { results.append(refused("changed")); continue }
        var queue = [id]
        while let next = queue.popLast() {
            queue += nodes.values.filter { $0.parentId == next }.map(\.id)
            nodes[next] = nil
        }
        results.append(["id": id, "status": "purged", "changeSeq": 1])
    }
    return (200, ["results": results])
}

extension Vault {
    /* A clean-up's trash, for a test that doesn't ask when each item went. */
    func trash(_ ids: [String], in workspaceId: String, while stillOn: @escaping @Sendable () -> Bool) async throws -> [String: SaveItemFate] {
        try await trash(ids, in: workspaceId, while: stillOn, told: { _, _ in })
    }
}
