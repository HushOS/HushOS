import Foundation
import HushOSClient
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Turning a link off or stopping a share rotates the keys under that item. What the
 * device already listed outside the rotated subtree must stay listed: emptying every
 * cached folder left Files on its loading skeleton for good. Runs the real rotation
 * against a small in-memory Drive server.
 */
extension Vault {
    /* A row whose envelopes are placeholders nothing opens, held with a key as if it had opened: `adopt` files no key its row doesn't open under. */
    @discardableResult
    func hold(_ node: NodeView, nodeKey key: Data, metadata: NodeMetadata, in _: String) throws -> Opened {
        let row = Opened(node: node, metadata: metadata, nodeKey: key)
        holdUnchecked(row, key: key)
        return row
    }
}

/* Suites that talk to the one FakeDrive (`FakeDrive.current`) run one at a time. */
@Suite(.serialized) enum OnFakeDrive {}

extension OnFakeDrive {
@Suite struct RotationTests {
    /* A vault on the fake server, whose owner trusts only their own keys. */
    func readyVault(_ server: FakeDrive, trusting: Bool = true) async throws -> Vault {
        FakeDrive.current = server
        // A second phone beside one whose account another stub answers for leaves that stub in place.
        if Auth.testTransport == nil { Auth.testTransport = FakeDrive.configuration }
        let vault = Vault(api: DriveAPI(session: server.session, configuration: FakeDrive.configuration), session: server.session, account: CopyEpoch())
        await vault.adopt(workspace: WorkspaceView(workspaceId: server.workspace, changeSeq: nil, grant: nil, root: server.nodes[server.root]), key: server.workspaceKey)
        await vault.adopt(identity: server.identity)
        if trusting { await vault.adopt(signers: try server.ownerTrusts()) }
        return vault
    }

    @Test func rotationForgetsOnlyTheSubtreeAndMarksTheCatalogueForRebuild() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server)

        // What Files had on screen: the root, the shared folder A and the untouched folder B.
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.a)
        _ = try await vault.listChildren(of: server.b)
        await vault.markCatalogueReady()
        let oldFileKey = try #require(await vault.nodeKey(server.f))

        let rotated = try await vault.rotate(try #require(await vault.item(server.a))).rotated
        #expect(rotated == 2)

        // The server now holds A and F at the new epoch; nothing outside the subtree changed.
        #expect(server.nodes[server.a]?.keyEpoch == 2)
        #expect(server.nodes[server.f]?.keyEpoch == 2)
        #expect(server.nodes[server.b]?.keyEpoch == 1)
        #expect(server.nodes[server.g]?.keyEpoch == 1)

        // Outside the subtree the opened items survive, so their folders keep listing.
        #expect(await vault.item(server.root) != nil)
        #expect(await vault.item(server.b) != nil)
        #expect(await vault.item(server.g)?.name == "g.txt")
        // Inside it, the stale items are dropped so they are read again under the fresh keys.
        #expect(await vault.item(server.a) == nil)
        #expect(await vault.item(server.f) == nil)
        // The catalogue is marked for a rebuild from the feed, not emptied in the meantime.
        #expect(await vault.catalogueState == .idle)
        #expect(await vault.treeChildren(of: server.root) == [server.a, server.b])
        #expect(await vault.treeChildren(of: server.b) == [server.g])

        // Read again, the rotated file opens under its new key with its name intact.
        let listing = try await vault.listChildren(of: server.a)
        #expect(listing.children.map(\.id) == [server.f])
        #expect(await vault.item(server.f)?.name == "f.txt")
        let newFileKey = try #require(await vault.nodeKey(server.f))
        #expect(newFileKey != oldFileKey)
    }

    /*
     * Batch 1 (A) lands; batch 2 (F, still wrapped under A's old key) is lost on the way. The retry must
     * finish from what the server holds: A at its new key, F under A's previous one.
     */
    @Test func aRotationStoppedAfterABatchLandedFinishesOnRetryAndEveryNodeOpens() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.a)
        server.batchSize = 1
        server.failRotationSends = [2]
        let a = try #require(await vault.item(server.a))
        await #expect(throws: (any Error).self) { try await vault.rotate(a) }
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[server.f]?.keyEpoch == 1)

        // Retried from what the vault offers now, as the share sheet does.
        let again = try await vault.resolve(server.a)
        let outcome = try await vault.rotate(again)
        #expect(outcome.rotated == 1)
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[server.f]?.keyEpoch == 2)
        // Every node opens under the keys the server holds, with its name.
        let listing = try await vault.listChildren(of: server.a)
        #expect(listing.children.map(\.id) == [server.f])
        #expect(await vault.item(server.a)?.name == "A")
        #expect(await vault.item(server.f)?.name == "f.txt")
        // Finished: no previous key is kept for anything under it.
        #expect(await vault.previousKeysKept(in: server.workspace) == 0)
    }

    /*
     * What an Android phone up to 1.15.1 left when it wrote into a folder its own key change had a batch out for: a file wrapped
     * under the folder's new key with the folder's old label. The change, finished here, opens it with the folder's present key
     * and wraps it under the label it truly has, and another device reads it. Fails if the walk passes it over as broken.
     */
    /* The change stops with A at its new key and F not reached yet; then F is wrapped under A's new key with A's old label. */
    private func plantedUnderTheNewKey(version: Bool = true) async throws -> (FakeDrive, Vault) {
        let server = try FakeDrive()
        let vault = try await readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.a)
        server.batchSize = 1
        server.failRotationSends = [2]
        await #expect(throws: (any Error).self) { try await vault.rotate(try #require(await vault.item(server.a))) }
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[server.f]?.keyEpoch == 1)
        try server.locked {
            let f = try #require(server.nodes[server.f])
            let fKey = try server.serverKeyForTests(server.f)
            let envelope = try nodeWrap(ctx: NodeKeyContext(workspaceId: server.workspace, nodeId: server.f, parentId: server.a, parentKeyEpoch: 1, keyEpoch: f.keyEpoch),
                                        parentKey: try server.serverKeyForTests(server.a), nodeKey: fKey)
            // `version` false: its version sealed under another key than the one its name opens with.
            var current = f.currentVersion
            if !version, let v = f.currentVersion {
                let sealed = try versionSeal(ctx: VersionContext(workspaceId: server.workspace, nodeId: server.f, versionId: v.id, objectId: v.objectId), nodeKey: try randomBytes(length: 32),
                                             contentKey: try randomBytes(length: 32), plaintextSize: 10, thumbnailBytes: 0)
                current = VersionView(id: v.id, objectId: v.objectId, contentKeyEnvelope: base64urlEncode(bytes: sealed.envelope), status: v.status, contentSuite: v.contentSuite,
                                      chunkCount: v.chunkCount, contentNonce: v.contentNonce, plaintextSize: v.plaintextSize, ciphertextSize: v.ciphertextSize, readyAt: v.readyAt)
            }
            var moved = NodeView(id: f.id, workspaceId: f.workspaceId, parentId: f.parentId, kind: f.kind, keyEpoch: f.keyEpoch, parentKeyEpoch: 1,
                                 keyEnvelope: base64urlEncode(bytes: envelope), metadataVersion: f.metadataVersion, metadataEnvelope: f.metadataEnvelope,
                                 currentVersion: current, trashedAt: f.trashedAt, changeSeq: f.changeSeq, createdAt: f.createdAt, updatedAt: f.updatedAt)
            moved.metadataSigner = f.metadataSigner
            moved.metadataSignature = f.metadataSignature
            server.nodes[server.f] = moved
            server.planted.insert(server.f)
        }
        #expect(throws: (any Error).self) { try server.record(server.f) }
        server.failRotationSends = []
        return (server, vault)
    }

    /*
     * What an Android phone up to 1.15.1 left when it wrote into a folder its own key change had a batch out for: a file wrapped
     * under the folder's new key with the folder's old label. The change, finished here, opens it with the folder's present key
     * and wraps it under the label it truly has, and another device reads it. Fails if the walk passes it over as broken.
     */
    @Test func aFileLeftUnderItsFoldersNewKeyWithTheOldLabelComesBack() async throws {
        let (server, vault) = try await plantedUnderTheNewKey()
        _ = try await vault.rotate(try await vault.resolve(server.a))
        #expect(try server.record(server.f) == "f.txt")
        #expect(server.nodes[server.f]?.parentKeyEpoch == 2)
    }

    /*
     * The same file, and what the server keeps as its envelope from before: one a device that goes on with the change can open
     * with the folder's old key, as the label says. Fails if the mislabelled one is kept, which opens for nobody once the change is on.
     */
    @Test func itsEnvelopeFromBeforeIsPutRightToo() async throws {
        final class Seen: @unchecked Sendable { var row: NodeView? }
        let (server, vault) = try await plantedUnderTheNewKey()
        let (seen, old) = (Seen(), try #require(server.previousKeys[server.a]?[1]))
        server.intercept = { _, path, _ in
            if path.last == "work", let row = server.nodes[server.f], row.keyEpoch == 2 { seen.row = row }
            return nil
        }
        _ = try await vault.rotate(try await vault.resolve(server.a))
        let row = try #require(seen.row)
        let (envelope, epoch, under) = (try #require(row.prevKeyEnvelope), try #require(row.prevKeyEpoch), try #require(row.prevParentKeyEpoch))
        #expect(under == 1)
        _ = try nodeOpen(ctx: NodeKeyContext(workspaceId: server.workspace, nodeId: server.f, parentId: server.a, parentKeyEpoch: under, keyEpoch: epoch),
                         parentKey: old, keyEnvelope: try base64urlDecode(value: envelope))
    }

    /*
     * The same file, its version sealed under another key than the one that opens its name: not counted as recovered, never sent,
     * and the change stays stuck as before. Fails if the walk carries a file whose contents don't open.
     */
    @Test func aFileWhoseVersionDoesntOpenIsNotRecovered() async throws {
        let (server, vault) = try await plantedUnderTheNewKey(version: false)
        let sent = server.rotationBatches.count
        await #expect(throws: (any Error).self) { try await vault.rotate(try await vault.resolve(server.a)) }
        #expect(!server.rotationBatches.dropFirst(sent).contains { $0.contains(server.f) })
        #expect(server.nodes[server.f]?.parentKeyEpoch == 1)
    }

    /*
     * A batch sent in parts (here one node each): F's part lands, F2's is lost on the way. What the server applied must
     * stay applied here, F's previous key kept beside A's for what still hangs under it, while F2 goes back to the key
     * the server holds. The retry finishes only F2, and every node opens.
     */
    @Test func aPartThatLandedStaysAppliedWhenALaterPartOfTheBatchIsLost() async throws {
        let server = try FakeDrive(sibling: true)
        let vault = try await readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.a)
        await vault.setRotationPartBytes(1)
        // Send 1 is A alone (its children wait for its key); sends 2 and 3 are F's part and F2's.
        server.failRotationSends = [3]
        let a = try #require(await vault.item(server.a))
        await #expect(throws: (any Error).self) { try await vault.rotate(a) }
        // One page, two parts: whichever file the work listed first went alone, then the other.
        #expect(server.rotationBatches.count == 3)
        let landed = try #require(server.rotationBatches[1].first)
        let lost = try #require(server.rotationBatches[2].first)
        #expect(Set([landed, lost]) == [server.f, server.f2])
        #expect(server.nodes[landed]?.keyEpoch == 2 && server.nodes[lost]?.keyEpoch == 1)
        // A and the part that landed keep their previous keys; the lost part keeps none.
        #expect(await vault.previousKeysKept(in: server.workspace) == 2)

        let outcome = try await vault.rotate(try await vault.resolve(server.a))
        #expect(outcome.rotated == 1)
        #expect(server.nodes[server.f]?.keyEpoch == 2 && server.nodes[server.f2]?.keyEpoch == 2)
        let listing = try await vault.listChildren(of: server.a)
        #expect(Set(listing.children.map(\.id)) == [server.f, server.f2])
        #expect(await vault.item(server.f)?.name == "f.txt")
        #expect(await vault.item(server.f2)?.name == "f2.txt")
        #expect(await vault.previousKeysKept(in: server.workspace) == 0)
    }

    /* Whether something happened, from a closure the server runs. */
    final class Once: @unchecked Sendable { var done = false }

    /*
     * Two devices of the owner walk the same rotation, and the server judges each node of a batch on its own: the other
     * device re-keys A just before this phone's batch lands, so the phone's A comes back stale and its fresh key is
     * dropped. F never went beside A, so it isn't sealed under that key: it goes in the next batch, under the key the other
     * device put there, and everything reads afterwards from what the server holds. Fails if a child is sent beside its
     * parent (the server takes F, refuses A, and F is lost to everyone), or if the phone wraps F under anything but the key
     * the server kept for A.
     */
    @Test func aFolderAnotherDeviceReKeysFirstNeverLeavesWhatItHoldsUnderAKeyNobodyKept() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.a)
        let raced = Once()
        server.beforeRotationSend = { [unowned server] ids in
            guard ids.contains(server.a), !raced.done else { return }
            raced.done = true
            try server.rekeyedElsewhere(server.a)
        }

        let outcome = try await vault.rotate(try #require(await vault.item(server.a)))

        #expect(raced.done)
        // Read as another device would, from the envelopes the server holds: nothing is under a key nobody kept.
        #expect(try server.record(server.a) == "A")
        #expect(try server.record(server.f) == "f.txt")
        let target = try #require(server.nodes[server.a]?.keyEpoch)
        #expect(server.nodes[server.f]?.keyEpoch == target && server.nodes[server.f]?.parentKeyEpoch == target)
        // The other device's A is the one kept; this phone re-keyed F under it, and lists it.
        #expect(outcome.rotated == 1)
        #expect(try await vault.listChildren(of: server.a).children.map(\.id) == [server.f])
        #expect(await vault.item(server.f)?.name == "f.txt")
        // Never a node beside its parent in one send.
        #expect(server.rotationBatches == [[server.a], [server.f]])
    }

    /* Batch 1 landed and the walk then stopped: the folder still lists its child, under the parent's previous key. */
    @Test func aFolderWhoseRotationStoppedHalfWayStillListsWhatItHasNotReached() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.a)
        server.batchSize = 1
        server.failRotationSends = [2]
        await #expect(throws: (any Error).self) { try await vault.rotate(try #require(await vault.item(server.a))) }
        let listing = try await vault.listChildren(of: server.a)
        #expect(listing.children.map(\.id) == [server.f])
        #expect(await vault.item(server.f)?.name == "f.txt")
        #expect(await vault.item(server.a)?.node.keyEpoch == 2)
    }

    @Test func rotationReSignsOnlyWhatVerifiedAndReSealsTheRest() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.rotate(try await vault.resolve(server.a))

        // A was the owner's own and verified: signed again with the ordinary statement, and still clean.
        #expect(server.statements[server.a] == "ordinary")
        let reader = try server.ownerTrusts()
        #expect(reader.provenance(of: try #require(server.nodes[server.a])) == nil)
        // F was planted by a stranger and its version unsigned: re-sealed, so the rotation launders neither into the owner's own.
        #expect(server.statements[server.f] == "resealed")
        #expect(server.statements["version:" + server.fVersion] == "resealed")
        #expect(reader.provenance(of: try #require(server.nodes[server.f])) == .resealed(.you))
    }

    @Test func aRotationWithoutWhomToTrustStartsNothing() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server, trusting: false)
        _ = try await vault.listChildren(of: server.root)
        let a = try await vault.resolve(server.a)
        // The settings with the pins can't be read: the rotation must not re-sign blind, or start and leave work half done.
        Auth.testSession = server.session
        Auth.testTransport = FakeDrive.configuration
        defer { Auth.testSession = nil; Auth.testTransport = nil }
        await #expect(throws: RotationError.self) { try await vault.rotate(a) }
        #expect(!server.rotationStarted)
        #expect(server.nodes[server.a]?.keyEpoch == 1 && server.nodes[server.f]?.keyEpoch == 1)
    }

    @Test func aCopySignsEachRecordByWhatItVerifiedAs() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server)
        _ = try await vault.listChildren(of: server.a)
        _ = try await vault.listChildren(of: server.b)
        // G is the owner's own: its copy is vouched for again. F was planted and unsigned: its copy is re-sealed.
        let ofG = try await vault.copy(server.g, to: server.a)
        let ofF = try await vault.copy(server.f, to: server.b)
        #expect(server.statements[ofG.id] == "ordinary" && server.statements["version:" + (ofG.node.currentVersion?.id ?? "")] == "ordinary")
        #expect(server.statements[ofF.id] == "resealed" && server.statements["version:" + (ofF.node.currentVersion?.id ?? "")] == "resealed")
        let reader = try server.ownerTrusts()
        #expect(reader.provenance(of: try #require(server.nodes[ofG.id])) == nil)
        #expect(reader.provenance(of: try #require(server.nodes[ofF.id])) == .resealed(.you))
    }

    /* A rename re-signs the record's other fields beside the new name: a planted one is re-sealed, never vouched for. */
    @Test func aRenameVouchesOnlyForARecordThatVerified() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.a)
        _ = try await vault.listChildren(of: server.b)
        _ = try await vault.rename(server.g, to: "g renamed.txt")
        _ = try await vault.rename(server.f, to: "f renamed.txt")
        #expect(server.statements["rename:" + server.g] == "ordinary")
        #expect(server.statements["rename:" + server.f] == "resealed")
        let reader = try server.ownerTrusts()
        #expect(reader.provenance(of: try #require(server.nodes[server.f])) == .resealed(.you))
    }

    @Test func aRenameWithoutWhomToTrustSendsNothing() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server, trusting: false)
        Auth.testSession = server.session
        Auth.testTransport = FakeDrive.configuration
        defer { Auth.testSession = nil; Auth.testTransport = nil }
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.a)
        await #expect(throws: (any Error).self) { try await vault.rename(server.f, to: "f renamed.txt") }
        #expect(server.nodes[server.f]?.metadataVersion == 1 && server.statements["rename:" + server.f] == nil)
    }

    @Test func aCopyWithoutWhomToTrustSendsNothing() async throws {
        let server = try FakeDrive()
        let vault = try await readyVault(server, trusting: false)
        Auth.testSession = server.session
        Auth.testTransport = FakeDrive.configuration
        defer { Auth.testSession = nil; Auth.testTransport = nil }
        _ = try await vault.listChildren(of: server.a)
        let before = server.nodes.count
        await #expect(throws: (any Error).self) { try await vault.copy(server.f, to: server.a) }
        #expect(server.nodes.count == before)
    }
}
}

extension Vault {
    /* How many previous keys an unfinished rotation keeps in this workspace. */
    func previousKeysKept(in workspaceId: String) -> Int { rotatedKeys.values(in: workspaceId).count }

    func setRotationPartBytes(_ bytes: Int) { rotationPartBytes = bytes }

    /* A row's shape as the crate's tree takes it; one with no change yet stands at the first. */
    static func shape(_ node: NodeView) -> RowShape {
        RowShape(id: node.id, parent: node.parentId, kind: node.isFolder ? .folder : .file, changeSeq: UInt64(max(node.changeSeq ?? 1, 1)),
                 trashed: node.trashedAt != nil, keyEpoch: node.keyEpoch)
    }

    /* What the crate's tree holds in a folder, whatever the catalogue's state. */
    func treeChildren(of folder: String) -> Set<String>? { feedClient?.children(folder: folder).map(Set.init) }

    /* As a finished catalogue build leaves it: the crate's tree holding every opened row of the own drive. */
    func markCatalogueReady() {
        guard let ws = workspace?.workspaceId else { return }
        let feed = HushOSClient.Feed(workspaceId: ws)
        feedClient = feed
        feedClientWorkspace = ws
        feedHasTree = true
        _ = feed.note(rows: opened.values(in: ws).map { Self.shape($0.1.node) })
        catalogueState = .ready
        // As a build that reached the server's head leaves it: whole, so folders are listed from it, and caught up, so the Trash is.
        catalogueWhole = true
        catalogueCaughtUp = true
    }
}

/*
 * A Drive server with five nodes: root ─ A (rotated) ─ F, and root ─ B ─ G. It answers
 * listings, starts a rotation, hands out the work and applies the re-sealed nodes.
 */
final class FakeDrive: @unchecked Sendable {
    nonisolated(unsafe) static var current: FakeDrive?
    static var configuration: URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [FakeDriveProtocol.self]
        return configuration
    }

    let session: SharedKeychain.Session
    let workspace: String
    let workspaceKey: Data
    /* The account running the rotation: its signing key is what the server checks every re-sealed record against. */
    var identity: IdentityKeys
    let identityEnvelope: IdentityEnvelope
    var writer: Signer { Signer(id: session.userId) }
    /* Someone the owner never checked, who planted F. */
    let stranger: IdentityKeys
    let strangerId = UUID().uuidString.lowercased()
    /* Which statement each stored signature is over, by node id (and "version:<id>"): what a re-seal chose. */
    var statements: [String: String] = [:]
    var rotationStarted = false
    var fVersion = UUID().uuidString.lowercased()
    let root = UUID().uuidString.lowercased()
    let a = UUID().uuidString.lowercased()
    let b = UUID().uuidString.lowercased()
    let f = UUID().uuidString.lowercased()
    let g = UUID().uuidString.lowercased()
    /* A second file in A, made only with `sibling`: a batch that holds two nodes side by side. */
    let f2 = UUID().uuidString.lowercased()
    var nodes: [String: NodeView] = [:]
    var failMoves = false
    /* At most this many nodes per batch of rotation work (nil: all at once), as the server sizes them. */
    var batchSize: Int?
    var failListings = false
    /* At most this many children a page of a listing (nil: all at once). */
    var childrenPage: Int?
    /* The rotation sends (counted from 1) that fail as a dropped connection would. */
    var failRotationSends: Set<Int> = []
    /* Nodes a test wrapped under a key their label doesn't name: no key before them opens. */
    var planted: Set<String> = []
    /* Items taken only from a newer version of the app, and for how many more sends. */
    var untaken: [String: Int] = [:]
    private var rotationSends = 0
    /* The ids each rotation send carried, in order. */
    var rotationBatches: [[String]] = []
    /* Runs as a rotation send arrives, before anything of it is applied (another device's batch landing first). */
    var beforeRotationSend: (([String]) throws -> Void)?
    /* Each node's key as the server's envelopes hold it now, at its key epoch, and the ones before a re-key by epoch. */
    private var keys: [String: Data] = [:]
    var previousKeys: [String: [UInt64: Data]] = [:]
    /* A rotation still running keeps its target: starting it again resumes it, as the server does. */
    private(set) var running: [String: UInt64] = [:]
    /* Changes begun for an item set aside; and every one begun, whether it was, in order. */
    private var thawing: Set<String> = []
    private(set) var starts: [(id: String, frozen: Bool)] = []
    /* The items each look asked for, and what each request to set aside named, in order; and whether the account may do either (the drive's owner). */
    var looks: [[String]] = []
    private(set) var freezes: [[String]] = []
    var holds = true
    private func inFrozen(_ id: String, but: String? = nil) -> Bool { id != but && nodes[id]?.frozen == true || ancestors(of: id).contains { $0.frozen == true && $0.id != but } }

    /* An item as a key change's work has it. */
    private func work(_ node: NodeView) throws -> [String: Any] {
        var entry = try json(node) as? [String: Any] ?? [:]
        entry["depth"] = ancestors(of: node.id).count
        if let version = node.currentVersion {
            var row: [String: Any] = ["id": version.id, "objectId": version.objectId, "contentKeyEnvelope": version.contentKeyEnvelope,
                                      "contentSuite": version.contentSuite, "plaintextSize": NSNull()]
            if let signer = version.signer { row["signer"] = ["id": signer.id] }
            if let signature = version.signature { row["signature"] = signature }
            if version.unopened == true { row["unopened"] = true }
            entry["versions"] = [row]
        }
        if let past = past?.history(node.id, before: node.prevKeyEpoch) {
            entry["history"] = past.work
            entry["versions"] = (entry["versions"] as? [Any] ?? []) + (try past.unnamed.map { version -> Any in
                var row = try json(version) as? [String: Any] ?? [:]
                row["plaintextSize"] = NSNull()
                return row
            })
        }
        if let links = rotationLinks[node.id] { entry["links"] = links }
        return entry
    }

    /* Sets an item of a running change aside, as packages/db's freezeNodeIn: what it had before a batch gave it a key goes back. */
    private func freeze(_ id: String, in root: String, seen: Int?) -> (String, Int?) {
        guard let shelf, var node = nodes[id], id == root || ancestors(of: id).contains(where: { $0.id == root }) else { return ("not-found", nil) }
        guard let parent = node.parentId.flatMap({ nodes[$0] }) else { return ("forbidden", nil) }
        if node.changeSeq != seen { return ("stale", nil) }
        if id != root, parent.keyEpoch < target { return ("parent-not-ready", nil) }
        if inFrozen(id, but: id) { return ("stale", nil) }
        if id == root { thawing.remove(id) }
        if node.frozen == true { return ("ok", seen) }
        if let envelope = node.prevKeyEnvelope, let epoch = node.prevKeyEpoch, let under = node.prevParentKeyEpoch {
            shelf.keepSteps(ancestors(of: id) + [node])
            node = node.at(epoch: epoch, parentKeyEpoch: under, keyEnvelope: envelope)
        }
        shelf.keepFrozen(node, above: ancestors(of: id))
        node = node.placed(node.parentId, parentKeyEpoch: node.parentKeyEpoch, keyEnvelope: node.keyEnvelope, changeSeq: shelf.next())
        node.frozen = true
        nodes[id] = node
        return ("ok", node.changeSeq)
    }
    /* Every client-chosen id a create sent, with its kind and seed, in order: what the server derived and compared. */
    var minted: [(kind: IdKind, id: String, seed: String)] = []
    /* Upload begins as sent, and the uploads they started. */
    var begins: [[String: Any]] = []
    var uploads: [String: [String: Any]] = [:]
    var completed: [String] = []
    /* Each part's body as PUT to the store, by "<upload id>/<part number>"; and the uploads aborted. */
    var stored: [String: Data] = [:]
    var aborted: [String] = []
    /* Runs as a part's PUT arrives, with its body (a test looking at the device's disk mid-upload). */
    var onPart: ((Data) -> Void)?
    /* Runs as a completion arrives, before it is answered (another device saving first). */
    var beforeComplete: (() -> Void)?
    /* The change a create is numbered: past a feed's head, for a test whose device has read one. */
    var madeAt = 1
    /* The links a key change's work lists, by node id, and each one sealed again: its secret's envelope and the epoch. */
    var rotationLinks: [String: [[String: Any]]] = [:]
    private(set) var linksSealed: [String: (secret: String, epoch: UInt64)] = [:]
    /* Keeps what others' moves and renames replace, and numbers every change from the drive's one count, as the server does (KeptShelf.swift). */
    var shelf: KeptShelf?
    /* Files' past keys and earlier versions, carried and served as the server does (PastShelf.swift); without it the server has none. */
    var past: PastShelf?
    static var unserved: (Int, Any) { (501, ["code": "unsupported", "message": "Not supported."]) }
    /* `version` takes the place of the one there, under the key the file has now, named as an app that says so names it. */
    private func putAside(_ id: String, for version: VersionView, key: String?, epoch: UInt64) {
        guard let past else { return }
        if let old = nodes[id]?.currentVersion { past.earlier[id, default: []].insert(old, at: 0) }
        past.names[version.id] = key.map { PastShelf.Name(keyId: $0, epoch: epoch) }
    }
    func bump(_ old: NodeView) -> Int { shelf?.next() ?? (old.changeSeq ?? 0) + 1 }
    /* Whether a write names the item's change number; nil (stale) for another. Only a drive that numbers as the server does holds a write to it. */
    private func seen(_ old: NodeView, _ sent: [String: Any]) -> Bool? {
        guard shelf != nil, let named = (sent["changeSeq"] as? NSNumber)?.intValue else { return false }
        return named == old.changeSeq ? true : nil
    }
    /* Nodes in the trash: nothing under one is listed (409 `trashed`), and a save held to a folder finds it gone. */
    var trashed: Set<String> = []
    private func inTrash(_ id: String) -> Bool { trashed.contains(id) || ancestors(of: id).contains { trashed.contains($0.id) } }
    /* A completion refused only because a key change re-keyed the file meanwhile (its version unchanged). */
    var rekeyAtComplete = false
    /* Every amend a begin names is refused for the amend alone (409 `stale` with `amendRefused`), as past the hour. */
    var refuseAmends = false
    /* The records completions brought along, taken or not; and whether the server leaves the one there (someone else's file). */
    var completedNames: [[String: Any]] = []
    var keepsNames = false
    /* A new file's completion filed under this envelope suite (one the device can't open), when set. */
    var landedSuite: Int?
    /* What aborts answer, in order, before the usual answer (a test's upload still finishing). */
    var abortReplies: [(Int, Any)] = []
    /* What the phone does while a request (its path) is on its way: the answer waits for it, and other requests go through. */
    var meanwhile: (@Sendable (String) async -> Void)?
    /* A new upload's answer brings no address: the parts' are asked for once it is sealed. */
    var withholdsAddresses = false
    /* Where the parts go: here, or a store on this Mac's own network (LoopbackUploads), which the protocol leaves alone. */
    var storeAt = "https://drive.test/store"
    /*
     * A test's own answer before any route (a fault, or a route this fake doesn't serve), and its look after one: a throw
     * there drops the answer (the server acted, the reply lost). Both run outside the fake's lock; `locked` takes it.
     */
    var intercept: ((_ method: String, _ parts: [String], _ body: [String: Any]) throws -> (Int, Any)?)?
    var afterAnswer: ((_ method: String, _ parts: [String]) throws -> Void)?
    /* Each request as it came, its query included, before any answer. */
    var onRequest: ((URLRequest) -> Void)?
    func locked<T>(_ body: () throws -> T) rethrows -> T { try lock.withLock(body) }
    private let lock = NSLock()
    private var target: UInt64 = 0
    /* What A, F and G carry beside their names when made `attributed`: a colour, and keys no client knows yet. */
    static let attributes: [String: [String: String]] = [
        "A": ["colour": "blue", "zz-unknown": "from a newer client"],
        "f.txt": ["zz-unknown": "kept"],
        "g.txt": ["colour": "red", "later_feature": "{\"x\":1}"],
    ]

    /* `workspaceKey`: the key a test's own grants open, made for this user and workspace; a fresh one otherwise. */
    init(attributed: Bool = false, sibling: Bool = false, workspaceKey make: ((_ userId: String, _ workspace: String) throws -> Data)? = nil) throws {
        let userId = UUID().uuidString.lowercased()
        let workspace = UUID().uuidString.lowercased()
        session = SharedKeychain.Session(origin: "https://drive.test", token: "token", userId: userId)
        self.workspace = workspace
        workspaceKey = try make?(userId, workspace) ?? randomBytes(length: 32)
        let accountKey = try randomBytes(length: 32)
        identityEnvelope = try identityCreate(userId: session.userId, accountKey: accountKey, keyVersion: 1)
        identity = try identityOpen(userId: session.userId, accountKey: accountKey, envelope: identityEnvelope)
        let strangerRoot = try randomBytes(length: 32)
        stranger = try identityOpen(userId: strangerId, accountKey: strangerRoot, envelope: try identityCreate(userId: strangerId, accountKey: strangerRoot, keyVersion: 1))
        var keys: [String: Data] = [:]
        defer { self.keys = keys }
        // Parents first, so each key wraps under its parent's.
        let tree: [(String, String?, String, String)] = [(root, nil, "folder", "Files"), (a, root, "folder", "A"), (b, root, "folder", "B"), (f, a, "file", "f.txt"), (g, b, "file", "g.txt")]
            + (sibling ? [(f2, a, "file", "f2.txt")] : [])
        for (id, parent, kind, name) in tree {
            let key = try randomBytes(length: 32)
            keys[id] = key
            let parentKey = parent.flatMap { keys[$0] } ?? workspaceKey
            let envelope = try nodeWrap(ctx: NodeKeyContext(workspaceId: workspace, nodeId: id, parentId: parent ?? workspace, parentKeyEpoch: 1, keyEpoch: 1), parentKey: parentKey, nodeKey: key)
            let metadata = try metadataSeal(ctx: MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: 1), nodeKey: key,
                                            metadata: NodeMetadata(name: name, mime: nil, size: nil, modified: nil,
                                                                   attributes: attributed ? Self.attributes[name] ?? [:] : [:]))
            // Files carry a version: F's unsigned, G's the owner's.
            var version: VersionView?
            if kind == "file" {
                let versionId = id == f ? fVersion : UUID().uuidString.lowercased()
                let objectId = UUID().uuidString.lowercased()
                let sealed = try versionSeal(ctx: VersionContext(workspaceId: workspace, nodeId: id, versionId: versionId, objectId: objectId), nodeKey: key,
                                             contentKey: try randomBytes(length: 32), plaintextSize: 10, thumbnailBytes: 0)
                version = VersionView(id: versionId, objectId: objectId, contentKeyEnvelope: base64urlEncode(bytes: sealed.envelope), status: "ready",
                                      contentSuite: 3, chunkCount: 1, contentNonce: base64urlEncode(bytes: try randomBytes(length: 16)),
                                      plaintextSize: nil, ciphertextSize: nil, readyAt: nil)
                if id == g {
                    version?.signer = writer
                    version?.signature = base64urlEncode(bytes: try versionSign(
                        signingSeed: identity.signingSeed,
                        statement: VersionStatement(workspaceId: workspace, nodeId: id, versionId: versionId, objectId: objectId, contentSuite: 3),
                        contentKeyEnvelope: sealed.envelope))
                }
            }
            nodes[id] = NodeView(id: id, workspaceId: workspace, parentId: parent, kind: kind, keyEpoch: 1, parentKeyEpoch: 1,
                                 keyEnvelope: base64urlEncode(bytes: envelope), metadataVersion: 1, metadataEnvelope: base64urlEncode(bytes: metadata),
                                 currentVersion: version, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
            // A and G are the owner's own; F was planted by a stranger; the root and B were written before signatures.
            let signedBy: IdentityKeys? = id == a || id == g ? identity : id == f ? stranger : nil
            if let signedBy {
                nodes[id]?.metadataSigner = Signer(id: signedBy == stranger ? strangerId : session.userId)
                nodes[id]?.metadataSignature = base64urlEncode(bytes: try metadataSign(
                    signingSeed: signedBy.signingSeed, statement: MetadataStatement(workspaceId: workspace, nodeId: id, kind: kind == "folder" ? .folder : .file, metadataVersion: 1),
                    metadataEnvelope: metadata))
            }
        }
    }

    /* So many more empty folders in `parent`, for a drive that opens in several batches. */
    func more(_ count: Int, in parent: String) throws -> [String] {
        try locked {
            try (0 ..< count).map { number in
                let id = UUID().uuidString.lowercased(), key = try randomBytes(length: 32)
                let envelope = try nodeWrap(ctx: NodeKeyContext(workspaceId: workspace, nodeId: id, parentId: parent, parentKeyEpoch: 1, keyEpoch: 1), parentKey: keys[parent]!, nodeKey: key)
                let metadata = try metadataSeal(ctx: MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: 1), nodeKey: key,
                                                metadata: NodeMetadata(name: "folder \(number)", mime: nil, size: nil, modified: nil, attributes: [:]))
                keys[id] = key
                nodes[id] = NodeView(id: id, workspaceId: workspace, parentId: parent, kind: "folder", keyEpoch: 1, parentKeyEpoch: 1,
                                     keyEnvelope: base64urlEncode(bytes: envelope), metadataVersion: 1, metadataEnvelope: base64urlEncode(bytes: metadata),
                                     currentVersion: nil, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
                return id
            }
        }
    }

    /*
     * Another device of the owner, walking the run from `id` (its top), re-keys it first, as its own batch would: a fresh
     * key wrapped under its parent's, its name sealed again under it and signed by the owner. What it holds stays where it
     * was, under its key before. Called under the server's lock (from `beforeRotationSend`).
     */
    /* Another device's key change of `id` (a file or a folder) to a new epoch, as it would land; under the server's lock. */
    func rekeyHeld(_ id: String) throws {
        target = max(target, nodes[id]?.keyEpoch ?? 0) + 1
        try rekeyedElsewhere(id)
    }

    /* `parentEpoch`: the epoch of its folder's key it is wrapped under, when that folder was re-keyed too (as below a walk's top). */
    func rekeyedElsewhere(_ id: String, parentEpoch: UInt64? = nil) throws {
        guard let old = nodes[id], let key = keys[id] else { return }
        let parentKey = old.parentId.flatMap { keys[$0] } ?? workspaceKey
        let under = parentEpoch ?? old.parentKeyEpoch
        let fresh = try randomBytes(length: 32)
        let envelope = try nodeWrap(ctx: NodeKeyContext(workspaceId: workspace, nodeId: id, parentId: old.parentId ?? workspace, parentKeyEpoch: under, keyEpoch: target),
                                    parentKey: parentKey, nodeKey: fresh)
        let ctx = MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: old.metadataVersion)
        let sealed = try metadataSeal(ctx: ctx, nodeKey: fresh, metadata: try metadataOpen(ctx: ctx, nodeKey: key, envelope: try base64urlDecode(value: old.metadataEnvelope)))
        var updated = NodeView(id: old.id, workspaceId: old.workspaceId, parentId: old.parentId, kind: old.kind, keyEpoch: target, parentKeyEpoch: under,
                               keyEnvelope: base64urlEncode(bytes: envelope), metadataVersion: old.metadataVersion, metadataEnvelope: base64urlEncode(bytes: sealed),
                               currentVersion: old.currentVersion, trashedAt: old.trashedAt, changeSeq: bump(old), createdAt: nil, updatedAt: nil)
        updated.metadataSigner = writer
        updated.metadataSignature = base64urlEncode(bytes: try metadataSign(
            signingSeed: identity.signingSeed, statement: MetadataStatement(workspaceId: workspace, nodeId: id, kind: old.isFolder ? .folder : .file, metadataVersion: old.metadataVersion),
            metadataEnvelope: sealed))
        nodes[id] = updated
        previousKeys[id, default: [:]][old.keyEpoch] = key
        keys[id] = fresh
    }

    /* Another device starts a key change of `id`, as one started before a stop here would be running. Under the server's lock. */
    func startedElsewhere(_ id: String) {
        target = (nodes[id]?.keyEpoch ?? 1) + 1
        running[id] = target
    }

    /*
     * Another device walks the running change from `root` to its end: every node below it not at the target yet re-keyed there,
     * folders first, under its folder's new key, its name and version sealed again; then the server ends the change.
     * Under the server's lock.
     */
    func finishedElsewhere(_ root: String) throws {
        // The keys as the server holds them, those a batch of this device's landed included.
        for node in subtree(root) { keys[node.id] = try serverKey(node.id) }
        for node in subtree(root).sorted(by: { ancestors(of: $0.id).count < ancestors(of: $1.id).count }) where node.keyEpoch < target {
            guard let key = keys[node.id] else { continue }
            try rekeyedElsewhere(node.id, parentEpoch: node.id == root ? nil : target)
            // Its version's content key sealed again under the new key, signed as it was.
            guard let version = node.currentVersion, let fresh = keys[node.id], let row = nodes[node.id] else { continue }
            let ctx = VersionContext(workspaceId: workspace, nodeId: node.id, versionId: version.id, objectId: version.objectId)
            let content = try versionOpen(ctx: ctx, suite: version.contentSuite, nodeKey: key, envelope: try base64urlDecode(value: version.contentKeyEnvelope), rowSize: nil)
            let sealed = try versionSeal(ctx: ctx, nodeKey: fresh, contentKey: content.key, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes)
            var signature: String?
            if version.signer != nil {
                signature = base64urlEncode(bytes: try versionSign(signingSeed: identity.signingSeed,
                    statement: VersionStatement(workspaceId: workspace, nodeId: node.id, versionId: version.id, objectId: version.objectId, contentSuite: version.contentSuite),
                    contentKeyEnvelope: sealed.envelope))
            }
            let resealed = VersionView(id: version.id, objectId: version.objectId, contentKeyEnvelope: base64urlEncode(bytes: sealed.envelope), status: version.status,
                                       contentSuite: version.contentSuite, chunkCount: version.chunkCount, contentNonce: version.contentNonce,
                                       plaintextSize: nil, ciphertextSize: nil, readyAt: nil, signer: version.signer, signature: signature)
            var updated = NodeView(id: row.id, workspaceId: row.workspaceId, parentId: row.parentId, kind: row.kind, keyEpoch: row.keyEpoch, parentKeyEpoch: row.parentKeyEpoch,
                                   keyEnvelope: row.keyEnvelope, metadataVersion: row.metadataVersion, metadataEnvelope: row.metadataEnvelope,
                                   // Past every number the feed gave out (FeedServer keeps its own).
                                   currentVersion: resealed, trashedAt: row.trashedAt, changeSeq: (row.changeSeq ?? 0) + 100, createdAt: nil, updatedAt: nil)
            updated.metadataSigner = row.metadataSigner
            updated.metadataSignature = row.metadataSignature
            nodes[node.id] = updated
        }
        running[root] = nil
    }

    /* Another device of the owner saves a new version of `id`, under the key it has; returns the version's id. Under the server's lock. */
    @discardableResult
    func savedElsewhere(_ id: String) throws -> String {
        let old = try #require(nodes[id])
        let (versionId, objectId) = (UUID().uuidString.lowercased(), UUID().uuidString.lowercased())
        let sealed = try versionSeal(ctx: VersionContext(workspaceId: workspace, nodeId: id, versionId: versionId, objectId: objectId), nodeKey: try serverKey(id),
                                     contentKey: try randomBytes(length: 32), plaintextSize: 11, thumbnailBytes: 0)
        let signature = try versionSign(signingSeed: identity.signingSeed,
                                        statement: VersionStatement(workspaceId: workspace, nodeId: id, versionId: versionId, objectId: objectId, contentSuite: 3),
                                        contentKeyEnvelope: sealed.envelope)
        let version = VersionView(id: versionId, objectId: objectId, contentKeyEnvelope: base64urlEncode(bytes: sealed.envelope), status: "ready", contentSuite: 3,
                                  chunkCount: 1, contentNonce: base64urlEncode(bytes: try randomBytes(length: 16)), plaintextSize: nil, ciphertextSize: nil, readyAt: nil,
                                  signer: writer, signature: base64urlEncode(bytes: signature))
        try putAside(id, for: version, key: base64urlEncode(bytes: historyKeyId(key: serverKey(id))), epoch: old.keyEpoch)
        nodes[id] = placed(old, under: old.parentId, parentEpoch: old.parentKeyEpoch, envelope: old.keyEnvelope, version: version)
        return versionId
    }

    /* Another device of the owner moves `id` into `parent`: its key wrapped under that folder's. Under the server's lock. */
    func movedElsewhere(_ id: String, to parent: String) throws {
        let (old, above) = (try #require(nodes[id]), try #require(nodes[parent]))
        let envelope = try nodeWrap(ctx: NodeKeyContext(workspaceId: workspace, nodeId: id, parentId: parent, parentKeyEpoch: above.keyEpoch, keyEpoch: old.keyEpoch),
                                    parentKey: try serverKey(parent), nodeKey: try serverKey(id))
        nodes[id] = placed(old, under: parent, parentEpoch: above.keyEpoch, envelope: base64urlEncode(bytes: envelope), version: old.currentVersion)
    }

    private func placed(_ old: NodeView, under parent: String?, parentEpoch: UInt64, envelope: String, version: VersionView?) -> NodeView {
        var node = NodeView(id: old.id, workspaceId: old.workspaceId, parentId: parent, kind: old.kind, keyEpoch: old.keyEpoch, parentKeyEpoch: parentEpoch,
                            keyEnvelope: envelope, metadataVersion: old.metadataVersion, metadataEnvelope: old.metadataEnvelope, currentVersion: version,
                            trashedAt: old.trashedAt, changeSeq: (old.changeSeq ?? 0) + 1, createdAt: nil, updatedAt: nil)
        node.metadataSigner = old.metadataSigner
        node.metadataSignature = old.metadataSignature
        return node
    }

    /* `id`'s record replaced one metadata version up by one nobody can open (a torn write elsewhere, say). */
    func unreadableRecord(_ id: String) {
        guard let old = nodes[id] else { return }
        var updated = NodeView(id: old.id, workspaceId: old.workspaceId, parentId: old.parentId, kind: old.kind, keyEpoch: old.keyEpoch,
                               parentKeyEpoch: old.parentKeyEpoch, keyEnvelope: old.keyEnvelope, metadataVersion: old.metadataVersion + 1,
                               metadataEnvelope: "AAAA", currentVersion: old.currentVersion, trashedAt: nil,
                               changeSeq: bump(old), createdAt: nil, updatedAt: nil)
        updated.metadataSigner = old.metadataSigner
        updated.metadataSignature = old.metadataSignature
        nodes[id] = updated
    }

    /* Another device of the owner renames `id`: its name sealed one metadata version up under its key, signed by the owner. */
    func renamedElsewhere(_ id: String, to name: String) throws {
        guard let old = nodes[id], let key = keys[id] else { return }
        let version = old.metadataVersion + 1
        let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: version), nodeKey: key,
                                      metadata: NodeMetadata(name: name, mime: "text/plain", size: nil, modified: nil, attributes: [:]))
        var updated = NodeView(id: old.id, workspaceId: old.workspaceId, parentId: old.parentId, kind: old.kind, keyEpoch: old.keyEpoch,
                               parentKeyEpoch: old.parentKeyEpoch, keyEnvelope: old.keyEnvelope, metadataVersion: version,
                               metadataEnvelope: base64urlEncode(bytes: sealed), currentVersion: old.currentVersion, trashedAt: nil,
                               changeSeq: bump(old), createdAt: nil, updatedAt: nil)
        updated.metadataSigner = writer
        updated.metadataSignature = base64urlEncode(bytes: try metadataSign(
            signingSeed: identity.signingSeed, statement: MetadataStatement(workspaceId: workspace, nodeId: id, kind: old.isFolder ? .folder : .file, metadataVersion: version),
            metadataEnvelope: sealed))
        nodes[id] = updated
    }

    /* The key `id` has on the server now, unwrapped from the envelopes it holds (a rotation's from this device included). */
    func currentKey(_ id: String) -> Data? { locked { try? serverKey(id) } }
    /* The same, for a test already holding the fake's lock. */
    func serverKeyForTests(_ id: String) throws -> Data { try serverKey(id) }

    /* `id`'s name as another device reads it: its key unwrapped from the envelopes the server holds, from the workspace key down. */
    func record(_ id: String) throws -> String {
        guard let node = nodes[id] else { throw DriveAPIError.notFound("No node \(id)") }
        return try metadataOpen(ctx: MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: node.metadataVersion), nodeKey: try serverKey(id),
                                envelope: try base64urlDecode(value: node.metadataEnvelope)).name
    }

    /* A node's key from the server's envelopes: its parent's key at the epoch it is wrapped under (one before a re-key, kept). */
    func serverKey(_ id: String) throws -> Data {
        guard let node = nodes[id] else { throw DriveAPIError.notFound("No node \(id)") }
        var parentKey = workspaceKey
        if let parent = node.parentId, let above = nodes[parent] {
            if above.keyEpoch == node.parentKeyEpoch { parentKey = try serverKey(parent) } else {
                guard let kept = previousKeys[parent]?[node.parentKeyEpoch] else { throw DriveAPIError.notFound("No key for \(parent) at \(node.parentKeyEpoch)") }
                parentKey = kept
            }
        }
        return try nodeOpen(ctx: NodeKeyContext(workspaceId: workspace, nodeId: id, parentId: node.parentId ?? workspace, parentKeyEpoch: node.parentKeyEpoch, keyEpoch: node.keyEpoch),
                            parentKey: parentKey, keyEnvelope: try base64urlDecode(value: node.keyEnvelope))
    }

    /* The owner's own keys: whom the owner trusts, and the only key the server takes signatures under. */
    func ownerTrusts() throws -> TrustedSigners { try TrustedSigners(userId: session.userId, identities: [identity], pins: []) }

    /* As the server checks a signed write: the ordinary statement, then the re-sealed one, under the writer's current key. */
    private func statement(metadata envelope: String, signature: String?, node: (workspace: String, id: String, kind: String, version: UInt64)) throws -> String? {
        guard let signature else { return nil }
        let statement = MetadataStatement(workspaceId: node.workspace, nodeId: node.id, kind: node.kind == "folder" ? .folder : .file, metadataVersion: node.version)
        let key = try base64urlDecode(value: identity.signingPublicKey)
        let (bytes, sig) = (try base64urlDecode(value: envelope), try base64urlDecode(value: signature))
        if metadataVerify(signingPublicKey: key, statement: statement, metadataEnvelope: bytes, signature: sig) { return "ordinary" }
        if metadataSavedVerify(signingPublicKey: key, statement: statement, metadataEnvelope: bytes, signature: sig) { return "saved" }
        if metadataResealedVerify(signingPublicKey: key, statement: statement, metadataEnvelope: bytes, signature: sig) { return "resealed" }
        return nil
    }

    private func statement(version envelope: String, signature: String?, statement: VersionStatement) throws -> String? {
        guard let signature else { return nil }
        let key = try base64urlDecode(value: identity.signingPublicKey)
        let (bytes, sig) = (try base64urlDecode(value: envelope), try base64urlDecode(value: signature))
        if versionVerify(signingPublicKey: key, statement: statement, contentKeyEnvelope: bytes, signature: sig) { return "ordinary" }
        if versionSavedVerify(signingPublicKey: key, statement: statement, contentKeyEnvelope: bytes, signature: sig) { return "saved" }
        if versionResealedVerify(signingPublicKey: key, statement: statement, contentKeyEnvelope: bytes, signature: sig) { return "resealed" }
        return nil
    }

    func json(_ value: some Encodable) throws -> Any { try JSONSerialization.jsonObject(with: JSONEncoder().encode(value)) }

    /* As the server checks every create before anything else: the seed must derive the id for this workspace and kind. */
    private func made(_ kind: IdKind, _ id: Any?, _ seed: Any?) -> Bool {
        guard let id = id as? String, let seed = seed as? String,
              let derived = try? deriveId(kind: kind, scopeId: workspace, seed: seed), derived == id else { return false }
        minted.append((kind, id, seed))
        return true
    }

    private static var notMade: (Int, Any) { (400, ["code": "invalid", "message": "This id was not made for this workspace"]) }

    /* The item's epoch each move and restore to the top folder named, in order: nil for one that named none. */
    var wrapsNamed: [UInt64?] = []
    private static var stale: (Int, Any) { (409, ["code": "stale", "message": "This item changed since you last saw it. Refresh and try again."]) }

    /*
     * `old` under `parent` by the envelope sent, as packages/db's moveNode and restoreNode write it: nil (stale) when an epoch
     * named isn't the current one. An item's epoch left out is taken, as from the apps before 1.16.
     */
    private func rewrapped(_ old: NodeView, under parent: String, _ sent: [String: Any]) -> NodeView? {
        let named = (sent["keyEpoch"] as? NSNumber)?.uint64Value
        wrapsNamed.append(named)
        guard let seen = seen(old, sent), named == nil || named == old.keyEpoch, let parentEpoch = (sent["parentKeyEpoch"] as? NSNumber)?.uint64Value,
              parentEpoch == nodes[parent]?.keyEpoch, let envelope = sent["keyEnvelope"] as? String else { return nil }
        shelf?.keepKey(old, by: session.userId, owner: true, seen: seen, sameKey: sent["sameKey"] as? Bool == true, above: ancestors(of: old.id))
        return NodeView(
            id: old.id, workspaceId: old.workspaceId, parentId: parent, kind: old.kind, keyEpoch: old.keyEpoch, parentKeyEpoch: parentEpoch,
            keyEnvelope: envelope, metadataVersion: old.metadataVersion, metadataEnvelope: old.metadataEnvelope, currentVersion: nil, trashedAt: nil,
            changeSeq: bump(old), createdAt: nil, updatedAt: nil
        )
        .with(recordOf: shelf == nil ? nil : old)
    }

    /* A new node as the server stores it from a create, signed by the owner. */
    private func store(_ wire: [String: Any], id: String, kind: String, version: VersionView?) -> NodeView {
        var node = NodeView(id: id, workspaceId: workspace, parentId: wire["parentId"] as? String, kind: kind,
                            keyEpoch: (wire["keyEpoch"] as? NSNumber)?.uint64Value ?? 1, parentKeyEpoch: (wire["parentKeyEpoch"] as? NSNumber)?.uint64Value ?? 1,
                            keyEnvelope: wire["keyEnvelope"] as? String ?? "", metadataVersion: 1, metadataEnvelope: wire["metadataEnvelope"] as? String ?? "",
                            currentVersion: version, trashedAt: nil, changeSeq: madeAt, createdAt: nil, updatedAt: nil)
        node.metadataSigner = writer
        node.metadataSignature = wire["metadataSignature"] as? String
        nodes[id] = node
        return node
    }

    /* Folders, upload begin, parts and completion: the creates that are not a node's own routes. */
    private func answerCreate(_ request: URLRequest, parts: [String], body: Data?) throws -> (Int, Any)? {
        let sent = (try? JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any]) ?? [:]
        switch (request.httpMethod ?? "GET", Array(parts.dropFirst(2))) {
        case ("POST", ["folders"]):
            var made: [Any] = []
            for wire in sent["folders"] as? [[String: Any]] ?? [] {
                guard self.made(.node, wire["id"], wire["idSeed"]), let id = wire["id"] as? String else { return Self.notMade }
                guard let kind = try statement(metadata: wire["metadataEnvelope"] as? String ?? "", signature: wire["metadataSignature"] as? String,
                                               node: (workspace, id, "folder", 1))
                else { return (400, ["message": "This change was not signed by your keys"]) }
                statements[id] = kind
                made.append(try json(store(wire, id: id, kind: "folder", version: nil)))
            }
            return (200, ["nodes": made])
        case ("POST", ["uploads"]) where (sent["node"] as? [String: Any])?["existing"] as? Bool == true:
            // A new version of a file there is: its version and object are new, the node and its record stay until it completes.
            guard let wire = sent["node"] as? [String: Any], let nodeId = wire["id"] as? String, nodes[nodeId] != nil,
                  made(.version, sent["versionId"], sent["versionIdSeed"]), made(.object, sent["objectId"], sent["objectIdSeed"]),
                  let versionId = sent["versionId"] as? String, let objectId = sent["objectId"] as? String
            else { return Self.notMade }
            // As packages/db's begin: a new version names the version it replaces, and the key epoch the file has
            // now, or is `stale`.
            if (wire["expectedVersionId"] as? String) != nodes[nodeId]?.currentVersion?.id {
                return (409, ["code": "stale", "message": "This item changed since you last saw it. Refresh and try again."])
            }
            if let epoch = (wire["keyEpoch"] as? NSNumber)?.uint64Value, epoch != nodes[nodeId]?.keyEpoch {
                return (409, ["code": "stale", "message": "This item changed since you last saw it. Refresh and try again."])
            }
            // Held to the folder its save checked (`expectedParentId`): `stale` once the file moved out of it, or is in the trash.
            if let parent = wire["expectedParentId"] as? String, nodes[nodeId]?.parentId != parent || inTrash(nodeId) {
                return (409, ["code": "stale", "message": "This item changed since you last saw it. Refresh and try again."])
            }
            if refuseAmends, wire["amends"] is String {
                return (409, ["code": "stale", "message": "This item changed since you last saw it. Refresh and try again.",
                              "data": ["currentVersionId": nodes[nodeId]?.currentVersion?.id as Any? ?? NSNull(), "amendRefused": true]])
            }
            let suite = (sent["contentSuite"] as? NSNumber)?.uint32Value ?? 0
            guard let versionKind = try statement(version: sent["contentKeyEnvelope"] as? String ?? "", signature: sent["versionSignature"] as? String,
                                                  statement: VersionStatement(workspaceId: workspace, nodeId: nodeId, versionId: versionId, objectId: objectId, contentSuite: suite))
            else { return (400, ["message": "This change was not signed by your keys"]) }
            statements["version:" + versionId] = versionKind
            begins.append(sent)
            let uploadId = UUID().uuidString.lowercased()
            uploads[uploadId] = sent
            let count = (sent["chunkCount"] as? Int) ?? 1
            let urls = (1 ... max(count, 1)).map { ["partNumber": $0, "length": 0, "url": "\(storeAt)/\(uploadId)/\($0)"] as [String: Any] }
            return (200, ["upload": ["id": uploadId, "nodeId": nodeId, "versionId": versionId, "status": "pending", "chunkCount": count],
                          "parts": urls, "urlExpiresAt": "2099-01-01T00:00:00Z"])
        case ("POST", ["uploads"]):
            guard let wire = sent["node"] as? [String: Any], wire["existing"] as? Bool == false, let nodeId = wire["id"] as? String else { return (400, ["message": "Bad upload"]) }
            // Sealed under the folder's key as it is now, or `stale`.
            if let parent = wire["parentId"] as? String, let epoch = (wire["parentKeyEpoch"] as? NSNumber)?.uint64Value,
               let held = nodes[parent], held.keyEpoch != epoch {
                return (409, ["code": "stale", "message": "This item changed since you last saw it. Refresh and try again."])
            }
            guard made(.node, nodeId, wire["idSeed"]), made(.version, sent["versionId"], sent["versionIdSeed"]),
                  made(.object, sent["objectId"], sent["objectIdSeed"]),
                  let versionId = sent["versionId"] as? String, let objectId = sent["objectId"] as? String
            else { return Self.notMade }
            let suite = (sent["contentSuite"] as? NSNumber)?.uint32Value ?? 0
            guard let metadataKind = try statement(metadata: wire["metadataEnvelope"] as? String ?? "", signature: wire["metadataSignature"] as? String,
                                                   node: (workspace, nodeId, "file", 1)),
                  let versionKind = try statement(version: sent["contentKeyEnvelope"] as? String ?? "", signature: sent["versionSignature"] as? String,
                                                  statement: VersionStatement(workspaceId: workspace, nodeId: nodeId, versionId: versionId, objectId: objectId, contentSuite: suite))
            else { return (400, ["message": "This change was not signed by your keys"]) }
            statements[nodeId] = metadataKind
            statements["version:" + versionId] = versionKind
            begins.append(sent)
            let uploadId = UUID().uuidString.lowercased()
            uploads[uploadId] = sent
            let count = (sent["chunkCount"] as? Int) ?? 1
            let urls = (withholdsAddresses ? [] : Array(1 ... max(count, 1))).map { ["partNumber": $0, "length": 0, "url": "\(storeAt)/\(uploadId)/\($0)"] as [String: Any] }
            return (200, ["upload": ["id": uploadId, "nodeId": nodeId, "versionId": versionId, "status": "pending", "chunkCount": count],
                          "parts": urls, "urlExpiresAt": "2099-01-01T00:00:00Z"])
        case ("POST", let rest) where rest.count == 3 && rest[0] == "uploads" && rest[2] == "abort":
            if !abortReplies.isEmpty { return abortReplies.removeFirst() }
            // As packages/db abortUpload answers: a finished upload is never aborted, and says so.
            if completed.contains(rest[1]) {
                return (409, ["code": "conflict", "message": "This upload already finished.", "data": ["upload": "completed"]])
            }
            if uploads[rest[1]] == nil { return (404, ["code": "not-found", "message": "This upload no longer exists."]) }
            aborted.append(rest[1])
            return (200, ["aborted": true])
        // 64 addresses at the most, from the one asked for.
        case ("GET", let rest) where rest.count == 3 && rest[0] == "uploads" && rest[2] == "parts":
            guard let begun = uploads[rest[1]], !aborted.contains(rest[1]) else { return (404, ["code": "not-found", "message": "This upload no longer exists."]) }
            let asked = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
            func number(_ name: String) -> Int { asked.first { $0.name == name }?.value.flatMap(Int.init) ?? 0 }
            let last = min(begun["chunkCount"] as? Int ?? 1, number("from") + min(number("count"), 64) - 1)
            return (200, ["parts": (number("from") ..< max(last + 1, number("from"))).map { ["partNumber": $0, "length": 0, "url": "\(storeAt)/\(rest[1])/\($0)"] as [String: Any] },
                          "urlExpiresAt": "2099-01-01T00:00:00Z"])
        case ("POST", let rest) where rest.count == 3 && rest[0] == "uploads" && rest[2] == "complete":
            guard let begun = uploads[rest[1]], let wire = begun["node"] as? [String: Any], let nodeId = wire["id"] as? String,
                  let versionId = begun["versionId"] as? String, let objectId = begun["objectId"] as? String else { return (404, ["message": "No upload"]) }
            if completed.contains(rest[1]) { return (409, ["message": "This upload is ready."]) }
            beforeComplete?()
            // As packages/db finishCompleting: a new version whose file moved on, or was re-keyed, is `conflicted`; a new
            // file whose folder was re-keyed too.
            if wire["existing"] as? Bool != true, let parent = wire["parentId"] as? String,
               let epoch = (wire["parentKeyEpoch"] as? NSNumber)?.uint64Value, let held = nodes[parent], held.keyEpoch != epoch {
                return (409, ["code": "conflict", "message": "This file changed while it was uploading.", "data": ["conflicted": true]])
            }
            if wire["existing"] as? Bool == true {
                let expected = wire["expectedVersionId"] as? String
                let current = nodes[nodeId]?.currentVersion?.id
                let rekeyed = (wire["keyEpoch"] as? NSNumber).map { $0.uint64Value != nodes[nodeId]?.keyEpoch } ?? false
                if expected != current || rekeyAtComplete || rekeyed {
                    rekeyAtComplete = false
                    return (409, ["code": "conflict", "message": "This file changed while it was uploading.",
                                  "data": ["conflicted": true, "currentVersionId": current as Any? ?? NSNull()]])
                }
                // Moved out of the folder its save checked since begin, or trashed: `conflicted`, naming no version.
                if let parent = wire["expectedParentId"] as? String, nodes[nodeId]?.parentId != parent || inTrash(nodeId) {
                    return (409, ["code": "conflict", "message": "This file changed while it was uploading.",
                                  "data": ["conflicted": true, "currentVersionId": NSNull()]])
                }
            }
            let sent = try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any] ?? [:]
            let name = sent["name"] as? [String: Any]
            // As packages/db startCompleting: a record brought along not signed for the version after the one it names starts nothing.
            if let name {
                guard let at = (name["metadataVersion"] as? NSNumber)?.uint64Value, let envelope = name["metadataEnvelope"] as? String,
                      try statement(metadata: envelope, signature: name["metadataSignature"] as? String, node: (workspace, nodeId, "file", at + 1)) != nil
                else { return (400, ["message": "This change was not signed by your keys"]) }
                completedNames.append(name)
            }
            completed.append(rest[1])
            var version = VersionView(id: versionId, objectId: objectId, contentKeyEnvelope: begun["contentKeyEnvelope"] as? String ?? "", status: "ready",
                                      contentSuite: (begun["contentSuite"] as? NSNumber)?.uint32Value ?? 0, chunkCount: (begun["chunkCount"] as? Int) ?? 1,
                                      contentNonce: begun["contentNonce"] as? String ?? "", plaintextSize: nil, ciphertextSize: begun["ciphertextSize"] as? String, readyAt: nil)
            version.signer = writer
            version.signature = begun["versionSignature"] as? String
            putAside(nodeId, for: version, key: begun["keyId"] as? String, epoch: (wire["keyEpoch"] as? NSNumber)?.uint64Value ?? nodes[nodeId]?.keyEpoch ?? 1)
            if wire["existing"] as? Bool == true, let old = nodes[nodeId] {
                // The version goes live under the record it brought, if the one there is still the one that replaces and it is this
                // person's to replace (`nameToPublish`); else under the record as it was, which the client may re-sign next.
                let taken = name.flatMap { name in
                    !keepsNames && (name["metadataVersion"] as? NSNumber)?.uint64Value == old.metadataVersion
                        && (name["keyEpoch"] as? NSNumber)?.uint64Value == old.keyEpoch && seen(old, name) != nil ? name : nil
                }
                var updated = NodeView(id: old.id, workspaceId: old.workspaceId, parentId: old.parentId, kind: old.kind, keyEpoch: old.keyEpoch,
                                       parentKeyEpoch: old.parentKeyEpoch, keyEnvelope: old.keyEnvelope, metadataVersion: old.metadataVersion + (taken == nil ? 0 : 1),
                                       metadataEnvelope: taken?["metadataEnvelope"] as? String ?? old.metadataEnvelope, currentVersion: version, trashedAt: nil,
                                       changeSeq: bump(old), createdAt: nil, updatedAt: nil)
                updated.metadataSigner = taken == nil ? old.metadataSigner : writer
                updated.metadataSignature = taken?["metadataSignature"] as? String ?? old.metadataSignature
                nodes[nodeId] = updated
                return (200, ["status": "ready", "node": try json(updated)])
            }
            var landed = store(wire, id: nodeId, kind: "file", version: version)
            if let landedSuite {
                // Filed under an envelope suite this device can't open: it landed, but no row of it opens here.
                landed.envelopeSuite = landedSuite
                nodes[nodeId] = landed
            }
            return (200, ["status": "ready", "node": try json(landed)])
        default:
            return nil
        }
    }

    func ancestors(of id: String) -> [NodeView] {
        var out: [NodeView] = []
        var cursor = nodes[id]?.parentId
        while let current = cursor, let node = nodes[current] { out.insert(node, at: 0); cursor = node.parentId }
        return out
    }

    private func subtree(_ id: String) -> [NodeView] {
        guard let node = nodes[id] else { return [] }
        return [node] + nodes.values.filter { $0.parentId == id }.sorted { $0.id < $1.id }.flatMap { subtree($0.id) }
    }

    func answer(_ request: URLRequest, body: Data?) throws -> (Int, Any) {
        let method = request.httpMethod ?? "GET"
        let path = (request.url?.path ?? "").split(separator: "/").map(String.init)
        onRequest?(request)
        if method == "GET", path == ["api", "auth", "identity"] { return (200, ["identity": Auth.json(identityEnvelope)]) }
        if let intercept, let reply = try intercept(method, path, (try? JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any]) ?? [:]) {
            return reply
        }
        let reply = try routed(request, body: body)
        try afterAnswer?(method, path)
        return reply
    }

    /* A server that keeps past keys gives the work of a key change only to an app that says it knows them. */
    private static var tooOld: (Int, Any) { (426, ["code": "unsupported", "message": "Update HushOS to finish this."]) }
    private func saysPastKeys(_ request: URLRequest) -> Bool {
        URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.contains { $0.name == "pastKeys" && $0.value == "1" } == true
    }

    /* As packages/db restoreAsNew: the same stored bytes, under the record sent. */
    private func restoreAsNew(_ body: Data?) throws -> (Int, Any) {
        guard let past, past.served else { return Self.unserved }
        guard let file = ((try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any])?["files"] as? [[String: Any]])?.first,
              let id = file["nodeId"] as? String, let old = nodes[id], let versionId = file["versionId"] as? String else { return (400, ["message": "Bad restore"]) }
        past.restores.append(file)
        func refused(_ reason: String, _ message: String) -> (Int, Any) {
            (200, ["results": [["id": id, "status": "refused", "reason": reason, "code": reason, "message": message]]])
        }
        if !past.refusals.isEmpty {
            let refusal = past.refusals.removeFirst()
            return refused(refusal.reason, refusal.message)
        }
        guard made(.version, versionId, file["versionIdSeed"]) else { return Self.notMade }
        if file["keyEnvelope"] as? String != old.keyEnvelope || file["expectedVersionId"] as? String != old.currentVersion?.id { return refused("stale", "This file changed. Try again.") }
        guard let from = ([old.currentVersion].compactMap(\.self) + (past.earlier[id] ?? [])).first(where: { $0.id == file["fromVersionId"] as? String }) else {
            return refused("gone", "This version no longer exists.")
        }
        let envelope = file["contentKeyEnvelope"] as? String ?? ""
        guard let kind = try statement(version: envelope, signature: file["versionSignature"] as? String,
                                       statement: VersionStatement(workspaceId: workspace, nodeId: id, versionId: versionId, objectId: from.objectId, contentSuite: from.contentSuite))
        else { return (400, ["message": "This change was not signed by your keys"]) }
        statements["version:" + versionId] = kind
        let version = VersionView(id: versionId, objectId: from.objectId, contentKeyEnvelope: envelope, status: "ready", contentSuite: from.contentSuite, chunkCount: from.chunkCount,
                                  contentNonce: from.contentNonce, plaintextSize: nil, ciphertextSize: nil, readyAt: nil, signer: writer, signature: file["versionSignature"] as? String)
        putAside(id, for: version, key: file["keyId"] as? String, epoch: old.keyEpoch)
        // The row it was made of goes, the one whose place it takes stays (packages/db supersede).
        past.earlier[id]?.removeAll { $0.id == from.id }
        nodes[id] = placed(old, under: old.parentId, parentEpoch: old.parentKeyEpoch, envelope: old.keyEnvelope, version: version)
        return (200, ["results": [["id": id, "status": "restored", "node": try json(nodes[id]!)] as [String: Any]]])
    }

    /* A request the server takes up after its answer was lost: routed now, with no test hook in the way. */
    func answerLater(_ method: String, parts: [String], body: Data?) throws -> (Int, Any) {
        var request = URLRequest(url: URL(string: "https://fake.test/" + parts.joined(separator: "/"))!)
        request.httpMethod = method
        return try routed(request, body: body)
    }

    private func routed(_ request: URLRequest, body: Data?) throws -> (Int, Any) {
        lock.lock()
        defer { lock.unlock() }
        let parts = (request.url?.path ?? "").split(separator: "/").map(String.init) // api, drive, nodes, <id>, …
        if parts.first == "store", request.httpMethod == "PUT" {
            if parts.count == 3 { stored["\(parts[1])/\(parts[2])"] = body ?? Data() }
            onPart?(body ?? Data())
            return (200, [:])
        }
        if let answer = try answerCreate(request, parts: parts, body: body) { return answer }
        // The drive as the server serves it, with the key change running in it, if one is.
        if parts.count == 3, parts[2] == "workspace", request.httpMethod == "GET" {
            var view = try json(WorkspaceView(workspaceId: workspace, changeSeq: shelf?.head, grant: nil, root: nodes[root])) as? [String: Any] ?? [:]
            view["grant"] = view["grant"] ?? NSNull()
            view["rotation"] = running.first.map { ["nodeId": $0.key, "targetEpoch": $0.value] as [String: Any] } ?? NSNull()
            return (200, view)
        }
        if let answer = try answerKept(request, parts: parts, body: body) { return answer }
        if parts.count == 5, parts[2] == "workspaces", parts[4] == "epochs" {
            target = max(target, 1) + 1
            return (200, ["from": target, "to": target])
        }
        if parts.count >= 5, parts[2] == "workspaces", ["kept", "replaced"].contains(parts[4]) {
            // As a server without it says of a Drive route it doesn't define.
            return (501, ["code": "unsupported", "message": "This server needs an update first."])
        }
        if parts.count == 6, parts[2] == "workspaces", Array(parts[4...]) == ["versions", "restore"] { return try restoreAsNew(body) }
        if parts.count == 5, parts[2] == "versions", parts[4] == "restore", let (id, list) = past?.earlier.first(where: { $0.value.contains { $0.id == parts[3] } }),
           let old = nodes[id], let from = list.first(where: { $0.id == parts[3] }) {
            // The version itself back in the present one's place, as every release has it.
            nodes[id] = placed(old, under: old.parentId, parentEpoch: old.parentKeyEpoch, envelope: old.keyEnvelope, version: from)
            return (200, ["node": try json(nodes[id]!)])
        }
        guard parts.count >= 5, parts[2] == "nodes" else { return (404, ["message": "Not here"]) }
        let id = parts[3]
        switch (request.httpMethod ?? "GET", Array(parts.dropFirst(4))) {
        case ("GET", ["children"]):
            if failListings { return (503, ["message": "Try again."]) }
            guard let folder = nodes[id] else { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
            if inTrash(id) { return (409, ["code": "trashed", "message": "This item is in the trash. Restore it first."]) }
            let children = nodes.values.filter { $0.parentId == id && !trashed.contains($0.id) }.sorted { $0.id < $1.id }
            let after = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "after" }?.value
            let left = children.filter { child in after.map { child.id > $0 } ?? true }
            let page = childrenPage.map { Array(left.prefix($0)) } ?? left
            return (200, ["folder": try json(folder), "ancestors": try ancestors(of: id).map(json), "children": try page.map(json),
                          "nextCursor": page.count < left.count ? page.last!.id as Any : NSNull()])
        case ("POST", ["trash"]), ("POST", ["restore"]):
            let goes = parts.last == "trash"
            guard var old = nodes[id] else { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
            let sent = try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any] ?? [:]
            if !goes, let toRoot = sent["toRoot"] as? [String: Any] {
                guard let rewrapped = rewrapped(old, under: root, toRoot) else { return Self.stale }
                old = rewrapped
            }
            if goes, old.trashedAt != nil { return (409, ["code": "trashed", "message": "This item is already in the trash."]) }
            if goes { trashed.insert(id) } else { trashed.remove(id) }
            let now = old.with(trashedAt: .some(goes ? "2026-12-01T00:00:00.000Z" : nil))
            nodes[id] = shelf == nil ? now : now.placed(now.parentId, parentKeyEpoch: now.parentKeyEpoch, keyEnvelope: now.keyEnvelope, changeSeq: bump(old))
            return (200, ["node": try json(nodes[id]!)])
        case ("GET", ["history"]):
            guard let past, past.served else { return Self.unserved }
            guard let node = nodes[id] else { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
            let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
            return (200, try past.page(node, after: query.first { $0.name == "after" }?.value, listsOnce: query.contains { $0.name == "lists" && $0.value == "once" }, json: json))
        case ("GET", ["versions"]):
            // As packages/db's listVersions: there until it is purged, in the trash or not.
            guard let node = nodes[id] else { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
            guard shelf != nil || past != nil, let current = node.currentVersion else { return (200, ["versions": [Any]()]) }
            return (200, ["versions": try ([current] + (past?.earlier[id] ?? [])).map { version -> [String: Any] in
                var row = try json(version) as? [String: Any] ?? [:]
                (row["current"], row["createdAt"]) = (version.id == current.id, "2026-12-01T00:00:00.000Z")
                return row
            }])
        case ("POST", ["parent"]):
            // A move: the node takes its new parent and envelope, unless the test made moves fail.
            if failMoves { return (409, ["message": "Not now"]) }
            let sent = try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any] ?? [:]
            guard let old = nodes[id], let parent = sent["parentId"] as? String else { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
            guard let moved = rewrapped(old, under: parent, sent) else { return Self.stale }
            nodes[id] = moved
            return (200, ["node": try json(moved)])
        case ("POST", ["copy"]):
            // A copy: stored only under the owner's valid signature, ordinary or re-sealed, as the server checks it.
            let sent = try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any] ?? [:]
            guard made(.node, (sent["node"] as? [String: Any])?["id"], (sent["node"] as? [String: Any])?["idSeed"]),
                  made(.version, sent["versionId"], sent["versionIdSeed"]) else { return Self.notMade }
            guard let source = nodes[id], let wire = sent["node"] as? [String: Any], let newId = wire["id"] as? String,
                  let sourceVersion = source.currentVersion, let versionId = sent["versionId"] as? String,
                  let contentKeyEnvelope = sent["contentKeyEnvelope"] as? String, let metadataEnvelope = wire["metadataEnvelope"] as? String
            else { return (400, ["message": "Bad copy"]) }
            guard let metadataKind = try statement(metadata: metadataEnvelope, signature: wire["metadataSignature"] as? String, node: (workspace, newId, source.kind, 1)),
                  let versionKind = try statement(version: contentKeyEnvelope, signature: sent["versionSignature"] as? String,
                                                  statement: VersionStatement(workspaceId: workspace, nodeId: newId, versionId: versionId, objectId: sourceVersion.objectId,
                                                                              contentSuite: sourceVersion.contentSuite))
            else { return (400, ["message": "This change was not signed by your keys"]) }
            statements[newId] = metadataKind
            statements["version:" + versionId] = versionKind
            var version = VersionView(id: versionId, objectId: sourceVersion.objectId, contentKeyEnvelope: contentKeyEnvelope, status: "ready",
                                      contentSuite: sourceVersion.contentSuite, chunkCount: 1, contentNonce: sourceVersion.contentNonce,
                                      plaintextSize: nil, ciphertextSize: nil, readyAt: nil)
            version.signer = writer
            version.signature = sent["versionSignature"] as? String
            putAside(newId, for: version, key: sent["keyId"] as? String, epoch: (wire["keyEpoch"] as? NSNumber)?.uint64Value ?? 1)
            var copied = NodeView(id: newId, workspaceId: workspace, parentId: wire["parentId"] as? String, kind: source.kind,
                                  keyEpoch: (wire["keyEpoch"] as? NSNumber)?.uint64Value ?? 1, parentKeyEpoch: (wire["parentKeyEpoch"] as? NSNumber)?.uint64Value ?? 1,
                                  keyEnvelope: wire["keyEnvelope"] as? String ?? "", metadataVersion: 1, metadataEnvelope: metadataEnvelope,
                                  currentVersion: version, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
            copied.metadataSigner = writer
            copied.metadataSignature = wire["metadataSignature"] as? String
            nodes[newId] = copied
            return (200, ["node": try json(copied)])
        case ("POST", ["metadata"]):
            // A rename: stored only under the owner's valid signature over the next metadata version, as the server checks it.
            let sent = try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any] ?? [:]
            guard let old = nodes[id], let envelope = sent["metadataEnvelope"] as? String,
                  (sent["metadataVersion"] as? NSNumber)?.uint64Value == old.metadataVersion else { return (409, ["message": "Changed"]) }
            guard let seen = seen(old, sent) else { return Self.stale }
            guard let kind = try statement(metadata: envelope, signature: sent["metadataSignature"] as? String,
                                           node: (workspace, id, old.kind, old.metadataVersion + 1))
            else { return (400, ["message": "This change was not signed by your keys"]) }
            statements["rename:" + id] = kind
            shelf?.keepName(old, by: session.userId, owner: true, seen: seen)
            var renamed = NodeView(id: old.id, workspaceId: old.workspaceId, parentId: old.parentId, kind: old.kind, keyEpoch: old.keyEpoch,
                                   parentKeyEpoch: old.parentKeyEpoch, keyEnvelope: old.keyEnvelope, metadataVersion: old.metadataVersion + 1,
                                   metadataEnvelope: envelope, currentVersion: old.currentVersion, trashedAt: nil,
                                   changeSeq: bump(old), createdAt: nil, updatedAt: nil)
            renamed.metadataSigner = writer
            renamed.metadataSignature = sent["metadataSignature"] as? String
            nodes[id] = renamed
            return (200, ["node": try json(renamed)])
        case ("POST", ["rotation"]):
            guard nodes[id] != nil else { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
            rotationStarted = true
            let frozen = (try? JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any])?["frozen"] as? Bool == true
            starts.append((id, frozen))
            if running[id] == nil, frozen { thawing.insert(id) }
            target = running[id] ?? (nodes[id]?.keyEpoch ?? 1) + 1
            running[id] = target
            return (200, ["rotation": ["nodeId": id, "targetEpoch": target]])
        case (_, ["rotation", "work"]) where past != nil && !saysPastKeys(request),
             (_, ["rotation", "items"]) where past != nil && !saysPastKeys(request):
            return Self.tooOld
        case ("GET", ["rotation", "work"]):
            // What was set aside, and what is in it, is no work of a change that wasn't started for it.
            let thawed = thawing.contains(id) ? id : nil
            let due = subtree(id).filter { $0.keyEpoch < target && !inFrozen($0.id, but: thawed) }.sorted { (ancestors(of: $0.id).count, $0.id) < (ancestors(of: $1.id).count, $1.id) }
            if due.isEmpty {
                running[id] = nil
                thawing.remove(id)
                // Finished: the keys before are dropped, as finishRotation does. Not of what is set aside.
                for node in subtree(id) where node.prevKeyEnvelope != nil && !inFrozen(node.id) { nodes[node.id] = shelf == nil ? node.with(prev: .some(nil)) : node.unchained }
                for node in subtree(id) where !inFrozen(node.id) { shelf?.rekeyed(node) }
            }
            // Past a node a walk couldn't apply, as packages/db's listRotationWork takes `after`: by depth, then id.
            func place(_ node: NodeView) -> String { String(format: "%03d:", ancestors(of: node.id).count) + node.id }
            let after = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "after" }?.value
            let left = due.filter { node in after.map { place(node) > $0 } ?? true }
            let batch = batchSize.map { Array(left.prefix($0)) } ?? left
            let next: Any = batch.count < left.count ? batch.last.map(place) as Any : NSNull()
            return (200, ["rotation": ["nodeId": id, "targetEpoch": target], "nodes": try batch.map(work), "nextCursor": next, "done": due.isEmpty])
        case ("POST", ["rotation", "items"]):
            let asked = (try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any])?["items"] as? [String] ?? []
            return (200, ["nodes": try asked.compactMap { nodes[$0] }.filter { !inFrozen($0.id) }.map(work)])
        case ("POST", ["rotation", "freeze"]):
            let sent = (try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any])?["nodes"] as? [[String: Any]] ?? []
            freezes.append(sent.compactMap { $0["id"] as? String })
            if !holds { return (403, ["code": "forbidden", "message": "Only the owner can do this."]) }
            return (200, ["results": sent.map { item -> [String: Any] in
                let itemId = item["id"] as? String ?? ""
                let (status, changeSeq) = freeze(itemId, in: id, seen: (item["changeSeq"] as? NSNumber)?.intValue)
                var result: [String: Any] = ["id": itemId, "status": status]
                result["changeSeq"] = changeSeq
                return result
            }])
        case ("POST", ["rotation", "nodes"]):
            rotationSends += 1
            let sent = (try JSONSerialization.jsonObject(with: body ?? Data()) as? [String: Any])?["nodes"] as? [[String: Any]] ?? []
            rotationBatches.append(sent.compactMap { $0["id"] as? String })
            if failRotationSends.contains(rotationSends) { return (500, ["message": "The connection dropped."]) }
            try beforeRotationSend?(rotationBatches.last ?? [])
            var results: [[String: String]] = []
            for wire in sent {
                guard let nodeId = wire["id"] as? String, let old = nodes[nodeId] else { continue }
                // Each node judged on its own, as rotateNodeIn does: a change order the server has moved past (another
                // device's batch applied it) is stale; below the top, the parent must be at the target already, and at the
                // epoch the node was wrapped under.
                if (wire["changeSeq"] as? NSNumber)?.intValue != old.changeSeq {
                    results.append(["id": nodeId, "status": "stale"])
                    continue
                }
                if nodeId != id, let parentId = old.parentId, let parent = nodes[parentId] {
                    if parent.keyEpoch < target {
                        results.append(["id": nodeId, "status": "parent-not-ready"])
                        continue
                    }
                    if parent.keyEpoch != (wire["parentKeyEpoch"] as? NSNumber)?.uint64Value {
                        results.append(["id": nodeId, "status": "stale"])
                        continue
                    }
                }
                if inFrozen(nodeId, but: thawing.contains(id) ? id : nil) {
                    results.append(["id": nodeId, "status": "stale"])
                    continue
                }
                if let more = untaken[nodeId], more > 0 {
                    untaken[nodeId] = more - 1
                    results.append(["id": nodeId, "status": "unsupported"])
                    continue
                }
                let rotated = wire["rotated"] as? [String: Any]
                // A file with past keys only from an app that says it knows them.
                if rotated != nil, let past, past.history(nodeId, before: nil) != nil,
                   request.url?.query?.contains("pastKeys=1") != true || rotated?["ring"] == nil {
                    results.append(["id": nodeId, "status": "unsupported"])
                    continue
                }
                let fromKept = (rotated?["metadataFromKept"] as? NSNumber)?.uint64Value
                let carriesName = rotated != nil && rotated?["metadataEnvelope"] is NSNull
                let carried = Set((rotated?["versions"] as? [[String: Any]] ?? []).filter { $0["contentKeyEnvelope"] is NSNull }.compactMap { $0["id"] as? String })
                // Only the owner says that something new doesn't open, or puts an earlier name back; and only one that is kept.
                if !holds, fromKept != nil || rotated?["hold"] as? Bool == true || carriesName && old.metadataUnopened != true
                    || !carried.isEmpty && old.currentVersion?.unopened != true {
                    results.append(["id": nodeId, "status": "unsupported"])
                    continue
                }
                if let fromKept, shelf?.names[nodeId]?.contains(where: { $0.metadataVersion == fromKept && $0.keyEpoch == old.keyEpoch && $0.metadataUnopened != true }) != true {
                    results.append(["id": nodeId, "status": "stale"])
                    continue
                }
                let metadataVersion = old.metadataVersion + (fromKept == nil ? 0 : 1)
                // As the server does: a re-sealed envelope is stored only under its writer's valid signature, ordinary or re-sealed.
                var signature: String?
                var version = old.currentVersion
                if let rotated {
                    signature = rotated["metadataSignature"] as? String
                    if !carriesName {
                        guard let kind = try statement(metadata: rotated["metadataEnvelope"] as? String ?? "", signature: signature,
                                                       node: (old.workspaceId, old.id, old.kind, metadataVersion)) else {
                            results.append(["id": nodeId, "status": "bad-signature"])
                            continue
                        }
                        statements[nodeId] = kind
                    }
                    var refused = false
                    for sent in rotated["versions"] as? [[String: Any]] ?? [] {
                        if let taken = sent["id"] as? String, carried.contains(taken) {
                            if version?.id == taken { version?.unopened = true }
                            continue
                        }
                        guard let current = version, sent["id"] as? String == current.id, let envelope = sent["contentKeyEnvelope"] as? String,
                              let kind = try statement(version: envelope, signature: sent["signature"] as? String,
                                                       statement: VersionStatement(workspaceId: old.workspaceId, nodeId: old.id, versionId: current.id,
                                                                                   objectId: current.objectId, contentSuite: current.contentSuite))
                        else { refused = true; break }
                        statements["version:" + current.id] = kind
                        version = VersionView(id: current.id, objectId: current.objectId, contentKeyEnvelope: envelope, status: current.status,
                                              contentSuite: current.contentSuite, chunkCount: current.chunkCount, contentNonce: current.contentNonce,
                                              plaintextSize: nil, ciphertextSize: nil, readyAt: nil, signer: writer, signature: sent["signature"] as? String)
                    }
                    if refused {
                        results.append(["id": nodeId, "status": "bad-signature"])
                        continue
                    }
                    for link in rotated["links"] as? [[String: Any]] ?? [] {
                        if let id = link["id"] as? String, let secret = link["secretEnvelope"] as? String { linksSealed[id] = (secret, target) }
                    }
                }
                // Its past goes with its key.
                if let rotated, let refused = past?.take(old, rotated["ring"] as? [String: Any], fresh: target, by: session.userId, holder: holds) {
                    results.append(["id": nodeId, "status": refused])
                    continue
                }
                // Its key before, kept for what it holds that the walk hasn't reached: still wrapped under it.
                // One whose envelope opens for nobody under its label has no key before to keep (the real server opens nothing).
                if rotated != nil {
                    if let before = planted.contains(nodeId) || shelf != nil ? try? serverKey(nodeId) : try serverKey(nodeId) { previousKeys[nodeId, default: [:]][old.keyEpoch] = before }
                    if rotated?["hold"] as? Bool == true { shelf?.held.insert(nodeId) } else { shelf?.names[nodeId] = nil }
                }
                nodes[nodeId] = NodeView(
                    id: old.id, workspaceId: old.workspaceId, parentId: old.parentId, kind: old.kind,
                    keyEpoch: rotated == nil ? old.keyEpoch : target, parentKeyEpoch: (wire["parentKeyEpoch"] as? NSNumber)?.uint64Value ?? old.parentKeyEpoch,
                    keyEnvelope: wire["keyEnvelope"] as? String ?? old.keyEnvelope, metadataVersion: metadataVersion,
                    metadataEnvelope: rotated?["metadataEnvelope"] as? String ?? old.metadataEnvelope,
                    currentVersion: version, trashedAt: nil, changeSeq: bump(old), createdAt: nil, updatedAt: nil
                )
                // Served beside the new key until the run finishes, as rotateNodeIn stores it.
                nodes[nodeId]?.prevKeyEnvelope = rotated == nil ? old.prevKeyEnvelope : old.prevKeyEnvelope ?? rotated?["prevKeyEnvelope"] as? String ?? old.keyEnvelope
                nodes[nodeId]?.metadataUnopened = rotated == nil ? old.metadataUnopened : carriesName ? true : nil
                nodes[nodeId]?.prevKeyEpoch = rotated == nil ? old.prevKeyEpoch : old.prevKeyEpoch ?? old.keyEpoch
                nodes[nodeId]?.prevParentKeyEpoch = rotated == nil ? old.prevParentKeyEpoch : old.prevParentKeyEpoch ?? old.parentKeyEpoch
                if let signature {
                    nodes[nodeId]?.metadataSigner = writer
                    nodes[nodeId]?.metadataSignature = signature
                } else {
                    nodes[nodeId]?.metadataSigner = old.metadataSigner
                    nodes[nodeId]?.metadataSignature = old.metadataSignature
                }
                results.append(["id": nodeId, "status": "ok"])
            }
            return (200, ["results": results])
        default:
            return (404, ["message": "Not here"])
        }
    }
}

final class FakeDriveProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host != "127.0.0.1" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        // URLSession hands a protocol the body as a stream.
        var body = request.httpBody
        if body == nil, let stream = request.httpBodyStream {
            stream.open()
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let read = stream.read(&buffer, maxLength: buffer.count)
                if read <= 0 { break }
                data.append(buffer, count: read)
            }
            stream.close()
            body = data
        }
        sent = body
        guard let meanwhile = FakeDrive.current?.meanwhile, let path = request.url?.path else { return answer() }
        // Held without blocking the one thread every URLProtocol loads on, and answered there.
        nonisolated(unsafe) let (loading, thread) = (self, Thread.current)
        Task.detached {
            await meanwhile(path)
            loading.answer(on: thread)
        }
    }

    private var sent: Data?

    private func answer(on thread: Thread) {
        perform(#selector(answer as () -> Void), on: thread, with: nil, waitUntilDone: false, modes: [RunLoop.Mode.common.rawValue])
    }

    @objc private func answer() {
        let body = sent
        do {
            guard let server = FakeDrive.current else { throw URLError(.cannotConnectToHost) }
            let (status, reply) = try server.answer(request, body: body)
            let data = try JSONSerialization.data(withJSONObject: reply)
            // A part's PUT answers with the ETag completion needs.
            let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
                                           headerFields: ["Content-Type": "application/json", "ETag": "\"part\""])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}
