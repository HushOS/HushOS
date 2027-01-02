import Foundation
import HushOSCore

/*
 * A file's versions and the past keys some of them are under (docs/version-history-design.md 4 and 5): listed, opened, checked,
 * and one of them made a new version again. What a version is under and what counts of it is the core's (`versionRead`).
 */

/* The past key an earlier version is under, as the server has it beside the version. */
public struct PastKeyView: Codable, Sendable, Hashable {
    public struct Signer: Codable, Sendable, Hashable {
        public let id: String
        public let keyVersion: UInt64
    }
    public let keyId: String
    public let keyEnvelope: String?
    public let keyEpoch: UInt64
    /* The digests of the versions there were when the key ended, and who signed for them; nil where an earlier page had it. */
    public internal(set) var listed: String?
    public let signer: Signer
    public let signature: String
    /* Its own epoch, which the version says. */
    public var ofEpoch: UInt64? = nil

    /* What doesn't decode is what no honest server sends: such a key opens nothing, and such a list is signed by nobody. */
    var wire: PastKey {
        func bytes(_ value: String) -> Data { (try? base64urlDecode(value: value)) ?? Data() }
        let list = listed.flatMap { try? base64urlDecode(value: $0) }
        return PastKey(keyId: bytes(keyId), keyEnvelope: keyEnvelope.map(bytes), keyEpoch: keyEpoch, ofEpoch: ofEpoch, listed: list ?? Data(),
                       signerId: signer.id.lowercased(), signerKeyVersion: signer.keyVersion, signature: list == nil ? Data() : bytes(signature))
    }
}

/* A file's versions as the server lists them now, newest first, none opened. */
public struct FileVersions: Sendable {
    public let versions: [VersionListView]
    /* False where this account isn't told of every version: that one isn't listed says nothing then. */
    public let whole: Bool
    /* The file's changes as this list was begun (`HistoryTop.versionChanges`); nil from a server that doesn't say. */
    public let changes: Int?

    public init(versions: [VersionListView], whole: Bool, changes: Int? = nil) {
        // None of them where a save came between the server's two looks: nothing is restored over what no row here is.
        let current = versions.first(where: \.current)?.id ?? ""
        self.versions = versions.map { row in
            var row = row
            (row.shownOver, row.confirmed, row.unsure) = (current, nil, nil)
            return row
        }
        self.whole = whole
        self.changes = changes
    }
}

/*
 * A file's versions as the versions list shows them, each opened for its size: `item` is the row they opened under, and one that
 * doesn't open has no size.
 */
public struct ShownVersions: Sendable {
    public let item: Opened
    public var versions: [VersionListView]
    public let sizes: [String: UInt64]
    /* False where this account isn't told of every version. */
    public let whole: Bool

    /* Whether the server speaks of a later key than the row they opened under has. */
    var behind: Bool { versions.contains { $0.seenEpoch > item.node.keyEpoch } }
    /* That one of them isn't there any more, in words. */
    public var missing: String { whole ? VersionWords.gone : VersionWords.notYours }
}

/*
 * A file's versions while a list or a viewer shows them: what was read last, and whether an answer is still out. What one may show
 * is decided here alone, by the row they were read under and the file's row as this phone has it now, each whole: a move can give a
 * file another key with no new epoch, and a rename another name record. Where those two aren't the same row, or the server speaks of a
 * later key, nothing read before counts. The newest row seen is the one that is meant: one that is let go of is still known of, and
 * one that lags behind what was read says nothing. What is asked for is counted as it
 * begins: an older answer never takes a newer one's place.
 */
public struct VersionsOnScreen: Sendable {
    public enum Standing: Sendable { case counts, checking, unchecked }

    public private(set) var shown: ShownVersions?
    public private(set) var seen: Opened?
    private var count = 0
    private var given = 0
    /* When `seen` was: what is asked for after that is read under it or a newer one. And the rows it took the place of, which never come back. */
    private var seenAt = 0
    private var passed: Set<NodeView> = []
    private var out: Set<Int> = []

    public init() {}

    public mutating func asked() -> Int {
        count += 1
        out.insert(count)
        return count
    }

    /* `now` is nil where there was no answer, or nothing new in it. False where a newer one was answered before it. */
    @discardableResult public mutating func answered(_ ask: Int, _ now: ShownVersions?) -> Bool {
        guard out.remove(ask) != nil, ask > given else { return false }
        if let now {
            (shown, given) = (now, ask)
            // Of two rows of a shared file neither may say that it is newer: then it is the one read after the other was seen.
            if let seen, now.item.node.isOlder(than: seen.node) || !seen.node.isOlder(than: now.item.node) && ask <= seenAt { return true }
            take(now.item)
        }
        return true
    }

    /* `live`: the file's row as this phone has it now; nil where it holds none. */
    public mutating func saw(_ live: Opened?) {
        guard let live, live.node != seen?.node, !passed.contains(live.node), seen.map({ !live.node.isOlder(than: $0.node) }) ?? true else { return }
        take(live)
        seenAt = count
    }

    private mutating func take(_ row: Opened) {
        if let seen, seen.node != row.node { passed.insert(seen.node) }
        passed.remove(row.node)
        seen = row
    }

    /* What `version` is as it was read last; nil where another record goes by its id by now, or none. */
    public func listed(_ version: VersionListView) -> VersionListView? {
        shown?.versions.first { $0.id == version.id && $0.copyName == version.copyName && $0.signature == version.signature }
    }

    public func standing(of version: VersionListView) -> Standing {
        if let shown, listed(version) != nil, !shown.behind, !shown.versions.contains(where: { $0.unsure == true }),
           seen?.node == shown.item.node { return .counts }
        return out.isEmpty ? .unchecked : .checking
    }
}

extension TrustedKeys {
    /* All that says what somebody's signature counts for: the same as before only with the same keys, noted alike. */
    var all: [Data] {
        // Between the two lists, what is no key: a key that moved from one to the other counts for something else.
        [current] + retired + (onlyVersion2.isEmpty ? [] : [Data()] + onlyVersion2.sorted { $0.lexicographicallyPrecedes($1) })
    }
}

/* The lists of past keys a read of a file's versions was served so far. By its signature, which says if one is the same. */
struct ListsServed {
    private var lists: [String: String] = [:]
    private func at(_ key: PastKeyView) -> String { "\(key.keyId).\(key.signature)" }

    func misses(_ key: PastKeyView) -> Bool { key.listed == nil && lists[at(key)] == nil }
    mutating func fill(_ keys: inout [PastKeyView]) {
        for index in keys.indices {
            if let list = keys[index].listed { lists[at(keys[index])] = list } else { keys[index].listed = lists[at(keys[index])] }
        }
    }
}

struct HistoryPage: Decodable, Sendable {
    let versions: [VersionListView]
    var pastKeys: [PastKeyView]
    let nextCursor: String?
    let whole: Bool
    /* The file's changes to what its versions are, which a delete of them all is held to; nil for who may only read. */
    var versionChanges: Int? = nil
    /* What is beneath the current version, whichever page this is; nil from a server that keeps none longer. */
    var earlier: Earlier? = nil

    struct Earlier: Decodable, Sendable {
        let versions: Int
        let currentVersionId: String
    }

    /* Each version with the past key it is under. */
    var listed: [VersionListView] {
        versions.map { version in
            var version = version
            if let keyId = version.keyId, var past = pastKeys.first(where: { $0.keyId == keyId }) {
                past.ofEpoch = version.keyEpoch
                version.pastKey = past
            }
            return version
        }
    }
}

extension DriveAPI {
    /* Every version of a file this account is told of, page after page. */
    func history(of nodeId: String, workspaceId: String) async throws -> FileVersions {
        var listed: [VersionListView] = []
        var whole = true
        var changes: Int?
        var after: String?
        var asked: Set<String> = []
        var lists = ListsServed()
        while true {
            var query = [URLQueryItem(name: "workspaceId", value: workspaceId)]
            if let after { query.append(URLQueryItem(name: "after", value: after)) }
            var page: HistoryPage
            do {
                let once = query + [URLQueryItem(name: "lists", value: "once")]
                page = try await performPublic(try requestPublic("/nodes/\(nodeId)/history", query: once), as: HistoryPage.self, certain: true)
                // By the first answer of all: a save while the rest is read, or a page again, is one more than this list was asked with.
                if after == nil { changes = page.versionChanges }
                // Signed again since the page that had it: this one whole, then.
                if page.pastKeys.contains(where: lists.misses) {
                    page = try await performPublic(try requestPublic("/nodes/\(nodeId)/history", query: query), as: HistoryPage.self, certain: true)
                }
                lists.fill(&page.pastKeys)
            } catch DriveAPIError.server(501, _) where after == nil {
                // A server from before it, which tells everybody who may see the file of every version.
                return FileVersions(versions: try await versions(of: nodeId, workspaceId: workspaceId), whole: true)
            }
            listed += page.listed
            whole = whole && page.whole
            guard let next = page.nextCursor else { return FileVersions(versions: listed, whole: whole, changes: changes) }
            // It gets no further, or goes round: never taken for the end of the list.
            guard asked.insert(next).inserted, !page.versions.isEmpty else { throw DriveAPIError.transport(DriveAPIError.noReply) }
            after = next
        }
    }

    /* An earlier version as a new one on top, sealed here under the file's present key. */
    func restoreVersion(_ file: [String: Any], workspaceId: String) async throws -> NodeView {
        struct Answer: Decodable {
            struct Result: Decodable {
                let node: NodeView?
                let reason: String?
                let message: String?
            }
            let results: [Result]
        }
        let answer = try await performPublic(try mutationPublic("/workspaces/\(workspaceId)/versions/restore", body: ["files": [file]]), as: Answer.self, certain: true)
        guard let result = answer.results.first else { throw DriveAPIError.stale(VersionWords.changed) }
        if let node = result.node { return node }
        let words = result.message ?? DriveAPIError.noReply
        switch result.reason {
        case "stale": throw DriveAPIError.stale(words)
        case "rotating": throw DriveAPIError.rotating(words)
        case "trashed": throw DriveAPIError.trashed(words)
        case "held": throw DriveAPIError.held(words)
        case "forbidden": throw DriveAPIError.forbidden(words)
        case "not-found", "gone": throw DriveAPIError.notFound(words)
        case "bad-signature": throw VersionUnsigned(words: words)
        default: throw DriveAPIError.server(409, words)
        }
    }
}

/* Refused for its signature: this account's keys were replaced on another device since. */
struct VersionUnsigned: Error { let words: String }

/* What the web says of a restore that can't be (packages/drive). */
enum VersionWords {
    static let changed = "This file changed. Try again."
    static let gone = "This version no longer exists."
    static let notYours = "You do not have permission to do that here."
    static let unsure = "HushOS couldn’t check who wrote this, so nothing was changed. Try again later."

    /* Somebody who may only read by now isn't told of it, which doesn't mean that it is gone. */
    static func missing(_ listed: FileVersions) -> DriveAPIError { listed.whole ? .notFound(gone) : .forbidden(notYours) }
}

extension VersionListView {
    func toRead(of node: NodeView) -> VersionToRead {
        VersionToRead(
            workspaceId: node.workspaceId, nodeId: node.id,
            version: RotatingVersion(versionId: id, objectId: objectId, contentSuite: contentSuite, envelope: (try? base64urlDecode(value: contentKeyEnvelope)) ?? Data(),
                                     signer: signer?.id.lowercased(), signature: FamilySync.signature(signature), rekey: FamilySync.rekey(rekey), unopened: unopened == true),
            plaintextSize: plaintextSize.flatMap { UInt64($0) }, pastKey: pastKey?.wire
        )
    }

    /* What opens its stored file, with the file's present key or the past one that key opens; nil where neither does. Who wrote it isn't judged. */
    func content(of node: NodeView, under key: Data) -> ContentKey? {
        versionRead(version: toRead(of: node), nodeKey: key, signer: nil, owner: DriveOwner(userId: "", keys: nil, whole: false)).content
    }
}

extension Vault {
    /* Of exactly the file `ref` names, as `restoreVersion(_:of:)`: a share's file never answers with the own one's history of the same id. */
    public func history(of ref: NodeRef) async throws -> FileVersions {
        let item = try await exactRow(ref)
        return try await api.history(of: item.id, workspaceId: item.node.workspaceId)
    }

    /*
     * Every version a file has now; nil where the server doesn't tell this account of all of them. What is decided by a version
     * not being there any more is decided from this alone, never from `versions`.
     */
    public func versionsNow(of ref: NodeRef) async throws -> FileVersions? {
        let now = try await history(of: ref)
        return now.whole ? now : nil
    }

    /*
     * Versions of a file opened and checked, each on its own, in the order given: with the keys its past ones are under, and whether
     * they were there when those ended. A version whose check `confirmed` nothing "couldn't be checked".
     */
    public func read(_ versions: [VersionListView], of item: Opened) async throws -> [VersionRead] { try await judged(versions, of: item).reads }

    /* `closer`: by whose lists, in a drive that is no family's; nil where none was asked for. */
    private func judged(_ versions: [VersionListView], of item: Opened) async throws -> (reads: [VersionRead], closer: DriveOwner?) {
        let ws = item.node.workspaceId
        if isFamilyWorkspace(ws) {
            guard let judge = familyJudge else { throw FamilyFailure(message: FamilyWords.couldntCheckKeys) }
            let ground = try await judge.replacedGround(in: ws)
            return (try versions.map {
                try areaLedger.versionRead(groupId: ground.groupId, reader: ground.reader, writers: ground.writers, version: $0.toRead(of: item.node),
                                           keyEpoch: item.node.keyEpoch, cache: nil, halves: nil)
            }, nil)
        }
        guard let key = nodeKey(of: item) else { throw DriveAPIError.server(500, "Node not opened") }
        let closer = versions.contains { $0.pastKey != nil } ? try await driveOwner(of: ws) : nil
        // Asked last: somebody removed while the rest was waited for vouches for nothing.
        let signers = try await signers()
        return (versions.map { version in
            versionRead(version: version.toRead(of: item.node), nodeKey: key, signer: signers.trusted(version.signer), owner: closer ?? DriveOwner(userId: "", keys: nil, whole: false))
        }, closer)
    }

    /*
     * For the versions list. In a drive that is no family's they say what of them counts, and where that can't be told now, none
     * under a past key does.
     */
    public func shownVersions(of ref: NodeRef) async throws -> ShownVersions {
        let item = try await exactRow(ref)
        let shown = opened(item, try await history(of: ref))
        guard shown.behind || shown.versions.contains(where: { $0.status == "ready" && $0.unopened != true && shown.sizes[$0.id] == nil }) else { return try await confirmed(shown) }
        // Without an answer the key held here may be one that ended, and what it opens would pass for being under the present one.
        guard let (row, listed) = try await orNil({ try await lookedAgain(item) }) else { return unsure(shown) }
        return try await confirmed(opened(row, listed))
    }

    private func unsure(_ shown: ShownVersions) -> ShownVersions {
        var shown = shown
        for at in shown.versions.indices { (shown.versions[at].unsure, shown.versions[at].confirmed) = (true, nil) }
        return shown
    }

    /*
     * An earlier version about to be read, asked for as a list on screen had it: nil where it opens so, or where the file
     * can't be found, which reading it says. Where nothing here opens it,
     * the file's key or that list may be from before a key change: both are read again, once, and the versions as they are now are
     * returned, checked anew, with it among them. What is said of it is then said of what is read.
     */
    public func renewed(_ asked: Opened, _ version: VersionListView) async throws -> ShownVersions? {
        // A key change here lets go of the row.
        var held = opened[asked.ref]
        if held == nil { held = try await orNil { try await resolve(asked.id) } }
        guard let item = held, item.ref == asked.ref else { return nil }
        do {
            _ = try openVersion(item, version: version)
            return nil
        } catch let shut as CoreError {
            guard let (row, listed) = try await lookedAgain(item) else { throw shut }
            guard listed.versions.contains(where: { $0.id == version.id }) else { throw VersionWords.missing(listed) }
            return try await confirmed(opened(row, listed))
        }
    }

    private func opened(_ row: Opened, _ listed: FileVersions) -> ShownVersions {
        ShownVersions(item: row, versions: listed.versions, sizes: listed.versions.reduce(into: [:]) { $0[$1.id] = try? openVersion(row, version: $1).content.plaintextSize }, whole: listed.whole)
    }

    private func confirmed(_ shown: ShownVersions) async throws -> ShownVersions {
        if shown.behind { return unsure(shown) }
        if isFamilyWorkspace(shown.item.node.workspaceId) { return shown }
        var shown = shown
        let judged = try await orNil { try await judged(shown.versions, of: shown.item) }
        for at in shown.versions.indices {
            let ended = shown.versions[at].pastKey != nil
            // One that nothing opens says nothing of the key it is under, so no list was asked for either. It opens now: a size from before says nothing.
            let counts = judged.map { $0.reads[at].confirmed && $0.reads[at].content != nil }
                ?? (!ended && (try? openVersion(shown.item, version: shown.versions[at])) != nil)
            shown.versions[at].confirmed = counts ? ConfirmedBy(closer: ended ? judged?.closer?.userId : nil, keys: ended ? judged?.closer?.keys?.all ?? [] : []) : nil
        }
        return shown
    }

    /* The file and its versions as the server has them now; nil where the file isn't there. */
    private func lookedAgain(_ item: Opened) async throws -> (Opened, FileVersions)? {
        guard let row = try await writing({ try await readAgain(item.ref) }) else { return nil }
        return (row, try await history(of: row.ref))
    }

    /* Nil for whatever stopped it, but the end of the session and of whoever asked. */
    private func orNil<T>(_ read: () async throws -> T?) async throws -> T? {
        do { return try await read() } catch {
            if endsSession(error) { throw error }
            try standing()
            try Task.checkCancellation()
            return nil
        }
    }

    /*
     * Who ends the keys of a drive that is no family's: its owner. This account for its own; for what somebody shared, them, and
     * their earlier keys may not all be known here.
     */
    private func driveOwner(of workspaceId: String) async throws -> DriveOwner {
        let own = workspaceId.lowercased() == (try await loadWorkspace()).workspaceId.lowercased()
        let userId = own ? session.userId
            : try await api.sharedWithMe().first { $0.workspaceId.lowercased() == workspaceId.lowercased() }?.granter.id ?? ""
        return DriveOwner(userId: userId, keys: try await signers().trusted(Signer(id: userId)), whole: own)
    }

    /*
     * An earlier version as a new one on top: the same stored bytes, its record sealed again under the file's present key and signed
     * as what the version's own check allows. After a key change that came between, the file is read again and it goes once more, by
     * the same id. The version it takes the place of is the one the person saw it listed under, or nothing is done.
     */
    func restored(_ version: VersionListView, of item: Opened) async throws -> Opened {
        let made = try mint(.version, in: item.node.workspaceId)
        let seen = version.shownOver ?? item.node.currentVersion?.id
        let row = item.node.currentVersion?.id == seen ? item : try await readAgain(item.ref, showing: seen)
        do { return try await restoreOnce(version.id, of: row, as: made) } catch let refused as DriveAPIError {
            switch refused {
            case .stale, .rotating: break
            // It may be under a key this device hasn't heard of yet: the server serves it as the file is now.
            case .server(503, VersionWords.unsure): break
            default: throw refused
            }
            return try await restoreOnce(version.id, of: try await readAgain(item.ref, showing: seen), as: made)
        }
    }

    private func readAgain(_ ref: NodeRef, showing version: String?) async throws -> Opened {
        guard let now = try await readAgain(ref), now.node.currentVersion?.id == version else { throw DriveAPIError.stale(VersionWords.changed) }
        return now
    }

    private func restoreOnce(_ versionId: String, of item: Opened, as made: NewId) async throws -> Opened {
        let ws = item.node.workspaceId
        let family = try await familyTarget(ws)
        guard let present = item.node.currentVersion?.id else { throw DriveAPIError.stale(VersionWords.changed) }
        let key: Data
        if family {
            key = try await writableKey(of: item)
        } else {
            guard let held = nodeKey(of: item) else { throw DriveAPIError.server(500, "Node not opened") }
            key = held
        }
        // The key this very row's envelope holds, never one of the same epoch it was swapped for. An item shared by itself has no
        // folder's key here to open that with, or an old one: there its name opens under it. Any other whose folder is here opens
        // with that, or isn't written.
        let alone = !family && ws.lowercased() != workspace?.workspaceId.lowercased()
            && (sharedItself(item.ref) || item.node.parentId.flatMap { trustedRow(NodeRef(workspaceId: ws, nodeId: $0)) } == nil)
        guard rowKey(item.node).map({ $0 == key }) ?? (alone && item.node.opens(under: key)) else { throw DriveAPIError.stale(VersionWords.changed) }
        let listed = try await api.history(of: item.id, workspaceId: ws)
        guard let from = listed.versions.first(where: { $0.id == versionId }) else {
            throw VersionWords.missing(listed)
        }
        // A server that keeps no past keys goes by no version it is sent to replace: a newer one on its list is told here.
        guard from.shownOver == nil || from.shownOver == present else { throw DriveAPIError.stale(VersionWords.changed) }
        // Before it is judged: keys replaced on another device since are the ones that no longer sign for this account.
        let seed = try await signingIdentity().signingSeed
        let read = try await read([from], of: item)[0]
        // Who wrote it, or who ended its key, can't be told now: signed so, it would keep the mark for good. Or no key here opens it.
        guard let restoreAs = read.restoreAs, read.content != nil else { throw DriveAPIError.server(503, VersionWords.unsure) }
        let sealed = try versionRestore(version: from.toRead(of: item.node), nodeKey: key, versionId: made.id, restoreAs: restoreAs, signingSeed: seed)
        let file: [String: Any] = [
            "nodeId": item.id, "keyEnvelope": item.node.keyEnvelope, "fromVersionId": versionId, "expectedVersionId": present,
            "versionId": made.id, "versionIdSeed": made.seed, "contentKeyEnvelope": base64urlEncode(bytes: sealed.envelope),
            "keyId": base64urlEncode(bytes: sealed.keyId), "versionSignature": base64urlEncode(bytes: sealed.signature),
        ]
        try await sendingIntoFamily(ws)
        let node: NodeView
        do { node = try await api.restoreVersion(file, workspaceId: ws) } catch DriveAPIError.server(501, _) {
            // A server that keeps no past keys hasn't got it: there the version itself takes the present one's place.
            try await sendingIntoFamily(ws)
            node = try await api.restoreVersion(versionId, workspaceId: ws)
        } catch let refused as VersionUnsigned {
            // The next try reads the ones the server has now.
            forgetIdentity()
            throw DriveAPIError.server(409, refused.words)
        }
        guard node.id.lowercased() == item.id.lowercased() else { throw DriveAPIError.server(502, "HushOS answered with a different item. Refresh to see what was saved.") }
        return try adopt(node, nodeKey: key, metadata: item.metadata, in: ws)
    }
}
