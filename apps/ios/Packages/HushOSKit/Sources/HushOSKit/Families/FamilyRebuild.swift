import Foundation
import HushOSCore

/*
 * A kept rotating call whose folder moved before it landed (the web's lib/groups/outbox.ts rebuild, Android's
 * FamilyRemoval.rebuildKept). The server's 409 `rotating`, `epoch-stale`, `root-moved` or `document-stale` says for good
 * that these bytes never land: it looks for the call among those that landed before it judges the folder. So the folder is
 * gathered again and the call's rotations made again by the core under the same keys and member list, kept over the old
 * entry under the same id, then sent: there is never a second signed call beside it.
 *
 * A document the core couldn't open goes on empty in the call (a folder's tags). It is read once more before the call is
 * sent (the server may have served junk to this device alone), and what still doesn't open is said once the call lands.
 */
extension FamilySync {
    static let documentKinds = [FamilySharingWords.documentKind, LinksSeen.documentKind, "tags"]
    /* The server named a folder the kept call doesn't rotate (the web's and Android's words): nothing here is walked or rebuilt for it. */
    static let notThisCalls = "The server named a folder this change does not rotate."

    /* What the rebuild came to: the entry to send, kept already, or why the call stays kept as it was. */
    enum Rebuilt {
        case kept(entry: String)
        case unsent(String)
    }

    /*
     * `rotating` walks the run the server names to its end first, only in a folder the call rotates (a walk re-keys records
     * as the walker). `epoch-stale` and `root-moved` gather every folder the call rotates again; `document-stale` those it
     * names, with the kinds it names. Whoever the call removes is paused again first, so they can't draw a key epoch above the
     * new target meanwhile.
     */
    func rebuildKept(_ groupId: String, route: ChainRoute, outboxId: String, entry: String, body: String, answer: CallAnswer, words: String) async throws -> Rebuilt {
        let rotated = Self.rotatedKinds(body)
        var areas: [String: Set<String>] = [:]
        switch answer.code {
        case "rotating":
            let data = answer.detail
            guard let workspaceId = (data["workspaceId"] as? String)?.lowercased(), let nodeId = data["nodeId"] as? String, FamilyRecords.valid(nodeId.lowercased()),
                  let target = (data["targetEpoch"] as? NSNumber).flatMap({ UInt64(exactly: $0) }), target > 0 else { return .unsent(words) }
            guard rotated[workspaceId] != nil else { return .unsent(Self.notThisCalls) }
            if let words = try await pausedAgain(groupId, route) { return .unsent(words) }
            _ = try await walkToFinish(groupId, WalkTarget(workspaceId: workspaceId, rotationId: data["rotationId"] as? String, nodeId: nodeId, targetEpoch: target))
            areas = [workspaceId: []]
        case "epoch-stale", "root-moved":
            areas = rotated.mapValues { _ in [] }
        case "document-stale":
            areas = Self.staleDocuments(answer.detail)
            guard areas.keys.allSatisfy({ rotated[$0] != nil }) else { return .unsent(Self.notThisCalls) }
        default:
            return .unsent(words)
        }
        guard !areas.isEmpty else { return .unsent(words) }
        if let words = try await pausedAgain(groupId, route) { return .unsent(words) }
        let call = try await rebuilt(groupId, outboxId: outboxId, entry: entry, body: body, areas: areas)
        // Marked with the folders it rebuilt even when all their documents opened: settling rewrites those folders' notes,
        // so one from an earlier build never outlives a build that read the document.
        let recheck = KeptCall.Recheck(areas: areas.keys.sorted(), replaced: call.replaced.map(KeptCall.Document.init))
        var kept = try records.outboxKept(userId: userId, groupId: groupId, outboxId: outboxId) ?? KeptCall(entry: entry)
        kept.take(call)
        kept.recheck = recheck
        // The rebuilt entry and its marker in one write: no crash leaves the marker about the call it replaced.
        try records.outboxPut(userId: userId, groupId: groupId, outboxId: outboxId, kept)
        return .kept(entry: try await finishRecheck(groupId, outboxId: outboxId, kept, body: call.body, recheck))
    }

    /* The pause of whoever `route` removes placed again (route 27 extends one that stands); the words of its refusal, which keeps the call as it is. */
    private func pausedAgain(_ groupId: String, _ route: ChainRoute) async throws -> String? {
        guard case .remove(let person, _) = route else { return nil }
        do {
            try await api.hold(groupId, userId: person)
            return nil
        } catch let error as GroupsAPIError where !error.isNotMember && !Self.transient(error) {
            return ManageWords.call(CallAnswer(status: error.status, code: error.code), family: families[groupId])
        }
    }

    /*
     * The documents a build carried on empty read once more, with every kind their folders' rotations carry, and the call
     * rebuilt; then, in one write, the call as rebuilt, the notes of the folders it touched as they are now, and the marker
     * gone. Stopped before that write, the entry is as it was, marked, and the next send does this first.
     */
    func finishRecheck(_ groupId: String, outboxId: String, _ kept: KeptCall, body: String, _ recheck: KeptCall.Recheck) async throws -> String {
        var settled = kept
        var still = recheck.replaced
        if !still.isEmpty {
            let areas = Dictionary(grouping: still, by: \.workspaceId).mapValues { Set($0.map(\.kind)) }
            let call = try await rebuilt(groupId, outboxId: outboxId, entry: kept.entry, body: body, areas: areas)
            still = call.replaced.map(KeptCall.Document.init)
            settled.take(call)
        }
        let touched = Set(recheck.areas + recheck.replaced.map(\.workspaceId))
        settled.cleared = kept.cleared.filter { !touched.contains($0.workspaceId) } + still
        settled.recheck = nil
        try records.outboxPut(userId: userId, groupId: groupId, outboxId: outboxId, settled)
        return settled.entry
    }

    /* The kept call with its rotations of `areas`' folders made again: each gathered afresh, with the kinds named and those it carries already. */
    private func rebuilt(_ groupId: String, outboxId: String, entry: String, body: String, areas: [String: Set<String>]) async throws -> StagedCall {
        let carried = Self.rotatedKinds(body)
        var rotations: [AreaRotation] = []
        for (workspaceId, named) in areas.sorted(by: { $0.key < $1.key }) {
            rotations.append(try await areaRotation(groupId, workspaceId: workspaceId, kinds: named.union(carried[workspaceId] ?? [])))
        }
        let call = try ledger.outboxRebuild(me: try await vault.ownIdentities(), identity: try await vault.currentIdentityEnvelope(), groupId: groupId,
                                            outboxId: outboxId, entry: entry, rotations: rotations)
        vault.linksSeen.raise(call.linksRead)
        return call
    }

    /*
     * A failure on the way to a rebuild: the call stays kept with these words, sent again later. Thrown on when it isn't the
     * call's to wait out: the session ended, the turn was cancelled, this account left the family, or the phone couldn't
     * read or write the entry.
     */
    static func rebuildWaits(_ error: Error) throws -> CallEnd {
        if endsSession(error) || error is CancellationError || error is GuardError || (error as? GroupsAPIError)?.isNotMember == true { throw error }
        if transient(error) { return .pending(FamilyWords.noAnswer) }
        return .pending((error as? WalkStopped)?.message ?? FamilyWords.error(error))
    }

    /* The folders a call's body rotates, lowercase, each with the document kinds its rotation carries. */
    static func rotatedKinds(_ body: String) -> [String: Set<String>] {
        guard let json = try? JSONSerialization.jsonObject(with: Data(body.utf8)) as? [String: Any] else { return [:] }
        let wires = (json["rotations"] as? [[String: Any]] ?? []) + [json["rotation"] as? [String: Any]].compactMap { $0 }
        var out: [String: Set<String>] = [:]
        for wire in wires {
            guard let workspaceId = (wire["workspaceId"] as? String)?.lowercased(), FamilyRecords.valid(workspaceId) else { continue }
            out[workspaceId, default: []].formUnion((wire["documents"] as? [[String: Any]] ?? []).compactMap { $0["kind"] as? String })
        }
        return out
    }

    /* `document-stale`'s folders and kinds: every one its `stale` list names, or the one it names on its own. */
    private static func staleDocuments(_ data: [String: Any]) -> [String: Set<String>] {
        let listed = data["stale"] as? [[String: Any]] ?? []
        var out: [String: Set<String>] = [:]
        for row in listed.isEmpty ? [data] : listed {
            guard let workspaceId = (row["workspaceId"] as? String)?.lowercased(), FamilyRecords.valid(workspaceId),
                  let kind = row["kind"] as? String, kind.wholeMatch(of: /[a-z][a-z0-9-]{0,31}/) != nil else { continue }
            out[workspaceId, default: []].insert(kind)
        }
        return out
    }
}

/*
 * A kept call's file: the entry as the core sealed it, and for a call that rotates folders, what goes with this very build
 * of it, so one write changes all of it. A call with nothing beside its entry is kept as the bare entry, as every call was
 * before this and still reads.
 */
struct KeptCall: Codable, Equatable {
    struct Document: Codable, Hashable {
        let workspaceId: String
        let kind: String
        init(_ replaced: ReplacedDocument) { (workspaceId, kind) = (replaced.workspaceId.lowercased(), replaced.kind) }
    }

    /* Still to do before the call is sent: `replaced` read once more, and the notes of `areas` written afresh. */
    struct Recheck: Codable, Equatable {
        let areas: [String]
        let replaced: [Document]
    }

    var entry: String
    var recheck: Recheck?
    /* Documents this build carries on empty, read twice: said once it lands. */
    var cleared: [Document] = []
    /* This phone's marks of the folders' lists of shares once this build lands, by folder. */
    var marks: [String: FamilySharesMarks.Stored] = [:]

    init(entry: String) { self.entry = entry }

    /* A call just staged: what it carried on empty is to be read once more before it goes. */
    init(_ call: StagedCall) {
        entry = call.entry
        take(call)
        if !call.replaced.isEmpty { recheck = Recheck(areas: [], replaced: call.replaced.map(Document.init)) }
    }

    /* `call`'s entry and marks in place of this build's; a folder it didn't rotate again keeps its mark. */
    mutating func take(_ call: StagedCall) {
        entry = call.entry
        for carried in call.carries { marks[carried.workspaceId.lowercased()] = carried.mark.map(FamilySharesMarks.Stored.init) }
    }

    /* A sealed entry is base64url, never a brace. */
    init?(file: Data) {
        guard file.first == UInt8(ascii: "{") else {
            guard let entry = String(data: file, encoding: .utf8) else { return nil }
            self.init(entry: entry)
            return
        }
        guard let kept = try? JSONDecoder().decode(KeptCall.self, from: file) else { return nil }
        self = kept
    }

    func file() throws -> Data {
        self == KeptCall(entry: entry) ? Data(entry.utf8) : try JSONEncoder().encode(self)
    }
}
