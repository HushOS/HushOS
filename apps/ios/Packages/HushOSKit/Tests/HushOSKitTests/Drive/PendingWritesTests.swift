import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * A new folder and an upload start without waiting on what they needn't: no key epoch asked for in the own drive, a
 * family folder's drawn a few at a time, the folder's row drawn before the server answers, an upload's from its queueing,
 * and a landed upload listing only its own folder again. Each fails on its defect.
 */
extension OnFakeDrive {
    @Suite struct PendingWritesTests {
        /* Requests counted from the transport's thread. */
        final class Count: @unchecked Sendable {
            private let lock = NSLock()
            private var n = 0
            func add() { lock.withLock { n += 1 } }
            var value: Int { lock.withLock { n } }
        }

        func ownVault(_ server: FakeDrive) async throws -> Vault {
            FakeDrive.current = server
            let vault = Vault(api: DriveAPI(session: server.session, configuration: FakeDrive.configuration), session: server.session)
            await vault.adopt(workspace: WorkspaceView(workspaceId: server.workspace, changeSeq: nil, grant: nil, root: server.nodes[server.root]),
                              key: server.workspaceKey)
            await vault.adopt(identity: server.identity)
            await vault.adopt(signers: try server.ownerTrusts())
            return vault
        }

        /*
         * The own drive is personal: the server takes epoch 1 there without a draw (and hands out 1 when asked), so a new
         * folder and a new file go with no request for one, made at 1, their keys wrapped under that context. Fails if
         * either asks (an extra round trip before every create), or seals under an epoch it didn't send.
         */
        @Test func aPersonalFolderAndUploadAskForNoEpoch() async throws {
            let server = try FakeDrive()
            let vault = try await ownVault(server)
            let asks = Count()
            server.intercept = { _, parts, _ in
                if parts.last == "epochs" { asks.add() }
                return nil
            }
            _ = try await vault.listChildren(of: server.root)

            let made = try await vault.createFolder(in: server.root, name: "Trips")
            let folder = try #require(server.locked { server.nodes[made.id] })
            #expect(folder.keyEpoch == 1)
            let rootKey = try #require(await vault.nodeKey(server.root))
            let rootEpoch = try #require(server.locked { server.nodes[server.root] }).keyEpoch
            let opened = try nodeOpen(ctx: NodeKeyContext(workspaceId: server.workspace, nodeId: made.id, parentId: server.root, parentKeyEpoch: rootEpoch, keyEpoch: 1),
                                      parentKey: rootKey, keyEnvelope: try base64urlDecode(value: folder.keyEnvelope))
            #expect(opened == (await vault.nodeKey(made.id)))

            let file = AppGroup.temporary.appendingPathComponent("pending-writes-\(UUID().uuidString).txt")
            try Data("hello".utf8).write(to: file)
            defer { try? FileManager.default.removeItem(at: file) }
            let uploaded = try await vault.upload(fileURL: file, name: "a.txt", mime: "text/plain", in: made.id, replacing: nil)
            #expect(server.locked { server.nodes[uploaded.id] }?.keyEpoch == 1)
            #expect(asks.value == 0)
        }

        /*
         * A family folder holds a new node to epochs its counter reached, and a key change another device starts draws its
         * target above them: so each new folder there allocates its own epoch right before it is made, never one drawn ahead,
         * and seals under the epoch it was handed. Fails if a family create skips the allocation, reuses an earlier one, or
         * takes the own drive's epoch 1.
         */
        @Test func aFamilyFolderAllocatesItsEpochForEachCreate() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)

            let trips = try await phone.vault.createFolder(in: family.rootId, name: "Trips")
            let plans = try await phone.vault.createFolder(in: family.rootId, name: "Plans")
            let draws = server.sent("/api/drive/workspaces/\(family.workspaceId)/epochs")
            #expect(draws.count == 2)
            #expect(draws.allSatisfy { ($0["count"] as? NSNumber)?.intValue == 1 })
            let sent = server.sent("/api/drive/folders").compactMap { ($0["folders"] as? [[String: Any]])?.first }
            #expect(sent.count == 2)
            var epochs: [UInt64] = []
            for (made, folder) in zip([trips, plans], sent) {
                let keyEpoch = try #require((folder["keyEpoch"] as? NSNumber)?.uint64Value)
                epochs.append(keyEpoch)
                let opened = try nodeOpen(ctx: NodeKeyContext(workspaceId: family.workspaceId, nodeId: made.id, parentId: family.rootId, parentKeyEpoch: 1, keyEpoch: keyEpoch),
                                          parentKey: family.rootKey, keyEnvelope: try base64urlDecode(value: try #require(folder["keyEnvelope"] as? String)))
                #expect(opened.count == 32)
            }
            #expect(Set(epochs).count == 2)
            #expect(!epochs.contains(1))
        }

        /*
         * The new folder's row is on screen from before its creation is sent until after the server answered, and goes when
         * the server refuses it, with the refusal handed back to be said; nothing is filed. Fails if the row waits for the
         * answer, or outlives a failure.
         */
        @MainActor @Test func aPendingFolderIsShownBeforeTheAnswerAndGoesOnFailure() async throws {
            let server = try FakeDrive()
            let vault = try await ownVault(server)
            _ = try await vault.listChildren(of: server.root)
            let pending = PendingFolders()
            let asked = Count()
            server.intercept = { method, parts, _ in
                guard method == "POST", parts.last == "folders" else { return nil }
                asked.add()
                return (500, ["message": "Down for a moment."])
            }
            var before: [String] = []
            var answered: [String] = []
            var filed: [Opened] = []
            await #expect(throws: (any Error).self) {
                _ = try await pending.create(named: "Trips", in: server.root, filed: { filed.append($0) }) {
                    before = pending.rows(in: server.root).map(\.name)
                    do {
                        return try await vault.createFolder(in: server.root, name: "Trips")
                    } catch {
                        // The server has answered (refused): the row stood through the whole request.
                        answered = pending.rows(in: server.root).map(\.name)
                        throw error
                    }
                }
            }
            #expect(asked.value == 1)
            #expect(before == ["Trips"])
            #expect(answered == ["Trips"])
            #expect(pending.rows.isEmpty)
            #expect(filed.isEmpty)

            // Answered: the real row is filed while the pending one still stands (nothing blinks), then it goes.
            server.intercept = nil
            var standing: [String] = []
            let made = try await pending.create(named: "Plans", in: server.root, filed: { _ in standing = pending.rows.map(\.name) }) {
                try await vault.createFolder(in: server.root, name: "Plans")
            }
            #expect(standing == ["Plans"])
            #expect(pending.rows.isEmpty)
            #expect(made.name == "Plans")
        }
    }
}

/*
 * Files on their way as their folder draws them (PendingUploads, read from the queue), folders made here while their parent's
 * first listing is out (ConfirmedFolders), and what a landing lists again.
 */
@MainActor @Suite struct PendingUploadRowsTests {
    static func row(_ id: String, in folder: String = "f") -> Opened {
        Opened(node: NodeView(id: id, workspaceId: "w", parentId: folder, kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "",
                              metadataVersion: 1, metadataEnvelope: "", currentVersion: nil, trashedAt: nil, changeSeq: 1,
                              createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:00:00.000Z"),
               metadata: NodeMetadata(name: id, mime: nil, size: nil, modified: nil, attributes: [:]), nodeKey: nil)
    }

    static let me = AccountOwner(userId: "me", origin: "https://drive.test")
    static let them = AccountOwner(userId: "them", origin: "https://drive.test")

    static func upload(_ name: String, in folder: String? = "f", _ stage: QueuedUpload.Stage = .waiting, node: String? = nil,
                       replacing: Bool = false, owner: AccountOwner? = me, id: UUID = UUID()) -> QueuedUpload {
        QueuedUpload(id: id, name: name, folderId: folder, replacing: replacing, stage: stage,
                     node: node.map { NodeRef(workspaceId: "w", nodeId: $0) }, owner: owner)
    }

    /*
     * Whatever put it in the queue (picked here, restored at a relaunch, handed over by Save to HushOS), this account's new
     * file is drawn in its folder from the queue alone; another account's, a replacement and a failure are not. Fails if
     * a row depends on being registered by the screen that queued it.
     */
    @Test func aQueuedUploadIsDrawnFromTheQueueAlone() {
        let pending = PendingUploads(account: Self.me)
        let queue = [Self.upload("a.jpg", in: "F"), Self.upload("theirs.jpg", owner: Self.them), Self.upload("new version.jpg", replacing: true),
                     Self.upload("broken.jpg", .failed), Self.upload("b.jpg", in: "other")]
        #expect(pending.rows(in: "f", queue: queue).map(\.name) == ["a.jpg"])
        #expect(pending.rows(in: "f", queue: queue).first?.kind == .file)
        #expect(pending.rows(in: "other", queue: queue).map(\.name) == ["b.jpg"])
    }

    /*
     * Its folder lists its node (readable or not) before the completion was acknowledged here (a lost answer, retried): the
     * placeholder goes then, and a later landing doesn't bring it back. Fails on the real row and a spinner side by side.
     */
    @Test func aListingRetiresAnUploadBeforeItsLandingIsAcknowledged() {
        let pending = PendingUploads(account: Self.me)
        let node = UUID().uuidString.lowercased()
        let finishing = Self.upload("a.jpg", .finishing, node: node)
        pending.listed([node.uppercased()], in: "F", queue: [finishing])
        #expect(pending.rows(in: "f", queue: [finishing]).isEmpty)
        let done = Self.upload("a.jpg", .done, node: node, id: finishing.id)
        pending.landed(done, opened: true)
        #expect(pending.rows(in: "f", queue: []).isEmpty)
    }

    /*
     * Landed, it stays drawn after the panel lets its record go, and a listing without it proves nothing; once its folder
     * lists the node it never comes back. One whose row didn't open in this process is not drawn at all (its row shows as
     * one that doesn't open). Fails on a gap before the real row, a spinner left beside an unreadable row, or one that returns.
     */
    @Test func aLandedUploadGivesWayOnlyToItsRealRow() {
        let pending = PendingUploads(account: Self.me)
        let node = UUID().uuidString.lowercased()
        let done = Self.upload("a.jpg", .done, node: node)
        pending.landed(done, opened: true)
        #expect(pending.rows(in: "f", queue: []).map(\.name) == ["a.jpg"])
        pending.listed(["someone-else"], in: "f", queue: [])
        #expect(pending.rows(in: "f", queue: []).count == 1)
        pending.listed([node], in: "f", queue: [])
        #expect(pending.rows(in: "f", queue: [done]).isEmpty)

        let unopened = Self.upload("b.jpg", .done, node: UUID().uuidString)
        pending.landed(unopened, opened: false)
        #expect(pending.rows(in: "f", queue: [unopened]).isEmpty)
    }

    /*
     * Where the vault says a landed node stands: moved to another folder, trashed or gone retires it; live in its own folder,
     * or not held here, says nothing. Fails if a file moved away before its folder was listed spins there for good, or if
     * not knowing is taken for a deletion.
     */
    @Test func aLandedUploadMovedOrGoneElsewhereIsRetired() {
        let pending = PendingUploads(account: Self.me)
        let uploads = (0 ..< 5).map { Self.upload("\($0).jpg", .done, node: "n\($0)") }
        for upload in uploads { pending.landed(upload, opened: true) }
        // Only landed files are asked about: one on its way, or failed, has no row anywhere yet.
        let awaiting = pending.awaiting([Self.upload("sending.jpg", .sending, node: "s"), Self.upload("failed.jpg", .failed, node: "x")])
        #expect(awaiting.count == 5)
        pending.settle(uploads[0].id, drawnIn: "f", standing: .absent)
        pending.settle(uploads[1].id, drawnIn: "f", standing: .live(Self.row("n1", in: "F")))
        pending.settle(uploads[2].id, drawnIn: "f", standing: .live(Self.row("n2", in: "elsewhere")))
        pending.settle(uploads[3].id, drawnIn: "f", standing: .held)
        pending.settle(uploads[4].id, drawnIn: "f", standing: .removed)
        #expect(pending.rows(in: "f", queue: []).map(\.name) == ["0.jpg", "1.jpg"])
    }

    /*
     * A listing of a big import retires its files with one lookup each, counted, never by time. Fails if each file scans the
     * listing (millions of comparisons on the main actor for a few thousand files).
     */
    @Test func aBigListingRetiresItsFilesInLinearTime() {
        let pending = PendingUploads(account: Self.me)
        let count = 3000
        let nodes = (0 ..< count).map { _ in UUID().uuidString.lowercased() }
        let queue = nodes.map { Self.upload("x", .done, node: $0) }
        pending.listed(nodes.map { $0.uppercased() }, in: "f", queue: queue)
        #expect(pending.rows(in: "f", queue: queue).isEmpty)
        #expect(pending.probes == count)
    }

    /*
     * A landing carries whose upload it was, and is checked against the account of the drive told: another account's is
     * neither kept nor drawn, and a landed file of the last account isn't drawn for the next. Fails if a landing vouches for
     * itself (another account's file shown in a folder both can see).
     */
    @Test func aLandingIsCheckedAgainstTheDrivesAccount() {
        let pending = PendingUploads(account: Self.me)
        pending.landed(Self.upload("theirs.jpg", .done, node: "t", owner: Self.them), opened: true)
        #expect(pending.rows(in: "f", queue: []).isEmpty)
        pending.landed(Self.upload("mine.jpg", .done, node: "m"), opened: true)
        #expect(pending.rows(in: "f", queue: []).map(\.name) == ["mine.jpg"])
        pending.account = Self.them
        #expect(pending.rows(in: "f", queue: []).isEmpty)
    }

    /*
     * An upload's landing that comes before any drive listens is handed over when one does, once; a keep's isn't (the first
     * listings show it). Fails if a file finished in a background launch loses its placeholder for want of a listener.
     */
    @Test func aLandingBeforeAnyListenerIsHandedOverOnce() {
        let relay = LandingRelay()
        let early = Self.upload("early.jpg", .done, node: "e")
        relay.land(.upload(early, opened: true))
        relay.land(.keep)
        var heard: [String] = []
        relay.listen { landing in
            if case .upload(let upload, _) = landing { heard.append(upload.name) } else { heard.append("keep") }
        }
        #expect(heard == ["early.jpg"])
        relay.land(.upload(Self.upload("late.jpg", .done, node: "l"), opened: true))
        #expect(heard == ["early.jpg", "late.jpg"])
    }

    /*
     * A folder made here while its parent's first listing is out is drawn, known by id, and merged once into the listing
     * that lands (then let go of); a family's clearing and a new session let go of it. Fails if a confirmed folder vanishes
     * until a later listing, or outlives its family or session.
     */
    @Test func aConfirmedFolderStandsUntilItsParentsListingTakesIt() {
        var held = ConfirmedFolders()
        let made = Self.row("made", in: "p")
        // Its parent already listed takes the row itself: nothing is held to be merged back later.
        held.confirm(made, parentListed: true)
        #expect(held.isEmpty)
        held.confirm(made, parentListed: false)
        #expect(held.rows(in: "p").map(\.id) == ["made"])
        #expect(held.row("made") != nil)
        let landed = held.merge([Self.row("other", in: "p")], in: "p")
        #expect(landed.map(\.id) == ["other", "made"])
        #expect(held.rows(in: "p").isEmpty)
        #expect(held.merge([], in: "p").isEmpty)

        // Moved or trashed from here before its parent was listed: never merged back.
        held.confirm(made, parentListed: false)
        held.left(["made"])
        #expect(held.merge([], in: "p").isEmpty)
        held.confirm(made, parentListed: false)
        held.confirm(Self.row("mine", in: "q").withWorkspace("own"), parentListed: false)
        held.clear(workspaces: ["w"])
        #expect(held.row("made") == nil)
        #expect(held.row("mine") != nil)
        held.reset()
        #expect(held.isEmpty)
    }

    /*
     * An upload that lands lists its own folder again, on screen or with its first listing under way, and none of the others;
     * a keep, all of them. Fails if one file relists every folder, or a folder still loading misses it.
     */
    @Test func aLandedUploadListsOnlyItsFolderAgain() {
        let listed = ["root", "F", "photos"]
        let upload = { (folder: String) in Landing.upload(Self.upload("a", in: folder, .done, node: "n"), opened: true) }
        #expect(upload("f").folders(listed: listed, loading: []) == ["F"])
        #expect(upload("new").folders(listed: listed, loading: ["NEW"]) == ["NEW"])
        #expect(upload("closed").folders(listed: listed, loading: ["new"]).isEmpty)
        #expect(Set(Landing.keep.folders(listed: listed, loading: ["new"])) == Set(listed + ["new"]))
    }
}

private extension Opened {
    func withWorkspace(_ workspace: String) -> Opened {
        Opened(node: NodeView(id: node.id, workspaceId: workspace, parentId: node.parentId, kind: node.kind, keyEpoch: 1, parentKeyEpoch: 1,
                              keyEnvelope: "", metadataVersion: 1, metadataEnvelope: "", currentVersion: nil, trashedAt: nil, changeSeq: 1,
                              createdAt: node.createdAt, updatedAt: node.updatedAt),
               metadata: metadata, nodeKey: nil)
    }
}
