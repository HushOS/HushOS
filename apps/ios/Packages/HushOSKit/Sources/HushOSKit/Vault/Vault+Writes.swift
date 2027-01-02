import CryptoKit
import Foundation
import HushOSCore

/*
 * Writing to the Drive: folders, renames, moves, trash, restore and uploads.
 * Every envelope is sealed in the Rust core exactly as the web app seals it;
 * the server only ever sees ciphertext and the shape of the tree. In a family
 * folder every key a write wraps, seals under or re-wraps comes from the area
 * ledger (`new_node_key`, `writable_node_key`, `rewrap_node`), which refuses a
 * key not rooted at the folder's current key (KEY_CHANGE_PENDING), and records
 * signed again are judged by the family's member list (`copy_form`).
 */
extension Vault {
    /*
     * A new id for what is made in `workspace`, and the seed it is derived from: the create
     * sends both, and the server refuses an id the seed doesn't derive for that workspace.
     */
    func mint(_ kind: IdKind, in workspace: String) throws -> NewId { try HushOSCore.newId(kind: kind, scopeId: workspace) }

    /*
     * A new folder; `signing` is `.own` for one this person makes, and a copy's verdict for a copied folder's name.
     * `attributes` are a copied folder's source's, carried whole (keys this app doesn't know included); none for a new one.
     */
    /* `onMinted` hears the new folder's id before its creation is sent (a save run records it first); a throw sends nothing. */
    /* `drive`: the one `parentId` is in, where the caller knows it: never another's folder of the same id. */
    public func createFolder(in parentId: String, of drive: String? = nil, name: String, signing: Signing = .own, attributes: [String: String] = [:],
                             onMinted: @Sendable (String) throws -> Void = { _ in }) async throws -> Opened {
        try await createFolder(name: name, signing: signing, attributes: attributes, onMinted: onMinted) { try await self.resolve(parentId, in: drive) }
    }

    /*
     * Into the very row `held` names, workspace and all, as this process holds it now (a save run's destination, checked
     * by its ref): never looked up again by id, which answers with the own Drive's row first and so could name another
     * workspace's folder. One no longer held is refused before anything is minted or sent.
     */
    func createFolder(under held: Opened, name: String, signing: Signing, onMinted: @Sendable (String) throws -> Void) async throws -> Opened {
        try await createFolder(name: name, signing: signing, attributes: [:], onMinted: onMinted) {
            guard let row = self.opened[held.ref] else { throw IdCollision() }
            return row
        }
    }

    private func createFolder(name: String, signing: Signing, attributes: [String: String], onMinted: @Sendable (String) throws -> Void,
                              parent find: () async throws -> Opened) async throws -> Opened {
        return try await writing {
            _ = try await loadWorkspace()
            let parent = try await find()
            let family = try await familyTarget(parent.node.workspaceId)
            // Shared folders belong to the granter's workspace; an editor writes there.
            let workspace = Target(workspaceId: parent.node.workspaceId)
            let keyEpoch = try await newNodeEpoch(in: workspace.workspaceId, family: family)
            let made = try mint(.node, in: workspace.workspaceId)
            let id = made.id
            let (key, wrapped) = try await newKey(id, under: parent, keyEpoch: keyEpoch, family: family)
            do {
                let metadata = NodeMetadata(name: name, mime: nil, size: nil, modified: nil, attributes: attributes)
                let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: workspace.workspaceId, nodeId: id, metadataVersion: 1), nodeKey: key, metadata: metadata)
                let signature = try await signMetadata(workspaceId: workspace.workspaceId, nodeId: id, kind: .folder, version: 1, envelope: sealed, signing: signing)
                try onMinted(id)
                // Right before it leaves: a sync may have committed while this awaited (FamilyGuard.swift).
                try await sendingIntoFamily(workspace.workspaceId)
                let nodes = try await api.createFolders(workspaceId: workspace.workspaceId, folders: [[
                    "id": id, "idSeed": made.seed, "parentId": parent.node.id, "keyEpoch": keyEpoch, "parentKeyEpoch": parent.node.keyEpoch,
                    "keyEnvelope": base64urlEncode(bytes: wrapped), "metadataEnvelope": base64urlEncode(bytes: sealed), "metadataSignature": signature,
                ]])
                guard let node = nodes.first else { throw DriveAPIError.server(500, "No folder returned") }
                // The reply must name the folder minted here (Android's checkWritten): another is never adopted under its key.
                guard node.id.lowercased() == id.lowercased(), node.workspaceId.lowercased() == workspace.workspaceId.lowercased() else {
                    throw DriveAPIError.server(502, "HushOS answered with a different item. Refresh to see what was saved.")
                }
                // Filed as it was sent (its place, key epochs, envelopes and signature), as the web and Android do: the reply
                // gives only what the server assigns (its change number, times, the signer it recorded).
                var built = NodeView(id: node.id, workspaceId: node.workspaceId, parentId: parent.node.id, kind: "folder", keyEpoch: keyEpoch,
                                     parentKeyEpoch: parent.node.keyEpoch, keyEnvelope: base64urlEncode(bytes: wrapped), metadataVersion: 1,
                                     metadataEnvelope: base64urlEncode(bytes: sealed), currentVersion: nil, trashedAt: nil, changeSeq: node.changeSeq,
                                     createdAt: node.createdAt, updatedAt: node.updatedAt)
                built.metadataSigner = node.metadataSigner
                built.metadataSignature = signature
                return try adopt(built, nodeKey: key, metadata: metadata, in: workspace.workspaceId)
            } catch {
                // The server didn't take it: the key the ledger made for it goes (the web's forgetNodeKey).
                if family { areaLedger.forgetNodeKey(workspaceId: workspace.workspaceId, nodeId: id) }
                throw error
            }
        }
    }

    /*
     * A new node's key and its envelope under `parent`: in a family folder made and wrapped by the
     * ledger, never under a parent key it doesn't hold rooted at the folder's write version; in
     * any other drive under the parent's key as this process opened it. Not `held`: the ledger keeps nothing of it, for an id
     * another device may have used, whose own key it would replace.
     */
    func newKey(_ id: String, under parent: Opened, keyEpoch: UInt64, family: Bool, held: Bool = true) async throws -> (key: Data, envelope: Data) {
        let workspaceId = parent.node.workspaceId
        if family {
            // Never under a key a walk's batch holds pending (the core wraps under a pending key first): waits for the batch's
            // commit or drop (FamilyLocks.keys).
            return try await FamilyLocks.keys.holding(workspaceId) {
                // The choke point every new family node passes: never a key made under an acceptance whose guard is owed.
                try await requireGuardKept(workspaceId)
                let make = held ? areaLedger.newNodeKey : areaLedger.unheldNodeKey
                let made = try make(workspaceId, id, parent.id, parent.node.keyEpoch, keyEpoch)
                return (made.key, made.keyEnvelope)
            }
        }
        guard let parentKey = nodeKey(of: parent) else { throw notOpened("Open the containing folder first.") }
        let key = try randomBytes(length: 32)
        let ctx = NodeKeyContext(workspaceId: workspaceId, nodeId: id, parentId: parent.id, parentKeyEpoch: parent.node.keyEpoch, keyEpoch: keyEpoch)
        return (key, try nodeWrap(ctx: ctx, parentKey: parentKey, nodeKey: key))
    }

    /* The form a record written again in place is signed with: by the family's member list in a family folder, else the trust set. */
    func priorMetadata(of node: NodeView, family: Bool) async throws -> Integrity {
        if family { return try await familyPrior(FamilySync.metadataRecord(of: node), in: node.workspaceId, copying: false) }
        return try await changeSigners().metadata(of: node)
    }

    /* The same for a name that goes back for a key change, or for what it left: one nobody can judge here doesn't hold it up. */
    func priorOfKept(_ node: NodeView, family: Bool) async throws -> Integrity {
        if family { return try await familyKeyChangePrior(FamilySync.metadataRecord(of: node), in: node.workspaceId) }
        if let prior = TrustedSigners.unjudgedPrior(node.metadataSignature) { return prior }
        return try await priorMetadata(of: node, family: false)
    }

    public func rename(_ nodeId: String, to name: String) async throws -> Opened {
        return try await writing { try await renamed(try await resolve(nodeId), to: name) }
    }

    /*
     * Exactly the row `ref` names, in its own workspace (a share's top, a family's item): never the own drive's row that
     * carries the same id, which an id-only lookup prefers. Refused when this vault doesn't hold that row.
     */
    public func rename(_ ref: NodeRef, to name: String) async throws -> Opened {
        return try await writing { try await renamed(try await exactRow(ref), to: name) }
    }

    /* The row `ref` names as this vault holds it; one not held is listed by id only if that finds this very row. */
    func exactRow(_ ref: NodeRef) async throws -> Opened {
        if let item = trustedRow(ref) { return item }
        let found = try await resolve(ref.nodeId)
        guard found.ref == ref else { throw notThere("Open this item again, then try again.") }
        return found
    }

    private func renamed(_ item: Opened, to name: String) async throws -> Opened {
        // Everything but the name as it was, attributes this app doesn't know included.
        try await reseal(item, NodeMetadata(name: name, mime: item.metadata.mime, size: item.metadata.size,
                                            modified: item.metadata.modified, attributes: item.metadata.attributes))
    }

    /*
     * Sets a folder's colour (the `colour` attribute, see the core's colour.rs), or with nil takes it back to the
     * plain folder colour: sealed again as a rename seals it, the name and every other attribute carried over.
     */
    public func recolour(_ nodeId: String, to colour: String?) async throws -> Opened {
        return try await writing { try await recoloured(try await resolve(nodeId), to: colour) }
    }

    /* As `rename(_ ref:)`: exactly the row `ref` names, never the own drive's of the same id. */
    public func recolour(_ ref: NodeRef, to colour: String?) async throws -> Opened {
        return try await writing { try await recoloured(try await exactRow(ref), to: colour) }
    }

    private func recoloured(_ item: Opened, to colour: String?) async throws -> Opened {
        guard item.isFolder else { throw DriveAPIError.server(400, "Only a folder has a colour.") }
        let attributes: [String: String]
        do {
            attributes = try withFolderColour(attributes: item.metadata.attributes, colour: colour)
        } catch {
            throw DriveAPIError.server(400, "Choose a colour.")
        }
        return try await reseal(item, NodeMetadata(name: item.metadata.name, mime: item.metadata.mime, size: item.metadata.size,
                                                   modified: item.metadata.modified, attributes: attributes))
    }

    /* A node's record sealed again in place as `metadata`: the path a rename and a colour share. */
    func reseal(_ item: Opened, _ metadata: NodeMetadata) async throws -> Opened {
        do { return try await sealRecord(item, metadata) } catch DriveAPIError.stale {
            // Moved or saved to since it was listed, its name the one this was made from: sent again over it as it is now. Not to be
            // found (Files has no feed of its own), it goes naming no number: the server still refuses another name or key than
            // this one's, and keeps what it replaces.
            let now = try await readAgain(item.ref)
            if let now, now.node.metadataVersion == item.node.metadataVersion, now.node.changeSeq != item.node.changeSeq { return try await sealRecord(now, metadata) }
            return try await sealRecord(item, metadata, named: false)
        }
    }

    /*
     * The row `ref` names as the server has it now, wherever it went, after a `stale`: from the change feed of its drive, this
     * account's own or a family's; in a share, the shares, which bring its top's key, then the folder of what is
     * below one, where that is here. Nil when it isn't here any more.
     */
    func readAgain(_ ref: NodeRef) async throws -> Opened? {
        if isFamilyWorkspace(ref.workspaceId) {
            try await outsideWriteTurn { await familyJudge?.recheck(ref.workspaceId) }
            _ = try await pullArea(ref.workspaceId.lowercased())
        } else if ref.workspaceId.lowercased() == workspace?.workspaceId.lowercased(), feedHasTree, mirror != nil {
            catalogueCaughtUp = false
            try await catchUpBeforeWriting()
        } else {
            let own = ref.workspaceId.lowercased() == workspace?.workspaceId.lowercased()
            if !own { _ = try await outsideWriteTurn { try await mountShares() } }
            if let folder = trustedRow(ref)?.node.parentId, own || (!sharedItself(ref) && trustedRow(NodeRef(workspaceId: ref.workspaceId, nodeId: folder)) != nil) {
                try await lookAgain(folder, in: ref.workspaceId)
            }
        }
        return trustedRow(ref)
    }

    /*
     * The change number a write may name for `node`, whose record `key` is for: only when this very row's envelope opens to that
     * key. The one held answers for its whole epoch, and a key swapped in by someone's move has the epoch of the one it
     * replaced, so a row read since can have another. Nil then, and what is replaced is kept for a look. Nil in someone's share:
     * only a drive's own people are told what changed there, and the server refuses a number from anyone else.
     */
    func seen(_ node: NodeView, under key: Data) -> Int? {
        guard let changeSeq = node.changeSeq, changeSeq > 0, rowKey(node) == key else { return nil }
        return isFamilyWorkspace(node.workspaceId) || node.workspaceId.lowercased() == workspace?.workspaceId.lowercased() ? changeSeq : nil
    }

    /* The key this very row's envelope opens to; nil where that can't be told here. In a family folder, the ledger's, while it is this row's. */
    func rowKey(_ node: NodeView) -> Data? {
        if isFamilyWorkspace(node.workspaceId) {
            guard let served = try? node.servedKey(), areaLedger.holdsKeyOf(workspaceId: node.workspaceId, node: served) else { return nil }
            return areaLedger.nodeKey(workspaceId: node.workspaceId, nodeId: node.id)?.key
        }
        let ctx = NodeKeyContext(workspaceId: node.workspaceId, nodeId: node.id, parentId: node.parentId ?? node.workspaceId,
                                 parentKeyEpoch: node.parentKeyEpoch, keyEpoch: node.keyEpoch)
        guard let under = try? parentKey(for: node), let envelope = try? base64urlDecode(value: node.keyEnvelope) else { return nil }
        return try? nodeOpen(ctx: ctx, parentKey: under, keyEnvelope: envelope)
    }

    private func sealRecord(_ item: Opened, _ metadata: NodeMetadata, named: Bool = true) async throws -> Opened {
        let nodeId = item.id
        let family = try await familyTarget(item.node.workspaceId)
        let key: Data
        if family {
            key = try await writableKey(of: item)
        } else {
            guard let opened = nodeKey(of: item) else { throw notOpened() }
            key = opened
        }
        let name = try await sealedName(of: item, as: metadata, key: key, family: family, named: named)
        try await sendingIntoFamily(item.node.workspaceId)
        let node = try await api.rename(
            nodeId: nodeId, workspaceId: item.node.workspaceId, metadataVersion: name.metadataVersion, keyEpoch: name.keyEpoch,
            metadataEnvelope: name.metadataEnvelope, metadataSignature: name.metadataSignature, changeSeq: name.changeSeq
        )
        guard node.id.lowercased() == nodeId.lowercased() else { throw DriveAPIError.server(500, "HushOS answered for a different item.") }
        return try adopt(node.keeping(item.node.currentVersion), nodeKey: key, metadata: metadata, in: item.node.workspaceId)
    }

    /* `item`'s record sealed again as `metadata`, as a rename sends it, or a new version's completion. */
    private func sealedName(of item: Opened, as metadata: NodeMetadata, key: Data, family: Bool, named: Bool = true) async throws -> DriveAPI.CompletedName {
        let sealed = try metadataSeal(
            ctx: MetadataContext(workspaceId: item.node.workspaceId, nodeId: item.id, metadataVersion: item.node.metadataVersion + 1),
            nodeKey: key, metadata: metadata
        )
        // The record goes out beside its other fields (type, size, date), which this signature vouches for
        // too: ordinary only when the record verified as it was, re-sealed otherwise, and nothing sent without the check.
        let prior = try await priorMetadata(of: item.node, family: family)
        let signature = try await signMetadata(workspaceId: item.node.workspaceId, nodeId: item.id, kind: item.isFolder ? .folder : .file,
                                               version: item.node.metadataVersion + 1, envelope: sealed, signing: .after(prior))
        return DriveAPI.CompletedName(metadataVersion: item.node.metadataVersion, keyEpoch: item.node.keyEpoch, metadataEnvelope: base64urlEncode(bytes: sealed),
                             metadataSignature: signature, changeSeq: named ? seen(item.node, under: key) : nil)
    }

    private func rewrap(_ item: Opened, under parent: Opened, named: Bool = true) async throws -> DriveAPI.Rewrapped {
        func wrapped(_ envelope: Data) -> DriveAPI.Rewrapped {
            // The key this row's own envelope holds, under another folder: the same key, and said so. Otherwise neither is.
            // In a family folder that is the key the ledger wraps.
            let held = isFamilyWorkspace(item.node.workspaceId) ? areaLedger.nodeKey(workspaceId: item.node.workspaceId, nodeId: item.id)?.key : nodeKey(of: item)
            let seen = named ? held.flatMap { seen(item.node, under: $0) } : nil
            return DriveAPI.Rewrapped(parentKeyEpoch: parent.node.keyEpoch, keyEnvelope: base64urlEncode(bytes: envelope), keyEpoch: item.node.keyEpoch,
                                      changeSeq: seen, sameKey: seen != nil)
        }
        // One drive only: the server moves within a workspace, and a key is wrapped under a parent of its own.
        guard item.node.workspaceId.lowercased() == parent.node.workspaceId.lowercased() else {
            throw DriveAPIError.server(400, "Items can only move within one drive.")
        }
        // A family folder's item is re-wrapped by the ledger, under a parent rooted at the folder's current key only.
        if try await familyTarget(item.node.workspaceId) {
            // Never under a walk's pending key (see newKey).
            return try await FamilyLocks.keys.holding(item.node.workspaceId) {
                try await requireGuardKept(parent.node.workspaceId)
                // The ledger wraps a key only at the epoch it is named at, the item's and the parent's.
                return wrapped(try areaLedger.rewrapNode(workspaceId: item.node.workspaceId, nodeId: item.id, parentId: parent.id,
                                                         parentKeyEpoch: parent.node.keyEpoch, keyEpoch: item.node.keyEpoch))
            }
        }
        guard let key = nodeKey(of: item), let parentKey = nodeKey(of: parent) else { throw notOpened() }
        // The epochs sent are the rows', so each key has to be its row's: an older one named as the current one would pass the
        // server's check and replace the envelope of the key the item has now.
        guard item.node.opens(under: key), parent.node.opens(under: parentKey) else { throw DriveAPIError.stale(Self.changedSinceOpened) }
        let ctx = NodeKeyContext(workspaceId: item.node.workspaceId, nodeId: item.id, parentId: parent.id, parentKeyEpoch: parent.node.keyEpoch, keyEpoch: item.node.keyEpoch)
        return wrapped(try nodeWrap(ctx: ctx, parentKey: parentKey, nodeKey: key))
    }

    /* Said when what is held of an item isn't what the server has now; nothing was sent, or the server refused it. */
    static let changedSinceOpened = "This item changed. Refresh and try again."

    /* Whether moving `nodeId` under `parentId` crosses spaces (another workspace: a family folder, someone's share, one's own files). */
    public func movesAcross(_ nodeId: String, to parentId: String) async throws -> Bool {
        let item = try await resolve(nodeId)
        let parent = try await resolve(parentId)
        return item.node.workspaceId.lowercased() != parent.node.workspaceId.lowercased()
    }

    /*
     * A file a move upload names in another of this person's workspaces (begin's `moveOf`): the
     * server deletes it in the transaction that completes the upload, at the version read, or fails
     * the move `stale` and keeps it. `changeSeq`: the row's as it was listed, so one renamed or moved
     * since is refused at begin, its version being the same (a server without it looks only at the version).
     */
    public struct MoveSource: Sendable, Equatable {
        public let workspaceId: String
        public let nodeId: String
        public let versionId: String
        public let changeSeq: Int?

        var wire: [String: Any] {
            var wire: [String: Any] = ["workspaceId": workspaceId, "nodeId": nodeId, "versionId": versionId]
            if let changeSeq { wire["changeSeq"] = changeSeq }
            return wire
        }
    }

    /* Said when a move would cross into or out of a folder someone shared: the server takes `moveOf` only between one's own places. */
    public static let shareMoveRefused = "Items can’t move into or out of a shared folder. Copy them instead."

    /* Said when the server failed a move `stale`: the file changed after it was read, and stayed where it was. */
    public static func movedMeanwhile(_ name: String) -> String {
        "“\(name)” changed while it was being moved, so it stayed where it was."
    }

    /* This person's own files, or a family folder of theirs: the places a move may cross between. Never a share. */
    func ownPlace(_ workspaceId: String) async throws -> Bool {
        if isFamilyWorkspace(workspaceId) { return true }
        return workspaceId.lowercased() == (try await loadWorkspace()).workspaceId.lowercased()
    }

    /*
     * Whether Move may take `nodeId` under `parentId`: within one drive always; across drives only
     * between this person's own files and their family's folders. Into or out of someone's share it
     * is a Copy.
     */
    public func mayMove(_ nodeId: String, to parentId: String) async throws -> Bool {
        let item = try await resolve(nodeId)
        let parent = try await resolve(parentId)
        if item.node.workspaceId.lowercased() == parent.node.workspaceId.lowercased() { return true }
        guard try await ownPlace(item.node.workspaceId) else { return false }
        return try await ownPlace(parent.node.workspaceId)
    }

    /*
     * Move, wherever it goes. Within one drive the item is re-parented (one key re-wrapped, through
     * the ledger in a family folder). Between this person's own files and their family's folders
     * (either way) the server can't re-parent, since each is a workspace with keys of its own: each
     * file is read here and uploaded under the destination's keys naming its source (`moveOf`), and
     * the server deletes the source in the transaction that completes the upload, or fails it
     * `stale` and keeps it. Never both, never neither, and nothing goes to the Trash. A folder is
     * made at the destination, its files moved one by one, and the source folder goes to the Trash
     * once it holds only folders (the web's lib/drive/move-across.ts). Into or out of someone's share
     * nothing moves: the server refuses `moveOf` there. Older versions stay behind and are deleted
     * with the source (docs/families-shared-pool.md 3.8). `item` is nil for a file that landed but
     * whose row doesn't open here. `room`: who waits while the server makes room for a file (`copy`).
     */
    public func relocate(_ nodeId: String, to parentId: String, room: RoomWait? = nil, progress: @Sendable (Double) -> Void = { _ in }) async throws -> (item: Opened?, across: Bool) {
        return try await writing {
            guard try await movesAcross(nodeId, to: parentId) else { return (try await move(nodeId, to: parentId), false) }
            var source = try await resolve(nodeId)
            let parent = try await resolve(parentId)
            guard try await ownPlace(source.node.workspaceId), try await ownPlace(parent.node.workspaceId) else {
                throw DriveAPIError.server(400, Self.shareMoveRefused)
            }
            // A family folder that may not be written now gives nothing up: checked before anything is read out of it.
            _ = try await familyTarget(source.node.workspaceId)
            // The server deletes it once its copy lands, so what is copied is its row as served now, never one held from before.
            if let above = source.node.parentId {
                let rows = try await listChildren(of: above, in: source.node.workspaceId).children
                guard let row = rows.first(where: { $0.ref == source.ref }), let now = asServed(row) else { throw DriveAPIError.stale(Self.movedMeanwhile(source.name)) }
                source = now
            }
            // Under a name free where it lands (the web's nextName): two "Trips" side by side can't be told apart.
            let name = UploadNames.freeName(source.name, among: try await namesNow(in: parent))
            return (try await moveAcross(source, into: parent.id, name: name, moved: MovedFolders(), room: room, progress: progress), true)
        }
    }

    /* Said when a moved folder stayed because something in it didn't move (a file that failed, or one added meanwhile). */
    public static func folderStayed(_ name: String, count: Int) -> String {
        count == 1 ? "1 item couldn’t move, so “\(name)” stayed where it was."
            : "\(count) items couldn’t move, so “\(name)” stayed where it was."
    }

    /* The folders a move across drives made at its destination: the only ones that may be left in a source folder that goes to the Trash. */
    private final class MovedFolders {
        var refs: Set<NodeRef> = []
    }

    /*
     * `row`, just listed, as it opened here: nil when it didn't, or when what is held is any other row of it. An older one is
     * only kept on screen (openFromPage). A newer one says it changed since the listing, maybe moved out of the folder the
     * person is moving: taken with its own change number, the server would delete it from where it was just put.
     */
    private func asServed(_ row: NodeView) -> Opened? { opened[row.ref].flatMap { $0.node == row ? $0 : nil } }

    /* Whether `folder`, listed as it is now, is still where and what it was when its move began. */
    private func unmoved(_ folder: Opened, _ now: NodeView) -> Bool {
        now.parentId == folder.node.parentId && now.metadataVersion == folder.node.metadataVersion && now.trashedAt == nil
    }

    private func moveAcross(_ source: Opened, into parentId: String, name: String? = nil, moved: MovedFolders, room: RoomWait?, progress: @Sendable (Double) -> Void) async throws -> Opened? {
        if source.isFolder {
            let metadata = try await movedSigning(source).metadata
            // What the server lists in it now, never the catalogue, which may not have a file another device added yet.
            let page = try await listChildren(of: source.id, in: source.node.workspaceId)
            guard unmoved(source, page.folder) else { throw DriveAPIError.notMoved(Self.movedMeanwhile(source.name), changed: true) }
            let listed = page.children
            let made = try await createFolder(in: parentId, name: name ?? source.name, signing: metadata, attributes: source.metadata.attributes)
            moved.refs.insert(source.ref)
            // Every item is tried, as the web does: one that fails stays, with the folder, and the rest still move. Only no
            // answer, no room yet, a signed-out session or a cancel stops the walk: every other item would fail the same way.
            var failures: [Error] = []
            for row in listed {
                do {
                    // One that doesn't open here, or only as it was before, can't be read to be moved: it stays, with the folder.
                    guard let child = asServed(row) else { throw DriveAPIError.server(409, Self.folderStayed(source.name, count: 1)) }
                    _ = try await moveAcross(child, into: made.id, moved: moved, room: room, progress: progress)
                } catch {
                    if error is CancellationError || error is MakingRoom || error is SessionOver { throw error }
                    if case DriveAPIError.transport = error { throw error }
                    if case DriveAPIError.notAuthenticated = error { throw error }
                    failures.append(error)
                }
            }
            if failures.count == 1 { throw failures[0] }
            if !failures.isEmpty { throw DriveAPIError.server(409, Self.folderStayed(source.name, count: failures.count)) }
            guard try await onlyFolders(source, moved) else { throw DriveAPIError.server(409, Self.folderStayed(source.name, count: 1)) }
            // Everything moved: the emptied folder goes to the Trash. Refused now (no answer, a key change), it only stays
            // empty where it was; the move itself happened, and is never reported as failed.
            // Moved somewhere else meanwhile, it stays there, empty.
            if let now = try? await listChildren(of: source.id, in: source.node.workspaceId).folder, unmoved(source, now) { try? await trash(source.id) }
            return made
        }
        let fetched = FetchedFile("move-")
        defer { fetched.drop() }
        // Each look decides anew, as a write's entry does, whether the source may still be given up; the file came down once.
        return try await onceRoom(room, into: parentId, copying: source.id) {
            try await writing {
                _ = try await familyTarget(source.node.workspaceId)
                return try await moveFile(source, into: parentId, name: name, fetched, progress: progress)
            }
        }
    }

    /*
     * A file on its way into another drive, readable and outside every backup: once its version is here it isn't fetched again for a
     * look that waited. Unchecked: one move or copy has it, whose looks follow each other, all of them in the vault.
     */
    private final class FetchedFile: @unchecked Sendable {
        let directory: URL
        var version: String?
        var thumbnail: Data?

        init(_ kind: String) { directory = AppGroup.temporary.appendingPathComponent(kind + UUID().uuidString, isDirectory: true) }
        func drop() { try? FileManager.default.removeItem(at: directory) }
    }

    /*
     * What a move signs with. By each record's verdict, as a copy is: out of a family folder as its member list judges it (a former
     * member's file is re-sealed as the mover's), out of one's own files by the trust set. Without either, nothing moves.
     */
    private func movedSigning(_ source: Opened) async throws -> (metadata: Signing, trusted: TrustedSigners?) {
        guard !isFamilyWorkspace(source.node.workspaceId) else {
            return (.copy(try await familyPrior(FamilySync.metadataRecord(of: source.node), in: source.node.workspaceId, copying: true)), nil)
        }
        let trusted = try await copySigners()
        return (.copy(trusted.metadata(of: source.node)), trusted)
    }

    private func moveFile(_ source: Opened, into parentId: String, name: String?, _ fetched: FetchedFile, progress: @Sendable (Double) -> Void) async throws -> Opened? {
        let (metadata, trusted) = try await movedSigning(source)
        // A file without a version has nothing to move; one whose version changes from here on fails the move `stale`.
        guard let current = source.node.currentVersion else { throw DriveAPIError.notFound("“\(source.name)” has no content yet, so it can’t move.") }
        let version: Signing
        if let trusted {
            version = .copy(trusted.version(current, of: source.node))
        } else {
            version = .copy(try await familyPrior(FamilySync.versionRecord(current, of: source.node), in: source.node.workspaceId, copying: true))
        }
        let file = fetched.directory.appendingPathComponent(source.name)
        if fetched.version != current.id {
            try FileManager.default.createDirectory(at: fetched.directory, withIntermediateDirectories: true)
            // The bytes of the version named in `moveOf`, never a newer one a listing learned meanwhile.
            // Read only (a key that doesn't open fails the read; nothing is wrapped): outside the write's turn, as an upload's parts are.
            try await outsideWriteTurn { try await download(source.id, ref: source.ref, expectedVersionId: current.id, to: file) { progress($0 / 2) } }
            (fetched.version, fetched.thumbnail) = (current.id, try? await self.thumbnail(source.id))
        }
        let thumbnail = fetched.thumbnail
        let from = MoveSource(workspaceId: source.node.workspaceId, nodeId: source.id, versionId: current.id, changeSeq: source.node.changeSeq)
        func send() async throws -> Opened {
            try await upload(fileURL: file, name: name ?? source.name, mime: source.metadata.mime, in: parentId, replacing: nil, thumbnail: thumbnail,
                             signing: (metadata, version), attributes: source.metadata.attributes, copied: ownPhoto(of: source), moveOf: from) { progress(0.5 + $0 / 2) }
        }
        do {
            let moved: Opened
            do { moved = try await send() } catch DriveAPIError.stale {
                // The folder it goes to got new keys since it was listed: listed again, and wrapped under them once, as any upload is.
                try await lookAgain(parentId, in: try await resolve(parentId).node.workspaceId)
                moved = try await send()
            }
            remove(source.id, in: source.node.workspaceId)
            return moved
        } catch is UploadLanded {
            // Completed: the server deleted the source with it, whatever this process can open of the new row.
            remove(source.id, in: source.node.workspaceId)
            return nil
        } catch DriveAPIError.notMoved(_, changed: true) {
            // At begin or at completion: the source changed after it was listed (a new version, trashed, moved), so it stays.
            throw DriveAPIError.notMoved(Self.movedMeanwhile(source.name), changed: true)
        }
    }

    /*
     * Whether nothing is listed in a moved folder, at any depth, but folders this move made at the
     * destination (one added meanwhile was never copied): then it goes to the Trash.
     * Only to the Trash: a listing leaves out what was trashed inside it, and someone may add a file
     * between the look and the trash, so deleting it for good could take files nobody moved.
     */
    private func onlyFolders(_ folder: Opened, _ moved: MovedFolders) async throws -> Bool {
        var stack = [folder.id]
        while let id = stack.popLast() {
            for child in try await listChildren(of: id, in: folder.node.workspaceId).children {
                if !child.isFolder || !moved.refs.contains(child.ref) { return false }
                stack.append(child.id)
            }
        }
        return true
    }

    public func move(_ nodeId: String, to parentId: String) async throws -> Opened {
        return try await writing {
            do { return try await moveOnce(nodeId, to: parentId) } catch DriveAPIError.stale {
                // It, or the folder it goes to, got new keys since it was listed: both listed again, and wrapped once more, as an upload is.
                let workspaceId = try await resolve(parentId).node.workspaceId
                let listed = try await resolve(nodeId)
                let into = try await resolve(parentId)
                // Refused here, before anything went (`rewrap`): a key change running on this phone, which the feed knows nothing of.
                let sent = [listed, into].allSatisfy { row in nodeKey(of: row).map { row.node.opens(under: $0) } ?? false }
                try await lookAgain(Set([parentId, listed.node.parentId].compactMap { $0 }), changedIn: workspaceId)
                // Nothing in either folder says why: it went somewhere else meanwhile, and the feed says where.
                if sent, trustedRow(listed.ref)?.node == listed.node, trustedRow(into.ref)?.node.keyEpoch == into.node.keyEpoch { _ = try await readAgain(listed.ref) }
                // Still not as the server has it: it goes as a rename does then.
                do { return try await moveOnce(nodeId, to: parentId) } catch DriveAPIError.stale { return try await moveOnce(nodeId, to: parentId, named: false) }
            }
        }
    }

    private func moveOnce(_ nodeId: String, to parentId: String, named: Bool = true) async throws -> Opened {
        let item = try await resolve(nodeId)
        let parent = try await resolve(parentId)
        // Within one family folder through the ledger (see `rewrap`); across spaces `relocate` moves through uploads instead.
        _ = try await familyTarget(item.node.workspaceId)
        _ = try await familyTarget(parent.node.workspaceId)
        guard let key = nodeKey(of: item) else { throw notOpened() }
        try await sendingIntoFamily(item.node.workspaceId)
        try await sendingIntoFamily(parent.node.workspaceId)
        let node = try await api.move(
            nodeId: nodeId, workspaceId: item.node.workspaceId, parentId: parent.id, wrapped: try await rewrap(item, under: parent, named: named)
        )
        return try adopt(node.keeping(item.node.currentVersion), nodeKey: key, metadata: item.metadata, in: item.node.workspaceId)
    }

    /* What copies of these are called in a folder, in that order: "name (copy)" where a name is taken there (`copy_names`). */
    public func copyNames(_ names: [String], in folderId: String) async throws -> [String] {
        HushOSCore.copyNames(names: names, taken: try await namesNow(in: try await resolve(folderId)))
    }

    /* The names in a folder, as the server lists it now. */
    private func namesNow(in folder: Opened) async throws -> [String] {
        try await listChildren(of: folder.id, in: folder.node.workspaceId).children.compactMap { opened[$0.ref]?.name }
    }

    /*
     * A copy under `parentId`: the server keeps the object and its chunks; only
     * the envelopes change hands, resealed here under a fresh node key. A folder
     * is copied node by node, since the server holds no key to rewrap a subtree;
     * what doesn't open here is left out, and said once the rest is copied (`ItemsLeftOut`).
     * Each record is checked as it was first and signed by that verdict (see
     * `Signing`): a copy never makes a record this person vouches for out of one
     * they couldn't confirm. Without whom to trust, nothing is copied.
     *
     * `room`: who waits with a file the server has no room for yet, for as long as that takes (MakingRoom); what was copied so far
     * stays, and the copy goes on with that same file. Without, it is refused.
     */
    public func copy(_ nodeId: String, to parentId: String, name: String? = nil, room: RoomWait? = nil, progress: @Sendable (Int) -> Void = { _ in }) async throws -> Opened {
        try await onceRoom(room, into: parentId, copying: nodeId) { try await copyOnce(nodeId, to: parentId, name: name, room: room, progress: progress) }
    }

    /* `step`, which puts a file into `parentId`, and again each time the server had no room for it yet. Without `room` nobody waits, and it is refused. */
    func onceRoom<T>(_ room: RoomWait?, into parentId: String, of drive: String? = nil, copying nodeId: String? = nil, _ step: () async throws -> T) async throws -> T {
        var waits = false
        defer { if waits { room?.making(false) } }
        while true {
            // Cancelled in a pause, in the look after it, or since: nothing more is sent, nor the next one in a folder.
            try room?.going()
            do { return try await step() } catch let full as MakingRoom {
                guard let room else { throw full }
                room.making(true)
                waits = true
                try await waitForRoom(full.wait, room, into: parentId, of: drive, copying: nodeId)
            }
        }
    }

    /*
     * The pause of a file the server has no room for, outside the write's turn, which holds nothing up meanwhile. It may be hours, so
     * the folder it goes into, the file and this person's right there are as the server has them by then, and what follows decides
     * anew (a write's entry of its own). One whose file is gone by then ends. A look that gets no answer waits on.
     */
    private func waitForRoom(_ wait: TimeInterval, _ room: RoomWait, into parentId: String, of drive: String?, copying nodeId: String?) async throws {
        while true {
            try await outsideWriteTurn { try await api.calls.resting { try await room.rest(wait) } }
            try Task.checkCancellation()
            try refuseEndedSession()
            do {
                try await inWriteTurn {
                    let parent = try await resolve(parentId, in: drive)
                    try await lookAgain([parent.id], changedIn: parent.node.workspaceId)
                    if let nodeId { try await requireStillThere(try await resolve(nodeId), lookedAt: parent.ref) }
                }
                return
            } catch where MakingRoom.waitsOn(error) {}
        }
    }

    /*
     * What is copied or moved: its bytes may be here from before a long wait, and a row held says nothing of its going. Listed in its
     * folder it is there, its row as it is now. Else only the server's answer for the item itself ends it, wherever it is by now: it may
     * be shared by itself and with a folder above it, or moved. In the Trash its versions are still served, and what is in it isn't.
     */
    private func requireStillThere(_ item: Opened, lookedAt parent: NodeRef) async throws {
        let space = item.node.workspaceId
        // What stands at the top of somebody's share has no folder here to look in: its row comes with the shares (DriveStore.room).
        if let folder = item.node.parentId.map({ NodeRef(workspaceId: space, nodeId: $0) }), self.item(folder) != nil {
            // Listed a moment ago; and a copy within a drive is the server's to refuse.
            if folder == parent { return }
            if isFamilyWorkspace(space) { try await outsideWriteTurn { await familyJudge?.recheck(space) } }
            do {
                if try await openListing(of: folder.nodeId, in: space).listing.children.contains(where: { $0.ref == item.ref }) { return }
            } catch DriveAPIError.trashed {} catch DriveAPIError.notFound {}
        }
        // Every version is told of, which may be many: nothing else is held up by it.
        let gone = try await outsideWriteTurn {
            if try await answersGone(item.ref, isFolder: item.isFolder) { return true }
            if item.isFolder { return false }
            do { _ = try await api.children(of: item.id, workspaceId: space, after: nil, certain: true) } catch DriveAPIError.trashed { return true } catch DriveAPIError.notFound {}
            return false
        }
        if gone { throw notThere("This item no longer exists.") }
    }

    /*
     * `each` for what is in `source`. Once one waited for room, what is still to come is what the server has in the folder by then:
     * one gone from it since is left out.
     */
    private func copyInside(_ source: Opened, _ room: RoomWait?, each: (Opened, RoomWait?) async throws -> Void) async throws {
        let waits = Counter()
        var seen = waits.now, still: Set<String>?
        func isStill(_ child: Opened) async throws -> Bool {
            if waits.now != seen { (seen, still) = (waits.now, Set(try await listChildren(of: source.id, in: source.node.workspaceId).children.map(\.id))) }
            return still?.contains(child.id) != false
        }
        let inside = room.map { room in RoomWait(rest: { _ = waits.next(); try await room.rest($0) }, going: room.going, making: room.making) }
        try await ItemsLeftOut.copying(try await contents(of: source.id), of: source.name) { child in
            guard try await isStill(child) else { throw ItemsLeftOut(of: source.name, count: 1) }
            do { try await each(child, inside) } catch let refused as DriveAPIError where waits.now != seen {
                // The one that waited is gone itself; anything else (the folder copied into went) ends the copy.
                if try await isStill(child) { throw refused }
                throw ItemsLeftOut(of: source.name, count: 1)
            }
        }
    }

    private func copyOnce(_ nodeId: String, to parentId: String, name: String?, room: RoomWait?, progress: @Sendable (Int) -> Void) async throws -> Opened {
        return try await writing {
            let unused = unusedNumbers.removeValue(forKey: "copy \(nodeId) \(parentId)")
            let source = try await resolve(nodeId)
            let parent = try await resolve(parentId)
            // A family folder's records are judged by its member list, not the personal trust set; the server copies
            // within one workspace, so a family folder's item is copied in place only within that folder.
            let sourceFamily = isFamilyWorkspace(source.node.workspaceId)
            let family = try await familyTarget(parent.node.workspaceId)
            if sourceFamily || family, source.node.workspaceId.lowercased() != parent.node.workspaceId.lowercased() {
                throw DriveAPIError.server(400, "Items can only be copied within one drive here.")
            }
            let trusted: TrustedSigners? = family ? nil : try await copySigners()
            func prior(_ record: ServedRecord, _ personal: (TrustedSigners) -> Integrity) async throws -> Integrity {
                if let trusted { return personal(trusted) }
                return try await familyPrior(record, in: source.node.workspaceId, copying: true)
            }
            _ = try await loadWorkspace()
            let workspace = Target(workspaceId: parent.node.workspaceId)
            let newName = try checkName(name: name ?? source.name)
            var done = 0
            if source.isFolder {
                let made = try await createFolder(in: parent.id, name: newName, signing: .copy(try await prior(FamilySync.metadataRecord(of: source.node)) { $0.metadata(of: source.node) }),
                                                  attributes: source.metadata.attributes)
                done += 1
                progress(done)
                try await copyInside(source, room) { child, room in
                    _ = try await copy(child.id, to: made.id, room: room) { _ in }
                    done += 1
                    progress(done)
                }
                return made
            }
            guard let version = source.node.currentVersion else { throw DriveAPIError.notFound("This file has no content yet.") }
            let opened = try openVersion(source)
            let number = try await newNumber(in: parent, family: family, unused: unused)
            let keyEpoch = number.number
            // The object stays the source's (the server shares it), so only the node and version are new.
            let made = try mint(.node, in: workspace.workspaceId)
            let madeVersion = try mint(.version, in: workspace.workspaceId)
            let (id, versionId) = (made.id, madeVersion.id)
            let metadataPrior = try await prior(FamilySync.metadataRecord(of: source.node)) { $0.metadata(of: source.node) }
            let versionPrior = try await prior(FamilySync.versionRecord(version, of: source.node)) { $0.version(version, of: source.node) }
            let (key, keyEnvelope) = try await newKey(id, under: parent, keyEpoch: keyEpoch, family: family)
            defer { if family, self.opened[NodeRef(workspaceId: workspace.workspaceId, nodeId: id)] == nil { areaLedger.forgetNodeKey(workspaceId: workspace.workspaceId, nodeId: id) } }
            let metadata = NodeMetadata(name: newName, mime: source.metadata.mime, size: source.metadata.size, modified: source.metadata.modified,
                                        attributes: source.metadata.attributes)
            let metadataEnvelope = try metadataSeal(ctx: MetadataContext(workspaceId: workspace.workspaceId, nodeId: id, metadataVersion: 1), nodeKey: key, metadata: metadata)
            let contentKeyEnvelope = try versionReseal(
                ctx: VersionContext(workspaceId: workspace.workspaceId, nodeId: id, versionId: versionId, objectId: version.objectId),
                suite: version.contentSuite, nodeKey: key,
                content: ContentKey(key: opened.content.key, plaintextSize: opened.content.plaintextSize, thumbnailBytes: opened.content.thumbnailBytes)
            )
            // Signed where they land: the copy's node and version, over the source's object and its suite, by the source's verdicts.
            let metadataSignature = try await signMetadata(workspaceId: workspace.workspaceId, nodeId: id, kind: .file, version: 1, envelope: metadataEnvelope,
                                                           signing: .copy(metadataPrior))
            let versionSignature = try await signVersion(workspaceId: workspace.workspaceId, nodeId: id, versionId: versionId, objectId: version.objectId,
                                                         suite: version.contentSuite, envelope: contentKeyEnvelope,
                                                         signing: .copy(versionPrior))
            try await sendingIntoFamily(workspace.workspaceId)
            let body: [String: Any] = [
                "sourceVersionId": version.id,
                "node": ["id": id, "idSeed": made.seed, "parentId": parent.id, "parentKeyEpoch": parent.node.keyEpoch, "keyEpoch": keyEpoch,
                         "keyEnvelope": base64urlEncode(bytes: keyEnvelope), "metadataEnvelope": base64urlEncode(bytes: metadataEnvelope),
                         "metadataSignature": metadataSignature],
                "versionId": versionId, "versionIdSeed": madeVersion.seed,
                "contentKeyEnvelope": base64urlEncode(bytes: contentKeyEnvelope), "keyId": base64urlEncode(bytes: try historyKeyId(key: key)),
                "versionSignature": versionSignature,
            ]
            let node: NodeView
            do { node = try await api.copy(sourceNodeId: source.id, workspaceId: workspace.workspaceId, body: body) } catch let full as MakingRoom {
                unusedNumbers["copy \(nodeId) \(parentId)"] = number
                throw full
            }
            progress(done + 1)
            return try adopt(node, nodeKey: key, metadata: metadata, in: workspace.workspaceId)
        }
    }

    public func trash(_ nodeId: String) async throws {
        try await writing {
            let workspace = opened[nodeId]?.node.workspaceId
            try await sendTrash(nodeId)
            remove(nodeId, in: workspace, as: .trashed)
        }
    }

    /* The single route's trash, without forgetting the row: the caller forgets it once the lists let go. */
    private func sendTrash(_ nodeId: String) async throws {
        let item = try await resolve(nodeId)
        // Nothing is sealed, but a family folder takes it only while this device may write there.
        _ = try await familyTarget(item.node.workspaceId)
        _ = try await api.trash(nodeId: nodeId, workspaceId: item.node.workspaceId)
    }

    /*
     * Move to Trash for a listed row that doesn't open here, and its Undo: by its id, in the workspace it was listed in, and
     * nothing of it read, sealed or wrapped. Like any other, a family folder takes it only while this device may write there.
     */
    @discardableResult
    public func trash(_ item: UnreadableItem) async throws -> NodeView {
        try await writing {
            _ = try await familyTarget(item.id.workspaceId)
            let now = try await api.trash(nodeId: item.id.nodeId, workspaceId: item.id.workspaceId)
            remove(item.id, as: .trashed)
            return now
        }
    }

    public func restore(_ item: UnreadableItem) async throws {
        try await writing {
            _ = try await familyTarget(item.id.workspaceId)
            _ = try await api.restore(nodeId: item.id.nodeId, workspaceId: item.id.workspaceId, toRoot: nil)
            removedRows.remove(item.id)
            unhideWrite(item.id)
        }
    }

    /*
     * Move to Trash for many, one outcome per id in order, `moved` told of each id as its request's
     * answer lands: the one place a selection reaches the server. The batch route, 200 ids a
     * request and a request per workspace (TrashBatch.trashInBatches); one request an item on a
     * server without it. A family folder takes it only while this device may write there.
     */
    public func trashMany(_ ids: [String], moved: @escaping @Sendable ([String]) async -> Void = { _ in }) async -> [Result<TrashBatch.Move, Error>] {
        // Refused before anything is prepared (`CatchingUp`): every item says so, and none was sent.
        do { return try await inWriteTurn { await trashManyInTurn(ids, moved: moved) } } catch { return ids.map { _ in .failure(error) } }
    }

    private func trashManyInTurn(_ ids: [String], moved: @escaping @Sendable ([String]) async -> Void) async -> [Result<TrashBatch.Move, Error>] {
        await WriteIntent.$entry.withValue(WriteEntry()) {
            var items: [(id: String, workspace: String)] = []
            for id in ids {
                let workspace: String
                if let known = opened[id] { workspace = known.node.workspaceId }
                else if let found = try? await resolve(id) { workspace = found.node.workspaceId }
                else { workspace = (try? await loadWorkspace().workspaceId) ?? "" }
                items.append((id, workspace))
            }
            // Each id's own workspace: what lands is removed there, never under the same id elsewhere.
            let workspaces = Dictionary(items.map { ($0.id, $0.workspace) }, uniquingKeysWith: { a, _ in a })
            // The folders each sits in, as far as this device knows, read before anything is forgotten.
            let chains = Dictionary(ids.map { id in (id, opened[id].map { ancestorIds(of: $0) } ?? []) }, uniquingKeysWith: { a, _ in a })
            let hidings = TrashHidings()
            return await TrashBatch.trashInBatches(
                items,
                send: { workspace, chunk in try await self.sendTrashBatch(workspace, chunk) },
                // One request an item: each row leaves the lists, then this device forgets it, as for a batch.
                sequential: { chunk in
                    await TrashBatch.trashEach(chunk, trash: { id in try await self.sendTrash(id) }, moved: { id in await moved([id]); await self.remove([id], in: workspaces, as: .trashed) })
                        .map { $0.map { TrashBatch.Move.trashed } }
                },
                ancestors: { chains[$0] ?? [] },
                // Called after `moved`: the row leaves the lists first, then this device lets it go as confirmed gone.
                // Each the way it went: one trashed by itself is in the Trash, one carried inside a trashed folder goes with it.
                forget: { ids in await self.remove(ids, in: workspaces, hidings: hidings.take(ids)) },
                moved: { landed in
                    hidings.put(landed.map { ($0.id, $0.how == .withFolder ? Hiding.withFolder : .trashed) })
                    await moved(landed.map(\.id))
                }
            )
        }
    }

    private func sendTrashBatch(_ workspace: String, _ ids: [String]) async throws -> [TrashBatch.Answer] {
        _ = try await familyTarget(workspace)
        return try await api.trashBatch(workspaceId: workspace, ids: ids)
    }

    /* Lets each of these rows go as confirmed gone: what a batch moved, once the lists let go of them. */
    func remove(_ ids: [String], in workspaces: [String: String], as hiding: Hiding = .gone) { for id in ids { remove(id, in: workspaces[id], as: hiding) } }

    /* Each as it went: `hidings` names how, and one not named went by itself into the Trash. */
    func remove(_ ids: [String], in workspaces: [String: String], hidings: [String: Hiding]) {
        for id in ids { remove(id, in: workspaces[id], as: hidings[id] ?? .trashed) }
    }

    /* Drops each of these rows to be read again. */
    func forget(_ ids: [String]) { for id in ids { forget(id) } }

    /*
     * Undo for trashMany: the items back in place through the batch route (folders before what is
     * in them, `parent-trashed` tried again once the rest landed), or one request an item on a
     * server without it. One outcome per item in order, the restored row on success.
     */
    public func restoreMany(_ items: [Opened]) async -> [Result<Opened, Error>] {
        do { return try await inWriteTurn { await restoreManyInTurn(items) } } catch { return items.map { _ in .failure(error) } }
    }

    private func restoreManyInTurn(_ items: [Opened]) async -> [Result<Opened, Error>] {
        await WriteIntent.$entry.withValue(WriteEntry()) {
            let given = Dictionary(items.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
            let depths = Dictionary(items.map { item in (item.id, ancestorIds(of: item).filter { given[$0] != nil }.count) }, uniquingKeysWith: { a, _ in a })
            let outcomes = await TrashBatch.restoreInBatches(
                items.map { ($0.id, $0.node.workspaceId) },
                depth: { depths[$0] ?? 0 },
                send: { workspace, chunk in try await self.sendRestoreBatch(workspace, chunk, given: given) },
                sequential: { chunk in
                    var results: [Result<Void, Error>] = []
                    for id in chunk {
                        do { _ = try await self.restore(given[id]!, parentTrashed: false); results.append(.success(())) } catch { results.append(.failure(error)) }
                    }
                    return results
                }
            )
            return zip(items, outcomes).map { item, outcome in
                outcome.map { opened[item.id] ?? item }
            }
        }
    }

    private func sendRestoreBatch(_ workspace: String, _ ids: [String], given: [String: Opened]) async throws -> [TrashBatch.Answer] {
        if isFamilyWorkspace(workspace) { _ = try await familyTarget(workspace) }
        let answers = try await api.restoreBatch(workspaceId: workspace, ids: ids)
        for case .restored(let id, let changeSeq) in answers {
            guard let item = given[id], let key = nodeKey(of: item) else { continue }
            _ = try? adopt(item.node.restored(changeSeq: changeSeq), nodeKey: key, metadata: item.metadata, in: workspace)
        }
        return answers
    }

    /* The folders above an item, nearest first, as far as this device knows them. */
    func ancestorIds(of item: Opened) -> [String] {
        var chain: [String] = []
        var cursor = item.node.parentId
        while let current = cursor, chain.count < 256 {
            chain.append(current)
            cursor = opened[current]?.node.parentId ?? parents[current]
        }
        return chain
    }

    /*
     * Back where it was, or under the root when its old folder is in the trash too. A family folder's item goes under
     * that folder's own top folder (`top`, as its family's check names it), its key wrapped again by the ledger, which
     * refuses a top folder that isn't the committed one or that a key change hasn't reached; never under this account's.
     * From the Trash, `place` and `allowed` are as purge's.
     */
    public func restore(_ item: Opened, parentTrashed: Bool, top: String? = nil, from place: TrashPlace? = nil,
                        allowed: @escaping @Sendable () async -> Bool = { true }) async throws -> Opened {
        return try await writing {
            if let place { try await requireIn(place, item) }
            // As it was read last: a row the Trash listed before a key change is refused however often it is tried again.
            let item = trustedRow(item.ref) ?? item
            let family = isFamilyWorkspace(item.node.workspaceId)
            if family {
                if parentTrashed, top == nil { throw FamilyWriteError.unavailable }
                _ = try await familyTarget(item.node.workspaceId)
            }
            guard let key = nodeKey(of: item) else { throw notOpened() }
            var toRoot: DriveAPI.Rewrapped? = nil
            if parentTrashed {
                let root = family ? try await familyTop(top ?? "", in: item.node.workspaceId) : try await resolve(try rootId())
                toRoot = try await rewrap(item, under: root)
            }
            try await sendingIntoFamily(item.node.workspaceId)
            let node = try await SendPermit.$current.withValue(allowed) {
                try await api.restore(nodeId: item.id, workspaceId: item.node.workspaceId, toRoot: toRoot)
            }
            return try adopt(node, nodeKey: key, metadata: item.metadata, in: item.node.workspaceId)
        }
    }

    /* A family folder's top folder as the server has it now, opened by the ledger: never an own folder with its id. */
    private func familyTop(_ id: String, in workspaceId: String) async throws -> Opened {
        let listing = try await api.children(of: id, workspaceId: workspaceId, after: nil)
        let folder = listing.folder
        guard folder.id.lowercased() == id.lowercased(), folder.workspaceId.lowercased() == workspaceId.lowercased(),
              listing.ancestors.isEmpty else { throw FamilyWriteError.notOpen }
        // The folder alone: what is in it has no part in this, and one item that doesn't open there holds nothing up.
        return try open(folder)
    }

    /* The Trash a write was asked for from, held to: My files' is this account's own drive and nothing else, a family's that family's folders. */
    private func requireIn(_ place: TrashPlace, _ item: Opened) async throws {
        let workspaceId = item.node.workspaceId.lowercased()
        switch place {
        case .mine:
            guard !isFamilyWorkspace(workspaceId), workspaceId == (try await loadWorkspace()).workspaceId.lowercased() else {
                throw DriveAPIError.forbidden("This isn’t in your Trash.")
            }
        case .family(let groupId):
            guard isFamilyWorkspace(workspaceId), familyAreaGroup[workspaceId] == groupId.lowercased() else { throw FamilyWriteError.notOpen }
        }
    }

    /*
     * Deleted forever: exactly this row, in its own workspace, and only from the Trash it was confirmed in (`place`). A
     * family folder takes it only while this device may write there, asked again as it is sent (`finalGate`). `allowed` is
     * what the screens know and the ledger doesn't (a session that ended, a family check that got no answer since), asked
     * in that same gate (`SendPermit`), right before the request goes. `waiting`: what the person was told waits in what they
     * delete, all of it (`FilesWaiting` is thrown where there is more).
     */
    public func purge(_ item: Opened, from place: TrashPlace, waiting: [WaitingTold] = [], allowed: @escaping @Sendable () async -> Bool) async throws {
        try await writing {
            let workspaceId = item.node.workspaceId
            try await requireIn(place, item)
            _ = try await familyTarget(workspaceId)
            try await sendingIntoFamily(workspaceId)
            try await SendPermit.$current.withValue(allowed) { try await api.purge(nodeId: item.id, workspaceId: workspaceId, waiting: waiting) }
            remove(item.id, in: workspaceId)
        }
    }

    /* One batch of what was `shown` of this account's own Trash; `allowed` as purge's. The catalogue lists what went until the feed says so: the server is asked meanwhile. */
    public func emptyTrash(_ shown: TrashShown, allowed: @escaping @Sendable () async -> Bool) async throws -> EmptyTrashResult {
        return try await writing {
            let own = try await workspaceId()
            defer { emptyings += 1 }
            return try await SendPermit.$current.withValue(allowed) { try await api.emptyTrash(workspaceId: own, shown) }
        }
    }

    /* The server's figures say that nothing is in this account's own Trash: what the catalogue lists there is asked of the server too, as after an emptying. */
    public func trashFoundEmpty() { emptyings += 1 }

    /* What fills the space beside the files: the trash and earlier versions, as the server counts them. */
    public func storageBreakdown() async throws -> StorageBreakdown {
        try await api.storage(workspaceId: try workspaceId())
    }

    /* One batch of every earlier version in this account's own drive, those replaced by `upTo`; `allowed` as purge's. */
    public func discardEarlierVersions(upTo: String?, allowed: @escaping @Sendable () async -> Bool) async throws -> EmptyTrashResult {
        let own = try await workspaceId()
        return try await deletingForGood(in: own, allowed) { try await api.discardSuperseded(workspaceId: own, upTo: upTo) }
    }

    /*
     * A write that takes something away for good: its folder's own gate, and `allowed`, what the screens know and the ledger doesn't
     * (a session that ended, a family check that got no answer since), asked in that same gate, right before the request goes.
     */
    func deletingForGood<T>(in workspaceId: String, _ allowed: @escaping @Sendable () async -> Bool, _ send: () async throws -> T) async throws -> T {
        try await writing {
            _ = try await familyTarget(workspaceId)
            try await sendingIntoFamily(workspaceId)
            return try await SendPermit.$current.withValue(allowed) { try await send() }
        }
    }

    /* An earlier version made the current one again, as a new one on top (`restored`, Versions.swift). A family folder takes it only while this device may write there. */
    public func restoreVersion(_ version: VersionListView, of nodeId: String) async throws -> Opened {
        return try await restoreVersion(version, of: try await resolve(nodeId).ref)
    }

    /* As `rename(_ ref:)`: exactly the file `ref` names, never the own drive's of the same id. */
    public func restoreVersion(_ version: VersionListView, of ref: NodeRef) async throws -> Opened {
        return try await writing {
            try await restored(version, of: try await exactRow(ref))
        }
    }

    /* An earlier version deleted now; the current one is never touched. A family folder takes it only while this device may write there. */
    public func discardVersion(_ version: VersionListView, of item: Opened, allowed: @escaping @Sendable () async -> Bool) async throws {
        let workspaceId = item.node.workspaceId
        try await deletingForGood(in: workspaceId, allowed) { try await api.discardVersion(version.id, workspaceId: workspaceId) }
    }

    /*
     * A copy just made here that isn't to be shared after all, removed only while it is still as it was made
     * (`DriveAPI.removeFile`): someone in the folder may have saved to it, moved, renamed or shared it since it landed.
     * `folder`: where it was saved, never the folder a later listing shows it in. To its end whatever becomes of the task
     * that asks.
     */
    public func removeCopy(_ copy: Opened, whileOnly versionId: String, savedInto folder: String) async -> CopyRemoval {
        await Task {
            do {
                try await writing {
                    _ = try await familyTarget(copy.node.workspaceId)
                    try await sendingIntoFamily(copy.node.workspaceId)
                    // Not there any more: nothing is left of it. Only this request's answer says so, never one to the pull before it.
                    do {
                        try await api.removeFile(copy.id, whileOnly: versionId, savedInto: folder, workspaceId: copy.node.workspaceId)
                    } catch DriveAPIError.notFound {}
                }
            } catch DriveAPIError.stale {
                return .changed
            } catch {
                return .left
            }
            remove(copy.id, in: copy.node.workspaceId)
            return .gone
        }.value
    }

    /*
     * A file's bytes, as a new node under `parentId` or as a new version of
     * `replacing`. Chunks are read from the file one at a time, encrypted here
     * into a file of its own and PUT to the store; a thumbnail, when given, rides after the last chunk.
     */
    /* What an upload settles before its first byte: the node (new, or the one replaced), the sealed version, the server's upload. */
    private struct Begun {
        let workspaceId: String
        let uploadId: String
        let nodeId: String
        let parentId: String
        let nodeKey: Data
        /* The epoch that key is the file's at. */
        let keyEpoch: UInt64
        let content: Content
        let chunkCount: UInt64
        let chunkBytes: UInt64
        let plaintextSize: UInt64
        let urls: [Int: PartUrl]
        /* The metadata to show once it lands: a replacement's own, with the new size and date. */
        let final: NodeMetadata
        let replacing: Bool
        /* The version this upload publishes, as minted. */
        let versionId: String
        /* A tool's new version (the save path): what its name record says is kept, but for the photo value (`name`). */
        let keepName: Bool
        /* A tool's new version: the record that lands with it, and what it says. Nil where none is sent (`begin`), and `final` stands. */
        let name: LandingName?
        /* The photo value a tool's new version is owed, should it land without its record. */
        let owedPhoto: OwedPhoto?
        /* What a replacement's name record may be re-signed against once it lands (`Landing`). */
        let landing: Landing?
        let expiresAt: Date?
    }

    /*
     * A new version as begun: its own version id, and the name record it replaces (the metadata
     * version the file had). A completion answers with the node as it is when the answer is made,
     * which for a repeated completion (the first answer lost, or the app gone before it saved) may be
     * after another member renamed the file or put a newer version on it. The name record is
     * re-signed only while this version is current and the record is still the one replaced.
     */
    public struct Landing: Codable, Sendable, Equatable {
        public let versionId: String
        public let metadataVersion: UInt64
        public init(versionId: String, metadataVersion: UInt64) {
            self.versionId = versionId
            self.metadataVersion = metadataVersion
        }

        func holds(_ node: NodeView) -> Bool { node.currentVersion?.id == versionId && node.metadataVersion == metadataVersion }
    }

    /* A record put in with a version, and the metadata it seals. */
    struct LandingName {
        let sent: DriveAPI.CompletedName
        let metadata: NodeMetadata

        func holds(_ node: NodeView) -> Bool { node.metadataVersion == sent.metadataVersion + 1 && node.metadataEnvelope == sent.metadataEnvelope }
    }

    /*
     * Where an upload's bytes are read from: a file on disk, a result held in memory (the save
     * path, SaveRuns.swift), or an extracted file too large to hold, streamed as it is inflated
     * (EntryStream). The last two never touch the disk as plaintext.
     */
    enum PlainSource: Sendable {
        case file(URL)
        /* A copy the caller made, which nobody else can open any more. */
        case nameless(NamelessFile)
        case memory(Data, modified: Date)
        case stream(EntryStream, modified: Date)

        func facts() throws -> (size: UInt64, modified: Date) {
            switch self {
            case .file(let url):
                let onDisk = try FileManager.default.attributesOfItem(atPath: url.path)
                return ((onDisk[.size] as? NSNumber)?.uint64Value ?? 0, (onDisk[.modificationDate] as? Date) ?? Date())
            case .nameless(let file):
                return (file.size(), file.modified)
            case .memory(let data, let modified):
                return (UInt64(data.count), modified)
            case .stream(let stream, let modified):
                return (stream.size, modified)
            }
        }
    }

    /*
     * Reads a source's chunks: a file through one handle, kept open while the upload runs; a stream in order, as it comes.
     * One upload's own, read by it alone, one chunk at a time and each once, so that what was read is hashed on the way.
     */
    final class PlainReader: @unchecked Sendable {
        private let handle: FileHandle?
        private var nameless: NamelessFile?
        private let data: Data?
        private let stream: EntryStream?
        private var hash = SHA256()

        init(_ source: PlainSource) throws {
            switch source {
            case .file(let url): handle = try FileHandle(forReadingFrom: url); data = nil; stream = nil
            case .nameless(let file): handle = nil; data = nil; stream = nil; nameless = file
            case .memory(let bytes, _): handle = nil; data = bytes; stream = nil
            case .stream(let entry, _): handle = nil; data = nil; stream = entry
            }
        }

        func read(at offset: UInt64, length: UInt64) async throws -> Data {
            if let stream { return try await stream.read(at: offset, length: length) }
            return try take(at: offset, length: length)
        }

        private func take(at offset: UInt64, length: UInt64) throws -> Data {
            let bytes = try held(at: offset, length: length)
            hash.update(data: bytes)
            return bytes
        }

        /* Every byte once, for its hash alone. */
        func readThrough(each: () throws -> Void) throws {
            var offset: UInt64 = 0
            while true {
                try each()
                let read = try autoreleasepool { try UInt64(take(at: offset, length: 1 << 20).count) }
                if read == 0 { return }
                offset += read
            }
        }

        /* The SHA-256 of what was read, as a record has it. */
        var fingerprint: String { base64urlEncode(bytes: Data(hash.finalize())) }

        private func held(at offset: UInt64, length: UInt64) throws -> Data {
            if let data {
                let start = Int(min(offset, UInt64(data.count)))
                let end = Int(min(offset + length, UInt64(data.count)))
                return data.subdata(in: data.startIndex + start ..< data.startIndex + end)
            }
            if let nameless { return try nameless.readAt(offset: offset, length: length) }
            guard let handle else { return Data() }
            try handle.seek(toOffset: offset)
            // In its own pool: FileHandle hands back autoreleased data, which would otherwise pile up until the async
            // caller returns, the whole file in memory (fatal in Save to HushOS, whose limit is about 120 MB).
            return try autoreleasepool { try handle.read(upToCount: Int(length)) ?? Data() }
        }

        func close() { try? handle?.close() }
    }

    /*
     * `expected`: the version a new version must find current at begin; the replaced file's as
     * held unless the save path names the one its work started from.
     * `photo`: what `source`'s bytes say of themselves (PhotoValue.swift), sealed into the record.
     * `asking`: what one and the same upload is called at each of its looks, for the key number a look without room leaves (UnusedNumber).
     */
    private func begin(source: PlainSource, photo: PhotoSaid, name: String, mime: String?, parentId: String, replacing given: Opened?, thumbnailBytes: UInt32,
                       signing: (metadata: Signing, version: Signing), attributes: [String: String] = [:], waited: Bool = false,
                       moveOf: MoveSource? = nil, expected: String?? = nil, keepName: Bool = false, held: NodeRef? = nil,
                       drive: String? = nil, editSession: EditSessionSave? = nil, asking: String? = nil) async throws -> Begun {
        let unused = asking.flatMap { unusedNumbers.removeValue(forKey: $0) }
        var number: UnusedNumber?
        _ = try await loadWorkspace()
        var replacing = given
        // The folder the replaced file was written into, as the caller named it: taken before a family's look again
        // swaps in the row this vault holds now, which may already show the file moved (the request would then name
        // the folder it went to, and the version land there).
        let expectedParent = held?.nodeId ?? given?.node.parentId ?? parentId
        // The folder written into: `held`, a save run's checked destination, as the very row it names (workspace and all),
        // never looked up again by id (which answers with the own Drive's row first); else the folder its id resolves to, in `drive` when given.
        func destination() async throws -> Opened {
            guard let held else { return try await resolve(parentId, in: drive) }
            guard let row = opened[held] else { throw IdCollision() }
            return row
        }
        // The drive the parent (or the file replaced) lives in: a shared folder's is the granter's.
        let workspace: Target
        if let replacing { workspace = Target(workspaceId: replacing.node.workspaceId) } else { workspace = Target(workspaceId: try await destination().node.workspaceId) }
        let family = try await familyTarget(workspace.workspaceId)
        if family || waited {
            // Looked up afresh before a node or a content key is made: the folder (and the file replaced) as the server serves
            // them now, which a walk may have re-keyed since they were listed (the web's openNodes before every seal). In this
            // person's own drive, after waiting out a key change, which re-keyed them. A file replaced, in the folder it is in.
            try await lookAgain(given?.node.parentId ?? parentId, in: workspace.workspaceId)
            if let given {
                guard let fresh = opened[given.ref] else { throw notThere("This item no longer exists.") }
                // Looked up again, it is still the version the caller meant to replace, on the first try too: a newer one someone
                // saved since is never overwritten. Where the caller names the version itself, the server compares that one.
                if expected == nil, fresh.node.currentVersion?.id != given.node.currentVersion?.id { throw DriveAPIError.server(409, KeyChangeWait.versionMoved) }
                replacing = fresh
            }
        }
        let facts = try source.facts()
        let plaintextSize = facts.size
        let modified = ISO8601DateFormatter().string(from: facts.modified)
        let madeVersion = try mint(.version, in: workspace.workspaceId)
        let madeObject = try mint(.object, in: workspace.workspaceId)
        let (versionId, objectId) = (madeVersion.id, madeObject.id)
        let contentKey = try randomBytes(length: 32)
        let contentNonce = try randomBytes(length: 16)
        let photoValue = try self.photoValue(photo, contentKey: contentKey, workspaceId: workspace.workspaceId, objectId: objectId)

        let nodeId: String
        let nodeKey: Data
        var nodeInput: [String: Any]
        let final: NodeMetadata
        var landingName: LandingName?
        var owedPhoto: OwedPhoto?
        // A new node's key the ledger made: dropped unless the server takes the begin (the web's forgetNodeKey).
        var madeKey: String?
        var begunHere = false
        defer { if let madeKey, !begunHere { areaLedger.forgetNodeKey(workspaceId: workspace.workspaceId, nodeId: madeKey) } }
        if let replacing {
            // The replacement re-signs the record's name when it completes (see `complete`): without whom to trust, nothing is
            // sent. In a family folder that is the family's judgement, asked at completion.
            // A tool's new version (`keepName`) keeps the name it has: it isn't refused for want of whom to trust.
            if !family, !keepName { _ = try await changeSigners() }
            nodeId = replacing.id
            // In a family folder the file's key only as the ledger holds it rooted at the folder's current key (KEY_CHANGE_PENDING otherwise).
            if family {
                nodeKey = try await writableKey(of: replacing)
            } else {
                guard let key = self.nodeKey(of: replacing) else { throw notOpened() }
                nodeKey = key
            }
            let expectedVersion = expected ?? replacing.node.currentVersion?.id
            nodeInput = ["existing": true, "id": nodeId, "keyEpoch": replacing.node.keyEpoch,
                         "expectedVersionId": expectedVersion ?? NSNull()]
            // Every new version is held to the folder it was written into (a save’s checked `held`, else the folder the file is in): a
            // file moved away since, at begin or before completion, publishes nothing (stale, or conflicted with no version).
            // An editor's save and an ordinary replacement send the same, so the server can't tell them apart.
            nodeInput["expectedParentId"] = expectedParent
            // And every new version names an editing session (docs/editing-design.md section 6): an editor's own, with the
            // session's version it amends, else a fresh one, so only an amend (a session's later save) says it is an edit.
            nodeInput["editSessionId"] = editSession?.id ?? UUID().uuidString.lowercased()
            nodeInput["amends"] = editSession?.amends ?? NSNull()
            // A new version has a new size and date, and a photo value of its own; the sealed metadata says so too, as the lists
            // read it. A tool's has only the photo value replaced (docs/editing-design.md section 3): a place it took out of the
            // photo is not to stay in the file's record.
            let old = replacing.metadata
            let attributes = old.attributes.with(photo: photoValue)
            if keepName {
                final = old
                // It lands with the version, in one step. Not for a document's later save in a session (`amends`): the session's
                // first took the old value out, no document's says a place, and one saved every few seconds would get a record
                // each time. A picture's or a video's says a new one at each save, and one the save before is still owed goes with
                // this one. None where it isn't this person's to say.
                if await saysPhoto(replacing.node) != false, editSession?.amends == nil || photo.kind == .picture || photo.kind == .video
                    || !owedPhotos(to: replacing.node.ref).isEmpty {
                    let now = NodeMetadata(name: old.name, mime: old.mime, size: old.size, modified: old.modified, attributes: attributes)
                    let removed = takesOut(photo, of: replacing)
                    do {
                        // Not over a record this key doesn't open, whose name would be lost.
                        guard replacing.node.opens(under: nodeKey) else { throw DriveAPIError.stale(Self.changedSinceOpened) }
                        landingName = LandingName(sent: try await sealedName(of: replacing, as: now, key: nodeKey, family: family), metadata: now)
                    } catch {
                        // What the person took out of the photo would stay in the record: nothing is sent. Any other version goes
                        // without its record, which follows (`payOwedPhotos`).
                        try Task.checkCancellation()
                        if removed {
                            switch error {
                            case DriveAPIError.server(503, _), DriveAPIError.transport: throw SaveUnchecked()
                            default: throw error
                            }
                        }
                    }
                    // A server that leaves the record out is made good for as well, where something was taken out.
                    if removed || landingName == nil {
                        owedPhoto = OwedPhoto(workspaceId: workspace.workspaceId, nodeId: nodeId, versionId: versionId, value: photoValue, at: photoNow())
                    }
                }
            } else {
                final = NodeMetadata(name: old.name, mime: mime ?? old.mime, size: plaintextSize, modified: modified, attributes: attributes)
            }
        } else {
            let parent = try await destination()
            // The folder's key as the ledger holds it, before anything is asked of the server: a key change that hasn't
            // reached the folder is a wait (KEY_CHANGE_PENDING), not an epoch allocated for nothing.
            if family { _ = try areaLedger.writableNodeKey(workspaceId: workspace.workspaceId, nodeId: parent.id) }
            let drawn = try await newNumber(in: parent, family: family, unused: unused)
            number = drawn
            let keyEpoch = drawn.number
            let made = try mint(.node, in: workspace.workspaceId)
            nodeId = made.id
            let wrapped: Data
            (nodeKey, wrapped) = try await newKey(nodeId, under: parent, keyEpoch: keyEpoch, family: family)
            madeKey = family ? nodeId : nil
            final = NodeMetadata(name: try checkName(name: name), mime: mime, size: plaintextSize, modified: modified,
                                 attributes: attributes.with(photo: photoValue))
            let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: workspace.workspaceId, nodeId: nodeId, metadataVersion: 1), nodeKey: nodeKey, metadata: final)
            nodeInput = ["existing": false, "id": nodeId, "idSeed": made.seed, "parentId": parent.id, "keyEpoch": keyEpoch,
                         "parentKeyEpoch": parent.node.keyEpoch, "keyEnvelope": base64urlEncode(bytes: wrapped),
                         "metadataEnvelope": base64urlEncode(bytes: sealed),
                         "metadataSignature": try await signMetadata(workspaceId: workspace.workspaceId, nodeId: nodeId, kind: .file, version: 1, envelope: sealed,
                                                                     signing: signing.metadata)]
        }

        let version = try versionSeal(
            ctx: VersionContext(workspaceId: workspace.workspaceId, nodeId: nodeId, versionId: versionId, objectId: objectId),
            nodeKey: nodeKey, contentKey: contentKey, plaintextSize: plaintextSize, thumbnailBytes: thumbnailBytes
        )
        // Suite 3: the object is padded to a Padmé bucket, so its size says the file's only to within a few percent.
        let suite = HushOSCore.contentSuite()
        let content = Content(
            workspaceId: workspace.workspaceId, objectId: objectId, suite: suite, key: contentKey, nonce: contentNonce,
            plaintextSize: plaintextSize, thumbnailBytes: thumbnailBytes
        )
        let layout = try contentLayout(suite: suite, plaintextSize: plaintextSize, thumbnailBytes: thumbnailBytes)
        let versionSignature = try await signVersion(workspaceId: workspace.workspaceId, nodeId: nodeId, versionId: versionId, objectId: objectId,
                                                     suite: suite, envelope: version.envelope, signing: signing.version)
        try await sendingIntoFamily(workspace.workspaceId)
        var body: [String: Any] = [
            "node": nodeInput, "versionId": versionId, "versionIdSeed": madeVersion.seed, "objectId": objectId, "objectIdSeed": madeObject.seed,
            "contentKeyEnvelope": base64urlEncode(bytes: version.envelope), "keyId": base64urlEncode(bytes: try historyKeyId(key: nodeKey)),
            "versionSignature": versionSignature,
            "contentNonce": base64urlEncode(bytes: contentNonce),
            "contentSuite": Int(suite), "chunkCount": Int(layout.chunkCount), "ciphertextSize": String(layout.ciphertextSize),
        ]
        // A move: the server deletes the source when this completes, in the same transaction (packages/db `moveSourceAtBegin`).
        if let moveOf { body["moveOf"] = moveOf.wire }
        let begun: UploadBegun
        do { begun = try await api.beginUpload(workspaceId: workspace.workspaceId, body: body) } catch let full as MakingRoom {
            if let asking, let number { unusedNumbers[asking] = number }
            throw full
        }
        begunHere = true
        if let mark = WriteMarks.upload { WriteMarks.event(.begun, mark) }
        var urls: [Int: PartUrl] = [:]
        for part in begun.parts { urls[part.partNumber] = part }
        return Begun(
            workspaceId: workspace.workspaceId, uploadId: begun.upload.id, nodeId: nodeId, parentId: parentId, nodeKey: nodeKey, keyEpoch: replacing?.node.keyEpoch ?? 1,
            content: content, chunkCount: layout.chunkCount, chunkBytes: layout.chunkBytes, plaintextSize: plaintextSize,
            urls: urls, final: final, replacing: replacing != nil, versionId: versionId, keepName: keepName, name: landingName, owedPhoto: owedPhoto,
            landing: replacing.map { Landing(versionId: versionId, metadataVersion: $0.node.metadataVersion) },
            expiresAt: parseDate(begun.upload.expiresAt)
        )
    }

    /*
     * One part, sealed into `url`: the chunk's ciphertext, and on the last the thumbnail trailer. In pieces, for a Files extension
     * can't hold a chunk (SealedChunk). A part is sealed once and sent from its file, however often: sealed again from a source that
     * changed meanwhile, two plaintexts would share a nonce. One that couldn't be sealed whole leaves nothing at `url`. `asking`:
     * thrown where it may no longer be, before anything is read and between what is read and its sealing (`BackupMay`).
     */
    func sealPart(_ content: Content, of chunks: (count: UInt64, bytes: UInt64), index: UInt64, from reader: PlainReader, thumbnail: Data?, into url: URL, asking: @Sendable () throws -> Void) async throws {
        try asking()
        let length = chunkLength(plaintextSize: content.plaintextSize, index: index)
        let sealer = try ChunkSealer(content: content, index: index)
        try Data().write(to: url)
        do {
            let file = try FileHandle(forWritingTo: url)
            defer { try? file.close() }
            var at: UInt64 = 0
            // Once for a chunk of padding alone too: a stream says then whether it ended well.
            repeat {
                try Task.checkCancellation()
                let count = min(UInt64(SealedChunk.piece), length - at)
                let piece = try await reader.read(at: index * chunks.bytes + at, length: count)
                if UInt64(piece.count) != count { throw DriveAPIError.server(500, "The file changed while uploading.") }
                try asking()
                try file.write(contentsOf: try sealer.seal(piece: piece))
                at += count
            } while at < length
            while case let more = try sealer.rest(), !more.isEmpty { try file.write(contentsOf: more) }
            if index == chunks.count - 1, let thumbnail, content.thumbnailBytes > 0 {
                try asking()
                try file.write(contentsOf: try thumbnailEncrypt(content: content, thumbnail: thumbnail))
            }
            // Here it can say that something wasn't written after all.
            try file.close()
        } catch {
            try? FileManager.default.removeItem(at: url)
            throw error
        }
    }

    /*
     * Seals the file `source` is into `directory`, a `part-N` each, and answers the address of every one. `fingerprint`: the hash of
     * the bytes its record speaks of; others are SourceChanged. Outside the write's turn, for it is long.
     */
    func sealParts(of source: PlainSource, fingerprint: String?, as content: Content, chunks: (count: UInt64, bytes: UInt64), thumbnail: Data?, into directory: URL,
                   uploadId: String, urls begun: [Int: String], asking: @Sendable () throws -> Void) async throws -> [Int: String] {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let handle = try PlainReader(source)
        defer { handle.close() }
        var urls = begun
        try await outsideWriteTurn {
            for index in 0 ..< chunks.count {
                try Task.checkCancellation()
                try await sealPart(content, of: chunks, index: index, from: handle, thumbnail: thumbnail, into: directory.appendingPathComponent("part-\(index + 1)"), asking: asking)
            }
            if let fingerprint, handle.fingerprint != fingerprint { throw SourceChanged() }
            var from = urls.count + 1
            while from <= Int(chunks.count) {
                let more = try await api.partUrls(uploadId: uploadId, workspaceId: content.workspaceId, from: from, count: 64)
                for part in more.parts { urls[part.partNumber] = part.url }
                from += max(more.parts.count, 1)
            }
        }
        return urls
    }

    /* Completes on the server with every part's ETag; a replacement's metadata is sealed again with its new size and date. */
    private func complete(uploadId: String, workspaceId: String, nodeId: String, parentId: String, replacing given: Bool,
                          final: NodeMetadata, nodeKey known: (key: Data, epoch: UInt64)?, etags: [Int: String], landing: Landing?, keepName: Bool = false,
                          name: LandingName? = nil, owedBefore: Set<String> = [], sent: DriveAPI.Dispatch? = nil) async throws -> Opened {
        // A tool's new version brings its name record along, or keeps the one there is: completed as a new file is, nothing to sign after.
        let replacing = given && !keepName
        // Built here, not passed in: a dictionary of Any made in this call can be handed to the API; a parameter could not.
        let parts: [[String: Any]] = etags.keys.sorted().map { ["partNumber": $0, "etag": etags[$0]!] }
        // A family folder's replacement is checked before the version goes live: the file's key as the ledger holds it and the
        // family's judgement of the name it carries over, so a key change or a refusal never leaves a version without its metadata.
        let family = replacing ? try await familyTarget(workspaceId) : false
        // A new file's completion is a write into the family too: never while its guard is owed (FamilyGuard.swift).
        if isFamilyWorkspace(workspaceId) { try await requireGuardKept(workspaceId) }
        var familyName: (key: Data, prior: Integrity)?
        if replacing, family {
            let item = try await resolve(nodeId)
            let key = if let known { known.key } else { try await writableKey(of: item) }
            familyName = (key, try await priorMetadata(of: item.node, family: true))
        }
        try await sendingIntoFamily(workspaceId)
        let completed = try await api.completeUpload(uploadId: uploadId, workspaceId: workspaceId, parts: parts, name: name?.sent, sent: sent)
        guard let node = completed.node else { throw DriveAPIError.server(500, "Upload completed without a node") }
        // The reply must name the item written, in its workspace (Android's checkWritten): another is never adopted under
        // this upload's key and name.
        guard node.id == nodeId, node.workspaceId == workspaceId else {
            throw DriveAPIError.server(502, "HushOS answered with a different item. Refresh to see what was saved.")
        }
        if replacing {
            // Another member renamed the file or put a newer version on it before this answer (a repeated completion): this
            // version landed, and their name record is theirs. Nothing is re-signed. An upload sealed before the landing was
            // kept (an older record) has nothing to check against and is re-signed as before.
            if let landing, !landing.holds(node) { throw UploadLanded(landed: Opened(node: node, metadata: final, nodeKey: nil)) }
            // The version is live from here: whatever refuses the name record now (a key change, a newer rename, no answer)
            // leaves an upload that landed, with its name to repair, never one to fail, abort or seal again.
            do {
                let ref = NodeRef(workspaceId: workspaceId, nodeId: nodeId)
                // The key with the epoch it is the file's at. One finished by another launch takes both from the row held, never a key
                // whose row went: the row read since may be a later key's.
                var held = known
                if held == nil {
                    if opened[ref] == nil { _ = try await resolve(nodeId) }
                    if let row = opened[ref], let key = familyName?.key ?? nodeKeys[ref] { held = (key, row.node.keyEpoch) }
                }
                guard let held else { throw notOpened() }
                // The name kept from the record as the server holds it now: vouched for again only if that verified.
                let prior: Integrity
                if let familyName { prior = familyName.prior } else { prior = try await priorMetadata(of: node, family: false) }
                return try await resignLanded(node, nodeKey: held.key, epoch: held.epoch, prior: prior, final: final)
            } catch {
                throw UploadLanded(published: Published(metadataVersion: node.metadataVersion, versionId: node.currentVersion?.id),
                                   landed: Opened(node: node, metadata: final, nodeKey: nil))
            }
        }
        // The file is on the server from here: a row this process won't keep now (its family let go of meanwhile) is an upload
        // that landed, never one that failed (for a move, its source is already deleted).
        if let known {
            // Another vault may have noted a newer version by now: only what this one took the place of is over, and its own note where it brought its record.
            if given, let landing { forget(name?.holds(node) == true ? owedBefore.union([landing.versionId]) : owedBefore, of: NodeRef(workspaceId: workspaceId, nodeId: nodeId)) }
            // A tool's new version under the record it brought. Otherwise the server left the one there: as this upload found it,
            // or changed by another device meanwhile, which is opened as it is served (its signature checked), never kept with
            // the name this upload began from.
            if let name, name.holds(node) {
                do { return try adopt(node, nodeKey: known.key, metadata: name.metadata, in: workspaceId) } catch {
                    throw UploadLanded(landed: Opened(node: node, metadata: name.metadata, nodeKey: nil))
                }
            }
            if given, keepName, let landing, node.metadataVersion != landing.metadataVersion {
                do {
                    _ = try await resolve(parentId)
                    return try open(node, replacing: true)
                } catch {
                    throw UploadLanded(landed: Opened(node: node, metadata: final, nodeKey: nil))
                }
            }
            do { return try adopt(node, nodeKey: known.key, metadata: final, in: workspaceId) } catch {
                throw UploadLanded(landed: Opened(node: node, metadata: final, nodeKey: nil))
            }
        }
        // Finished by another launch: the node key comes from the parent's, which the tree opens. The upload has landed
        // either way: a row that doesn't open here now is not an upload to fail, retry or abort.
        do {
            _ = try await resolve(parentId)
            return try open(node)
        } catch {
            throw UploadLanded(landed: Opened(node: node, metadata: final, nodeKey: nil))
        }
    }

    /*
     * `signing` is `.own` for what this person uploads; a copy that travels as an upload (into
     * another drive, or saved from a link or a share) passes the verdicts it is signed by, and its
     * source's `attributes`, and in `copied` what this account's own photo value said of that source (`ownPhoto`).
     * A new version keeps the replaced file's attributes whatever is passed. Never the photo value: that is always the new bytes'.
     * `moveOf`: the file this upload moves here from another of this person's workspaces, which the
     * server deletes as the upload completes (see `relocate`).
     * `room`: who waits while the server makes room for it; a file replaced is then still the version named here, or it is refused.
     * `ready`: waited for once every byte is at the server and nothing has landed; what it throws gives the upload up.
     */
    public func upload(
        fileURL: URL, name: String, mime: String?, in parentId: String, replacing: Opened?,
        thumbnail: Data? = nil, signing: (metadata: Signing, version: Signing) = (.own, .own), attributes: [String: String] = [:],
        copied: PhotoSaid? = nil, half: PhotoHalf? = nil, moveOf: MoveSource? = nil, room: RoomWait? = nil, progress: @Sendable (Double) -> Void = { _ in },
        ready: LivePhoto.Ready? = nil
    ) async throws -> Opened {
        try await onceRoom(room, into: parentId) {
            try await upload(source: .file(fileURL), name: name, mime: mime, in: parentId, replacing: replacing, thumbnail: thumbnail,
                             signing: signing, attributes: attributes, copied: copied, half: half, moveOf: moveOf, ready: ready, progress: progress)
        }
    }

    /* The ids a result's upload was begun under, for its run's row (SaveRuns.swift). */
    public struct BegunIds: Sendable, Equatable {
        public let workspaceId: String
        public let uploadId: String
        public let nodeId: String
        /* The version this upload publishes, as minted: a completion answered from a listing may show a newer one by then. */
        public var versionId: String? = nil
    }

    /* `settles`: a completion no answer came to is asked again, as a move's is: the server answers it with the file as it landed. */
    func upload(
        source: PlainSource, name: String, mime: String?, in parentId: String, replacing: Opened?,
        thumbnail: Data?, signing: (metadata: Signing, version: Signing), attributes: [String: String], copied: PhotoSaid? = nil, half: PhotoHalf? = nil,
        moveOf: MoveSource?, expected: String?? = nil, keepName: Bool = false, onBegun: @Sendable (BegunIds) async throws -> Void = { _ in },
        ready: LivePhoto.Ready? = nil, onCompleting: @Sendable (String) async throws -> Void = { _ in }, progress: @Sendable (Double) -> Void, held: NodeRef? = nil,
        editSession: EditSessionSave? = nil, settles: Bool = false
    ) async throws -> Opened {
        return try await writing {
            func send(saying photo: PhotoSaid) async throws -> Opened {
                try await uploadOnce(source: source, photo: photo.as(half), name: name, mime: mime, in: parentId, replacing: replacing, thumbnail: thumbnail, signing: signing,
                                     attributes: attributes, moveOf: moveOf, expected: expected, keepName: keepName, onBegun: onBegun, ready: ready, onCompleting: onCompleting,
                                     progress: progress, held: held, editSession: editSession, settles: settles)
            }
            let photo = try await photoRead(of: source, name: name, mime: mime, copied: copied)
            do { return try await send(saying: photo) } catch is SourceChanged {
                return try await send(saying: photoUnread(name: name, mime: mime))
            }
        }
    }

    private func uploadOnce(
        source: PlainSource, photo: PhotoSaid, name: String, mime: String?, in parentId: String, replacing: Opened?,
        thumbnail: Data?, signing: (metadata: Signing, version: Signing), attributes: [String: String],
        moveOf: MoveSource?, expected: String??, keepName: Bool, onBegun: @Sendable (BegunIds) async throws -> Void, ready: LivePhoto.Ready?,
        onCompleting: @Sendable (String) async throws -> Void, progress: @Sendable (Double) -> Void, held: NodeRef?,
        editSession: EditSessionSave?, settles: Bool
    ) async throws -> Opened {
        let begun = try await begin(source: source, photo: photo, name: name, mime: mime, parentId: parentId, replacing: replacing,
                                    thumbnailBytes: UInt32(thumbnail?.count ?? 0), signing: signing, attributes: attributes, moveOf: moveOf,
                                    expected: expected, keepName: keepName, held: held, editSession: editSession)
        // A result's run writes these ids down first: if it can't, nothing is sent and the reservation goes.
        do {
            try await onBegun(BegunIds(workspaceId: begun.workspaceId, uploadId: begun.uploadId, nodeId: begun.nodeId, versionId: begun.versionId))
        } catch {
            await api.abortUpload(uploadId: begun.uploadId, workspaceId: begun.workspaceId)
            throw error
        }
        var urls = begun.urls
        let handle = try PlainReader(source)
        defer { handle.close() }
        var etags: [Int: String] = [:]
        do {
            // The parts, under the upload's own content key, outside the write's turn: a sync goes ahead meanwhile.
            try await outsideWriteTurn {
            for index in 0 ..< begun.chunkCount {
                try Task.checkCancellation()
                let partNumber = Int(index) + 1
                if urls[partNumber] == nil {
                    let more = try await api.partUrls(uploadId: begun.uploadId, workspaceId: begun.workspaceId, from: partNumber, count: 64)
                    for part in more.parts { urls[part.partNumber] = part }
                }
                guard let part = urls[partNumber], let url = URL(string: part.url) else {
                    throw DriveAPIError.server(500, "No URL for part \(partNumber)")
                }
                let sealed = AppGroup.temporary.appendingPathComponent("\(TemporaryCopies.partPrefix)\(UUID().uuidString)")
                defer { try? FileManager.default.removeItem(at: sealed) }
                try await sealPart(begun.content, of: (begun.chunkCount, begun.chunkBytes), index: index, from: handle, thumbnail: thumbnail, into: sealed, asking: {})
                // A part the network dropped is sent again; an expired address is fetched fresh first.
                var partURL = url
                let etag = try await Resumable.run(sleep: retryPause, onExpired: {
                    let more = try await api.partUrls(uploadId: begun.uploadId, workspaceId: begun.workspaceId, from: partNumber, count: 64)
                    for part in more.parts { urls[part.partNumber] = part }
                    if let fresh = urls[partNumber].flatMap({ URL(string: $0.url) }) { partURL = fresh }
                }) {
                    try await api.putPart(partURL, file: sealed)
                }
                etags[partNumber] = etag
                progress(FileProgress.fraction(size: begun.plaintextSize, through: index + 1))
            }
            }
            if let read = photo.fingerprint, handle.fingerprint != read { throw SourceChanged() }
            // Outside the turn too: what it waits for may be another upload of this vault.
            if let ready { try await outsideWriteTurn { try await ready() } }
            // A sync that broke off meanwhile left the own drive's rows behind the server: brought up to date as patiently as
            // a part is sent, before the completion, which is refused otherwise with every byte already in the store.
            if begun.workspaceId.lowercased() == shownWorkspace?.workspaceId.lowercased() {
                try await Resumable.run(sleep: { seconds in try await outsideWriteTurn { try await retryPause(seconds) } }) {
                    try await catchUpBeforeWriting()
                }
            }
        } catch {
            await api.abortUpload(uploadId: begun.uploadId, workspaceId: begun.workspaceId)
            throw error
        }
        let file = NodeRef(workspaceId: begun.workspaceId, nodeId: begun.nodeId)
        // What this version takes the place of once it lands, taken before it can.
        let owedBefore = begun.keepName ? Set(owedPhotos(to: file).map(\.versionId)) : []
        func neverLands() { if let owed = begun.owedPhoto { forget([owed.versionId], of: file) } }
        // Its completion goes out from here: what a save run's clean-up may then find landed. A run that stopped
        // meanwhile refuses it: nothing is completed, and the reservation and the note go.
        do {
            // On record before it can land, so an app that ends right after still pays it. Where the disk refuses the note,
            // nothing lands: the record would go on speaking of the bytes before, and nobody would know.
            if var owed = begun.owedPhoto {
                owed.upload = begun.uploadId
                try owe(owed)
            }
            try await onCompleting(begun.uploadId)
        } catch {
            neverLands()
            await api.abortUpload(uploadId: begun.uploadId, workspaceId: begun.workspaceId)
            throw error
        }
        // The last completion, and whether one that went out wasn't answered by the server itself: that one may have landed.
        var sent = DriveAPI.Dispatch(), inDoubt = false
        do {
            // A move's completion is asked again when no answer came: the server may have deleted the source already, and a
            // repeated completion is answered with the node as it landed. Taken for a failure, the move would say it failed.
            var attempt = 0
            while true {
                sent = DriveAPI.Dispatch()
                do {
                    return try await complete(uploadId: begun.uploadId, workspaceId: begun.workspaceId, nodeId: begun.nodeId, parentId: begun.parentId,
                                              replacing: begun.replacing, final: begun.final, nodeKey: (begun.nodeKey, begun.keyEpoch), etags: etags, landing: begun.landing,
                                              keepName: begun.keepName, name: begun.name, owedBefore: owedBefore, sent: sent)
                } catch DriveAPIError.transport(let why) {
                    attempt += 1
                    if sent.went { inDoubt = true }
                    guard moveOf != nil || settles, attempt < 4 else { throw DriveAPIError.transport(why) }
                    try await retryPause(Double(attempt))
                }
            }
        } catch let landed as UploadLanded {
            // Here and now there is no queue to come back: the name is repaired once if it can be, and the item is
            // answered as the server holds it (a caller such as Files must never take a landed version for a failure and
            // send it again). Only a row that can't be looked up at all is thrown, still as landed.
            return try await repairOnce(landed, nodeId: begun.nodeId, parentId: begun.parentId, in: begun.workspaceId, final: begun.final)
        } catch {
            // Refused because this person may no longer write there: what it reserved is the folder owner's room, let go now
            // rather than when it expires. Not a family manager's pause (`held`): nothing ended.
            // Its note goes only where it can't land: nothing went out, the server says that it let go of the upload, or the server
            // itself refused each one and has no such upload. One that landed, is finishing or can't be asked about keeps it.
            if sent.went, !sent.refused { inDoubt = true }
            let ended = switch error { case DriveAPIError.forbidden, DriveAPIError.notFound: true; default: false }
            if ended || begun.owedPhoto != nil && (!sent.went || Self.refusesUpload(error)) {
                let fate = await api.abortUploadFate(uploadId: begun.uploadId, workspaceId: begun.workspaceId)
                if !inDoubt, !sent.went { neverLands() } else { aborted(begun.uploadId, fate, refused: !inDoubt) }
            }
            throw error
        }
    }

    /* The server's own no to a completion, which made no version of it. Never a family manager's pause: nothing ended, and it may land after. */
    private static func refusesUpload(_ error: any Error) -> Bool {
        switch error {
        case DriveAPIError.forbidden, DriveAPIError.notFound, DriveAPIError.trashed, DriveAPIError.rotating, DriveAPIError.stale, DriveAPIError.conflicted: true
        case DriveAPIError.server(let status, _): (400 ..< 500).contains(status) && ![403, 408, 429].contains(status)
        default: error is AmendRefused
        }
    }

    /*
     * A result a tool or an editor produced (the save path, SaveRuns.swift), uploaded from memory: its
     * plaintext is never written to disk, and nothing keeps it to resume. As a new version
     * (`replacing`) it never becomes a conflict copy: unless `startedFrom` is still the file's current
     * version on the server, at begin and at completion, it throws `SaveStale` naming the version current
     * now, its reservation released. `editSession`: an editor's session and the session's own version this
     * save amends (docs/editing-design.md section 3).
     */
    public func uploadResult(
        _ bytes: Data, name: String, mime: String?, in parentId: String, replacing: Opened?, startedFrom: String?,
        thumbnail: Data? = nil, signing: (metadata: Signing, version: Signing), attributes: [String: String] = [:], modified: Date = Date(),
        onBegun: @escaping @Sendable (BegunIds) async throws -> Void = { _ in }, onCompleting: @escaping @Sendable (String) async throws -> Void = { _ in },
        progress: @Sendable (Double) -> Void = { _ in }, held: NodeRef? = nil, editSession: EditSessionSave? = nil
    ) async throws -> Opened {
        try await uploadProduced(.memory(bytes, modified: modified), name: name, mime: mime, in: parentId, replacing: replacing, startedFrom: startedFrom,
                                 thumbnail: thumbnail, signing: signing, attributes: attributes, onBegun: onBegun, onCompleting: onCompleting,
                                 progress: progress, held: held, editSession: editSession)
    }

    /*
     * A new file a tool streams as it makes it (an extracted file too large to hold, EntryStream), uploaded as a result is:
     * sealed and sent a chunk at a time as it comes, never held whole, never written to disk. Its begin declares the stream's
     * size; a stream that fails or ends short fails the upload, which is aborted (its reservation released) and never
     * completed. It can't be sealed afresh once read: a key change that would need that fails it (EntryStreamFailure.again).
     */
    public func uploadStreamed(
        _ stream: EntryStream, name: String, mime: String?, in parentId: String, signing: (metadata: Signing, version: Signing),
        attributes: [String: String] = [:], modified: Date = Date(), onBegun: @escaping @Sendable (BegunIds) async throws -> Void = { _ in },
        onCompleting: @escaping @Sendable (String) async throws -> Void = { _ in }, progress: @Sendable (Double) -> Void = { _ in }, held: NodeRef? = nil
    ) async throws -> Opened {
        if stream.started { throw EntryStreamFailure.again }
        return try await uploadProduced(.stream(stream, modified: modified), name: name, mime: mime, in: parentId, replacing: nil, startedFrom: nil,
                                        thumbnail: nil, signing: signing, attributes: attributes, onBegun: onBegun, onCompleting: onCompleting,
                                        progress: progress, held: held)
    }

    private func uploadProduced(
        _ source: PlainSource, name: String, mime: String?, in parentId: String, replacing: Opened?, startedFrom: String?,
        thumbnail: Data?, signing: (metadata: Signing, version: Signing), attributes: [String: String],
        onBegun: @escaping @Sendable (BegunIds) async throws -> Void, onCompleting: @escaping @Sendable (String) async throws -> Void,
        progress: @Sendable (Double) -> Void, held: NodeRef?, editSession: EditSessionSave? = nil
    ) async throws -> Opened {
        // Whether `startedFrom` is still current is the server's to say, at begin and at completion: never this phone's row,
        // which may be behind a save it just made.
        let begun = BegunBox()
        do {
            return try await upload(source: source, name: name, mime: mime, in: parentId, replacing: replacing,
                                    thumbnail: thumbnail, signing: signing, attributes: attributes, moveOf: nil,
                                    expected: replacing == nil ? nil : .some(startedFrom), keepName: true,
                                    onBegun: { ids in begun.ids = ids; try await onBegun(ids) }, onCompleting: onCompleting, progress: progress,
                                    held: held, editSession: replacing == nil ? nil : editSession)
        } catch let landed as UploadLanded {
            // Completed on the server, though this process can't file its row now: a save that landed, answered with the
            // node the completion named and the record it was sealed with (Android's result path), never a failure that
            // would remove it.
            guard let item = landed.landed else { throw landed }
            return item
        } catch {
            let raced: Bool
            switch error {
            case DriveAPIError.stale: raced = replacing != nil
            case DriveAPIError.conflicted: raced = true
            default: raced = false
            }
            guard raced else { throw error }
            // Its reservation goes: a conflicted completion keeps it on the server until it expires. One the abort
            // didn't confirm released is named back (`unreleased`), and the run keeps its id until one does.
            var unreleased: String?
            if let ids = begun.ids {
                let fate = await api.abortUploadFate(uploadId: ids.uploadId, workspaceId: ids.workspaceId)
                if fate.unsettled { unreleased = ids.uploadId }
                // Where nobody answered the first time (`uploadOnce`), its note is still here.
                aborted(ids.uploadId, fate)
            }
            // A new file refused only because a key change reached its folder while it went up: sealed afresh.
            guard let replacing else { throw SaveRekeyed(unreleased: unreleased) }
            // As the server holds the file now: gone from its folder, or someone else's version current, is
            // stale (never a new file where it was); the same version is only its key having moved, sealed
            // afresh under the keys found (SaveRekeyed), as the queue does (FamilyUploads.finish).
            // From the server itself, never the catalogue, which may not have heard of another device's save yet.
            // The folder itself gone or in the trash: the file is gone from where it was saved too.
            let listed: [NodeView]
            do {
                listed = try await listChildren(of: parentId, in: replacing.node.workspaceId).children
            } catch DriveAPIError.trashed(_), DriveAPIError.notFound(_) {
                throw SaveStale(currentVersionId: nil, unreleased: unreleased)
            }
            guard let fresh = listed.first(where: { $0.id == replacing.id }) else { throw SaveStale(currentVersionId: nil, unreleased: unreleased) }
            let current = fresh.currentVersion?.id
            if current != startedFrom { throw SaveStale(currentVersionId: current, unreleased: unreleased) }
            throw SaveRekeyed(unreleased: unreleased)
        }
    }

    // MARK: - Uploads another process sends

    /*
     * An upload split for a background transfer: sealed here (the server's upload
     * begun, every part encrypted into `directory` as `part-N`), sent by whoever
     * holds the parts (the system's background session), finished here. No key is
     * kept between the two: parts are ciphertext, and finishing needs only ETags.
     */
    public struct SealedUpload: Codable, Sendable, Equatable {
        public let uploadId: String
        public let workspaceId: String
        public let nodeId: String
        public let parentId: String
        public let partCount: Int
        public let replacing: Bool
        /* The metadata to show once it lands (stored field by field: the core's type is not Codable). */
        public let name: String
        public let mime: String?
        public let size: UInt64?
        public let modified: String?
        /* The record's attributes, carried whole; nil for none (and for an upload stored before attributes). */
        public var attributes: [String: String]? = nil
        /* Presigned PUT addresses by part number; refreshed when they expire. */
        public var urls: [Int: String]
        /* A replacement's version and the name record it replaces (nil for a new file, or a record kept before it was stored). */
        public var landing: Landing? = nil
        /* Whether the upload was begun as the family's (under its ledger's keys): what its completion is gated against. */
        public var family: Bool? = nil
        /* When the server closes the upload if it hasn't landed (nil in a record kept before it was stored). */
        public var expiresAt: Date? = nil

        /* The record this upload seals when it lands, attributes and all. */
        var final: NodeMetadata { NodeMetadata(name: name, mime: mime, size: size, modified: modified, attributes: attributes ?? [:]) }
    }

    /*
     * `waiting`: how an upload waits out a key change (KeyChangeWait), into a family folder or this
     * person's own drive: the folder looked up again and the upload sealed afresh after each pause,
     * a family checked again between, until it goes or half an hour from `since` has passed. Nothing refused is sent
     * again: its envelopes were under keys the change replaces. Without it, the wait is an error.
     * `drive`: the one the folder is in, where the caller knows it. `again`: looked at before, maybe hours ago (MakingRoom), so what
     * it goes into is looked up anew. What its file says is kept between two looks.
     */
    public func sealUpload(fileURL: URL, name: String, mime: String?, in parentId: String, of drive: String? = nil, replacing: Opened?,
                           thumbnail: Data?, half: PhotoHalf? = nil, into directory: URL, again: Bool = false,
                           waiting: KeyChangeWait.Policy? = nil) async throws -> SealedUpload {
        return try await writing {
            let target: String
            if let replacing { target = replacing.node.workspaceId } else { target = try await resolve(parentId, in: drive).node.workspaceId }
            var since = waiting?.since
            var attempt = 0
            // Kept from one look to the next: a file waiting for a key change isn't read again at each pass.
            var photo: PhotoSaid
            if let read = photosRead[fileURL] { photo = read } else { photo = try await photoRead(of: .file(fileURL), name: name, mime: mime) }
            photosRead[fileURL] = photo
            while true {
                do {
                    let sealed = try await sealUploadOnce(fileURL: fileURL, photo: photo.as(half), name: name, mime: mime, in: parentId, of: drive, replacing: replacing,
                                                          thumbnail: thumbnail, into: directory, waited: again || since != nil)
                    photosRead[fileURL] = nil
                    QueuedFile.dropPreview(of: fileURL)
                    return sealed
                } catch is SourceChanged {
                    photo = photoUnread(name: name, mime: mime)
                    photosRead[fileURL] = photo
                } catch {
                    // In a family folder, or this person's own drive while a key change (another device's walk, or this one's)
                    // hasn't reached the folder or the file yet: the server's 409 `rotating`.
                    let family = isFamilyWorkspace(target)
                    guard let waiting, KeyChangeWait.meets(error, waited: again || since != nil) else { throw error }
                    let gaveUp = family ? KeyChangeWait.gaveUp : KeyChangeWait.gaveUpOwn
                    let start = since ?? waiting.now()
                    since = start
                    waiting.waiting(start)
                    if waiting.now().timeIntervalSince(start) >= KeyChangeWait.giveUp { throw DriveAPIError.server(409, gaveUp) }
                    attempt += 1
                    // The wait and the family's check without the write's turn: syncs, other writes and the walk that finishes
                    // the key change go on meanwhile. The next attempt takes it again, and looks the folder up afresh.
                    try await outsideWriteTurn {
                        try await waiting.pause(attempt)
                        if waiting.now().timeIntervalSince(start) >= KeyChangeWait.giveUp { throw DriveAPIError.server(409, gaveUp) }
                        // The family checked again: a walk's roster (the folder's next key) is accepted before the next look.
                        if family { await familyJudge?.recheck(target) }
                    }
                }
            }
        }
    }

    /* What one look at a queued upload came to: sealed, waiting for a key change since then, or for the server to make room. */
    public enum QueuedSeal: Sendable {
        case sealed(SealedUpload)
        case waits(since: Date)
        case makingRoom(MakingRoom)
    }

    /*
     * One look at a queued upload into this person's own drive, and no other: somebody's share may have a folder or a file of
     * the same id (what goes into a share is never queued). A key change that hasn't reached the folder or the file yet is
     * never waited out here: `waits` comes back at once, so the queue's other files go on, with nothing sealed and the
     * plaintext copy where it was. The queue keeps `since` and looks again at a later pass, which seals afresh under the keys
     * the folder has then; one still held half an hour after `since` is thrown as given up. One the server makes room for is looked at
     * again the same way, `again`, without an end.
     *
     * A replacement goes over one version alone, whatever comes meanwhile: `replacingVersionId`, the one the person chose, or for
     * a record that names none, the one its first look finds, which `goesOver` keeps on the record before anything is sent (it
     * throws when it can't). A newer one refuses it.
     */
    public func sealQueued(fileURL: URL, name: String, mime: String?, in parentId: String, replacingId: String?, replacingVersionId version: String?,
                           goesOver: @Sendable (String) async throws -> Void, thumbnail: Data?, half: PhotoHalf? = nil, into directory: URL, since: Date?, again: Bool = false,
                           now: @escaping @Sendable () -> Date = { Date() }) async throws -> QueuedSeal {
        struct NextPass: Error {}
        let mine = try await workspaceId()
        var replacing: Opened?
        if let replacingId {
            let found: Opened
            // As the server has it now: after a wait, when it goes over no version yet (this look's is kept for good), or when the
            // row held here is at another version than that one (this phone may be the one behind). No row held: one look too,
            // never two, or a version saved between them would be taken for the one to replace.
            let ref = NodeRef(workspaceId: mine, nodeId: replacingId), held = opened[ref]
            if let held, since == nil, !again, let version, held.node.currentVersion?.id == version {
                found = held
            } else {
                // Where it was last, and where it was chosen: where an id was last seen says no drive.
                do { found = try await servedNow(ref, in: held.map(\.node.parentId) ?? lastSeen(replacingId), or: parentId) } catch let shut as RowShut {
                    // It doesn't open as it is served, while a key change is on its way through: looked at again as long as that is.
                    guard let since = since ?? (again ? now() : nil) else { throw shut.reason }
                    guard now().timeIntervalSince(since) < KeyChangeWait.giveUp else { throw DriveAPIError.server(409, KeyChangeWait.gaveUpOwn) }
                    return .waits(since: since)
                }
            }
            if let version {
                if found.node.currentVersion?.id != version { throw DriveAPIError.server(409, KeyChangeWait.versionMoved) }
            } else if let first = found.node.currentVersion?.id {
                try await goesOver(first)
            }
            replacing = found
        }
        let began = KeyChangeWait.Began(since)
        do {
            return .sealed(try await sealUpload(fileURL: fileURL, name: name, mime: mime, in: parentId, of: mine, replacing: replacing, thumbnail: thumbnail, half: half, into: directory, again: again,
                                                waiting: .init(since: since, pause: { _ in throw NextPass() }, waiting: { began.set($0) }, now: now)))
        } catch is NextPass {
            return .waits(since: began.value ?? now())
        } catch let full as MakingRoom {
            return .makingRoom(full)
        }
    }

    /* A row the server lists that doesn't open here, and why. */
    private struct RowShut: Error { let reason: any Error }

    /*
     * `item`, of this person's own drive, as the server serves it now, never the row held here: in `last`, or in the folder it
     * was `chosen` in, else where the change feed has it since (another device moved it), at the version the feed says. Outside a
     * write's turn, which the feed waits for. `RowShut` when it is listed and doesn't open, whatever older row of it is held.
     */
    private func servedNow(_ item: NodeRef, in last: String?, or chosen: String) async throws -> Opened {
        func listed(in folder: String?) async throws -> Opened? {
            guard let folder else { return nil }
            let found: OpenedListing
            do { found = try await openListing(of: folder, in: item.workspaceId) } catch DriveAPIError.notFound { return nil } catch DriveAPIError.trashed { return nil }
            guard let row = found.listing.children.first(where: { $0.ref == item }) else { return nil }
            // The row just served, or a newer one the feed brought since.
            if let held = opened[row.ref], held.node == row || row.isOlder(than: held.node) { return held }
            do { _ = try open(row, replacing: true) } catch { throw RowShut(reason: error) }
            throw RowShut(reason: DriveAPIError.stale(Self.changedSinceOpened))
        }
        if let here = try await listed(in: last) { return here }
        if last != chosen, let here = try await listed(in: chosen) { return here }
        // What the feed changed is still a screen's to be told: owed to the next sync, whose answer is shown.
        if let changed = try await sync() { catalogueOwed.formUnion(changed) }
        if let moved = opened[item]?.node, moved.parentId != last, let there = try await listed(in: moved.parentId) {
            if there.node.currentVersion?.id != moved.currentVersion?.id { throw DriveAPIError.server(409, KeyChangeWait.versionMoved) }
            return there
        }
        throw notThere("This item no longer exists.")
    }

    private func sealUploadOnce(fileURL: URL, photo: PhotoSaid, name: String, mime: String?, in parentId: String, of drive: String?, replacing: Opened?,
                                thumbnail: Data?, into directory: URL, waited: Bool) async throws -> SealedUpload {
        let begun = try await begin(source: .file(fileURL), photo: photo, name: name, mime: mime, parentId: parentId, replacing: replacing,
                                    thumbnailBytes: UInt32(thumbnail?.count ?? 0), signing: (.own, .own), waited: waited, drive: drive, asking: "upload \(fileURL.path)")
        do {
            // Sealed to disk under the upload's own content key, with the parts' addresses.
            // It has all it needs by now, so the app locking meanwhile doesn't stop it.
            let urls = try await SessionCalls.$outlasts.withValue(true) {
                try await sealParts(of: .file(fileURL), fingerprint: photo.fingerprint, as: begun.content, chunks: (begun.chunkCount, begun.chunkBytes),
                                    thumbnail: thumbnail, into: directory, uploadId: begun.uploadId, urls: begun.urls.mapValues(\.url), asking: {})
            }
            return SealedUpload(
                uploadId: begun.uploadId, workspaceId: begun.workspaceId, nodeId: begun.nodeId, parentId: begun.parentId,
                partCount: Int(begun.chunkCount), replacing: begun.replacing,
                name: begun.final.name, mime: begun.final.mime, size: begun.final.size, modified: begun.final.modified,
                attributes: begun.final.attributes.isEmpty ? nil : begun.final.attributes,
                urls: urls, landing: begun.landing, family: WriteIntent.decision(begun.workspaceId),
                expiresAt: begun.expiresAt
            )
        } catch {
            await api.abortUpload(uploadId: begun.uploadId, workspaceId: begun.workspaceId)
            throw error
        }
    }

    /*
     * With fresh addresses for `parts`, whose address expired, and the end the server gives the upload for asking: past
     * a kept end that is over, one somebody cancelled would be taken for expired and sent again (UploadSetback.closed).
     */
    public func readdressed(_ sealed: SealedUpload, parts: [Int]) async throws -> SealedUpload {
        var sealed = sealed, fresh: Set<Int> = []
        for part in parts.sorted() where !fresh.contains(part) {
            let more = try await api.partUrls(uploadId: sealed.uploadId, workspaceId: sealed.workspaceId, from: part, count: 64)
            for url in more.parts {
                sealed.urls[url.partNumber] = url.url
                fresh.insert(url.partNumber)
            }
            if let end = parseDate(more.uploadExpiresAt) { sealed.expiresAt = end }
        }
        return sealed
    }

    public func finishUpload(_ sealed: SealedUpload, etags: [Int: String]) async throws -> Opened {
        return try await writing {
            // Completed as it was begun: a share's or this account's upload into a folder proven a family's since is refused.
            // One queued by an earlier version says nothing, and is judged by its folder now.
            WriteIntent.record(sealed.workspaceId, family: sealed.family ?? isFamilyWorkspace(sealed.workspaceId))
            do {
                return try await complete(uploadId: sealed.uploadId, workspaceId: sealed.workspaceId, nodeId: sealed.nodeId, parentId: sealed.parentId,
                                          replacing: sealed.replacing,
                                          final: sealed.final, nodeKey: nil, etags: etags, landing: sealed.landing)
            } catch let landed as UploadLanded where landed.published != nil && !isFamilyWorkspace(sealed.workspaceId) {
                // A family's queue repairs the name for as long as it takes (`FamilyUploads`); any other has only this.
                return try await repairOnce(landed, nodeId: sealed.nodeId, parentId: sealed.parentId, in: sealed.workspaceId, final: sealed.final)
            }
        }
    }

    /*
     * A new file of the own drive finished while the app is locked: the session alone does it, since every byte is at the server and
     * nothing is signed after. Its row is read after the unlock.
     */
    public func finishLocked(_ sealed: SealedUpload, etags: [Int: String]) async throws {
        let parts: [[String: Any]] = etags.keys.sorted().map { ["partNumber": $0, "etag": etags[$0]!] }
        let completed = try await api.completeUpload(uploadId: sealed.uploadId, workspaceId: sealed.workspaceId, parts: parts, name: nil, sent: nil)
        guard let node = completed.node, node.id == sealed.nodeId, node.workspaceId == sealed.workspaceId else {
            throw DriveAPIError.server(502, "HushOS answered with a different item. Refresh to see what was saved.")
        }
    }

    /*
     * The file as it is after an upload that landed without its name: its folder is listed first, since what is held here is the
     * file from before, and a key change since may be why the name was refused. Thrown on when its row can't be looked up at all.
     */
    private func repairOnce(_ landed: UploadLanded, nodeId: String, parentId: String, in workspaceId: String, final: NodeMetadata) async throws -> Opened {
        try? await lookAgain(parentId, in: workspaceId)
        if let published = landed.published { _ = try? await repairLanded(nodeId: nodeId, workspaceId: workspaceId, final: final, published: published) }
        guard let item = opened[NodeRef(workspaceId: workspaceId, nodeId: nodeId)] else { throw landed }
        return item
    }

    /* A new version as the server published it: its name record is repaired only while both are still these. */
    public struct Published: Codable, Sendable, Equatable {
        public let metadataVersion: UInt64
        public let versionId: String?
        public init(metadataVersion: UInt64, versionId: String?) {
            self.metadataVersion = metadataVersion
            self.versionId = versionId
        }
    }

    /*
     * The name record of a new version that went live while re-signing it was refused (`UploadLanded`),
     * sealed again with the new size and date through the same path, under the keys and the
     * judgement the item has now. Nothing is written once someone else changed the file or its name
     * since (their record is newer than this one would be): `false`.
     */
    @discardableResult
    public func repairLanded(_ sealed: SealedUpload, published: Published) async throws -> Bool {
        return try await writing {
            try await repairLanded(nodeId: sealed.nodeId, workspaceId: sealed.workspaceId,
                                   final: sealed.final, published: published)
        }
    }

    func repairLanded(nodeId: String, workspaceId: String, final: NodeMetadata, published: Published) async throws -> Bool {
        let item = try await resolve(nodeId)
        guard item.node.metadataVersion == published.metadataVersion, item.node.currentVersion?.id == published.versionId else { return false }
        let family = try await familyTarget(workspaceId)
        let ref = NodeRef(workspaceId: workspaceId, nodeId: nodeId)
        guard let nodeKey = family ? try await writableKey(of: item) : nodeKeys[ref] else { throw notOpened() }
        let prior = try await priorMetadata(of: item.node, family: family)
        _ = try await resignLanded(item.node, nodeKey: nodeKey, epoch: item.node.keyEpoch, prior: prior, final: final)
        return true
    }

    /* A new version's name record sealed again with its size and date, after the record it carries over. */
    private func resignLanded(_ node: NodeView, nodeKey: Data, epoch: UInt64, prior: Integrity, final: NodeMetadata) async throws -> Opened {
        // An answer that took its time (the first one lost) can name the file after a key change: a name under the key from before it
        // would open for nobody. It is left as it is, to be sealed again under the key the file has now (`repairLanded`).
        // The row's own key can't always be told: its folder has new keys too, not read yet, or it is in someone's share. Then the
        // key is still the file's only at the epoch it was held at, and only if it opens the name there is.
        let now = rowKey(node)
        if now.map({ $0 != nodeKey }) ?? (isFamilyWorkspace(node.workspaceId) || node.keyEpoch != epoch || !node.opens(under: nodeKey)) { throw DriveAPIError.stale(Self.changedSinceOpened) }
        let sealed = try metadataSeal(
            ctx: MetadataContext(workspaceId: node.workspaceId, nodeId: node.id, metadataVersion: node.metadataVersion + 1),
            nodeKey: nodeKey, metadata: final
        )
        let signature = try await signMetadata(workspaceId: node.workspaceId, nodeId: node.id, kind: .file, version: node.metadataVersion + 1, envelope: sealed,
                                               signing: .after(prior))
        try await sendingIntoFamily(node.workspaceId)
        let renamed = try await api.rename(nodeId: node.id, workspaceId: node.workspaceId, metadataVersion: node.metadataVersion, keyEpoch: node.keyEpoch,
                                           metadataEnvelope: base64urlEncode(bytes: sealed), metadataSignature: signature, changeSeq: seen(node, under: nodeKey))
        return try adopt(renamed.keeping(node.currentVersion), nodeKey: nodeKey, metadata: final, in: node.workspaceId)
    }

    public func abortUpload(_ sealed: SealedUpload) async {
        await api.abortUpload(uploadId: sealed.uploadId, workspaceId: sealed.workspaceId)
    }

    // MARK: - Changes

    public struct Changes: Sendable {
        public let updated: [Opened]
        public let deleted: [String]
        public let nextCursor: Int
        public let hasMore: Bool
    }

    /* The workspace's change feed since `cursor`: nodes to update (opened) and ids that are gone; nil means resync. */
    public func changes(since cursor: Int) async throws -> Changes? {
        let workspace = try await loadWorkspace()
        let workspaceId = workspace.workspaceId
        let feed = try await ownChanges(workspace.workspaceId, since: cursor)
        if feed.resync { return nil }
        var updated: [Opened] = []
        var deleted: [String] = []
        // A folder that can't be listed answers for what its feed row says is in it as a family's does (`familyChanges`): at once when
        // this batch says the folder went, else only when the same row fails again on the retry.
        let goneHere = Self.goneHere(feed)
        var unsettled = false
        // The folders known to be gone, not made sure of again for each row in them.
        var went = goneHere
        for change in feed.changes {
            switch change.kind {
            case "node":
                guard let node = change.node else { continue }
                forget(node.id)
                if node.trashedAt != nil {
                    deleted.append(node.id)
                    continue
                }
                if let parent = node.parentId { rememberParent(node.id, parent: parent) }
                let folder = (node.parentId ?? node.id).lowercased()
                do {
                    let found = went.contains(folder) ? try await listedNow(node.id) : try await surely(in: workspaceId) { try await listedNow(node.id) }
                    // Not in the folder the feed names (moved or trashed since the feed was read): no verdict, and the batch
                    // fails so Files asks again from the same cursor, where the node's newer row names where it is now.
                    guard found.listed else { throw Self.catchingUp }
                    // Listed without a row: itself no longer openable here, it leaves the Files location.
                    if let row = found.row { updated.append(row) } else { deleted.append(node.id) }
                } catch where DiskSaver<Vault>.gone(error) {
                    went.insert(folder)
                    if settles(node, goneHere) { deleted.append(node.id) } else { unsettled = true }
                } catch where Damage.explains(error) {
                    // Its folder is what doesn't open, which says nothing about the node: nothing is answered for it. The folder's
                    // own row takes the folder out of the location, and one that opens again is listed again, whole.
                }
                // Anything else (no network, a busy server, keys mid-rotation, an ended session) is no verdict on
                // the node: it fails the batch and Files asks again, rather than deleting the item there.
            case "tombstone":
                if let id = change.nodeId {
                    deleted.append(id)
                    remove(id, in: workspaceId)
                }
            default:
                break
            }
        }
        if unsettled { throw Self.catchingUp }
        feedSuspects = feedSuspects.filter { $0.key.workspaceId != workspaceId.lowercased() }
        return Changes(updated: updated, deleted: deleted, nextCursor: feed.nextCursor, hasMore: feed.hasMore)
    }

    private static let catchingUp = DriveAPIError.transport("HushOS is catching up with a change. Try again.")

    /* Folders a batch itself says are gone (trashed rows, tombstones): what's in them goes with them, at once. */
    private static func goneHere(_ feed: ChangeFeed) -> Set<String> {
        Set(feed.changes.compactMap { change -> String? in
            if change.kind == "tombstone" { return change.nodeId?.lowercased() }
            return change.node?.trashedAt != nil ? change.node?.id.lowercased() : nil
        })
    }

    /*
     * The folder a live row names couldn't be listed (gone or trashed). A verdict on the row only when the folder's own row says it
     * went in this batch, or when the same row fails again on the retry (nothing moved it since): never for a row that
     * moved out between the feed and the listing, which the retried feed reads from its new folder. Noted until a batch succeeds.
     */
    private func settles(_ node: NodeView, _ goneHere: Set<String>) -> Bool {
        let folder = (node.parentId ?? node.id).lowercased()
        let row = "\(node.changeSeq ?? -1):\(folder)"
        if goneHere.contains(folder) || feedSuspects[node.ref] == row { return true }
        feedSuspects[node.ref] = row
        return false
    }

    /*
     * A family folder's change feed since `cursor`, as `changes(since:)` reads the own drive's: every
     * row opened in `workspaceId` (by listing the folder it is in now, through the family's ledger),
     * never looked up by id alone. Nil means start over.
     */
    func familyChanges(in workspaceId: String, since cursor: Int) async throws -> Changes? {
        let gate = copyGate(familyWorkspace: workspaceId)
        let feed = try await api.changes(workspaceId: workspaceId, since: cursor)
        if feed.resync { return nil }
        var updated: [Opened] = []
        var deleted: [String] = []
        // Each folder listed once per batch, its rows or its error kept: siblings changed together (a bulk upload, a
        // re-key) are read from the one listing rather than each listing their folder again.
        var listings: [String: Result<FolderRows, Error>] = [:]
        // A row met for the first time under a folder that couldn't be listed: the rest of the batch is still read (every such
        // row is noted at once), and then the batch fails, so a retry decides them all together.
        var unsettled = false
        let goneHere = Self.goneHere(feed)
        for change in feed.changes {
            switch change.kind {
            case "node":
                guard let node = change.node, node.ref.workspaceId == workspaceId.lowercased() else { continue }
                if node.trashedAt != nil {
                    opened[node.ref] = nil
                    deleted.append(node.id)
                    continue
                }
                // Let go of while the feed, or a listing of the batch, was asked: nothing of it goes back in the index on disk.
                if let parent = node.parentId, (try? gate.check()) != nil { rememberParent(node.id, parent: parent) }
                let folder = node.parentId ?? node.id
                if listings[folder] == nil {
                    do {
                        // As in `changes(since:)`: of a family folder it refuses, the server says of everything in it that it is gone.
                        let listing = try await surely(inFamily: workspaceId, at: feed.nextCursor) { try await listChildren(of: folder, in: workspaceId) }
                        var rows = FolderRows()
                        for row in [listing.folder] + listing.ancestors + listing.children {
                            rows.listed.insert(row.ref)
                            if let held = opened[row.ref] { rows.opened[row.ref] = held }
                        }
                        listings[folder] = .success(rows)
                    } catch {
                        listings[folder] = .failure(error)
                    }
                }
                do {
                    guard let rows = try listings[folder]?.get(), rows.listed.contains(node.ref) else {
                        // Not in the folder the feed names (moved or trashed since the feed was read): no verdict. The batch
                        // fails with its cursor where it was, and the node's newer row says where it is now.
                        try await missing(node.id, from: folder, in: workspaceId)
                        throw FamilyFilesError.unavailable
                    }
                    if let listed = rows.opened[node.ref] {
                        // The newer of the listing's row and the row held now: a later listing of the batch (the folder it moved
                        // to) may have opened a newer one since this listing was kept, which a replay never takes back.
                        let row = opened[node.ref].map { listed.node.isOlder(than: $0.node) ? $0 : listed } ?? listed
                        opened[node.ref] = row
                        updated.append(row)
                    } else {
                        // Listed and not opened here (a row sealed in a suite this app doesn't read): it leaves the location.
                        deleted.append(node.id)
                    }
                } catch let error where FamilyFilesError.keyChanging(error) {
                    // A key change this device hasn't followed yet: no verdict on the node. The batch fails with its cursor
                    // where it was, and the family is checked again before Files asks again.
                    throw FamilyFilesError.keyChange
                } catch where DiskSaver<Vault>.gone(error) {
                    if settles(node, goneHere) { deleted.append(node.id) } else { unsettled = true }
                } catch where Damage.explains(error) && node.parentId != nil {
                    // Its folder is what doesn't open, as in `changes(since:)`: nothing is answered for the node, and the batch goes on.
                } catch is CoreError {
                    // The listing didn't open for another reason than the folder's own row: the node's own envelope decides.
                    let parentOpen = node.parentId.map { ledgerOpened.contains(NodeRef(workspaceId: workspaceId, nodeId: $0)) } ?? true
                    do {
                        updated.append(try open(node, replacing: true))
                    } catch let error where FamilyFilesError.keyChanging(error) {
                        throw FamilyFilesError.keyChange
                    } catch is CoreError where parentOpen {
                        // Its folder opened and it didn't: no longer openable here, it leaves the location.
                        deleted.append(node.id)
                    } catch {
                        // Not to be pinned on the node: nothing of the batch is answered, and Files asks again.
                        throw FamilyFilesError.unavailable
                    }
                }
            case "tombstone":
                if let id = change.nodeId {
                    deleted.append(id)
                    remove(NodeRef(workspaceId: workspaceId, nodeId: id))
                }
            default:
                break
            }
        }
        if unsettled { throw FamilyFilesError.unavailable }
        // The batch answered and its cursor moves on: what it noted is decided or moved, and is forgotten.
        feedSuspects = feedSuspects.filter { $0.key.workspaceId != workspaceId.lowercased() }
        return Changes(updated: updated, deleted: deleted, nextCursor: feed.nextCursor, hasMore: feed.hasMore)
    }

    /* A folder's listing as a change batch keeps it: every row it names, and those that opened here. */
    struct FolderRows {
        var listed: Set<NodeRef> = []
        var opened: [NodeRef: Opened] = [:]
    }

    /* The folder a node was last seen in (the index a cold process lists from); nil when none is known. */
    func knownParent(_ nodeId: String) -> String? { opened[nodeId]?.node.parentId ?? lastSeen(nodeId) }
}

/* The workspace a write lands in: the parent's, which is the granter's inside a share. */
private struct Target { let workspaceId: String }

extension Vault {
    /* Whom to trust for a copy's verdicts; a copy stops rather than sign records it couldn't check. */
    func copySigners() async throws -> TrustedSigners {
        do { return try await signers() } catch {
            throw DriveAPIError.server(503, AccountPartUnopened.words(error) ?? "HushOS couldn’t check who wrote this, so nothing was changed. Try again later.")
        }
    }

    /* The same for a write that signs an existing record again (a rename, a replacement's name): it stops rather than vouch blind. */
    func changeSigners() async throws -> TrustedSigners {
        do { return try await signers() } catch {
            throw DriveAPIError.server(503, AccountPartUnopened.words(error) ?? "HushOS couldn’t check who wrote this, so nothing was changed. Try again later.")
        }
    }

    /*
     * A copy into another workspace (a shared folder, or this person's own drive
     * out of someone's share): the server keeps objects per workspace, so the
     * file is fetched and uploaded again, thumbnail and all. Folders go node by
     * node, as `copy` takes them. Signed by each record's verdict as a copy is: a share from a checked
     * contact that verifies is copied as this person's own, anything else is
     * re-sealed, and without whom to trust nothing is copied. `room`: as in `copy`.
     */
    public func copyAcross(_ nodeId: String, to parentId: String, name: String? = nil, room: RoomWait? = nil,
                           progress: @Sendable (Double) -> Void = { _ in }) async throws -> Opened {
        // Copy stays within its place: never between one's own files and a family folder, or two family folders (Move crosses).
        let from = try await resolve(nodeId).node.workspaceId
        let to = try await workspaceId(of: parentId)
        let bound = CopyBinding.Bound(source: from.lowercased(), sourceFamily: isFamilyWorkspace(from), destination: to.lowercased(),
                                      destinationFamily: isFamilyWorkspace(to))
        if FolderCapabilities.copyCrosses(from: from, sourceFamily: bound.sourceFamily, to: to, destinationFamily: bound.destinationFamily) {
            throw DriveAPIError.server(400, FolderCapabilities.copyCrossRefused)
        }
        // Bound to what was checked: every write of the copy, a folder made on the way included, is refused at the final gate
        // if either side was classed otherwise since (a sync proving one a family's while the source came down).
        return try await CopyBinding.$current.withValue(bound) {
            try await copyAcrossTree(nodeId, to: parentId, name: name, room: room, progress: progress)
        }
    }

    /* Before a copy's next write: both sides still classed as when the copy was checked (the final gate checks again, at the send). */
    private func copyStillBound() throws {
        guard let bound = CopyBinding.current else { return }
        guard bound.holds(bound.destination, isFamily: isFamilyWorkspace) else { throw DriveAPIError.server(400, FolderCapabilities.copyCrossRefused) }
    }

    private func copyAcrossTree(_ nodeId: String, to parentId: String, name: String? = nil, room: RoomWait?,
                                progress: @Sendable (Double) -> Void = { _ in }) async throws -> Opened {
        let fetched = FetchedFile("copy-")
        defer { fetched.drop() }
        return try await onceRoom(room, into: parentId, copying: nodeId) {
            try await copyAcrossOnce(nodeId, to: parentId, name: name, room: room, fetched, progress: progress)
        }
    }

    private func copyAcrossOnce(_ nodeId: String, to parentId: String, name: String?, room: RoomWait?, _ fetched: FetchedFile,
                                progress: @Sendable (Double) -> Void) async throws -> Opened {
        return try await writing {
            let source = try await resolve(nodeId)
            // Out of a family folder each record is judged by the family's member list (`copy_form`): a former member's
            // file, or keys that don't match, is re-sealed as the copier's and never vouched for. Elsewhere by the trust set.
            let family = isFamilyWorkspace(source.node.workspaceId)
            let trusted: TrustedSigners? = family ? nil : try await copySigners()
            let metadata: Signing
            if let trusted {
                metadata = .copy(trusted.metadata(of: source.node))
            } else {
                metadata = .copy(try await familyPrior(FamilySync.metadataRecord(of: source.node), in: source.node.workspaceId, copying: true))
            }
            if source.isFolder {
                try copyStillBound()
                let made = try await createFolder(in: parentId, name: name ?? source.name, signing: metadata, attributes: source.metadata.attributes)
                try await copyInside(source, room) { child, room in _ = try await copyAcrossTree(child.id, to: made.id, room: room, progress: progress) }
                return made
            }
            // A file without a version has nothing to vouch for: whatever it is, it isn't verified.
            let version: Signing
            if let current = source.node.currentVersion {
                if let trusted {
                    version = .copy(trusted.version(current, of: source.node))
                } else {
                    version = .copy(try await familyPrior(FamilySync.versionRecord(current, of: source.node), in: source.node.workspaceId, copying: true))
                }
            } else {
                version = .copy(.unsigned)
            }
            let file = fetched.directory.appendingPathComponent(source.name)
            if fetched.version == nil || fetched.version != source.node.currentVersion?.id || !FileManager.default.fileExists(atPath: file.path) {
                fetched.drop()
                try FileManager.default.createDirectory(at: fetched.directory, withIntermediateDirectories: true)
                // Read only: outside the write's turn, as an upload's parts are.
                try await outsideWriteTurn { try await download(source.id, to: file) { progress($0 / 2) } }
                fetched.thumbnail = try? await thumbnail(source.id)
                // Not where a newer version came down than the row says: its value isn't these bytes'.
                fetched.version = opened[source.ref]?.node.currentVersion?.id == source.node.currentVersion?.id ? source.node.currentVersion?.id : nil
            }
            let thumbnail = fetched.thumbnail, current = fetched.version == source.node.currentVersion?.id
            try copyStillBound()
            return try await upload(fileURL: file, name: name ?? source.name, mime: source.metadata.mime, in: parentId, replacing: nil, thumbnail: thumbnail,
                                    signing: (metadata, version), attributes: source.metadata.attributes, copied: current ? ownPhoto(of: source) : nil) { progress(0.5 + $0 / 2) }
        }
    }
}

/*
 * A copy across workspaces, bound to the places it was checked against (Vault.copyAcross): its
 * source's and destination's workspaces and whether each was a family folder then. Every write the
 * copy makes must go to that destination, with neither side's family classification changed since.
 */
enum CopyBinding {
    struct Bound: Sendable {
        let source: String
        let sourceFamily: Bool
        let destination: String
        let destinationFamily: Bool

        func holds(_ workspaceId: String, isFamily: (String) -> Bool) -> Bool {
            workspaceId.lowercased() == destination && isFamily(destination) == destinationFamily && isFamily(source) == sourceFamily
        }
    }

    @TaskLocal static var current: Bound?
}

/* How each item of a batch went into the Trash, from `moved` to `forget`, which run one after the other for the same ids. */
final class TrashHidings: @unchecked Sendable {
    private let lock = NSLock()
    private var held: [String: Vault.Hiding] = [:]

    func put(_ hidings: [(String, Vault.Hiding)]) { lock.withLock { for (id, hiding) in hidings { held[id] = hiding } } }

    func take(_ ids: [String]) -> [String: Vault.Hiding] {
        lock.withLock {
            var taken: [String: Vault.Hiding] = [:]
            for id in ids { taken[id] = held.removeValue(forKey: id) }
            return taken
        }
    }
}
