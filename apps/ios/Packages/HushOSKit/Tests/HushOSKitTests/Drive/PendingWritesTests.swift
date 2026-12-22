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
            let vault = Vault(api: DriveAPI(session: server.session, configuration: FakeDrive.configuration), session: server.session, account: CopyEpoch())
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
                _ = try await pending.create(named: "Trips", in: server.root, filed: { filed.append($0) }) { minted in
                    before = pending.rows(in: server.root).map(\.name)
                    do {
                        return try await vault.createFolder(in: server.root, name: "Trips", onMinted: minted)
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
            var node: String?
            let made = try await pending.create(named: "Plans", in: server.root, filed: { _ in
                standing = pending.rows.map(\.name)
                node = pending.rows.first.flatMap { pending.node(of: $0) }
            }) { minted in
                try await vault.createFolder(in: server.root, name: "Plans", onMinted: minted)
            }
            #expect(standing == ["Plans"])
            // The id the pending row was told before the request left is the folder the server kept: a listing finds it by that.
            #expect(node == made.id)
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
        pending.settle(uploads[0].id, node: uploads[0].node!, drawnIn: "f", standing: .absent)
        pending.settle(uploads[1].id, node: uploads[1].node!, drawnIn: "f", standing: .live(Self.row("n1", in: "F")))
        pending.settle(uploads[2].id, node: uploads[2].node!, drawnIn: "f", standing: .live(Self.row("n2", in: "elsewhere")))
        pending.settle(uploads[3].id, node: uploads[3].node!, drawnIn: "f", standing: .held)
        pending.settle(uploads[4].id, node: uploads[4].node!, drawnIn: "f", standing: .removed)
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
        var heard: [[String]] = []
        let drive = NSObject()
        relay.listen(for: drive) { heard.append($0.map(Self.name)) }
        #expect(heard == [["early.jpg"]])
        relay.land(.upload(Self.upload("late.jpg", .done, node: "l"), opened: true))
        #expect(heard == [["early.jpg"], ["late.jpg"]])
    }

    static func name(_ landing: Landing) -> String { if case .upload(let upload, _) = landing { upload.name } else { "keep" } }

    /*
     * The session ends, its screens go, and an upload lands before the next ones are there: whether the last drive is gone or
     * something still holds it, the file waits for the next drive. Fails if it is told to a drive nobody sees, and the next
     * one draws no placeholder for it.
     */
    @Test(arguments: [true, false]) func aLandingBetweenTwoDrivesWaitsForTheNext(held: Bool) {
        let relay = LandingRelay()
        var last: NSObject? = NSObject()
        var lastHeard = 0
        relay.listen(for: last!) { _ in lastHeard += 1 }
        if held { relay.leave(last!) } else { last = nil }
        relay.land(.upload(Self.upload("between.jpg", .done, node: "b"), opened: true))
        #expect(lastHeard == 0)
        var heard: [[String]] = []
        let next = NSObject()
        relay.listen(for: next) { heard.append($0.map(Self.name)) }
        #expect(heard == [["between.jpg"]])
        // Told to leave, and then taken up again for another session of the same account: it hears from there on.
        relay.leave(next)
        relay.land(.upload(Self.upload("adopted.jpg", .done, node: "c"), opened: true))
        relay.listen(for: next) { heard.append($0.map(Self.name)) }
        #expect(heard.last == ["adopted.jpg"])
        // The last one leaving late takes nothing from the next.
        if let last { relay.leave(last) }
        relay.land(.upload(Self.upload("after.jpg", .done, node: "a"), opened: true))
        #expect(heard.last == ["after.jpg"])
        withExtendedLifetime((last, next)) {}
    }

    /*
     * Files landed with no drive on screen, and the account signs out. The next account's drive hears of none of them, and of
     * its own from then on. Fails if a file's name outlives its account in memory, and is handed to another's drive.
     */
    @Test func landingsGoWithTheirAccount() {
        let relay = LandingRelay()
        relay.land(.upload(Self.upload("theirs.jpg", .done, node: "t", owner: Self.them), opened: true))
        relay.clear()
        var heard: [[String]] = []
        let drive = NSObject()
        relay.listen(for: drive) { heard.append($0.map(Self.name)) }
        #expect(heard.isEmpty)
        relay.clear()
        relay.land(.upload(Self.upload("mine.jpg", .done, node: "m"), opened: true))
        #expect(heard == [["mine.jpg"]])
        withExtendedLifetime(drive) {}
    }

    /*
     * A folder made in a folder that is listed is on screen at once, and in the catalogue only at the next sync. A search has
     * it meanwhile, and everything once. Fails if it is found only until its parent was first listed.
     */
    @Test func aSearchFindsWhatIsListedBeforeTheCatalogueHasIt() {
        var made = ConfirmedFolders()
        let (known, new, held) = (Self.row("known"), Self.row("new"), Self.row("held", in: "unlisted"))
        made.confirm(held, parentListed: false)
        let pool = made.joined(to: [known], listed: [known, new, held], knows: { $0.ref == known.ref })
        #expect(pool.map(\.id) == ["known", "new", "held"])
        #expect(ConfirmedFolders().joined(to: [known], listed: [known], knows: { $0.ref == known.ref }).map(\.id) == ["known"])
    }

    /*
     * Forty files finished in a background launch: the drive hears of them together, and lists each of their folders on
     * screen once. Fails if every file asks for its own look at the server.
     */
    @Test func landingsFromABackgroundLaunchAreHeardTogether() {
        let relay = LandingRelay()
        for number in 0 ..< 40 { relay.land(.upload(Self.upload("\(number).jpg", in: number % 2 == 0 ? "F" : "g", .done, node: "n\(number)"), opened: true)) }
        var told = 0
        var folders: [String] = []
        let drive = NSObject()
        relay.listen(for: drive) { landings in
            told += 1
            folders += Landing.folders(of: landings, listed: ["f", "other"], loading: ["g"])
        }
        #expect(told == 1)
        #expect(folders == ["f", "g"])
    }

    /*
     * The server took the file and its answer was lost, so the queue is still completing it, and another device moved it to
     * the Trash or another folder. Its placeholder goes as soon as the vault says so. Fails if only a file the queue calls
     * done is asked about (it span on until the queue's next try).
     */
    @Test(arguments: [true, false]) func aFileStillBeingCompletedIsLetGoOfOnceItIsElsewhere(trashed: Bool) {
        let pending = PendingUploads(account: Self.me)
        let queue = [Self.upload("a.jpg", .finishing, node: "a"), Self.upload("b.jpg", .finishing, node: "b")]
        let awaiting = pending.awaiting(queue)
        #expect(awaiting.map(\.node.nodeId) == ["a", "b"])
        for (id, folder, node) in awaiting {
            // B hasn't reached the server: nothing is known of it.
            pending.settle(id, node: node, drawnIn: folder, standing: node.nodeId == "b" ? .absent : trashed ? .held : .live(Self.row("a", in: "elsewhere")))
        }
        #expect(pending.rows(in: "f", queue: queue).map(\.name) == ["b.jpg"])
        // The queue never heard that A landed, gave it up, and is asked to send it again: sealed anew, it is a new file here.
        let again = [Self.upload("a.jpg", .waiting, id: queue[0].id), queue[1]]
        #expect(pending.rows(in: "f", queue: again).map(\.name) == ["a.jpg", "b.jpg"])
        let sealed = [Self.upload("a.jpg", .sending, node: "a2", id: queue[0].id), queue[1]]
        #expect(pending.rows(in: "f", queue: sealed).map(\.name) == ["a.jpg", "b.jpg"])
        pending.listed(["a2"], in: "f", queue: sealed)
        #expect(pending.rows(in: "f", queue: sealed).map(\.name) == ["b.jpg"])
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
        // A search finds it before any listing has it, once.
        #expect(held.joined(to: [Self.row("other", in: "p")]).map(\.id) == ["other", "made"])
        #expect(held.joined(to: [made]).map(\.id) == ["made"])
        let landed = held.merge([Self.row("other", in: "p")], in: "p", standings: [:])
        #expect(landed.map(\.id) == ["other", "made"])
        #expect(held.rows(in: "p").isEmpty)
        #expect(held.merge([], in: "p", standings: [:]).isEmpty)

        // Moved or trashed from here before its parent was listed: never merged back.
        held.confirm(made, parentListed: false)
        held.left(["made"])
        #expect(held.merge([], in: "p", standings: [:]).isEmpty)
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

/*
 * A new folder and a new file, as a folder screen draws them from submit until settled, through every order the answers can
 * come in: the create's answer, a listing that was out when Create was pressed and lands after it, a feed sync's relisting,
 * the follow-up refresh, a first listing still out, a folder import's nested folders, and an upload's queue, landing and
 * listings. At every step the item is drawn exactly once: as its pending row, or as its real one. Each fails on a blink.
 */
@MainActor @Suite struct CreateHandoverTests {
    /*
     * A drive's rows as DriveStore holds them, moved by the same pieces in the same order: a listing shows only if none
     * begun after it showed first (`show` behind `listingOrder.admits`), merging what was made here; a create's answer is
     * filed in the turn its pending row goes (`createFolder`); a landing is told at once (the relay's listener).
     */
    @MainActor final class Drive {
        var folders: [String: [Opened]] = [:]
        var order = ListingOrder()
        var confirmed = ConfirmedFolders()
        let pending = PendingFolders()
        let incoming = PendingUploads(account: PendingUploadRowsTests.me)
        var queue: [QueuedUpload] = []
        /* Each listed folder's rows that don't open (DriveStore.unreadable): drawn after its rows. */
        var unreadable: [String: [String]] = [:]
        /* Set while a create is at the server: answering it resumes the create. */
        var answer: CheckedContinuation<Opened, any Error>?

        /* What the folder's screen draws (BrowseView's `pending`, then `children`): pending rows, then its listing, or before it the folders made here. */
        func drawn(in folder: String) -> [String] {
            (pending.rows(in: folder) + incoming.rows(in: folder, queue: queue)).map(\.name)
                + (folders[folder] ?? confirmed.rows(in: folder)).map(\.name)
        }

        /* The same by node: a pending folder by the id minted for it (its row id before then), a real row by its own. */
        func drawnNodes(in folder: String) -> [String] {
            pending.rows(in: folder).map { pending.node(of: $0) ?? $0.id } + (folders[folder] ?? confirmed.rows(in: folder)).map(\.id)
                + (folders[folder] == nil ? [] : unreadable[folder] ?? [])
        }

        /* A listing begun now: what it read is handed to `land` later. */
        func begin() -> UInt64 { order.begin() }

        func land(_ ticket: UInt64, _ items: [Opened], unreadable closed: [String] = [], in folder: String) {
            guard order.admits(ticket, of: folder) else { return }
            folders[folder] = pending.listing(confirmed.merge(items, in: folder, standings: [:]), unreadable: closed, in: folder)
            for (id, rows) in pending.dropStale(from: folders) { folders[id] = rows }
            unreadable[folder] = closed
            incoming.listed(items.map(\.id) + closed, in: folder, queue: queue)
        }

        /* A family cleared (DriveStore.clearFamily): its folders' listings and what was made in them go. */
        func clearFamily(_ workspace: String, folders cleared: [String]) {
            confirmed.clear(workspaces: [workspace])
            pending.clear(workspaces: [workspace])
            for id in cleared { folders[id] = nil; unreadable[id] = nil }
        }

        /* Create pressed: returns once its pending row is drawn and its request, `node` minted, is out, waiting for `answer`. */
        func create(_ name: String, in folder: String, node: String = UUID().uuidString.lowercased(), workspace: String? = nil) async -> Task<Opened, any Error> {
            let task = Task { @MainActor in
                try await pending.create(named: name, in: folder, workspace: workspace, filed: { made in
                    if let rows = self.confirmed.file(made, in: folder, listed: self.folders[folder], order: &self.order) { self.folders[folder] = rows }
                }) { minted in
                    minted(node)
                    return try await withCheckedThrowingContinuation { self.answer = $0 }
                }
            }
            while answer == nil { await Task.yield() }
            return task
        }

        func answer(_ made: Opened, _ task: Task<Opened, any Error>) async throws {
            let waiting = try #require(answer)
            answer = nil
            waiting.resume(returning: made)
            _ = try await task.value
        }
    }

    static func folder(_ id: String, _ name: String, in parent: String, seq: Int = 1, workspace: String = "w") -> Opened {
        Opened(node: NodeView(id: id, workspaceId: workspace, parentId: parent, kind: "folder", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "",
                              metadataVersion: 1, metadataEnvelope: "", currentVersion: nil, trashedAt: nil, changeSeq: seq,
                              createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:00:00.000Z"),
               metadata: NodeMetadata(name: name, mime: nil, size: nil, modified: nil, attributes: [:]), nodeKey: nil)
    }

    static func file(_ id: String, _ name: String, in parent: String) -> Opened {
        Opened(node: NodeView(id: id, workspaceId: "w", parentId: parent, kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "",
                              metadataVersion: 1, metadataEnvelope: "", currentVersion: nil, trashedAt: nil, changeSeq: 2,
                              createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:00:00.000Z"),
               metadata: NodeMetadata(name: name, mime: nil, size: nil, modified: nil, attributes: [:]), nodeKey: nil)
    }

    static func once(_ name: String, in drawn: [String], _ step: String, sourceLocation: SourceLocation = #_sourceLocation) {
        #expect(drawn.filter { $0 == name }.count == 1, "\(name) at \(step): \(drawn)", sourceLocation: sourceLocation)
    }

    /*
     * A listing out when Create was pressed reads the folder after the server took it (a shared folder's listing, a page at a
     * time) and lands before the answer: it draws the real row, so the pending one goes with it, found by the id minted for
     * it. A listing without it, and another folder of the same name, never take the pending row away. Fails if the folder
     * is drawn twice (pending and real) until the answer, or once by a namesake and not at all by itself.
     */
    @Test func aNewFolderListedBeforeItsAnswerIsDrawnOnceByItsNode() async throws {
        let drive = Drive()
        let namesake = Self.folder("old-trips", "Trips", in: "p")
        drive.land(drive.begin(), [namesake], in: "p")
        let without = drive.begin()
        let pages = drive.begin()

        let task = await drive.create("Trips", in: "p", node: "trips")
        Self.once("trips", in: drive.drawnNodes(in: "p"), "submitted")
        drive.land(without, [namesake], in: "p")
        Self.once("trips", in: drive.drawnNodes(in: "p"), "a listing without it, with a folder of the same name")
        Self.once("old-trips", in: drive.drawnNodes(in: "p"), "a listing without it, with a folder of the same name")

        let trips = Self.folder("trips", "Trips", in: "p", seq: 9)
        drive.land(pages, [namesake, trips], in: "p")
        Self.once("trips", in: drive.drawnNodes(in: "p"), "a listing with it lands before the answer")
        #expect(drive.pending.rows(in: "p").isEmpty)

        try await drive.answer(trips, task)
        Self.once("trips", in: drive.drawnNodes(in: "p"), "answered")
        drive.land(drive.begin(), [namesake, trips], in: "p")
        #expect(drive.drawnNodes(in: "p").sorted() == ["old-trips", "trips"])
    }

    /*
     * Two listings out when Create was pressed: the one begun first reads the folder after the server took it and lands
     * first; the one begun second read the folder before and lands after it, accepted, without it. The real row, once
     * drawn, stays through it (it began before the answer), and is never drawn twice. A listing refused as older than the
     * one drawn holds the folder too: it draws nothing, so the pending row stays. Fails if the folder vanishes until the
     * answer, or comes back as a spinner after its real row was drawn.
     */
    @Test func aNewFolderSeenByOneListingSurvivesAnOlderReadLandingAfter() async throws {
        let drive = Drive()
        let docs = Self.folder("docs", "Docs", in: "p")
        drive.land(drive.begin(), [docs], in: "p")
        let refused = drive.begin()
        let readBefore = drive.begin()

        let task = await drive.create("Trips", in: "p", node: "trips")
        let trips = Self.folder("trips", "Trips", in: "p", seq: 9)
        drive.land(readBefore, [docs], in: "p")
        drive.land(refused, [docs, trips], in: "p")
        #expect(drive.folders["p"]?.map(\.id) == ["docs"])
        Self.once("trips", in: drive.drawnNodes(in: "p"), "a refused listing holding it")
        #expect(drive.pending.rows(in: "p").count == 1)

        let again = Drive()
        again.land(again.begin(), [docs], in: "p")
        let first = again.begin()
        let second = again.begin()
        let made = await again.create("Trips", in: "p", node: "trips")
        Self.once("trips", in: again.drawnNodes(in: "p"), "submitted")
        again.land(first, [docs, trips], in: "p")
        Self.once("trips", in: again.drawnNodes(in: "p"), "the listing begun first, read after, lands with it")
        again.land(second, [docs], in: "p")
        Self.once("trips", in: again.drawnNodes(in: "p"), "the listing begun second, read before, lands after without it")
        // Still its real row, not a spinner again.
        #expect(again.folders["p"]?.map(\.id) == ["docs", "trips"])
        #expect(again.pending.rows(in: "p").isEmpty)
        try await again.answer(trips, made)
        Self.once("trips", in: again.drawnNodes(in: "p"), "answered")
        again.land(again.begin(), [docs, trips], in: "p")
        Self.once("trips", in: again.drawnNodes(in: "p"), "settled")

        try await drive.answer(trips, task)
        Self.once("trips", in: drive.drawnNodes(in: "p"), "answered")
    }

    /*
     * The parent is listed. A pull to refresh and a feed sync were out when Create was pressed; one lands before the answer,
     * the other after it, both read without the folder. Then the follow-up refresh (this phone's copy, then the server) and
     * the feed's relisting, both with it. Fails if a listing that read the folder before the answer takes the new row away
     * (the row gone until the next listing), or if the pending row goes before the real one is filed.
     */
    @Test func aNewFolderIsDrawnAtEveryStepWhileItsParentIsListed() async throws {
        let drive = Drive()
        let docs = Self.folder("docs", "Docs", in: "p")
        drive.land(drive.begin(), [docs], in: "p")
        // Out when Create is pressed, the pull to refresh begun last: the order alone doesn't refuse it.
        let feedSync = drive.begin()
        let pullToRefresh = drive.begin()

        let task = await drive.create("Trips", in: "p", node: "trips")
        Self.once("Trips", in: drive.drawn(in: "p"), "submitted")
        drive.land(feedSync, [docs], in: "p")
        Self.once("Trips", in: drive.drawn(in: "p"), "a feed sync from before the create lands first")

        let trips = Self.folder("trips", "Trips", in: "p", seq: 7)
        try await drive.answer(trips, task)
        Self.once("Trips", in: drive.drawn(in: "p"), "answered")
        #expect(drive.pending.rows.isEmpty)
        drive.land(pullToRefresh, [docs], in: "p")
        Self.once("Trips", in: drive.drawn(in: "p"), "a listing from before the answer lands after it")

        // The follow-up refresh: this phone's copy (the write noted in its tree) first, then the server; the feed's relisting.
        let early = drive.begin()
        let server = drive.begin()
        drive.land(early, [docs, trips], in: "p")
        Self.once("Trips", in: drive.drawn(in: "p"), "the refresh's copy from this phone")
        let relist = drive.begin()
        drive.land(relist, [docs, trips], in: "p")
        drive.land(server, [docs, trips], in: "p")
        Self.once("Trips", in: drive.drawn(in: "p"), "settled")
        #expect(drive.drawn(in: "p") == ["Docs", "Trips"])
    }

    /*
     * The parent's first listing is still out (a skeleton): the pending row stands over it, then the confirmed folder as a
     * real row; that first listing, begun before the answer, lands after it and is refused, and the follow-up's listing takes
     * the folder in. Then the same with the first listing landing before the answer. Fails if the folder is drawn by neither
     * row once the answer came, or vanishes when a listing lands without it.
     */
    @Test func aNewFolderIsDrawnAtEveryStepOverAFirstListingStillOut() async throws {
        let drive = Drive()
        let first = drive.begin()
        let task = await drive.create("Trips", in: "p", node: "trips")
        Self.once("Trips", in: drive.drawn(in: "p"), "submitted over the skeleton")
        let trips = Self.folder("trips", "Trips", in: "p")
        try await drive.answer(trips, task)
        #expect(drive.folders["p"] == nil)
        Self.once("Trips", in: drive.drawn(in: "p"), "confirmed over the skeleton")
        drive.land(first, [], in: "p")
        // Refused: it read the folder before the answer, so it never stands in for the folder's rows.
        #expect(drive.folders["p"] == nil)
        Self.once("Trips", in: drive.drawn(in: "p"), "the first listing, from before the answer, lands")
        drive.land(drive.begin(), [trips], in: "p")
        Self.once("Trips", in: drive.drawn(in: "p"), "the follow-up's listing")
        #expect(drive.confirmed.isEmpty)

        let again = Drive()
        let out = again.begin()
        let made = await again.create("Plans", in: "q", node: "plans")
        again.land(out, [], in: "q")
        Self.once("Plans", in: again.drawn(in: "q"), "the first listing lands before the answer")
        try await again.answer(Self.folder("plans", "Plans", in: "q"), made)
        Self.once("Plans", in: again.drawn(in: "q"), "answered into the listed folder")
    }

    /*
     * A folder import: the top folder in a listed folder, then one inside it, whose own folder no screen has listed. Each is
     * drawn throughout in its folder, and the inner one is in the top folder's first listing when it is opened. Fails if a
     * nested folder is missing from its parent between its answer and that listing.
     */
    @Test func aNestedImportsFoldersAreDrawnAtEveryStep() async throws {
        let drive = Drive()
        drive.land(drive.begin(), [], in: "p")
        let top = await drive.create("Album", in: "p", node: "album")
        Self.once("Album", in: drive.drawn(in: "p"), "top submitted")
        let album = Self.folder("album", "Album", in: "p")
        try await drive.answer(album, top)
        Self.once("Album", in: drive.drawn(in: "p"), "top answered")

        let opening = drive.begin()
        let inner = await drive.create("2026", in: "album", node: "year")
        Self.once("2026", in: drive.drawn(in: "album"), "inner submitted")
        Self.once("Album", in: drive.drawn(in: "p"), "inner submitted")
        let year = Self.folder("year", "2026", in: "album")
        try await drive.answer(year, inner)
        Self.once("2026", in: drive.drawn(in: "album"), "inner answered")
        drive.land(opening, [], in: "album")
        Self.once("2026", in: drive.drawn(in: "album"), "a listing of the top folder from before the inner answer")
        drive.land(drive.begin(), [year], in: "album")
        drive.land(drive.begin(), [album], in: "p")
        Self.once("2026", in: drive.drawn(in: "album"), "settled")
        Self.once("Album", in: drive.drawn(in: "p"), "settled")
    }

    /*
     * A listing out when Create was pressed holds the new folder as a row that doesn't open (its key not readable here yet)
     * and lands before the answer: that row stands for it, the pending one isn't drawn beside it, and when a listing that
     * lacks it lands after, the pending row stands for it again. Fails if the folder is drawn twice, as a spinner and an
     * unreadable row, or not at all.
     */
    @Test func aNewFolderListedUnreadableBeforeItsAnswerIsDrawnOnce() async throws {
        let drive = Drive()
        let docs = Self.folder("docs", "Docs", in: "p")
        drive.land(drive.begin(), [docs], in: "p")
        let first = drive.begin()
        let second = drive.begin()
        let task = await drive.create("Trips", in: "p", node: "trips")
        drive.land(first, [docs], unreadable: ["trips"], in: "p")
        Self.once("trips", in: drive.drawnNodes(in: "p"), "listed as a row that doesn't open")
        drive.land(second, [docs], in: "p")
        Self.once("trips", in: drive.drawnNodes(in: "p"), "a later-landing listing without it")
        try await drive.answer(Self.folder("trips", "Trips", in: "p"), task)
        Self.once("trips", in: drive.drawnNodes(in: "p"), "answered")
    }

    /*
     * A new family folder drawn by a listing before its answer, then its family is cleared (a removal, a fork): the row
     * kept for it goes with the family, so a listing after the family is back can't put back a copy decrypted before the
     * clear, and nothing of it stays reachable. A session change lets go of every pending folder. Fails if a row from
     * before the clear is drawn again, or kept.
     */
    @Test func aClearedFamilyOrANewSessionLetsGoOfPendingFolders() async throws {
        let drive = Drive()
        let docs = Self.folder("docs", "Docs", in: "fp", workspace: "fam")
        drive.land(drive.begin(), [docs], in: "fp")
        let early = drive.begin()
        let late = drive.begin()
        let task = await drive.create("Trips", in: "fp", node: "trips", workspace: "fam")
        drive.land(early, [docs, Self.folder("trips", "Trips", in: "fp", workspace: "fam")], in: "fp")
        #expect(drive.pending.awaiting().map(\.id) == ["trips"])

        drive.clearFamily("fam", folders: ["fp"])
        #expect(drive.pending.awaiting().isEmpty)
        #expect(drive.pending.rows.isEmpty)
        drive.land(late, [docs], in: "fp")
        #expect(!drive.drawnNodes(in: "fp").contains("trips"))
        #expect(drive.folders["fp"]?.map(\.id) == ["docs"])
        try await drive.answer(Self.folder("trips", "Trips", in: "fp", workspace: "fam"), task)

        let next = Drive()
        let out = next.begin()
        let made = await next.create("Plans", in: "p", node: "plans")
        next.land(out, [Self.folder("plans", "Plans", in: "p")], in: "p")
        next.pending.reset()
        #expect(next.pending.awaiting().isEmpty)
        #expect(next.pending.rows.isEmpty)
        try await next.answer(Self.folder("plans", "Plans", in: "p"), made)
    }

    /*
     * A new folder drawn by a listing before its answer, then known to have left: listed in another folder (moved there by
     * another member), moved or trashed from here, or found elsewhere by the vault. Its kept row comes off the folder it was
     * put back into and is never put back again; where it is now draws it once. Fails if a moved or trashed folder is drawn
     * in the folder it left, or in two folders at once.
     */
    @Test func aNewFolderKnownToHaveLeftIsNeverPutBack() async throws {
        let docs = Self.folder("docs", "Docs", in: "a")
        let trips = Self.folder("trips", "Trips", in: "a", seq: 9)
        let moved = Self.folder("trips", "Trips", in: "b", seq: 12)

        // Listed in another folder by a newer row.
        let drive = Drive()
        drive.land(drive.begin(), [docs], in: "a")
        let seen = drive.begin()
        let put = drive.begin()
        let stale = drive.begin()
        let task = await drive.create("Trips", in: "a", node: "trips")
        drive.land(seen, [docs, trips], in: "a")
        drive.land(put, [docs], in: "a")
        #expect(drive.folders["a"]?.map(\.id) == ["docs", "trips"])
        drive.land(drive.begin(), [moved], in: "b")
        #expect(drive.folders["a"]?.map(\.id) == ["docs"])
        Self.once("trips", in: drive.drawnNodes(in: "a") + drive.drawnNodes(in: "b"), "listed in the folder it moved to")
        drive.land(stale, [docs], in: "a")
        #expect(!drive.drawnNodes(in: "a").contains("trips"))
        try await drive.answer(trips, task)

        // Moved or trashed from here, and found elsewhere by the vault.
        for leave in [{ (d: Drive) in d.pending.left(["TRIPS"]) },
                      { (d: Drive) in d.pending.settle(trips.ref, standing: .live(moved)) },
                      { (d: Drive) in d.pending.settle(trips.ref, standing: .held) }] {
            let again = Drive()
            again.land(again.begin(), [docs], in: "a")
            let first = again.begin()
            let second = again.begin()
            let made = await again.create("Trips", in: "a", node: "trips")
            again.land(first, [docs, trips], in: "a")
            leave(again)
            again.land(second, [docs], in: "a")
            #expect(!again.drawnNodes(in: "a").contains("trips"))
            try await again.answer(trips, made)
        }
        // Still in its folder by the vault's word: kept.
        let kept = Drive()
        kept.land(kept.begin(), [docs], in: "a")
        let first = kept.begin()
        let second = kept.begin()
        let made = await kept.create("Trips", in: "a", node: "trips")
        kept.land(first, [docs, trips], in: "a")
        kept.pending.settle(trips.ref, standing: .live(trips))
        kept.land(second, [docs], in: "a")
        Self.once("trips", in: kept.drawnNodes(in: "a"), "still in its folder")
        try await kept.answer(trips, made)
    }

    /*
     * An upload, from its queueing to its real row: waiting, sending, a listing without it, landing, the panel letting its
     * record go, this phone's copy listing the folder before the feed has the file, then the listing with it; and a listing
     * from before that one, landing late. Then a file whose folder lists it before its landing is acknowledged. Fails if the
     * file is drawn by neither row at any step, or by both.
     */
    @Test func anUploadIsDrawnAtEveryStepUntilItsRowIsListed() async throws {
        let drive = Drive()
        let photo = Self.file("n1", "a.jpg", in: "p")
        drive.land(drive.begin(), [], in: "p")
        let id = UUID()
        let at = { (stage: QueuedUpload.Stage) in
            PendingUploadRowsTests.upload("a.jpg", in: "p", stage, node: stage == .waiting ? nil : "n1", id: id)
        }
        drive.queue = [at(.waiting)]
        Self.once("a.jpg", in: drive.drawn(in: "p"), "queued")
        drive.queue = [at(.sending)]
        let stale = drive.begin()
        drive.land(drive.begin(), [], in: "p")
        Self.once("a.jpg", in: drive.drawn(in: "p"), "a listing while it is sent")
        drive.queue = [at(.done)]
        drive.incoming.landed(at(.done), opened: true)
        Self.once("a.jpg", in: drive.drawn(in: "p"), "landed")
        let copy = drive.begin()
        let server = drive.begin()
        drive.queue = []
        Self.once("a.jpg", in: drive.drawn(in: "p"), "its record let go of")
        drive.land(copy, [], in: "p")
        Self.once("a.jpg", in: drive.drawn(in: "p"), "this phone's copy before the feed has it")
        drive.land(server, [photo], in: "p")
        Self.once("a.jpg", in: drive.drawn(in: "p"), "listed")
        drive.land(stale, [], in: "p")
        Self.once("a.jpg", in: drive.drawn(in: "p"), "a listing from before lands late")

        // Listed while still finishing (its completion's answer lost and retried), then landed.
        let second = UUID()
        let notes = Self.file("n2", "b.pdf", in: "p")
        let finishing = PendingUploadRowsTests.upload("b.pdf", in: "p", .finishing, node: "n2", id: second)
        drive.queue = [finishing]
        Self.once("b.pdf", in: drive.drawn(in: "p"), "finishing")
        drive.land(drive.begin(), [photo, notes], in: "p")
        Self.once("b.pdf", in: drive.drawn(in: "p"), "listed before its landing")
        let done = PendingUploadRowsTests.upload("b.pdf", in: "p", .done, node: "n2", id: second)
        drive.queue = [done]
        drive.incoming.landed(done, opened: true)
        Self.once("b.pdf", in: drive.drawn(in: "p"), "its landing after")
        #expect(drive.drawn(in: "p") == ["a.jpg", "b.pdf"])
    }
}
