import Foundation
import HushOSClient
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Writes asked for while the own drive catches up with the server, against the fake drive and its change feed: each waits
 * its turn and goes, or says what it didn't do. A stopped share or link whose keys couldn't change then is remembered, and
 * they change later.
 */
extension OnFakeDrive {
@Suite struct OwedWritesTests {
    func vault(_ feed: FeedServer) async throws -> Vault { try await CatalogueFeedTests().vault(feed) }

    /* The catalogue built, then a sync that broke off: the rows are behind the server until the next pull. */
    func behind(_ feed: FeedServer) async throws -> Vault {
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        try await fallBehind(vault, feed)
        return vault
    }

    func fallBehind(_ vault: Vault, _ feed: FeedServer) async throws {
        feed.failing = [feed.asked.count + 1]
        await #expect(throws: (any Error).self) { try await vault.sync() }
        #expect(await vault.rowsAheadOfServer)
    }

    /*
     * A sync just failed when a share's keys are to change (the share is already revoked). The change pulls first, as every
     * write does, and goes. Fails if it is refused at the gate for rows it never tried to bring up to date.
     */
    @Test func keysChangeThoughTheLastSyncBrokeOff() async throws {
        let feed = try FeedServer()
        let vault = try await behind(feed)
        let outcome = try await vault.rotate(try #require(await vault.item(feed.drive.a)))
        #expect(outcome.rotated == 2)
        #expect(feed.drive.nodes[feed.drive.a]?.keyEpoch == 2 && feed.drive.nodes[feed.drive.f]?.keyEpoch == 2)
    }

    /*
     * The first batch of a key change stops the catalogue, and a sync asked for then (the Files app, a transfer that landed)
     * builds it again. The change's next batch still goes. Fails if a build waiting for the write's turn counts the write's
     * own rows as behind, and a subtree is left with half its keys changed.
     */
    @Test func aBuildAskedForBetweenItsBatchesDoesNotStopAKeyChange() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        server.batchSize = 1
        let syncs = HookLog<Task<Void, Never>>()
        await vault.setBeforeGate { _ in
            guard server.rotationBatches.count == 1, syncs.all.isEmpty else { return }
            // As another caller asks: never inside the turn the key change holds.
            syncs.add(Task.detached { _ = try? await vault.sync() })
            while await vault.catalogueState != .building { await Task.yield() }
        }
        let outcome = try await vault.rotate(try #require(await vault.item(server.a)))
        #expect(syncs.all.count == 1)
        #expect(outcome.rotated == 2)
        await syncs.all.first?.value
        _ = try await vault.sync()
        #expect(await vault.catalogueState == .ready)
    }

    /*
     * The server is out of reach as the keys are to change, and the app ends. The next launch finds what is owed, changes the
     * keys, and owes nothing. Fails if a change that couldn't run is forgotten, or asked for again for ever.
     */
    @Test func aKeyChangeOutOfReachIsMadeAtTheNextLaunch() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await behind(feed)
        let item = try #require(await vault.item(server.a))
        _ = await vault.rotationsOwed.add(item.id, in: server.workspace)
        feed.failing = [feed.asked.count + 1]
        await #expect(throws: CatchingUp.self) { try await vault.rotate(item) }
        #expect(server.nodes[server.a]?.keyEpoch == 1)

        let next = try await self.vault(feed)
        #expect(await next.buildCatalogue())
        let owed = await next.keyChangesOwed()
        #expect(owed.map(\.id) == [server.a] && owed.first?.name == "A")
        for root in owed { #expect(await next.changeKeys(of: root).rotated == 2) }
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[server.f]?.keyEpoch == 2)
        #expect(await next.keyChangesOwed().isEmpty)
    }

    /*
     * This phone's key change after a stop, whose first look at the work, or first batch, finds it already ended by another
     * device (the web): refused as not running (404), or with no answer. It is ended here too: owed no more, nothing said, and
     * no change at the next launch. Fails if the phone keeps it owed, and walks every key of the folder again.
     */
    @Test(arguments: ["work", "nodes"], [false, true]) func aKeyChangeEndedElsewhereIsOwedNoMore(at route: String, unanswered: Bool) async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        _ = await vault.rotationsOwed.add(server.a, in: server.workspace)
        let sent = Tally()
        server.intercept = { method, parts, _ in
            guard parts.suffix(2) == ["rotation", route], sent.count == 0 else { return nil }
            sent.add()
            try server.locked { try server.finishedElsewhere(server.a) }
            if unanswered { throw URLError(.timedOut) }
            return (404, ["code": "not-found", "message": "No key change is running."])
        }
        let root = try #require(await vault.keyChangesOwed().first)
        let change = await vault.changeKeys(of: root)
        if case .stopped(let error, _, _) = change { Issue.record("stopped: \(error)") }
        #expect(await vault.keyChangesOwed().isEmpty)
        let epoch = server.nodes[server.a]?.keyEpoch
        for root in await vault.keyChangesOwed() { _ = await vault.changeKeys(of: root) }
        #expect(server.nodes[server.a]?.keyEpoch == epoch, "a new change was started")
        try await holdsWhatTheServerDoes(vault, server)
    }

    /*
     * After a change another device ended: A and what is in it as the server has them now, no key from before kept, and a folder
     * made in A goes under its new key at the first try. Fails if this phone goes on from the rows and keys it had.
     */
    private func holdsWhatTheServerDoes(_ vault: Vault, _ server: FakeDrive) async throws {
        #expect(await vault.previousKeysKept(in: server.workspace) == 0)
        let folder = try await vault.resolve(server.a)
        #expect(folder.node.keyEpoch == server.nodes[server.a]?.keyEpoch)
        #expect(await vault.nodeKey(of: folder) == server.currentKey(server.a))
        let children = try await vault.children(of: server.a)
        #expect(children.map(\.id) == [server.f] && children.first?.node.keyEpoch == server.nodes[server.f]?.keyEpoch)
        let sends = Tally()
        server.onRequest = { if $0.httpMethod == "POST", $0.url?.lastPathComponent == "folders" { sends.add() } }
        let made = try await vault.createFolder(in: server.a, name: "After")
        #expect(sends.count == 1 && made.node.parentKeyEpoch == folder.node.keyEpoch)
    }

    /*
     * A holds B, and this phone has both open, when a change of A another device ended is found over at the first look: a folder
     * made in B goes under B's new key at the first try. Fails if only A is read again, and every write below it is refused
     * until the next sync.
     */
    @Test func whatIsBelowAFolderReKeyedElsewhereIsReadAgainToo() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        try server.locked { try server.movedElsewhere(server.b, to: server.a) }
        feed.show(server.b, at: 8)
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        _ = await vault.rotationsOwed.add(server.a, in: server.workspace)
        let sent = Tally()
        server.intercept = { method, parts, _ in
            guard parts.suffix(2) == ["rotation", "work"], sent.count == 0 else { return nil }
            sent.add()
            try server.locked { try server.finishedElsewhere(server.a) }
            return (404, ["code": "not-found", "message": "No key change is running."])
        }
        guard case .done = await vault.changeKeys(of: try #require(await vault.keyChangesOwed().first)) else { Issue.record("stopped"); return }
        #expect(try await vault.resolve(server.b).node.keyEpoch == server.nodes[server.b]?.keyEpoch)
        let sends = Tally()
        server.onRequest = { if $0.httpMethod == "POST", $0.url?.lastPathComponent == "folders" { sends.add() } }
        let made = try await vault.createFolder(in: server.b, name: "After")
        #expect(sends.count == 1 && made.node.parentKeyEpoch == server.nodes[server.b]?.keyEpoch)
    }

    /*
     * An answer that doesn't say whether a change runs (nothing in it, another drive's, or one not as it should be) says
     * nothing: the change stays owed. Fails if anything but the server's own "none" is taken for the end of it, and a person
     * removed keeps keys that still open the folder.
     */
    @Test(arguments: ["empty", "not said", "another drive's", "not a change", "an empty change", "no folder", "no epoch"])
    func anAnswerThatDoesNotSayLeavesTheChangeOwed(answer: String) async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        _ = await vault.rotationsOwed.add(server.a, in: server.workspace)
        let sent = Tally()
        server.intercept = { method, parts, _ in
            if method == "GET", parts.last == "workspace", sent.count > 0 {
                var said: [String: Any] = ["workspaceId": server.workspace, "changeSeq": 6, "grant": NSNull(), "root": NSNull()]
                switch answer {
                case "empty": said = [:]
                case "another drive's": said["workspaceId"] = UUID().uuidString.lowercased(); said["rotation"] = NSNull()
                case "not a change": said["rotation"] = "none"
                case "an empty change": said["rotation"] = [String: Any]()
                case "no folder": said["rotation"] = ["nodeId": "", "targetEpoch": 9]
                case "no epoch": said["rotation"] = ["nodeId": server.b, "targetEpoch": 0]
                default: break
                }
                return (200, said)
            }
            guard method == "POST", parts.suffix(2) == ["rotation", "nodes"] else { return nil }
            sent.add()
            return (404, ["code": "not-found", "message": "No key change is running."])
        }
        guard case .stopped = await vault.changeKeys(of: try #require(await vault.keyChangesOwed().first)) else { Issue.record("taken for the end"); return }
        #expect(sent.count == 1)
        #expect(await vault.keyChangesOwed().map(\.id) == [server.a])
    }

    /*
     * The change was running already when the share was stopped (another device began it, and may have read that share), and
     * ends elsewhere as this phone's batch goes. It answers for nothing stopped before: a change of the phone's own follows.
     * Fails if the end of a change begun before the stop is taken to answer for it.
     */
    @Test func aKeyChangeBegunBeforeTheStopAndEndedElsewhereIsFollowedByAnother() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        server.locked { server.startedElsewhere(server.a) }
        _ = await vault.rotationsOwed.add(server.a, in: server.workspace)
        let sent = Tally()
        server.intercept = { method, parts, _ in
            guard method == "POST", parts.suffix(2) == ["rotation", "nodes"], sent.count == 0 else { return nil }
            sent.add()
            try server.locked { try server.finishedElsewhere(server.a) }
            return (404, ["code": "not-found", "message": "No key change is running."])
        }
        let change = await vault.changeKeys(of: try #require(await vault.keyChangesOwed().first))
        if case .stopped(let error, _, _) = change { Issue.record("stopped: \(error)") }
        // Ended elsewhere at 2; a change of the phone's own gives both a key nobody had then.
        #expect(server.nodes[server.a]?.keyEpoch == 3 && server.nodes[server.f]?.keyEpoch == 3, "no change of its own followed")
        #expect(await vault.keyChangesOwed().isEmpty)
    }

    /*
     * As above, but the look at whether a change runs already got no answer: what isn't known counts as begun before the stop.
     * Fails if a lost answer is taken for none running, and the person stopped keeps keys that still open the folder.
     */
    @Test func aKeyChangeMaybeBegunBeforeTheStopIsFollowedByAnother() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        server.locked { server.startedElsewhere(server.a) }
        _ = await vault.rotationsOwed.add(server.a, in: server.workspace)
        let (looks, sent) = (Tally(), Tally())
        server.intercept = { method, parts, _ in
            if method == "GET", parts.last == "workspace", looks.count == 0 {
                looks.add()
                throw URLError(.timedOut)
            }
            guard method == "POST", parts.suffix(2) == ["rotation", "nodes"], sent.count == 0 else { return nil }
            sent.add()
            try server.locked { try server.finishedElsewhere(server.a) }
            return (404, ["code": "not-found", "message": "No key change is running."])
        }
        _ = await vault.changeKeys(of: try #require(await vault.keyChangesOwed().first))
        #expect(looks.count == 1 && sent.count == 1)
        #expect(server.nodes[server.a]?.keyEpoch == 3 && server.nodes[server.f]?.keyEpoch == 3, "no change of its own followed")
        #expect(await vault.keyChangesOwed().isEmpty)
    }

    /*
     * A change begun before the stop whose top this phone sealed after it, finished by another device: the key given out is
     * one the person stopped never had, so it answers for the stop. Fails if every key is changed once more for nothing.
     */
    @Test func aKeyChangeWhoseTopWasSealedHereAndEndedElsewhereIsOwedNoMore() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        server.locked { server.startedElsewhere(server.a) }
        _ = await vault.rotationsOwed.add(server.a, in: server.workspace)
        let sent = Tally()
        server.intercept = { method, parts, _ in
            guard method == "POST", parts.suffix(2) == ["rotation", "nodes"] else { return nil }
            sent.add()
            // The first batch, the top, lands; the next finds the change over.
            guard sent.count == 2 else { return nil }
            try server.locked { try server.finishedElsewhere(server.a) }
            return (404, ["code": "not-found", "message": "No key change is running."])
        }
        _ = await vault.changeKeys(of: try #require(await vault.keyChangesOwed().first))
        #expect(sent.count == 2)
        #expect(await vault.keyChangesOwed().isEmpty)
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[server.f]?.keyEpoch == 2, "a new change was started")
        try await holdsWhatTheServerDoes(vault, server)
    }

    /* The answer lost while the change still runs: it stays owed, for the next launch. Fails if no answer is taken for an end. */
    @Test func aKeyChangeStillRunningAfterNoAnswerStaysOwed() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        _ = await vault.rotationsOwed.add(server.a, in: server.workspace)
        let sent = Tally()
        server.intercept = { method, parts, _ in
            guard method == "POST", parts.suffix(2) == ["rotation", "nodes"], sent.count == 0 else { return nil }
            sent.add()
            throw URLError(.timedOut)
        }
        let change = await vault.changeKeys(of: try #require(await vault.keyChangesOwed().first))
        guard case .stopped = change else { Issue.record("not stopped"); return }
        #expect(await vault.keyChangesOwed().map(\.id) == [server.a])
    }

    /*
     * A second share of the folder is stopped while the keys change for the first: that person may hold the very keys being
     * given out, so another change is still owed. Fails if a change crosses off a stop it began before.
     */
    @Test func aShareStoppedWhileTheKeysChangeIsStillOwedItsOwn() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        let owed = await vault.rotationsOwed
        _ = owed.add(server.a, in: server.workspace)
        server.beforeRotationSend = { ids in if ids.contains(server.a) { _ = owed.add(server.a, in: server.workspace) } }
        _ = try await vault.rotate(try #require(await vault.item(server.a)))
        server.beforeRotationSend = nil
        #expect(owed.entries(in: server.workspace).count == 1)
        _ = try await vault.rotate(try await vault.resolve(server.a))
        #expect(owed.entries(in: server.workspace).isEmpty)
    }

    /*
     * An item deleted for good owes nothing, also at a launch that never saw it and has no catalogue; one in the Trash, which
     * may come back, gets its new keys where it is. Fails if a deleted item is asked about at every launch for good, or if a
     * folder in the Trash waits for someone to restore it.
     */
    @Test func anItemDeletedForGoodOwesNothingAndOneInTheTrashIsReKeyedThere() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        let owed = await vault.rotationsOwed
        _ = owed.add(server.g, in: server.workspace)
        feed.purge(server.g, tombstone: 0)
        server.nodes[server.g] = nil
        #expect(await vault.changeKeys(of: try #require(await vault.keyChangesOwed().first)).rotated == 0)
        #expect(owed.entries(in: server.workspace).isEmpty)

        #expect(await vault.buildCatalogue())
        _ = owed.add(server.a, in: server.workspace)
        server.trashed.insert(server.a)
        feed.trash(server.a, at: 8)
        _ = try await vault.sync()
        #expect(await vault.changeKeys(of: try #require(await vault.keyChangesOwed().first)).rotated == 2)
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[server.f]?.keyEpoch == 2)
        #expect(owed.entries(in: server.workspace).isEmpty)
    }

    /* What may come back instead of what was asked for. Only "gone" is the server's word that there is no such thing. */
    private static let noes = ["gone", "refused", "served again", "no words", "other words", "busy", "no answer", "feed 403", "feed 429", "then 429"]

    private static func no(_ answer: String, _ gone: String, _ feed: FeedServer) throws -> (Int, Any) {
        switch answer {
        case "gone", "served again", "then 429": return (404, ["code": "not-found", "message": gone])
        case "feed 403", "feed 429":
            // The question about the drive gets a no of its own: it says nothing of the thing.
            feed.refusal = answer == "feed 403" ? 403 : 429
            return (404, ["code": "not-found", "message": gone])
        case "refused":
            // It refuses the drive: its feed as well, and it says of everything in the drive that there is no such thing.
            feed.refusing = true
            return (404, ["code": "not-found", "message": "This workspace does not exist."])
        case "no words": return (404, [String: Any]())
        // As an address the server doesn't know is answered.
        case "other words": return (404, ["message": "Not found."])
        case "busy": return (503, ["message": "Try again in a moment."])
        default: throw URLError(.networkConnectionLost)
        }
    }

    /*
     * A key change is owed for folder A, and its first request comes back with a no. Only the server's own word that there is
     * no such item, from a drive it serves, lets go of the change. Any other leaves it owed, and once the server answers it is
     * made; a drive refused for that one request alone makes it at once. A drive that is refused goes from this device, as
     * wherever that is heard. Fails if another 404, a refused drive, an error or no answer forgets the change: whoever was
     * stopped would keep a key that opens the folder. Or if this device goes on showing a drive it was refused.
     */
    @Test(arguments: noes) func anOwedKeyChangeIsLetGoOnlyWithItsItem(answer: String) async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        let owed = await vault.rotationsOwed
        _ = owed.add(server.a, in: server.workspace)
        let root = try #require(await vault.keyChangesOwed().first)
        let asked = HookLog<String>()
        server.intercept = { method, parts, _ in
            guard method == "POST", parts.suffix(2) == [server.a, "rotation"], answer != "served again" || asked.all.isEmpty else { return nil }
            asked.add(answer)
            if answer == "then 429", asked.all.count == 2 { return (429, ["message": "Too many requests."]) }
            return try Self.no(answer, "This item no longer exists.", feed)
        }
        let first = await vault.changeKeys(of: root)
        #expect(asked.all.count == (["gone", "then 429"].contains(answer) ? 2 : 1))
        if case .stopped(let why, _, _) = first { #expect(OwedRetry.passes(why), "\(why)") }
        #expect(await vault.takeCatalogueWithdrawn() == (answer == "refused"))
        #expect(first.rotated == ["gone": 0, "served again": 2][answer])
        #expect(owed.entries(in: server.workspace).map(\.nodeId) == (["gone", "served again"].contains(answer) ? [] : [server.a]))
        // The way back from a refusal starts with the drive read again (`keysOwedThroughARefusalChangeWithTheNextSync`).
        guard !["gone", "refused"].contains(answer) else { return }

        server.intercept = nil
        feed.refusal = nil
        if answer != "served again" { #expect(await vault.changeKeys(of: root).rotated == 2) }
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[server.f]?.keyEpoch == 2)
        #expect(owed.entries(in: server.workspace).isEmpty)
    }

    /*
     * The server refuses the drive as folder A is to have new keys: this device lets go of its copy, and A stays owed. The
     * app's next sync after the drive is served makes the change, with no folder opened, in the same run or after a restart.
     * Fails if A waits for someone to open it, or if what is owed goes with the copy.
     */
    @Test(arguments: [false, true]) @MainActor func keysOwedThroughARefusalChangeWithTheNextSync(restarted: Bool) async throws {
        // Served with the grant that opens it: the refusal takes the drive's key from memory too.
        let drives = CatalogueFeedTests()
        let drive = try await drives.openable()
        let server = drive.feed.drive
        drives.answers(drive, refusedBy: nil)
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("owed-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: home) }
        /* As the app's own: what is owed follows a sync that reached the server. Whether it did. */
        func sync(_ vault: Vault, _ changes: OwedKeyChanges) async -> Bool {
            guard case .some(.some) = try? await vault.sync() else { return false }
            await changes.finish(vault, walk: { await vault.changeKeys(of: $0) }, say: { _ in Issue.record("said as done for") })
            return true
        }
        var vault = try await drives.launched(drive)
        await vault.keep(owed: RotationsOwed(session: vault.copySession, folder: home, memory: .init()))
        var changes = OwedKeyChanges()
        #expect(await vault.buildCatalogue())
        // The build draws from the copy kept here and asks the server beside it: nothing is owed to a drive before that answer.
        _ = try await vault.loadWorkspace()
        _ = await vault.rotationsOwed.add(server.a, in: server.workspace)

        drive.feed.refusal = 404
        server.intercept = { _, parts, _ in parts.last == "changes" ? nil : (404, ["code": "not-found", "message": "This workspace does not exist."]) }
        for root in await vault.keyChangesOwed() { _ = await vault.changeKeys(of: root) }
        #expect(await vault.takeCatalogueWithdrawn(), "the copy was kept: nothing is tested")
        #expect(await !sync(vault, changes))
        #expect(server.nodes[server.a]?.keyEpoch == 1)

        if restarted {
            // Nothing of the last run but what is on disk.
            vault = try await drives.launched(drive)
            await vault.keep(owed: RotationsOwed(session: vault.copySession, folder: home, memory: .init()))
            changes = OwedKeyChanges()
        }
        drives.answers(drive, refusedBy: nil)
        #expect(await sync(vault, changes))
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[server.f]?.keyEpoch == 2)
        #expect(await vault.rotationsOwed.entries(in: server.workspace).isEmpty)
    }

    /*
     * Folders A and B are both owed new keys, and the answer about A stays unclear. B has its new keys all the same, and A
     * waits. Fails if one item nobody can say anything of keeps every later one waiting.
     */
    @Test(arguments: ["no words", "feed 429"]) func anUnclearAnswerAboutOneItemHoldsUpNoOther(answer: String) async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        let owed = await vault.rotationsOwed
        _ = owed.add(server.a, in: server.workspace)
        _ = owed.add(server.b, in: server.workspace)
        server.intercept = { method, parts, _ in
            guard method == "POST", parts.last == "rotation" else { return nil }
            guard parts.suffix(2) == [server.a, "rotation"] else { feed.refusal = nil; return nil }
            return try Self.no(answer, "This item no longer exists.", feed)
        }
        await OwedKeyChanges().finish(vault, walk: { feed.refusal = nil; return await vault.changeKeys(of: $0) }, say: { _ in Issue.record("said as done for") })
        #expect(server.nodes[server.a]?.keyEpoch == 1 && server.nodes[server.b]?.keyEpoch == 2)
        #expect(owed.entries(in: server.workspace).map(\.nodeId) == [server.a])
    }

    /*
     * Two syncs end at once at a launch, and each asks for what is owed; someone stops another link of the folder while the
     * first walks. The folder's keys change once for the stops there were. Fails if an overlapping run walks the same item
     * again, and every key under it is changed twice.
     */
    @Test func overlappingRunsChangeTheSameKeysOnce() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        _ = await vault.rotationsOwed.add(server.a, in: server.workspace)
        let root = try #require(await vault.keyChangesOwed().first)
        async let first = vault.changeKeys(of: root)
        async let second = vault.changeKeys(of: root)
        // Whichever batches each took, every item got one new key.
        #expect(await [first.rotated, second.rotated].compactMap { $0 }.reduce(0, +) == 2)
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[server.f]?.keyEpoch == 2)
        #expect(await vault.keyChangesOwed().isEmpty)

        // Asked twice at once, before either has looked at what is owed: one run.
        let changes = await OwedKeyChanges()
        _ = await vault.rotationsOwed.add(server.b, in: server.workspace)
        let walks = HookLog<String>()
        func finish() async {
            await changes.finish(vault, walk: { root in
                walks.add(root.id)
                return .nothing
            }, say: { _ in })
        }
        async let one: Void = finish()
        async let other: Void = finish()
        _ = await (one, other)
        #expect(walks.all == [server.b])
        await vault.rotationsOwed.remove(Set(vault.rotationsOwed.entries(in: server.workspace).map(\.token)))
    }

    /*
     * Someone makes a folder while the keys of another change: it goes after the batch under way, and the change then goes on
     * to its end. Fails if a long change holds every other write until it is over, or ends where it let go.
     */
    @Test func aWriteGoesBetweenTwoBatchesOfAKeyChange() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        server.batchSize = 1
        let made = HookLog<Task<Opened, Error>>()
        let sends = HookLog<Int>()
        server.onRequest = { request in if request.httpMethod == "POST", request.url?.lastPathComponent == "folders" { sends.add(server.rotationBatches.count) } }
        await vault.setBeforeGate { _ in
            guard server.rotationStarted, server.rotationBatches.isEmpty, made.all.isEmpty else { return }
            made.add(Task.detached { try await vault.createFolder(in: server.b, name: "Meanwhile") })
            while await vault.feedWaiting.isEmpty { await Task.yield() }
        }
        let outcome = try await vault.rotate(try #require(await vault.item(server.a)))
        #expect(outcome.rotated == 2)
        #expect(sends.all == [1], "the folder went after \(sends.all) batches")
        #expect(try await made.all.first?.value.name == "Meanwhile")
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[server.f]?.keyEpoch == 2)
        #expect(try server.record(server.f) == "f.txt")
        #expect(await vault.previousKeysKept(in: server.workspace) == 0)
    }

    /*
     * What the lists do after a change that stopped hangs on whether anything of it was sent. Fails if one the server never
     * heard of says it may have changed something (the folder and the one above it went off the screen at every try).
     */
    @Test func aChangeSaysWhetherAnythingOfItWasSent() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await behind(feed)
        _ = await vault.rotationsOwed.add(server.a, in: server.workspace)
        let root = try #require(await vault.keyChangesOwed().first)
        feed.failing = [feed.asked.count + 1]
        guard case .stopped(_, sent: false, kept: true) = await vault.changeKeys(of: root) else { Issue.record("out of reach"); return }
        server.intercept = { method, parts, _ in if method == "GET", parts.last == "work" { throw URLError(.networkConnectionLost) } else { nil } }
        guard case .stopped(_, sent: false, _) = await vault.changeKeys(of: root) else { Issue.record("begun, nothing sent"); return }
        server.intercept = nil
        server.failRotationSends = [1]
        guard case .stopped(_, sent: true, _) = await vault.changeKeys(of: root) else { Issue.record("sent, answer lost"); return }
        #expect(await vault.changeKeys(of: root).rotated == 2)
    }

    /*
     * When each change that can't be made is tried again, by what stopped it, and what is said. Fails if one that can't
     * succeed here is walked every ten minutes for ever, if one out of reach is given up, or if a person is told again and
     * again.
     */
    @Test func aChangeIsTriedAgainOnlyWhileThatMayHelp() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        _ = await vault.rotationsOwed.add(server.a, in: server.workspace)
        let start = Date(timeIntervalSince1970: 0)
        /* When a sync every ten seconds for two hours found it due, and what was said. */
        func tries(_ error: any Error) async -> (at: [Int], said: [String]) {
            let changes = await OwedKeyChanges()
            let at = HookLog<Int>(), said = HookLog<String>()
            for second in stride(from: 0, to: 7200, by: 10) {
                await changes.finish(vault, now: start.addingTimeInterval(Double(second)), walk: { _ in
                    at.add(second)
                    return .stopped(error, sent: false, kept: true)
                }, say: { said.add($0.localizedDescription) })
            }
            return (at.all, said.all)
        }
        let offline = await tries(DriveAPIError.transport("offline"))
        #expect(Array(offline.at.prefix(5)) == [0, 10, 40, 160, 760] && offline.at.count == 15)
        #expect(offline.said.isEmpty)
        let stuck = await tries(RotationError.stuck)
        #expect(stuck.at == [0] && stuck.said.count == 1)
        // The next launch may be of a newer version: this one is left alone till then.
        let outdated = await tries(RotationError.outdated)
        #expect(outdated.at == [0] && outdated.said == ["A share or link of “A” was stopped, but some keys haven’t changed yet. Update HushOS to finish it."])
        // Said also where another try was promised when it was stopped, and once.
        let promised = await OwedKeyChanges(), later = HookLog<String>()
        let item = try #require(await vault.item(server.a))
        await #expect(throws: KeysStillToChange.self) {
            try await promised.stop(.link, of: item, now: start, end: {}, walk: { _ in .stopped(DriveAPIError.transport("offline"), sent: false, kept: true) })
        }
        for second in [60.0, 2000, 4000] {
            await promised.finish(vault, now: start.addingTimeInterval(second), walk: { _ in .stopped(RotationError.outdated, sent: true, kept: true) },
                                  say: { later.add($0.localizedDescription) })
        }
        #expect(later.all == outdated.said)
        let blocked = await tries(RotationError.blocked)
        #expect(blocked.at == [0, 600] && blocked.said.count == 1)

        // Too old for the server: said of an item this device can't open too, which nothing else would ever name.
        let update = DriveAPIError.server(426, AppUpdate.words)
        #expect(await tries(update).said.count == 1)
        let named = await vault.rotationsOwed.entries(in: server.workspace)
        await vault.rotationsOwed.remove(Set(named.map(\.token)))
        let unread = await vault.rotationsOwed.add(UUID().uuidString.lowercased(), in: server.workspace)
        #expect(await tries(update).said == ["Some keys haven’t changed yet. Update HushOS to finish it."])
        #expect(await tries(RotationError.outdated).said == ["Some keys haven’t changed yet. Update HushOS to finish it."])
        #expect(await tries(RotationError.stuck).said.isEmpty)
        await vault.rotationsOwed.remove([unread])
        let token = await vault.rotationsOwed.add(server.a, in: server.workspace)

        // Whom to trust not loaded: tried as soon as it is, not ten minutes on. Nothing else is hurried by it.
        let changes = await OwedKeyChanges()
        let walks = HookLog<Int>()
        func finish(_ second: Double, _ error: any Error) async {
            await changes.finish(vault, now: start.addingTimeInterval(second), walk: { _ in
                walks.add(Int(second))
                return .stopped(error, sent: false, kept: true)
            }, say: { _ in })
        }
        for second in [0.0, 1, 40, 200] { await finish(second, RotationError.untrusted) }
        await finish(210, RotationError.untrusted)
        #expect(walks.all == [0, 1, 40, 200])
        await changes.trustLoaded()
        await finish(220, RotationError.blocked)
        await changes.trustLoaded()
        await finish(230, RotationError.blocked)
        #expect(walks.all == [0, 1, 40, 200, 220])
        await vault.rotationsOwed.remove([token])
    }

    /*
     * The phone can't keep what is owed: the file is there and can't be read, or can't be written. What it holds is left
     * alone, the change is owed while the app runs, and the person isn't promised more. Fails if an older stop is written
     * over, or a retry after the app closes is promised and never comes.
     */
    @Test(arguments: ["unreadable", "full"]) func whatCannotBeSavedIsSaidAndNothingIsWrittenOver(disk: String) async throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("owed-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: home) }
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        // Full: a file stands where the folder would be made.
        let folder = disk == "full" ? home.appendingPathComponent("taken/state") : home
        let url = folder.appendingPathComponent(RotationsOwed.file)
        let held = Data("from a newer HushOS".utf8)
        try held.write(to: disk == "full" ? home.appendingPathComponent("taken") : url)
        let store = RotationsOwed(session: await vault.copySession, folder: folder, memory: .init())
        await vault.keep(owed: store)

        let item = try #require(await vault.item(server.a))
        let changes = await OwedKeyChanges()
        do {
            try await changes.stop(.person("Maya"), of: item, end: { _ = store.add(item.id, in: server.workspace) }, walk: { root in
                feed.failing = [feed.asked.count + 1]
                try? await fallBehind(vault, feed)
                feed.failing = [feed.asked.count + 1]
                return await vault.changeKeys(of: root)
            })
            Issue.record("said done")
        } catch {
            #expect(error.localizedDescription.contains("couldn’t be saved on your phone") && !error.localizedDescription.contains("tries again"), "\(error.localizedDescription)")
        }
        if disk == "unreadable" { #expect(try Data(contentsOf: url) == held) }
        // Owed all the same while the app runs, and crossed off once made.
        #expect(await vault.changeKeys(of: try #require(await vault.keyChangesOwed().first)).rotated == 2)
        #expect(await vault.keyChangesOwed().isEmpty)
        // Room again: the next stop is kept, and what was crossed off stays so.
        try FileManager.default.removeItem(at: disk == "full" ? home.appendingPathComponent("taken") : url)
        let next = store.add(server.b, in: server.workspace)
        #expect(store.keeps([next]))
        #expect(RotationsOwed(session: await vault.copySession, folder: folder, memory: .init()).entries(in: server.workspace).map(\.nodeId) == [server.b])
    }

    /*
     * The pull before a key change finds a server too old for this app, which the app tells by the number of its own
     * refusal. Fails if the person is told to update the app, which changes nothing.
     */
    @Test func aServerTooOldForTheAppIsNamedAsWhatNeedsTheUpdate() async throws {
        let feed = try FeedServer()
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        let item = try #require(await vault.item(feed.drive.a))
        let changes = await OwedKeyChanges()
        do {
            try await changes.stop(.person("Maya"), of: item, end: { _ = await vault.rotationsOwed.add(item.id, in: feed.drive.workspace) }, walk: { root in
                try? await fallBehind(vault, feed)
                feed.outdated = true
                return await vault.changeKeys(of: root)
            })
            Issue.record("said done")
        } catch {
            #expect(error.localizedDescription == "Maya can’t open “\(item.name)” any more, but its keys haven’t changed yet. This HushOS server needs an update first.")
        }
    }

    /*
     * One link of several, or one person of several, was stopped: that is what is named, and only a try that may help is
     * promised. Fails if the item is said to be closed to everyone, or if a change that can't succeed is promised.
     */
    @Test func whatIsSaidNamesWhatWasStoppedAndPromisesOnlyWhatMayHelp() {
        func words(_ stopped: Stopped, _ reason: any Error) -> String { KeysStillToChange(stopped: stopped, item: "a", name: "Trip", reason: reason, kept: true).localizedDescription }
        #expect(words(.link, CatchingUp()).hasPrefix("The link to “Trip” is turned off") && words(.link, CatchingUp()).contains("tries again shortly"))
        // Short enough to read at a glance: the names, and at most ninety characters around them.
        for text in [words(.person("Maya"), CatchingUp()), words(.person("Maya"), RotationError.stuck), words(.person("Maya"), RotationError.blocked), words(.person("Maya"), RotationError.outdated),
                     StopUnanswered(stopped: .person("Maya"), item: "a", name: "Trip").localizedDescription] {
            #expect(text.count - "MayaTrip".count <= 90, "\(text.count): \(text)")
        }
        #expect(words(.person("Maya"), CatchingUp()).hasPrefix("Maya can’t open “Trip” any more"))
        for reason in [RotationError.stuck, .blocked, .outdated] { #expect(!words(.link, reason).contains("tries again")) }
        // A part of the account that stays shut: another try won't bring it.
        #expect(words(.link, RotationError.unopened)
            == "The link to “Trip” is turned off, but its keys haven’t changed yet. Part of your account couldn’t be opened. If this stays, contact support.")
        // Not written down on this phone: that stays said, whatever else waits.
        for name in ["Trip", nil] {
            #expect(KeysStillToChange(stopped: .link, item: "a", name: name, reason: RotationError.outdated, kept: false).localizedDescription.contains("couldn’t be saved"))
        }
        // The server takes no key change from this version: only an update brings it.
        #expect(words(.earlier, DriveAPIError.server(426, AppUpdate.words)) == "A share or link of “Trip” was stopped, but its keys haven’t changed yet. Update HushOS to finish it.")
        #expect(StopUnanswered(stopped: .person("Maya"), item: "a", name: "Trip").localizedDescription.contains("Maya may still be able to open “Trip”"))
    }

    /*
     * A sync was cut off between two batches after the catalogue took in folder D's new key, and nothing has built it since.
     * A move of D pulls by itself, opens D as the server has it, and wraps the key D has now. Fails if a write after a
     * stopped build goes out on a row from before it.
     */
    @Test func aWriteAfterAStoppedBuildUsesTheServersRows() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        let old = try #require(await vault.heldKey(server.a))
        try server.locked { try server.rekeyHeld(server.a) }
        feed.show(server.a, at: 7)
        feed.show(server.g, at: 8)
        feed.show(server.b, at: 9)
        struct CutOff: Error {}
        await vault.setWhileOpeningAway(nil)
        // The tree has the page; its rows haven't opened when the next page fails.
        feed.failing = [feed.asked.count + 2]
        await #expect(throws: (any Error).self) { try await vault.sync() }
        await vault.stopCatalogue()
        _ = try await vault.move(server.a, to: server.b)
        #expect(await vault.catalogueState != .ready, "no build came between")
        let now = await vault.heldKey(server.a)
        #expect(now != old && now == server.currentKey(server.a))
        let other = try await self.vault(feed)
        #expect(try await other.children(of: server.b).map(\.id).contains(server.a))
    }

    /*
     * Another device began folder B's key change and never came back; the server runs one at a time, so A's is refused. A's
     * stop walks B's to its end first, then its own, wherever B is: listed here, in the Trash, or never seen by this device.
     * Fails if a change left by a device that is gone keeps every later one waiting.
     */
    @Test(arguments: ["listed", "trashed", "never seen", "never seen, half done"]) func aKeyChangeLeftByAnotherDeviceIsFinishedFirst(place: String) async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        if place.hasPrefix("never") {
            try await vault.openFolderChain(server.a, in: server.workspace)
            #expect(await vault.item(server.b) == nil)
        } else {
            #expect(await vault.buildCatalogue())
            if place == "trashed" {
                server.trashed.insert(server.b)
                feed.trash(server.b, at: 7)
                _ = try await vault.sync()
            }
        }
        let other = try await self.vault(feed)
        if place.contains("half") {
            // The other device re-keyed B itself, and stopped before what it holds.
            _ = try await other.listChildren(of: server.root)
            server.batchSize = 1
            server.failRotationSends = [2]
            await #expect(throws: DriveAPIError.self) { try await other.rotate(try #require(await other.openedItem(server.b))) }
            #expect(server.nodes[server.b]?.keyEpoch == 2 && server.nodes[server.g]?.keyEpoch == 1)
            server.batchSize = nil
        } else {
            _ = try await other.api.startRotation(workspaceId: server.workspace, nodeId: server.b)
        }
        server.intercept = { method, parts, _ in
            let left = (server.nodes[server.b]?.keyEpoch ?? 0) < 2 || (server.nodes[server.g]?.keyEpoch ?? 0) < 2
            if method == "POST", parts.suffix(3) == ["nodes", server.a, "rotation"], left {
                return (409, ["code": "rotating", "message": "Another rotation is still running in this workspace. Let it finish first."])
            }
            if method == "GET", parts == ["api", "drive", "workspace"] {
                return (200, ["workspaceId": server.workspace, "changeSeq": 6, "grant": NSNull(), "root": NSNull(),
                              "rotation": ["id": "r", "nodeId": server.b, "targetEpoch": 2]])
            }
            return nil
        }
        let outcome = try await vault.rotate(try #require(await vault.openedItem(server.a)))
        #expect(outcome.rotated == 2)
        #expect([server.a, server.f, server.b, server.g].allSatisfy { server.nodes[$0]?.keyEpoch == 2 })
    }

    /*
     * Another item's key change that can't be finished here (something in it doesn't open, or the server goes on naming it once
     * it is done) blocks this one, and is said as that. Fails if the walk goes round for ever, or if this item is said to be
     * the one that doesn't open.
     */
    @Test(arguments: ["damaged", "named for ever"]) func aKeyChangeThatCannotBeFinishedHereBlocksTheNext(why: String) async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        _ = try await vault.api.startRotation(workspaceId: server.workspace, nodeId: server.b)
        if why == "damaged" { server.damage(server.g) }
        server.intercept = { method, parts, _ in
            if method == "POST", parts.suffix(3) == ["nodes", server.a, "rotation"] { return (409, ["code": "rotating", "message": "Another."]) }
            if method == "GET", parts == ["api", "drive", "workspace"] {
                return (200, ["workspaceId": server.workspace, "changeSeq": 6, "grant": NSNull(), "root": NSNull(),
                              "rotation": ["id": "r", "nodeId": server.b, "targetEpoch": 2]])
            }
            return nil
        }
        // Though batches of the other went out, none of this item's did: its folder stays on screen.
        _ = await vault.rotationsOwed.add(server.a, in: server.workspace)
        guard case .stopped(RotationError.blocked, sent: false, _) = await vault.changeKeys(of: try #require(await vault.keyChangesOwed().first)) else {
            Issue.record("not blocked, or said to have been sent")
            return
        }
        #expect(!server.rotationBatches.isEmpty)
        #expect(server.nodes[server.b]?.keyEpoch == 2 && server.nodes[server.a]?.keyEpoch == 1)
    }

    /*
     * Another device re-keyed the file while its sheet was open here, and the link's own pull is what brings the new key in: the
     * sheet's row names the old epoch. The link goes under the key the file has now. Fails if it is refused as changed, or
     * made under an epoch the key isn't of.
     */
    @Test func aLinkWhosePullFindsANewKeyGoesUnderIt() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await behind(feed)
        let shown = try #require(await vault.item(server.f))
        try server.locked { try server.rekeyHeld(server.f) }
        server.nodes[server.f] = server.nodes[server.f]?.sequenced(7)
        feed.show(server.f, at: 7)
        let named = HookLog<UInt64>()
        server.intercept = { method, parts, sent in
            guard method == "POST", parts.last == "links" else { return nil }
            let epoch = (sent["keyEpoch"] as? NSNumber)?.uint64Value ?? 0
            named.add(epoch)
            guard epoch == 2, (sent["changeSeq"] as? NSNumber)?.intValue == 7 else { return (409, ["code": "stale", "message": "This item changed."]) }
            return (200, ["link": ["id": sent["linkId"] ?? "", "keyEpoch": epoch, "hasPassword": false, "expiresAt": NSNull(), "useCount": 0,
                                   "createdAt": "2026-12-02T00:00:00.000Z", "secretEnvelope": sent["secretEnvelope"] ?? NSNull(), "kdfVersion": Int(linkKdfVersion())],
                          "changeSeq": 8] as [String: Any])
        }
        // The settings can't be read here, so a link that was made says it wasn't noted.
        do { _ = try await vault.createLink(for: shown, password: nil, expiresAt: nil) } catch let made as GrantUnrecorded<MadeLink> {
            let owner = try await vault.resolve(server.f)
            #expect(try await vault.linkURL(made.granted.link, for: owner) == made.granted.url, "sealed under the key the file has now")
        }
        #expect(named.all == [1, 2])
    }

    /*
     * A sync breaks off while an upload's bytes are on their way to the store. The completion waits for a pull of its own and
     * goes. Fails if it is refused with every byte already sent, and the file is thrown away.
     */
    @Test func anUploadWhoseSyncBrokeOffMeanwhileCompletes() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("part-\(UUID().uuidString).txt")
        try Data("a file on its way".utf8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let held = FeedServer.Held()
        feed.partHold = held
        let uploading = Task { try await vault.upload(fileURL: file, name: "notes.txt", mime: "text/plain", in: server.b, replacing: nil) }
        await held.arrived()
        try await fallBehind(vault, feed)
        held.release()
        #expect(try await uploading.value.name == "notes.txt")
        #expect(server.aborted.isEmpty && server.completed.count == 1)
    }

    /*
     * The server answers 404 to the pull before a cleaned copy is removed. Nothing was asked of the copy, which is still
     * there: said as left, and still listed. Fails if any 404 is taken for the copy's, and the person is told it is gone.
     */
    @Test func aPullThatFindsNothingIsNotTheCopyBeingGone() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await behind(feed)
        let copy = try #require(await vault.item(server.f))
        let deletes = HookLog<String>()
        server.intercept = { method, parts, _ in
            if method == "DELETE" { deletes.add(parts.joined(separator: "/")) }
            return nil
        }
        feed.refusal = 404
        let version = try #require(copy.node.currentVersion?.id)
        #expect(await vault.removeCopy(copy, whileOnly: version, savedInto: server.a) == .left)
        #expect(deletes.all.isEmpty)
        #expect(await vault.item(server.f) != nil)
    }

    /*
     * A server that no longer serves this version answers a pull with 426. Writes and the drive say to update, not that
     * HushOS is catching up, which would never end. Fails if 426 reads as a network to wait for.
     */
    @Test func aServerThatNeedsAnUpdateIsSaidAsThat() async throws {
        let feed = try FeedServer()
        let vault = try await behind(feed)
        feed.refusal = 426
        do {
            _ = try await vault.move(feed.drive.f, to: feed.drive.b)
            Issue.record("moved on rows the server wouldn't bring up to date")
        } catch {
            #expect(ErrorWords.say(error) == AppUpdate.words, "\(error)")
            #expect(!Resumable.retryable(error))
        }
        #expect(await vault.catalogueBlocked == AppUpdate.words)
    }

    /*
     * A refused pull takes the catalogue away. Each write after it says the server's refusal, and goes once the server serves
     * this account again, with no build in between. Fails if the first refusal leaves every later write "catching up", or if a
     * write goes out on the rows from before the refusal, which no feed has brought up to date, or leaves a file deleted
     * meanwhile open.
     */
    @Test func aWriteAfterARefusalSaysItAndGoesOnceServedAgain() async throws {
        // Served with the grant that opens it: the refusal takes the drive's key from memory too.
        let drives = CatalogueFeedTests()
        let drive = try await drives.openable()
        let (feed, server) = (drive.feed, drive.feed.drive)
        drives.answers(drive, refusedBy: nil)
        let vault = try await drives.launched(drive)
        #expect(await vault.buildCatalogue())
        try await fallBehind(vault, feed)
        feed.refusal = 404
        await #expect(throws: (any Error).self) { try await vault.sync() }
        do {
            _ = try await vault.move(server.f, to: server.b)
            Issue.record("moved on rows the server refused to bring up to date")
        } catch {
            #expect(!(error is CatchingUp), "a refusal said as catching up")
        }
        #expect(await vault.openedItem(server.g) != nil)
        feed.bury(server.g, at: 9)
        feed.refusal = nil
        #expect(try await vault.move(server.f, to: server.b).node.parentId == server.b)
        #expect(await vault.openedItem(server.g) == nil, "a deleted file is still open")
        #expect(await vault.buildCatalogue())
    }

    /*
     * A stop waits for its answer, and Stop is pressed again, on this screen or another that lists the share. It shows as being
     * stopped until it is over, and goes out once; the second press says nothing. Another share is stopped meanwhile. Fails if
     * a share pressed twice is ended twice, or stays marked after a failure.
     */
    @Test @MainActor func aShareBeingStoppedIsShownSoAndNotStoppedTwice() async throws {
        let changes = OwedKeyChanges()
        let sent = HookLog<String>()
        let (answer, answered) = AsyncStream.makeStream(of: Void.self)
        let first = Task {
            try await changes.once("share-1") {
                sent.add("share-1")
                for await _ in answer { break }
                throw DriveAPIError.transport("no answer")
            }
        }
        while sent.all.isEmpty { await Task.yield() }
        #expect(changes.ending == ["share-1"])
        await #expect(throws: CancellationError.self) { try await changes.once("share-1") { sent.add("again") } }
        try await changes.once("share-2") { sent.add("share-2") }
        #expect(changes.ending == ["share-1"])
        answered.yield()
        await #expect(throws: DriveAPIError.self) { try await first.value }
        #expect(changes.ending.isEmpty)
        #expect(sent.all == ["share-1", "share-2"])
    }

    /*
     * "Maya may still be able to open it" is on screen when the change of keys that ends her share is made, by a later sync, by
     * another stop of the same folder, or before it was even said. Each time the screens are told, once nothing is owed, and
     * the sentence knows what to give way to. Fails if it goes on being said of someone who has no access, or goes while the
     * change is still owed.
     */
    @Test @MainActor func whatIsSaidOfAccessGivesWayOnceTheKeysChanged() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        let changes = OwedKeyChanges()
        var settled: [String] = []
        changes.settled = { settled.append($0) }
        let item = try #require(await vault.item(server.a))
        let said = StopUnanswered(stopped: .person("Maya"), item: item.id, name: item.name)
        #expect(said.trueUntil == TrueUntil(.person("Maya"), item: server.a, name: "A") && said.trueUntil?.over == "Maya can’t open “A” any more.")

        _ = await vault.rotationsOwed.add(server.a, in: server.workspace)
        await changes.check(server.a, vault)
        // A walk that stopped, and one for a session the screens left: still owed.
        await changes.finish(vault, walk: { _ in .stopped(DriveAPIError.transport("offline"), sent: false, kept: true) }, say: { _ in })
        await changes.finish(vault, walk: { _ in .nothing }, say: { _ in })
        #expect(settled.isEmpty)
        await changes.finish(vault, walk: { await vault.changeKeys(of: $0) }, say: { _ in })
        #expect(settled == [server.a])

        // Another stop of the folder, whose change answers for both.
        _ = await vault.rotationsOwed.add(server.b, in: server.workspace)
        try await changes.stop(.link, of: try #require(await vault.item(server.b)), end: {}, walk: { await vault.changeKeys(of: $0) })
        #expect(settled == [server.a, server.b])
        // Made before it was said.
        await changes.check(server.a, vault)
        #expect(settled == [server.a, server.b, server.a])
    }

    // MARK: With the account's settings

    /* The fake drive's account with settings of its own, kept by the contacts' stub: folder A shared with Maya, a contact. */
    struct Account {
        let feed: FeedServer
        let contacts: ContactServer
        let root: Data
        let maya: String
        let identity: IdentityEnvelope
        let vault: Vault

        /* Whom the sharing ledger says folder A is shared with. */
        func shared() throws -> [String] {
            let sharing = try contacts.document(root: root)["sharing"] as? [String: Any]
            return (sharing?["shares"] as? [String: [String]])?[feed.drive.a] ?? []
        }
    }

    func account() async throws -> Account {
        let feed = try FeedServer()
        let me = feed.drive.session.userId
        let root = try randomBytes(length: 32)
        let maya = UUID().uuidString.lowercased()
        let identity = try makeIdentity(maya).envelope
        let contacts = ContactServer(me: me, identity: try identityCreate(userId: me, accountKey: root, keyVersion: 1))
        contacts.people["maya@example.com"] = (maya, "Maya Lind", identity)
        ContactServer.current = contacts
        Auth.testSession = feed.drive.session
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ContactServerProtocol.self]
        Auth.testTransport = configuration
        let vault = try await vault(feed)
        await vault.adopt(accountKey: root)
        await vault.adopt(guard: guardStore(guardFolder(), AccountOwner(feed.drive.session), writes: GuardSwitch(), key: nil))
        _ = try await vault.addContact(email: "maya@example.com")
        var document = try contacts.document(root: root)
        document["sharing"] = ["shares": [feed.drive.a: [maya]], "links": [String: Any]()]
        try contacts.replace(document, root: root)
        #expect(await vault.buildCatalogue())
        return Account(feed: feed, contacts: contacts, root: root, maya: maya, identity: identity, vault: vault)
    }

    func done() { Auth.testSession = nil; Auth.testTransport = nil; ContactServer.current = nil }

    /*
     * Stopping a share while the last sync had broken off: it waits for its pull and goes, and the key change it owes is on
     * disk before the request is, so an app that ends right after still makes it. One the server refuses leaves the share as
     * it was, owing nothing; one whose answer was lost may have landed, stays owed, and is said so. One another device stopped
     * already (said as that, or by an older server as not found) owes its keys too: that device may have left them. Fails if a stop is refused at once,
     * if the keys it owes are forgotten with the app, or if a refused one re-keys a folder still shared.
     */
    @Test(arguments: ["stopped", "ended", "gone", "refused", "lost"]) func stoppingAShareOwesItsKeysFromBeforeItIsSent(answer: String) async throws {
        defer { done() }
        let account = try await account()
        let server = account.feed.drive
        let vault = account.vault
        try await fallBehind(vault, account.feed)
        let owed = await vault.rotationsOwed
        let atSend = HookLog<[String]>()
        server.intercept = { method, parts, _ in
            guard method == "DELETE", parts.suffix(2) == ["shares", "share-1"] else { return nil }
            atSend.add(owed.entries(in: server.workspace).map(\.nodeId))
            switch answer {
            case "stopped": return (200, ["revoked": true])
            case "ended": return (404, ["code": "ended", "message": "This share no longer exists."])
            case "gone": return (404, ["code": "not-found", "message": "This share no longer exists."])
            case "refused": return (409, ["code": "conflict", "message": "Shared again since."])
            default: throw URLError(.networkConnectionLost)
            }
        }
        let share = ShareView(id: "share-1", role: "viewer", keyEpoch: 1, createdAt: "2026-12-01T00:00:00Z", suite: 4,
                              grantee: ShareView.Grantee(id: account.maya, name: "Maya Lind", email: "maya@example.com"))
        let item = try #require(await vault.item(server.a))
        switch answer {
        case "refused": await #expect(throws: DriveAPIError.self) { try await vault.revokeShare(share, for: item) }
        case "lost": await #expect(throws: StopUnanswered.self) { try await vault.revokeShare(share, for: item) }
        default: try await vault.revokeShare(share, for: item)
        }
        // Told that there is none, it asks once more (`unlessGone`).
        #expect(atSend.all == Array(repeating: [server.a], count: answer == "gone" ? 2 : 1))
        #expect(owed.entries(in: server.workspace).map(\.nodeId) == (answer == "refused" ? [] : [server.a]))
        #expect(try account.shared() == (answer == "refused" ? [account.maya] : []))
    }

    /*
     * Folder A's share, or its link, is stopped, and a no comes back. Only the server's own word that there is none, from a
     * drive it serves, counts as stopped by another device; its word that it was made again since is a refusal, and the share is
     * back as it was. After any other answer it may have been stopped: that is said, and the change of keys stays owed. Fails if
     * someone is said to be out who can still open the folder, or if a no to the question about the drive forgets the change.
     */
    @Test(arguments: ["share", "link"], noes + ["then 409"]) func aStopIsOverOnlyWhenTheServerSaysSo(of what: String, answer: String) async throws {
        defer { done() }
        let account = try await account()
        let server = account.feed.drive
        let vault = account.vault
        let link = UUID().uuidString.lowercased()
        var document = try account.contacts.document(root: account.root)
        document["sharing"] = ["shares": [server.a: [account.maya]], "links": [link: server.a]]
        try account.contacts.replace(document, root: account.root)
        let asked = HookLog<String>()
        server.intercept = { [feed = account.feed] method, parts, _ in
            guard method == "DELETE", ["shares", "links"].contains(parts.dropLast().last) else { return nil }
            asked.add(answer)
            if asked.all.count == 2 {
                if answer == "served again" { return (200, ["revoked": true]) }
                if answer == "then 429" { return (429, ["message": "Too many requests."]) }
                if answer == "then 409" { return (409, ["code": "conflict", "message": "Shared again since."]) }
            }
            return try Self.no(answer == "then 409" ? "gone" : answer, "This \(what) no longer exists.", feed)
        }
        let item = try #require(await vault.item(server.a))
        func stop() async throws {
            if what == "share" {
                try await vault.revokeShare(ShareView(id: "share-1", role: "viewer", keyEpoch: 1, createdAt: "2026-12-01T00:00:00Z", suite: 4,
                                                      grantee: .init(id: account.maya, name: "Maya Lind", email: "maya@example.com")), for: item)
            } else {
                try await vault.revokeLink(LinkView(id: link, keyEpoch: 1, secretEnvelope: nil, hasPassword: false, expiresAt: nil, useCount: 0,
                                                    lastUsedAt: nil, createdAt: ""), for: item)
            }
        }
        switch answer {
        case "gone", "served again": try await stop()
        case "then 409": await #expect(throws: DriveAPIError.self) { try await stop() }
        default: await #expect(throws: StopUnanswered.self) { try await stop() }
        }
        let sharing = try #require(try account.contacts.document(root: account.root)["sharing"] as? [String: Any])
        let listed = what == "share" ? (sharing["shares"] as? [String: [String]])?[server.a] == [account.maya] : (sharing["links"] as? [String: String])?[link] == server.a
        #expect(listed == (answer == "then 409"))
        #expect(await vault.rotationsOwed.entries(in: server.workspace).map(\.nodeId) == (answer == "then 409" ? [] : [server.a]))
    }

    /*
     * Folder A is shared with Maya and Sam, and has a link. Maya is stopped, and the change of keys seals A to Sam, or to the
     * link, under its new key before the rest is done. Then Sam, or the link, is stopped: while the change goes on, or after
     * the app ended in the middle of it. That change goes to its end and answers for Maya alone, and another one follows.
     * With nobody stopped since, none follows. Fails if the second stop counts as done by a change whose key was already handed
     * out, or if the first is walked again for nothing (as when an app's end forgets whom its change answered for).
     */
    @Test(arguments: ["person", "link", "nobody"], [false, true]) func aStopDuringAKeyChangeGetsOneOfItsOwn(second: String, restarted: Bool) async throws {
        defer { done() }
        let account = try await account()
        let server = account.feed.drive
        let vault = account.vault
        let samId = UUID().uuidString.lowercased()
        let sam = try makeIdentity(samId)
        account.contacts.people["sam@example.com"] = (samId, "Sam Ode", sam.envelope)
        _ = try await vault.addContact(email: "sam@example.com")
        let key = try #require(await vault.heldKey(server.a))
        let linkId = UUID().uuidString.lowercased()
        let made = try linkCreate(ctx: LinkContext(workspaceId: server.workspace, nodeId: server.a, keyEpoch: 1, linkId: linkId), nodeKey: key, password: nil)
        var document = try account.contacts.document(root: account.root)
        document["sharing"] = ["shares": [server.a: [account.maya, samId]], "links": [linkId: server.a]]
        try account.contacts.replace(document, root: account.root)

        // The live grants as the server lists them in its work, and each the walk sealed, by the epoch it sealed under.
        let grants = GrantsOnA(people: [(account.maya, account.identity), (samId, sam.envelope)], link: (linkId, made.secretEnvelope))
        server.intercept = { method, parts, body in
            if method == "DELETE" {
                grants.end(try #require(parts.last))
                return (200, ["revoked": true])
            }
            if method == "GET", parts.suffix(2) == ["rotation", "work"] {
                let (status, reply) = try server.answerLater(method, parts: parts, body: nil)
                return (status, try grants.adding(to: reply, top: server.a))
            }
            if method == "POST", parts.suffix(2) == ["rotation", "nodes"] { grants.sealed(body, top: server.a) }
            return nil
        }
        @Sendable func person(_ id: String) -> ShareView {
            ShareView(id: "share-" + id, role: "viewer", keyEpoch: 1, createdAt: "2026-12-01T00:00:00Z", suite: 4, grantee: .init(id: id, name: "Sam", email: "sam@example.com"))
        }
        let item = try #require(await vault.item(server.a))
        let root = RekeyRoot(item)
        @Sendable func stopSecond(_ vault: Vault) async throws {
            if second == "person" { try await vault.revokeShare(person(samId), for: item) }
            if second == "link" {
                try await vault.revokeLink(LinkView(id: linkId, keyEpoch: 1, secretEnvelope: made.secretEnvelope, hasPassword: false, expiresAt: nil, useCount: 0,
                                                    lastUsedAt: nil, createdAt: ""), for: item)
            }
        }
        // Each run's own memory of what is owed, over one file.
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("owed-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: home) }
        await vault.keep(owed: RotationsOwed(session: vault.copySession, folder: home, memory: .init()))
        try await vault.revokeShare(person(account.maya), for: item)
        server.batchSize = 1
        if restarted {
            server.failRotationSends = [2]
            guard case .stopped = await vault.changeKeys(of: root) else { Issue.record("the app didn't end in the middle"); return }
            // Nothing of the last run but what is on disk.
            let next = try await self.vault(account.feed)
            await next.keep(owed: RotationsOwed(session: next.copySession, folder: home, memory: .init()))
            await next.adopt(accountKey: account.root)
            await next.adopt(guard: await vault.contactGuard)
            #expect(await next.buildCatalogue())
            try await stopSecond(next)
            #expect(await next.changeKeys(of: try #require(await next.keyChangesOwed().first)).rotated != nil)
            #expect(await next.keyChangesOwed().isEmpty)
        } else {
            let others = HookLog<Task<KeyChange, Error>>()
            await vault.setBeforeGate { _ in
                guard server.rotationStarted, server.rotationBatches.isEmpty, others.all.isEmpty else { return }
                others.add(Task.detached {
                    try await stopSecond(vault)
                    return await vault.changeKeys(of: root)
                })
                while await vault.feedWaiting.isEmpty { await Task.yield() }
            }
            _ = await vault.changeKeys(of: root)
            _ = try await #require(others.all.first).value
            #expect(await vault.keyChangesOwed().isEmpty)
        }
        // One change for Maya, which had sealed A to the second one already, and one for them.
        let last: UInt64 = second == "nobody" ? 2 : 3
        #expect(server.nodes[server.a]?.keyEpoch == last && server.nodes[server.f]?.keyEpoch == last)
        #expect(grants.epochs(of: account.maya).isEmpty)
        #expect(grants.epochs(of: samId) == (second == "link" ? [2, 3] : [2]))
        #expect(grants.epochs(of: linkId) == (second == "person" ? [2, 3] : [2]))
        guard second == "person" else { return }
        // What Sam was handed opens the key A had in between, and not the one it has.
        let mine = try #require(grants.envelopes(to: samId).last)
        let owner = server.identity
        let granter = HybridPublicKey(signingPublicKey: try base64urlDecode(value: owner.signingPublicKey), mlDsaPublicKey: try base64urlDecode(value: try #require(owner.mlDsaPublicKey)))
        let opened = try shareOpen(envelope: mine, granter: granter, grantee: sam.keys,
                                   ctx: ShareContext(workspaceId: server.workspace, nodeId: server.a, keyEpoch: 2, granteeUserId: samId, granterUserId: server.session.userId))
        #expect(opened != server.currentKey(server.a))
    }

    /*
     * A is shared with someone whose keys this phone can't vouch for, so its own batch leaves them out and the server ends their
     * share; another device then finishes the change. The owner is still told. Not when that batch was refused because the
     * change had ended already: that device may have kept them. Fails if what a landed batch did is forgotten with the change,
     * or someone is said to have lost access by a batch that never landed.
     */
    @Test(arguments: [true, false]) func whoALandedBatchLeftOutIsSaidThoughTheChangeEndsElsewhere(landed: Bool) async throws {
        defer { done() }
        let account = try await account()
        let server = account.feed.drive
        let vault = account.vault
        let samId = UUID().uuidString.lowercased()
        var document = try account.contacts.document(root: account.root)
        document["sharing"] = ["shares": [server.a: [samId]], "links": [String: Any]()]
        try account.contacts.replace(document, root: account.root)
        let grants = GrantsOnA(people: [(samId, try makeIdentity(samId).envelope)], link: ("", ""))
        grants.end("")
        server.batchSize = 1
        let sent = Tally()
        server.intercept = { method, parts, _ in
            if method == "GET", parts.suffix(2) == ["rotation", "work"] {
                let (status, reply) = try server.answerLater(method, parts: parts, body: nil)
                return (status, try grants.adding(to: reply, top: server.a))
            }
            guard method == "POST", parts.suffix(2) == ["rotation", "nodes"] else { return nil }
            sent.add()
            guard sent.count == (landed ? 2 : 1) else { return nil }
            try server.locked { try server.finishedElsewhere(server.a) }
            return (404, ["code": "not-found", "message": "No key change is running."])
        }
        let outcome = try await vault.rotate(try #require(await vault.item(server.a)))
        #expect(sent.count == (landed ? 2 : 1))
        #expect(outcome.skipped.count == (landed ? 1 : 0), "\(outcome.skipped)")
        #expect(outcome.rotated == (landed ? 1 : 0))
    }

    /*
     * The phone couldn't save what was owed, and the account signs out. The next account's first stop writes its own file.
     * Fails if the last account's is written into it, or goes on being asked for.
     */
    @Test func whatCouldNotBeSavedGoesWithTheAccount() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("owed-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: home) }
        let (memory, epoch) = (RotationsOwed.Memory(), CopyEpoch())
        let store = AccountStore(root: home.appendingPathComponent("group"), temporary: home.appendingPathComponent("tmp"), copies: epoch, owedChanges: memory)
        let taken = home.appendingPathComponent("taken")
        try Data().write(to: taken)
        let last = RotationsOwed(session: TemporaryCopies.session(epoch), folder: taken.appendingPathComponent("state"), memory: memory)
        #expect(!last.keeps([last.add("old", in: "theirs")]))
        store.wipe()
        _ = last.add("late", in: "theirs")
        let next = RotationsOwed(session: TemporaryCopies.session(epoch), folder: home, memory: memory)
        _ = next.add("new", in: "mine")
        #expect(next.entries(in: "theirs").isEmpty && next.entries(in: "mine").map(\.nodeId) == ["new"])
        let file = String(decoding: try Data(contentsOf: home.appendingPathComponent(RotationsOwed.file)), as: UTF8.self)
        #expect(!file.contains("theirs"))
    }

    /*
     * The launch's pass over shares still in an older suite runs before the drive could catch up, and the server is out of
     * reach: nothing is sealed. Once the server answers, the pass is made again, waits for its pull, and the share is sealed
     * under the folder's key as the server has it; and then nothing is owed. Fails if a reseal is refused at the gate, or if
     * one that couldn't run is left for another launch.
     */
    @Test func sharesThatCouldNotBeSealedAgainAreSealedOnceTheServerAnswers() async throws {
        defer { done() }
        let account = try await account()
        let server = account.feed.drive
        let vault = account.vault
        try await fallBehind(vault, account.feed)
        let sent = HookLog<UInt64>()
        let served = account.identity
        let node = try JSONSerialization.jsonObject(with: JSONEncoder().encode(try #require(server.nodes[server.a])))
        server.intercept = { method, parts, body in
            if method == "GET", parts.suffix(2) == ["shares", "given"] {
                return (200, byPerson(["links": [Any](), "shares": [[
                    "id": "share-1", "role": "viewer", "keyEpoch": 1, "createdAt": "2026-10-30T00:00:00Z", "suite": 3,
                    "grantee": ["id": account.maya, "name": "Maya Lind", "email": "maya@example.com"], "node": node,
                    "granteeIdentity": [
                        "keyVersion": served.keyVersion, "identityVersion": Int(served.version), "encryptionPublicKey": served.encryptionPublicKey,
                        "signingPublicKey": served.signingPublicKey, "mlDsaPublicKey": served.mlDsa!.publicKey, "kemPublicKey": served.kem!.publicKey,
                        "keysSignature": served.keysSignature!,
                    ] as [String: Any],
                ] as [String: Any]]]))
            }
            if method == "PUT", parts.suffix(3) == ["shares", "share-1", "envelope"] {
                sent.add((body["keyEpoch"] as? NSNumber)?.uint64Value ?? 0)
                return (200, [:])
            }
            return nil
        }
        account.feed.failing = [account.feed.asked.count + 1]
        #expect(try await vault.upgradeShares().rotated == 0)
        #expect(sent.all.isEmpty)
        // Elsewhere, meanwhile: the folder got a new key.
        try server.locked { try server.rekeyHeld(server.a) }
        account.feed.show(server.a, at: 7)
        // Asked by two syncs at once, and again after: sealed once.
        async let first: Void = vault.finishReseals()
        async let second: Void = vault.finishReseals()
        _ = await (first, second)
        await vault.finishReseals()
        #expect(sent.all == [2])
    }
}
}

/* Whom folder A is shared with at the server, in a rotation's work, and what a walk sealed to each. */
private final class GrantsOnA: @unchecked Sendable {
    private let lock = NSLock()
    private var people: [(id: String, identity: IdentityEnvelope)]
    private var link: (id: String, secret: String)?
    private var made: [(id: String, epoch: UInt64, envelope: String)] = []
    private var target: UInt64 = 0

    init(people: [(String, IdentityEnvelope)], link: (String, String)) {
        self.people = people.map { (id: $0.0, identity: $0.1) }
        self.link = (id: link.0, secret: link.1)
    }

    func end(_ id: String) {
        lock.withLock {
            people.removeAll { "share-" + $0.id == id }
            if link?.id == id { link = nil }
        }
    }

    func adding(to reply: Any, top: String) throws -> Any {
        var reply = try #require(reply as? [String: Any])
        return lock.withLock {
            target = ((reply["rotation"] as? [String: Any])?["targetEpoch"] as? NSNumber)?.uint64Value ?? 0
            reply["nodes"] = (reply["nodes"] as? [[String: Any]] ?? []).map { node in
                guard node["id"] as? String == top else { return node }
                var node = node
                node["shares"] = people.map { person -> [String: Any] in
                    ["id": "share-" + person.id, "granteeUserId": person.id, "grantee": [
                        "keyVersion": person.identity.keyVersion, "identityVersion": Int(person.identity.version), "encryptionPublicKey": person.identity.encryptionPublicKey,
                        "signingPublicKey": person.identity.signingPublicKey, "mlDsaPublicKey": person.identity.mlDsa!.publicKey, "kemPublicKey": person.identity.kem!.publicKey,
                        "keysSignature": person.identity.keysSignature!,
                    ] as [String: Any]]
                }
                node["links"] = link.map { [["id": $0.id, "hasPassword": false, "secretEnvelope": $0.secret, "kdfVersion": Int(linkKdfVersion())] as [String: Any]] } ?? []
                return node
            }
            return reply
        }
    }

    func sealed(_ body: [String: Any], top: String) {
        lock.withLock {
            for node in body["nodes"] as? [[String: Any]] ?? [] where node["id"] as? String == top {
                let rotated = node["rotated"] as? [String: Any]
                for share in rotated?["shares"] as? [[String: Any]] ?? [] {
                    made.append((id: String((share["id"] as? String ?? "").dropFirst("share-".count)), epoch: target, envelope: share["shareEnvelope"] as? String ?? ""))
                }
                for sent in rotated?["links"] as? [[String: Any]] ?? [] {
                    made.append((id: sent["id"] as? String ?? "", epoch: target, envelope: sent["linkEnvelope"] as? String ?? ""))
                    link?.secret = sent["secretEnvelope"] as? String ?? ""
                }
            }
        }
    }

    func epochs(of id: String) -> [UInt64] { lock.withLock { made.filter { $0.id == id }.map(\.epoch) } }
    func envelopes(to id: String) -> [Data] { lock.withLock { made.filter { $0.id == id }.compactMap { try? base64urlDecode(value: $0.envelope) } } }
}

private extension KeyChange {
    /* How many items got new keys; nil when nothing was owed, or it stopped. */
    var rotated: Int? { if case .done(let outcome) = self { outcome.rotated } else { nil } }
}

private extension Vault {
    func keep(owed store: RotationsOwed) { owedStore = store }
    func stopCatalogue() { catalogueState = .failed("stopped") }
}
