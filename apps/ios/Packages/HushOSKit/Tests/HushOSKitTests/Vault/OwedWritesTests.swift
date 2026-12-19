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
        let token = await vault.rotationsOwed.add(server.a, in: server.workspace)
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
        let blocked = await tries(RotationError.blocked)
        #expect(blocked.at == [0, 600] && blocked.said.count == 1)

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
            #expect(error.localizedDescription.contains("couldn’t be saved on your phone"), "\(error.localizedDescription)")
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
     * One link of several, or one person of several, was stopped: that is what is named, and only a try that may help is
     * promised. Fails if the item is said to be closed to everyone, or if a change that can't succeed is promised.
     */
    @Test func whatIsSaidNamesWhatWasStoppedAndPromisesOnlyWhatMayHelp() {
        func words(_ stopped: Stopped, _ reason: any Error) -> String { KeysStillToChange(stopped: stopped, name: "Trip", reason: reason, kept: true).localizedDescription }
        #expect(words(.link, CatchingUp()).hasPrefix("The link to “Trip” is turned off") && words(.link, CatchingUp()).contains("tries again shortly"))
        #expect(words(.person("Maya"), CatchingUp()).hasPrefix("Maya can’t open “Trip” any more"))
        for reason in [RotationError.stuck, .blocked] { #expect(!words(.link, reason).contains("tries again")) }
        #expect(StopUnanswered(stopped: .person("Maya"), name: "Trip", kept: true).localizedDescription.contains("Maya may still be able to open “Trip”"))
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
        await #expect(throws: RotationError.blocked) { _ = try await vault.rotate(try #require(await vault.item(server.a))) }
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
     * A server too old for this app (or that finds this app too old) answers a pull with 426. Writes and the drive say what
     * the server said, not that HushOS is catching up, which would never end. Fails if 426 reads as a network to wait for.
     */
    @Test func aServerThatNeedsAnUpdateIsSaidAsThat() async throws {
        let feed = try FeedServer()
        let vault = try await behind(feed)
        feed.refusal = 426
        do {
            _ = try await vault.move(feed.drive.f, to: feed.drive.b)
            Issue.record("moved on rows the server wouldn't bring up to date")
        } catch {
            #expect(ErrorWords.say(error) == "refused 426", "\(error)")
        }
        #expect(await vault.catalogueBlocked == "refused 426")
    }

    /*
     * A refused pull takes the catalogue away. Each write after it says the server's refusal, and goes once the server serves
     * this account again, with no build in between. Fails if the first refusal leaves every later write "catching up".
     */
    @Test func aWriteAfterARefusalSaysItAndGoesOnceServedAgain() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await behind(feed)
        feed.refusal = 403
        await #expect(throws: (any Error).self) { try await vault.sync() }
        do {
            _ = try await vault.move(server.f, to: server.b)
            Issue.record("moved on rows the server refused to bring up to date")
        } catch {
            #expect(!(error is CatchingUp), "a refusal said as catching up")
        }
        feed.refusal = nil
        #expect(try await vault.move(server.f, to: server.b).node.parentId == server.b)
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
        #expect(atSend.all == [[server.a]])
        #expect(owed.entries(in: server.workspace).map(\.nodeId) == (answer == "refused" ? [] : [server.a]))
        #expect(try account.shared() == (answer == "refused" ? [account.maya] : []))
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
            if method == "GET", parts.suffix(2) == ["shares", "mine"] {
                return (200, ["links": [Any](), "shares": [[
                    "id": "share-1", "role": "viewer", "keyEpoch": 1, "createdAt": "2026-10-30T00:00:00Z", "suite": 3,
                    "grantee": ["id": account.maya, "name": "Maya Lind", "email": "maya@example.com"], "node": node,
                    "granteeIdentity": [
                        "keyVersion": served.keyVersion, "identityVersion": Int(served.version), "encryptionPublicKey": served.encryptionPublicKey,
                        "signingPublicKey": served.signingPublicKey, "mlDsaPublicKey": served.mlDsa!.publicKey, "kemPublicKey": served.kem!.publicKey,
                        "keysSignature": served.keysSignature!,
                    ] as [String: Any],
                ] as [String: Any]]])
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

private extension KeyChange {
    /* How many items got new keys; nil when nothing was owed, or it stopped. */
    var rotated: Int? { if case .done(let outcome) = self { outcome.rotated } else { nil } }
}

private extension Vault {
    func keep(owed store: RotationsOwed) { owedStore = store }
    func stopCatalogue() { catalogueState = .failed("stopped") }
}
