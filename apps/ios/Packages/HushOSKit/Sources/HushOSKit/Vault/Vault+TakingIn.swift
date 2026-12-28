import Foundation
import HushOSClient
import HushOSCore

/*
 * Taking in what came through this account's links (docs/editable-links-design.md 3): what waits, opened with each link's
 * keys, the proof of its sizes, and the files made of it. The rounds and what the person is asked are Drive/TakingIn.swift.
 */

/* A file that waits: what its sender says of it, or why it can't be added. Nobody has checked any of it. */
public struct WaitingFile: Sendable {
    public struct Said: Sendable {
        public let details: DropDetails
        let content: ContentKey
        /* The ids it has in the drive: the same on every device that takes it in. */
        let node: NewId
        let version: NewId
        public var size: UInt64 { content.plaintextSize }
    }
    public enum Opened: Sendable {
        case said(Said)
        /* The link's keys don't open on this phone, which says nothing of the file. */
        case link
        case damaged
    }

    let file: WaitingPage.File
    public let workspaceId: String
    public let opened: Opened

    /* Its object's id is unique among all the drives. */
    public var id: String { file.objectId.lowercased() }
    public var said: Said? { if case .said(let said) = opened { said } else { nil } }
}

/* A file a link brought, as its record says it: `name` is what its sender typed, and proves nothing. */
public struct SentBy: Equatable, Hashable, Sendable {
    static let link = "sent-link"
    static let name = "sent-name"
    static let made = "sent-made"

    public let name: String?
    /* Nobody sent this one: a tool made it from one somebody sent. */
    public let made: Bool

    /* Whoever may change the file could have written anything there. */
    public init?(_ attributes: [String: String]) {
        guard attributes[Self.link]?.isEmpty == false else { return nil }
        self.init(typed: attributes[Self.name], made: attributes[Self.made] != nil)
    }
    /* What a file made from this one says of the link too, as it is written; empty where it came through none. */
    static func carried(_ attributes: [String: String]) -> [String: String] {
        attributes[link]?.isEmpty == false ? attributes.filter { $0.key == link || $0.key == name } : [:]
    }
    public init(typed: String?, made: Bool = false) { (name, self.made) = (typed.flatMap { shownName(name: $0) }, made) }

    /* What says that nobody checked the name: never cut off (the app's SentLine). */
    public static let byLink = ", by link"
    /* Whom Info names: who added it, or where what it was made from is from. */
    public var words: String { name.map { $0 + Self.byLink } ?? (made ? "A link" : "Someone with the link") }
    /* The same on a line of its own, where nothing else says which of the two it is. */
    public var line: String { made ? "From \(name == nil ? "a link" : words)" : words }
}

extension Opened {
    public var sentBy: SentBy? { SentBy(metadata.attributes) }
    /* Whoever wrote what it holds now: of one that was sent that is a change. */
    public var writerAdded: Bool { sentBy.map(\.made) ?? true }
    /* Whose drive it is in may report one while what it holds is what was sent, as the server has it. */
    public var mayReportSent: Bool { !isFolder && node.currentVersion?.byLink == true }
}

/* How many files wait for one link, for what is said before something goes that takes them with it. */
public struct WaitingCount: Sendable, Equatable {
    public let workspaceId: String
    public let nodeId: String
    /* Its folder and those above it, and as many of them as are in the Trash. */
    public let path: [String]
    public let trashed: [String]
    public var files: Int

    /* Whether its link is on this folder or one inside it. */
    public func isIn(_ folder: NodeRef) -> Bool { workspaceId == folder.workspaceId.lowercased() && path.contains(folder.nodeId.lowercased()) }
}

/* What the server was asked to take in and never said what came of: sent again as it was, until it says. */
struct TakenAsk {
    let input: [String: Any]
    let workspaceId: String
    let folderId: String
    let nodeId: String
    let nodeKey: Data
    let keyEnvelope: String
    let metadata: NodeMetadata
}

/* A folder as the server has it now, for files to go in. */
public struct FolderForSent: Sendable {
    let folder: NodeView
    /* Whether it and everything above it open here. */
    let opens: Bool
    let names: [String]
}

extension Vault {
    // MARK: What waits

    /* A page of it, each file opened with its link's keys. */
    func waitingFiles(after: String?) async throws -> (page: WaitingPage, files: [WaitingFile]) {
        let page = try await api.waitingFiles(after: after)
        guard !page.files.isEmpty else { return (page, []) }
        guard let key = try await marksKey(kept: nil, create: false)?.key else { throw DriveAPIError.server(500, "Your settings key couldn’t be read. Try again.") }
        var found: [String: WaitingFile] = [:]
        for link in page.links {
            let mine = MyAddLink(userId: session.userId, workspaceId: link.workspaceId.lowercased(), nodeId: link.nodeId.lowercased(), linkId: link.id.lowercased(),
                                 generation: link.generation, record: link.record)
            let files = page.files.filter { $0.linkId == link.id }
            // A size that isn't a number is no size: 0 matches no object, so the core says damaged.
            let sent = files.map { SentFile(id: $0.id.lowercased(), objectId: $0.objectId.lowercased(), keyEnvelope: $0.keyEnvelope, body: $0.body,
                                            contentSuite: $0.contentSuite, chunkCount: $0.chunkCount, ciphertextSize: UInt64($0.ciphertextSize) ?? 0) }
            let opened = try? sentFilesOpen(link: mine, settingsKey: key, files: sent)
            for (index, file) in files.enumerated() {
                let said: WaitingFile.Opened = switch opened?[index] {
                case .opened(let content, let details, let node, let version): .said(.init(details: details, content: content, node: node, version: version))
                case .damaged: .damaged
                case nil: .link
                }
                found[file.objectId] = WaitingFile(file: file, workspaceId: link.workspaceId.lowercased(), opened: said)
            }
        }
        return (page, page.files.compactMap { found[$0.objectId] })
    }

    /* How many wait for each of this account's links, none opened; none where the server has no such links. */
    public func waitingCounts() async throws -> [WaitingCount] {
        guard try await addLinksOffered() else { return [] }
        var counts: [String: WaitingCount] = [:]
        var after: String?
        repeat {
            let page = try await api.waitingFiles(after: after)
            for link in page.links where counts[link.id] == nil {
                counts[link.id] = WaitingCount(workspaceId: link.workspaceId.lowercased(), nodeId: link.nodeId.lowercased(), path: link.path.map { $0.lowercased() },
                                               trashed: link.trashed.map { $0.lowercased() }, files: 0)
            }
            for file in page.files { counts[file.linkId]?.files += 1 }
            after = page.after
        } while after != nil
        return Array(counts.values)
    }

    /*
     * Reads the last chunk of a file that waits, which proves the sizes its sender gave: without it the file isn't taken in.
     * False for a damaged one; thrown where it couldn't be told.
     */
    func proveWaiting(_ file: WaitingFile) async throws -> Bool {
        guard let said = file.said, file.file.chunkCount > 0, let url = URL(string: file.file.url) else { return false }
        if sentProven.contains(file.id) { return true }
        guard let nonce = try? base64urlDecode(value: file.file.contentNonce) else { return false }
        let content = Content(workspaceId: file.workspaceId, objectId: file.id, suite: contentSuite(), key: said.content.key, nonce: nonce,
                              plaintextSize: said.content.plaintextSize, thumbnailBytes: said.content.thumbnailBytes)
        let last = file.file.chunkCount - 1
        let range = try chunkRange(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes, index: last)
        let sealed = try await api.range(url, range)
        do { _ = try chunkDecrypt(content: content, index: last, ciphertext: sealed) } catch is CoreError { return false }
        sentProven.insert(file.id)
        return true
    }

    // MARK: Where it goes

    func folderForSent(_ folderId: String, in workspaceId: String) async throws -> FolderForSent {
        // Who can open it is asked of the folder answered, and the files are sealed under it: only ever the one that was chosen.
        func asked(_ folder: NodeView) throws -> NodeView {
            guard folder.ref == NodeRef(workspaceId: workspaceId, nodeId: folderId) else { throw DriveAPIError.server(502, "HushOS answered with a different folder.") }
            return folder
        }
        let found: OpenedListing
        do { found = try await openListing(of: folderId, in: workspaceId) } catch where Damage.explains(error) {
            // The folder, or one it needs above it, doesn't open here: said as that, and not tried again as if it were the connection.
            return FolderForSent(folder: try asked(try await api.children(of: folderId, workspaceId: workspaceId, after: nil).folder), opens: false, names: [])
        }
        let folder = try asked(found.listing.folder)
        let above = found.listing.ancestors + [folder]
        // One whose name doesn't open here still has it: the server can't tell, and neither can this phone, that it is free.
        let names = found.listing.children.compactMap { opened[$0.ref]?.name }
        return FolderForSent(folder: folder, opens: above.allSatisfy { opened[$0.ref] != nil }, names: names)
    }

    /* Everyone who can open what lands in it, by the server and by this account's own list. */
    func openersOfSent(_ folder: NodeView) async throws -> [BackupOpener] {
        let place = BackupPlace(space: folder.workspaceId.lowercased(), folder: folder.id.lowercased())
        return try await folderSharing(BackupSpot(place: place)).openers(of: place.folder, byServer: true)
    }

    /*
     * Whether this phone may add to that drive now: what was taken in before is known only once its copy of the drive is
     * whole, and a family's folder has to be open and changeable here.
     */
    func takesSent(_ workspaceId: String) -> Bool {
        let id = workspaceId.lowercased()
        if isFamilyWorkspace(id) { return (try? areaLedger.requireWritable(workspaceId: id)) != nil && areaIndexes[id]?.pulled == true }
        return id == workspace?.workspaceId.lowercased() && catalogueStandsWhole
    }

    /*
     * The item each object of the drive is the current version of, the Trash included, by this phone's own copy read to its
     * head. A row that isn't opened here, or was dropped by a key change, is read from the copy on the disk.
     */
    private func filed(in workspaceId: String) async throws -> [String: String] {
        let id = workspaceId.lowercased()
        let family = isFamilyWorkspace(id)
        if family { _ = try await pullArea(id) } else { try await catchUpBeforeWriting(again: true) }
        let changed = DriveAPIError.stale("This changed meanwhile. Try again.")
        let index = areaIndexes[id]
        guard takesSent(id), let feed = family ? index?.feed : catalogueFeed, let kept = family ? id : workspace?.workspaceId else { throw changed }
        var found: [String: String] = [:]
        func add(_ node: NodeView) { if let object = node.currentVersion?.objectId { found[object.lowercased()] = node.id.lowercased() } }
        for row in opened.values(in: id).values { add(row.node) }
        for (ref, row) in catalogueClosed where ref.workspaceId == id { add(row) }
        let standings: [HushOSClient.Standing] = family ? [.live, .trashed, .inTrash, .gone, .waiting] : [.live, .trashed, .inTrash]
        let unheld = standings.flatMap { feed.all(standing: $0) }.filter { one in
            let ref = NodeRef(workspaceId: id, nodeId: one)
            return (opened[ref] == nil && catalogueClosed[ref] == nil) || index.map { waits($0, id, one) } == true
        }
        guard let rows = unheld.isEmpty ? [:] : (family ? areaMirror() : mirror)?.bodies(kept, unheld) else { throw changed }
        for one in unheld {
            guard let row = rows[one] else { throw changed }
            // One with no body is a folder deleted for good, held for what is still inside it.
            guard let body = row.body else { continue }
            guard let node = try? JSONDecoder().decode(NodeView.self, from: body) else { throw changed }
            add(node)
        }
        return found
    }

    // MARK: Taking in

    enum TakenIn: Sendable, Equatable {
        /* A file of the folder now, or one of the drive already, wherever it is; or gone, taken in or deleted by another device. */
        case done(added: Bool)
        case refused(code: String)
        /* This phone couldn't make a file of it, where it could of others beside it. */
        case unsealed
    }

    /*
     * Makes files of `folder` out of proven ones, in the drive their link is in, up to a page of them. `audience` says who can
     * open the folder, as the person knows it: where somebody else can, that file is refused. One whose object the drive has is
     * left alone, whatever the server lists. One whose answer was lost goes again as it was, whatever name is asked for now.
     * Sent to another folder since, and not in the drive, it is asked for anew: the server makes one file of it, whichever
     * request comes first, and never puts it where it was sent before.
     * `beforeSend` throws to send nothing, asked past everything the request waits for (`SendPermit`). Answers in the order given.
     */
    func takeIn(_ files: [(file: WaitingFile, name: String)], into folder: NodeView, audience: [String],
                beforeSend: @escaping @Sendable () async throws -> Void) async throws -> [TakenIn] {
        try await writing {
            let workspaceId = folder.workspaceId.lowercased()
            let family = try await familyTarget(workspaceId)
            let filed = try await filed(in: workspaceId)
            for id in Array(sentAsked.keys) where filed[id] != nil { sentAsked[id] = nil }
            for one in files {
                guard let ask = sentAsked[one.file.id], ask.workspaceId == workspaceId, ask.folderId != folder.id.lowercased() else { continue }
                sentAsked[one.file.id] = nil
                if family { areaLedger.forgetNodeKey(workspaceId: workspaceId, nodeId: ask.nodeId) }
            }
            let digest = uploadAudienceDigest(audience: audience)
            var asks: [String: TakenAsk] = sentAsked.filter { entry in entry.value.workspaceId == workspaceId && files.contains { $0.file.id == entry.key } }
            let fresh = files.filter { filed[$0.file.id] == nil && asks[$0.file.id] == nil }
            var landed: Set<String> = []
            // A family key made for one the server never took goes from the ledger again.
            defer { if family { for (id, ask) in asks where !landed.contains(id) && sentAsked[id] == nil { areaLedger.forgetNodeKey(workspaceId: workspaceId, nodeId: ask.nodeId) } } }
            if !fresh.isEmpty {
                guard let parent = opened[folder.ref], parent.node.keyEpoch == folder.keyEpoch else { throw DriveAPIError.stale(Self.changedSinceOpened) }
                let own = try await loadWorkspace().workspaceId.lowercased() == workspaceId && !family
                let from = own ? nil : try await api.allocateEpochs(workspaceId: workspaceId, count: fresh.count).from
                var failure: (any Error)?
                for (at, one) in fresh.enumerated() {
                    do {
                        asks[one.file.id] = try await sealSent(one.file, name: one.name, under: parent, keyEpoch: from.map { $0 + UInt64(at) } ?? 1, family: family, audience: digest)
                    } catch let error where !(error is CancellationError) && !endsSession(error) {
                        failure = error
                    }
                }
                // None can: that is no file's doing.
                if let failure, asks.isEmpty { throw failure }
            }
            let sending = files.map(\.file.id).filter { asks[$0] != nil }
            var answers: [String: TakenInAnswer] = [:]
            if !sending.isEmpty {
                let request = try api.takeInRequest(sending.compactMap { asks[$0]?.input }, workspaceId: workspaceId)
                try await sendingIntoFamily(workspaceId)
                do {
                    let results = try await SendPermit.$current.withValue({ (try? await beforeSend()) != nil }) { try await api.takeIn(request) }
                    guard results.count == sending.count else { throw DriveAPIError.transport(DriveAPIError.noReply) }
                    answers = Dictionary(uniqueKeysWithValues: zip(sending, results))
                } catch {
                    // Of these it isn't known what came. Refused outright, nothing did, but of one sent before it may have.
                    if Self.endMayHaveLanded(error) { for id in sending { sentAsked[id] = asks[id] } }
                    throw error
                }
            }
            return files.map { one in
                let id = one.file.id
                if filed[id] != nil { return .done(added: false) }
                guard let ask = asks[id], let answer = answers[id] else { return .unsealed }
                sentAsked[id] = nil
                switch answer.status {
                case "taken":
                    // Made here: under the same id another device may have been first, with a key of its own.
                    guard let node = answer.node, node.id.lowercased() == ask.nodeId, node.keyEnvelope == ask.keyEnvelope else { return .done(added: false) }
                    if (try? adopt(node, nodeKey: ask.nodeKey, metadata: ask.metadata, in: workspaceId)) != nil {
                        landed.insert(id)
                    }
                    return .done(added: true)
                case "refused": return .refused(code: answer.code ?? "")
                default: return .done(added: false)
                }
            }
        }
    }

    private func sealSent(_ file: WaitingFile, name: String, under parent: HushOSKit.Opened, keyEpoch: UInt64, family: Bool, audience: String) async throws -> TakenAsk {
        guard let said = file.said, sentProven.contains(file.id) else { throw DriveAPIError.server(500, "This file can’t be added yet. Try again.") }
        let workspaceId = file.workspaceId
        guard workspaceId == parent.node.workspaceId.lowercased() else { throw DriveAPIError.server(400, "This file belongs to another drive.") }
        let (made, version) = (said.node, said.version)
        let (key, wrapped) = try await newKey(made.id, under: parent, keyEpoch: keyEpoch, family: family)
        do {
            // Its own date isn't read: nothing of what a stranger sent is parsed here.
            var photo = photoUnread(name: name, mime: said.details.mime)
            photo.fingerprint = nil
            var attributes = [SentBy.link: file.file.linkId.lowercased(),
                              photoAttribute(): try photoValue(photo, contentKey: said.content.key, workspaceId: workspaceId, objectId: file.id)]
            if let from = said.details.from { attributes[SentBy.name] = from }
            let metadata = NodeMetadata(name: try checkName(name: name), mime: said.details.mime, size: said.size, modified: said.details.modified, attributes: attributes)
            let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: workspaceId, nodeId: made.id, metadataVersion: 1), nodeKey: key, metadata: metadata)
            let suite = contentSuite()
            let content = try versionReseal(ctx: VersionContext(workspaceId: workspaceId, nodeId: made.id, versionId: version.id, objectId: file.id),
                                            suite: suite, nodeKey: key, content: said.content)
            // Signed as saved from a link, so that nobody reads them as this person's own writing.
            let input: [String: Any] = [
                "linkId": file.file.linkId, "id": file.file.id, "audience": audience,
                "node": ["id": made.id, "idSeed": made.seed, "parentId": parent.id, "parentKeyEpoch": parent.node.keyEpoch, "keyEpoch": keyEpoch,
                         "keyEnvelope": base64urlEncode(bytes: wrapped), "metadataEnvelope": base64urlEncode(bytes: sealed),
                         "metadataSignature": try await signMetadata(workspaceId: workspaceId, nodeId: made.id, kind: .file, version: 1, envelope: sealed, signing: .savedFromLink)],
                "versionId": version.id, "versionIdSeed": version.seed, "contentKeyEnvelope": base64urlEncode(bytes: content),
                "versionSignature": try await signVersion(workspaceId: workspaceId, nodeId: made.id, versionId: version.id, objectId: file.id, suite: suite, envelope: content,
                                                          signing: .savedFromLink),
            ]
            return TakenAsk(input: input, workspaceId: workspaceId, folderId: parent.id.lowercased(), nodeId: made.id.lowercased(), nodeKey: key, keyEnvelope: base64urlEncode(bytes: wrapped), metadata: metadata)
        } catch {
            if family { areaLedger.forgetNodeKey(workspaceId: workspaceId, nodeId: made.id) }
            throw error
        }
    }

    /* Deletes one that waits, for good. */
    func deleteWaiting(_ file: WaitingFile, beforeSend: @escaping @Sendable () async throws -> Void) async throws {
        try await writing {
            _ = try await familyTarget(file.workspaceId)
            try await sendingIntoFamily(file.workspaceId)
            try await SendPermit.$current.withValue({ (try? await beforeSend()) != nil }) {
                try await api.deleteWaiting(file.file.id, of: file.file.linkId, workspaceId: file.workspaceId)
            }
        }
        sentAsked[file.id] = nil
    }
}
