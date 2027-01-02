import Foundation
import HushOSClient
import HushOSCore
import SQLite3
import os
import Testing
@testable import HushOSKit

/*
 * The catalogue's pull of the change feed against a server that drops old tombstones. The server
 * answers `resync` for any cursor below what it dropped, the later pages of a refill included:
 * heeding it there started the refill over for ever. A refill names no deletion, so what it left
 * out must leave the catalogue; what a rebuild finds different must reach the next sync's answer,
 * a failure in between or not; and no pull may move the mirror past a refill another left halfway.
 */
extension OnFakeDrive {
@Suite struct CatalogueFeedTests {
    /* A vault on the feed server with a mirror of its own, pulling `page` rows at a time. */
    func vault(_ feed: FeedServer, page: Int = 2, at file: URL = Self.newMirror(), account: CopyEpoch = CopyEpoch()) async throws -> Vault {
        FakeDrive.current = feed.drive
        FeedServer.current = feed
        let server = feed.drive
        let vault = Vault(api: DriveAPI(session: server.session, configuration: FeedServer.configuration), session: server.session, account: account)
        await vault.adopt(workspace: WorkspaceView(workspaceId: server.workspace, changeSeq: nil, grant: nil, root: server.nodes[server.root]), key: server.workspaceKey)
        await vault.adopt(identity: server.identity)
        await vault.adopt(signers: try server.ownerTrusts())
        await vault.useMirror(try #require(Mirror(url: file)), page: page)
        return vault
    }

    static func newMirror() -> URL { FileManager.default.temporaryDirectory.appendingPathComponent("mirror-\(UUID().uuidString).sqlite") }

    func listed(_ vault: Vault) async -> Set<String> { Set(await vault.catalogueAll().map(\.id)) }

    /*
     * The own drive's feed names a file's folder, and the file moves out of it before that folder is
     * listed: the batch fails as a retry (Files asks again from the same cursor), never answering the
     * file deleted. Fails if a row missing from its named folder is taken for a deletion.
     */
    @Test func aFileMovedMidBatchIsNotCalledDeleted() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        await vault.forget(server.f)
        let held = feed.hold(request: feed.asked.count + 1)
        let batch = Task { try await vault.changes(since: 0) }
        await held.arrived()
        server.nodes[server.f] = server.nodes[server.f]!.with(parentId: server.b)
        held.release()
        do {
            let changes = try await batch.value
            Issue.record("a file moved mid-batch was answered: \(changes?.deleted ?? []) deleted")
        } catch DriveAPIError.transport {
        } catch {
            Issue.record("a move mid-batch failed as \(error), not a retry")
        }
    }

    @Test func aRefillLongerThanAPageEndsAndListsEverything() async throws {
        let feed = try FeedServer()
        // Tombstones were dropped through 4: every cursor from 1 to 3 is below them, a refill's second page included.
        feed.dropped = 4
        let vault = try await vault(feed)

        #expect(await vault.buildCatalogue())
        #expect(await vault.catalogueState == .ready)
        #expect(await listed(vault) == feed.all)
        #expect(feed.asked == [0, 2, 5])
    }

    @Test func aStaleCursorStartsOverOnceAndTheRefillEnds() async throws {
        let feed = try FeedServer()
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        feed.asked = []

        // The device fell behind tombstones the server has dropped since: the first page says so.
        feed.dropped = 10
        _ = try await vault.sync()
        #expect(feed.asked == [6, 0, 2, 5])
        #expect(await vault.catalogueState == .ready)
        #expect(await listed(vault) == feed.all)
    }

    @Test func aRowPurgedWhileBehindLeavesTheCatalogueAndIsTold() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        #expect(await vault.catalogueChildren(of: server.a)?.map(\.id) == [server.f])

        // F is deleted for good and its tombstone dropped before this device asked again.
        feed.purge(server.f, tombstone: 7)
        let touched = try #require(try await vault.sync())

        #expect(await vault.item(server.f) == nil)
        #expect(await vault.catalogueChildren(of: server.a)?.map(\.id) == [])
        #expect(await listed(vault) == feed.all)
        #expect(touched.isSuperset(of: [server.f, server.a]))
        // A row nothing changed is not told.
        #expect(!touched.contains(server.g))
    }

    @Test func aRefillThatFailedStillTellsWhatLeftOnTheNextSync() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())

        feed.purge(server.f, tombstone: 7)
        // The refill's first page never comes back: the mirror is cleared, its cursor at nothing.
        feed.failing = [feed.asked.count + 2]
        await #expect(throws: DriveAPIError.self) { try await vault.sync() }
        #expect(await vault.item(server.f) != nil)

        // The next pull starts from nothing, which names no deletion either: F still leaves, and is told.
        let touched = try #require(try await vault.sync())
        #expect(await vault.item(server.f) == nil)
        #expect(await vault.catalogueChildren(of: server.a)?.map(\.id) == [])
        #expect(touched.isSuperset(of: [server.f, server.a]))
    }

    /*
     * A page this device missed leaves G under a folder it never saw: the crate fills the mirror again in the same session,
     * and that refill fails. Fails if the next sync doesn't say B came into the top folder: nothing else would.
     */
    @Test func aFolderFoundByARefillIsToldEvenAfterTheRefillFailedOnce() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        // B and G are made later.
        feed.hide([server.b, server.g])
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        #expect(await listed(vault) == [server.root, server.a, server.f])

        // They are made, and this device misses the page with B; the refill that follows fails at its first page.
        feed.show(server.b, at: 7)
        feed.show(server.g, at: 8)
        feed.hideOnce = [server.b]
        feed.failing = [feed.asked.count + 2]
        await #expect(throws: DriveAPIError.self) { try await vault.sync() }
        // Nothing half done is shown: G waits for its folder.
        #expect(await listed(vault) == [server.root, server.a, server.f])

        // The next one succeeds, and says B came into the top folder.
        let touched = try #require(try await vault.sync())
        #expect(touched.isSuperset(of: [server.b, server.g, server.root]))
        #expect(Set(await vault.catalogueChildren(of: server.root)?.map(\.id) ?? []) == [server.a, server.b])
        #expect(await vault.catalogueChildren(of: server.b)?.map(\.id) == [server.g])
    }

    /* The same missed page, filled in the session that found it: told by that sync, and only once. */
    @Test func aMissedPageIsFilledAndToldOnce() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        feed.hide([server.b, server.g])
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        feed.show(server.b, at: 7)
        feed.show(server.g, at: 8)
        feed.hideOnce = [server.b]
        let touched = try #require(try await vault.sync())
        #expect(touched.isSuperset(of: [server.b, server.g, server.root]))
        #expect(await vault.catalogueChildren(of: server.b)?.map(\.id) == [server.g])
        // Told once: the sync after has nothing to say.
        #expect(try await vault.sync() == [])
    }

    @Test func aPullNeverMovesTheMirrorPastARefillAnotherLeftHalfway() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())

        // G changes. A sync asks from 6 and gets it, its answer held on the way back.
        feed.show(server.g, at: 9)
        let held = feed.hold(request: feed.asked.count + 1)
        let behind = Task { try await vault.sync() }
        await held.arrived()

        // Meanwhile the server drops tombstones through 8, and a second sync asks too: from 6, below them,
        // so it starts over, and its refill fails on the second page.
        feed.dropped = 8
        feed.failing = [feed.asked.count + 3]
        let second = Task { try await vault.sync() }
        try await Task.sleep(for: .milliseconds(300))
        held.release()
        _ = try? await behind.value
        _ = try? await second.value

        // Whatever happened to either, the mirror's cursor never claims rows it lacks: one more sync, and a
        // build from it on another vault, hold every node.
        _ = try? await vault.sync()
        #expect(await vault.mirroredIds(server.workspace) == feed.all)
        #expect(await listed(vault) == feed.all)
    }

    /*
     * A trashed folder deleted for good on another device: the server purges what was inside minutes
     * later, and the feed names only the folder until then. What was inside is in no list meanwhile,
     * the Trash included, and a launch doesn't take it for a missed page. Fails if an item whose folder
     * is gone counts as live: the files came back to Recent and search.
     */
    @Test func whatWasInsideAFolderDeletedForGoodIsInNoList() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let file = Self.newMirror()
        let vault = try await vault(feed, at: file)
        #expect(await vault.buildCatalogue())

        // G goes to the Trash by itself, then its folder B does, and A with F in it.
        feed.trash(server.g, at: 7)
        feed.trash(server.b, at: 8)
        feed.trash(server.a, at: 9)
        _ = try await vault.sync()
        #expect(await listed(vault) == [server.root])
        #expect(Set(try #require(await vault.catalogueTrash()).map(\.item.id)) == [server.a, server.b, server.g])

        feed.bury(server.a, at: 10)
        feed.bury(server.b, at: 11)
        _ = try await vault.sync()
        #expect(await vault.catalogueState == .ready)
        #expect(await listed(vault) == [server.root])
        #expect(try #require(await vault.catalogueTrash()).isEmpty)

        // The next launch, before the server purged what was inside: one request from where the mirror stands.
        feed.asked = []
        let cold = try await self.vault(feed, at: file)
        #expect(await cold.buildCatalogue())
        #expect(feed.asked == [11])
        #expect(await listed(cold) == [server.root])
        #expect(try #require(await cold.catalogueTrash()).isEmpty)

        // Then the server does, and nothing of it stays on this phone.
        feed.bury(server.f, at: 12)
        feed.bury(server.g, at: 13)
        _ = try await cold.sync()
        #expect(await cold.mirroredIds(server.workspace) == [server.root])
        // Nor the folders' ids, once nothing here is in them.
        #expect(try await self.vault(feed, at: file).buildCatalogue())
        // Nor the markers where the folders were (the crate's `RowKind.gone`), once nothing here is in them.
        let reopened = try #require(Mirror(url: file))
        #expect(try #require(reopened.shapes(server.workspace)).rows.allSatisfy { $0.kind != .gone })
    }

    /*
     * A file this device lists is moved into a folder on another device, and that folder is deleted for
     * good, both before this one asks: it leaves with the folder. Fails if its older row, still under the
     * folder it was moved from, answers for it.
     */
    @Test func aFileMovedIntoAFolderDeletedForGoodLeaves() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let other = try await self.vault(feed)
        #expect(await other.buildCatalogue())
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        _ = try await other.move(server.f, to: server.b)
        feed.show(server.f, at: 7)
        feed.bury(server.b, at: 8)
        _ = try await vault.sync()
        #expect(await listed(vault) == [server.root, server.a])
        guard case .removed = await vault.standing(of: NodeRef(workspaceId: server.workspace, nodeId: server.f)) else {
            Issue.record("Info keeps showing it")
            return
        }
    }

    /*
     * A pull breaks off between a file and its folder, which changed later and comes on the next page, and
     * the app is opened then with no network. Fails if the sync that brings the folder leaves out the file,
     * which no pull brings again.
     */
    @Test func aFileWhoseFolderComesOnALaterPageIsListedOnceItDoes() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        feed.hide([server.a, server.f])
        let file = Self.newMirror()
        let before = try await vault(feed, page: 1, at: file)
        #expect(await before.buildCatalogue())
        feed.show(server.f, at: 7)
        feed.show(server.a, at: 8)
        feed.failing = [feed.asked.count + 2, feed.asked.count + 3]
        await #expect(throws: DriveAPIError.self) { try await before.sync() }
        let vault = try await vault(feed, page: 1, at: file)
        #expect(await !vault.buildCatalogue())
        let touched = try #require(try await vault.sync())
        #expect(touched.contains(server.a))
        #expect(await listed(vault) == feed.all)
        #expect(await vault.catalogueChildren(of: server.a)?.map(\.id) == [server.f])
    }

    /* Another process holds the database as a page lands: nothing of it is kept, and it is asked for again rather than skipped. */
    @Test func aPageTheDiskRefusedIsAskedForAgain() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let file = Self.newMirror()
        let vault = try await vault(feed, at: file)
        #expect(await vault.buildCatalogue())
        feed.bury(server.a, at: 7)
        var other: OpaquePointer?
        #expect(sqlite3_open(file.path, &other) == SQLITE_OK)
        defer { sqlite3_close(other) }
        #expect(sqlite3_exec(other, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_OK)
        await #expect(throws: DriveAPIError.self) { try await vault.sync() }
        #expect(sqlite3_exec(other, "COMMIT", nil, nil, nil) == SQLITE_OK)

        feed.asked = []
        _ = try await vault.sync()
        #expect(feed.asked == [6])
        #expect(await listed(vault) == [server.root, server.b, server.g])
    }

    /* A file in the Trash by itself can be restored after its folder is trashed here too, so it stays listed before the next sync. */
    @Test func aTrashedFileStaysInTheTrashWhenItsFolderIsTrashedHere() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        feed.trash(server.f, at: 7)
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        server.intercept = { method, parts, _ in
            guard method == "POST", parts.last == "trash" else { return nil }
            let trashed = server.nodes[server.a]!.with(trashedAt: "2026-12-01T00:00:00.000Z")
            return (200, ["node": try JSONSerialization.jsonObject(with: JSONEncoder().encode(trashed))])
        }
        try await vault.trash(server.a)
        #expect(try #require(await vault.catalogueTrash()).map(\.item.id) == [server.f])
    }

    /*
     * A folder this device never saw, made and deleted for good since it last asked: what was inside
     * arrives as live rows, the folder only as its tombstone, on a later page or after a pull that broke
     * off. None of it is listed, and nothing is pulled from the start for it.
     */
    @Test(arguments: [false, true]) func whatWasInsideAFolderNeverSeenIsInNoList(brokeOff: Bool) async throws {
        let feed = try FeedServer()
        let server = feed.drive
        feed.hide([server.a, server.f])
        let file = Self.newMirror()
        var vault = try await vault(feed, page: 1, at: file)
        #expect(await vault.buildCatalogue())
        feed.show(server.f, at: 7)
        feed.bury(server.a, at: 8)
        if brokeOff {
            feed.failing = [feed.asked.count + 2]
            await #expect(throws: DriveAPIError.self) { try await vault.sync() }
            vault = try await self.vault(feed, page: 1, at: file)
            feed.asked = []
            #expect(await vault.buildCatalogue())
            #expect(feed.asked == [7])
        } else {
            _ = try await vault.sync()
        }
        #expect(await vault.catalogueState == .ready)
        #expect(await listed(vault) == [server.root, server.b, server.g])
    }

    /*
     * B, with G in it, is moved out of A on another device, A is deleted for good, and B changes again:
     * the feed has B after A's tombstone, on another page, and G not at all, since it never changed.
     * Both are listed, by the vault that synced and by the next launch, and after a pull that broke off
     * between the two. Fails if A's tombstone takes what this device last saw inside it.
     */
    @Test(arguments: [false, true]) func aFolderMovedOutOfOneDeletedForGoodKeepsWhatIsInside(brokeOff: Bool) async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let other = try await self.vault(feed)
        #expect(await other.buildCatalogue())
        _ = try await other.move(server.b, to: server.a)
        feed.show(server.b, at: 7)
        let file = Self.newMirror()
        var vault = try await vault(feed, page: 1, at: file)
        #expect(await vault.buildCatalogue())

        _ = try await other.move(server.b, to: server.root)
        feed.bury(server.a, at: 9)
        feed.show(server.b, at: 10)
        if brokeOff {
            // The tombstone's page lands, B's never comes; the app is closed and opened with no network, then finds it.
            feed.failing = [feed.asked.count + 2]
            await #expect(throws: DriveAPIError.self) { try await vault.sync() }
            vault = try await self.vault(feed, page: 1, at: file)
            feed.failing = [feed.asked.count + 1]
            await #expect(!vault.buildCatalogue())
            #expect(await listed(vault) == [server.root])
        }
        let touched = try #require(try await vault.sync())
        #expect(touched.contains(server.b))
        let live: Set = [server.root, server.b, server.g]
        #expect(await listed(vault) == live)
        #expect(await vault.catalogueChildren(of: server.b)?.map(\.id) == [server.g])
        let cold = try await self.vault(feed, at: file)
        #expect(await cold.buildCatalogue())
        #expect(await listed(cold) == live)
    }

    /*
     * A sync breaks off after a page landed, and the app stays open: what the page brought is past the
     * mirror's cursor, so the next pull doesn't. Fails if the sync after files only its own pull: a
     * folder deleted on another device stayed listed until the app was opened again.
     */
    @Test func whatLandedBeforeASyncBrokeOffIsFiledByTheNext() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed, page: 1)
        #expect(await vault.buildCatalogue())
        feed.bury(server.a, at: 7)
        feed.trash(server.g, at: 8)
        feed.failing = [feed.asked.count + 2]
        await #expect(throws: DriveAPIError.self) { try await vault.sync() }

        let touched = try #require(try await vault.sync())
        #expect(await listed(vault) == [server.root, server.b])
        #expect(touched.isSuperset(of: [server.a, server.g]))
        #expect(try await vault.sync() == [])
    }

    /*
     * The disk fills up in the middle of a page: SQLite ends the transaction there itself. Fails if
     * anything after that is still written: the cursor would be kept on its own, past rows never kept.
     */
    @Test func aPageTheDiskGaveUpOnMovesNothing() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        feed.hide([server.f, server.g])
        let file = Self.newMirror()
        let vault = try await vault(feed, at: file)
        #expect(await vault.buildCatalogue())
        feed.show(server.f, at: 7)
        feed.show(server.g, at: 8)
        var other: OpaquePointer?
        #expect(sqlite3_open(file.path, &other) == SQLITE_OK)
        defer { sqlite3_close(other) }
        let full = "CREATE TRIGGER full BEFORE INSERT ON feed_rows WHEN NEW.id = '\(server.f)' BEGIN SELECT RAISE(ROLLBACK, 'full'); END"
        #expect(sqlite3_exec(other, full, nil, nil, nil) == SQLITE_OK)
        await #expect(throws: DriveAPIError.self) { try await vault.sync() }
        #expect(sqlite3_exec(other, "DROP TRIGGER full", nil, nil, nil) == SQLITE_OK)

        feed.asked = []
        _ = try await vault.sync()
        #expect(feed.asked == [3])
        #expect(await listed(vault) == feed.all)
    }

    /* A folder dropped to be read again (a listing that failed) still hides what is inside it once the one above is deleted for good. */
    @Test(arguments: [false, true]) func aFolderBeingReadAgainDoesNotShowWhatIsInsideOneDeletedForGood(brokeOff: Bool) async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let other = try await self.vault(feed)
        #expect(await other.buildCatalogue())
        _ = try await other.move(server.b, to: server.a)
        feed.show(server.b, at: 7)
        let vault = try await vault(feed, page: 1)
        #expect(await vault.buildCatalogue())
        await vault.forget(server.b)
        #expect(await listed(vault).contains(server.g))

        feed.bury(server.a, at: 8)
        if brokeOff {
            // The tombstone's page lands and the next doesn't: the sync after files the catalogue again from the mirror.
            feed.show(server.root, at: 9)
            feed.failing = [feed.asked.count + 2]
            await #expect(throws: DriveAPIError.self) { try await vault.sync() }
        }
        _ = try await vault.sync()
        #expect(await listed(vault) == [server.root])
        #expect(await vault.catalogueChildren(of: server.b) == nil)
        if case .live = await vault.standing(of: NodeRef(workspaceId: server.workspace, nodeId: server.g)) { Issue.record("Info still shows it") }
    }

    /*
     * Folders made in A while A's first listing is out are held and drawn there. One is moved to B on another device, and the
     * next listing of A, a pull's, a refresh or this device's copy, draws the one that stayed and not the one that left. Fails
     * if it is merged back from memory, and drawn in both folders.
     */
    @Test(arguments: ["pull", "refresh", "device"]) func aNewFolderMovedBeforeItsParentWasListedIsDrawnOnlyWhereItWent(listing: String) async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        let made = try await vault.createFolder(in: server.a, name: "Summer")
        let stays = try await vault.createFolder(in: server.a, name: "Winter")
        feed.show(made.id, at: 7)
        feed.show(stays.id, at: 8)
        _ = try await vault.sync()
        var held = ConfirmedFolders()
        held.confirm(made, parentListed: false)
        held.confirm(stays, parentListed: false)
        let other = try await self.vault(feed)
        #expect(await other.buildCatalogue())
        _ = try await other.move(made.id, to: server.b)
        feed.show(made.id, at: 9)
        _ = try await vault.sync()
        let found: FolderContents?
        switch listing {
        case "pull":
            let folder = try #require(FolderRelist.after([server.a], shown: [server.a: []], owed: OwedListings(), drive: { _ in server.workspace }).first)
            if case .listed(let contents) = await vault.relist(folder, holding: held.awaiting) { found = contents } else { found = nil }
        case "refresh": found = try await vault.contents(of: server.a, in: server.workspace, holding: held.awaiting)
        default: found = await vault.contentsFromDevice(of: server.a, holding: held.awaiting)
        }
        let contents = try #require(found)
        // As if this listing had been read before either was made: only what is held adds them.
        let rows = held.merge(contents.items.filter { $0.id == server.f }, in: server.a, standings: contents.held)
        #expect(rows.map(\.id) == [server.f, stays.id])
        #expect(held.isEmpty)
    }

    /* Files keeps the id of a folder it listed: one inside a folder deleted for good answers nothing from here. */
    @Test func aFolderInsideOneDeletedForGoodListsNothing() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        _ = try await vault.move(server.b, to: server.a)
        #expect(await vault.catalogueChildren(of: server.b)?.map(\.id) == [server.g])
        feed.show(server.b, at: 7)
        feed.bury(server.a, at: 8)
        _ = try await vault.sync()
        #expect(await vault.catalogueChildren(of: server.b) == nil)
    }

    /* From this phone, what is inside leaves the lists as the folder does, before any sync: trashed, then deleted for good. */
    @Test func trashingAndDeletingAFolderHereHidesWhatIsInsideBeforeTheNextSync() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        // The two routes the fake drive doesn't serve: a trash, and Delete forever.
        server.intercept = { method, parts, _ in
            if method == "POST", parts.last == "trash" {
                let trashed = server.nodes[server.a]!.with(trashedAt: "2026-12-01T00:00:00.000Z")
                return (200, ["node": try JSONSerialization.jsonObject(with: JSONEncoder().encode(trashed))])
            }
            if method == "DELETE", parts.count == 4, parts[2] == "nodes" { return (200, ["purged": true]) }
            return nil
        }

        try await vault.trash(server.a)
        #expect(await !listed(vault).contains(server.f))

        feed.trash(server.a, at: 7)
        _ = try await vault.sync()
        try await vault.purge(try #require(await vault.item(server.a)), from: .mine, allowed: { true })
        #expect(await !listed(vault).contains(server.f))
    }

    /*
     * A launch over this device's copy lists the folder on screen as soon as it, the folders above it and what it holds are
     * open: before the rest of the drive, and before the server is asked. What the server changed meanwhile (a file moved out
     * of it, another deleted for good) leaves the lists with the pull that follows. Fails if a folder waits for the whole tree
     * or the server, if the folder wanted doesn't open ahead of the others, or if the device's rows outlast the pull.
     */
    @Test func aFolderListsFromTheDeviceFirstAndThePullPutsItRight() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let file = Self.newMirror()
        let other = try await vault(feed, at: file)
        #expect(await other.buildCatalogue())
        // Elsewhere: F moved into B (its key wrapped under B's), and G deleted for good.
        _ = try await other.move(server.f, to: server.b)
        feed.show(server.f, at: 7)
        feed.bury(server.g, at: 8)

        let vault = try await vault(feed, at: file)
        await vault.pickRecent(0)
        await vault.want(server.a)
        let asked = feed.asked.count
        let (a, b) = (server.a, server.b)
        let seen = HookLog<Early>()
        await vault.setAfterOpenBatch {
            guard seen.all.isEmpty else { return }
            seen.add(Early(a: await vault.catalogueChildren(of: a)?.map(\.id), b: await vault.catalogueChildren(of: b)?.map(\.id),
                           building: await vault.catalogueState == .building, asked: feed.asked.count))
        }
        #expect(await vault.buildCatalogue())
        let early = try #require(seen.all.first)
        #expect(early.building && early.asked == asked, "listed after the server was asked, or once the whole tree was open")
        #expect(early.a == [server.f])
        // B is the top folder's, and what it holds opens after the folder on screen.
        #expect(early.b == nil)
        #expect(await vault.catalogueChildren(of: server.a)?.map(\.id) == [])
        #expect(await vault.catalogueChildren(of: server.b)?.map(\.id) == [server.f])
        #expect(await listed(vault) == [server.root, server.a, server.b, server.f])
    }

    struct Early: Sendable {
        let a: [String]?
        let b: [String]?
        let building: Bool
        let asked: Int
    }

    /*
     * Recent from the rows picked on this device by the server's times, before the rest of the drive opens, is the whole
     * catalogue's Recent: the same rows in the same order with the same times. When the rows picked don't fill it (here a
     * folder takes in the file picked beside it), it doesn't answer, and Recent waits for the whole catalogue. On a first
     * launch the rows are picked from what the build fetched, not from the empty mirror it began with. Fails if an early
     * Recent shows fewer rows, or other ones, than the drive's.
     */
    @Test(arguments: ["files", "folded", "first launch"]) func recentFromTheDeviceIsTheWholeCataloguesRecent(launch: String) async throws {
        let feed = try FeedServer()
        let server = feed.drive
        // Newest first: two files in two folders, or folder A and then its own file F.
        let folded = launch == "folded"
        let order = folded ? [server.a, server.f, server.g, server.b, server.root] : [server.f, server.g, server.a, server.b, server.root]
        for (index, id) in order.enumerated() { server.nodes[id] = server.nodes[id]!.stamped("2026-12-0\(9 - index)T10:00:00.000Z") }
        let file = Self.newMirror()
        if launch != "first launch" { #expect(try await vault(feed, at: file).buildCatalogue()) }

        let vault = try await vault(feed, at: file)
        // Two picked for two rows, as 240 are for 60.
        await vault.pickRecent(2)
        let seen = HookLog<[String]?>()
        await vault.setAfterOpenBatch {
            guard seen.all.isEmpty else { return }
            seen.add(await vault.wantedRecents(limit: 2).map { $0.rows.map { "\($0.id) \($0.recentAt?.description ?? "-")" } })
        }
        #expect(await vault.buildCatalogue())
        let full = try #require(await vault.catalogueRecents(limit: 2))
        let rows = full.rows.map { "\($0.id) \($0.recentAt?.description ?? "-")" }
        #expect(full.rows.map(\.id) == (folded ? [server.a, server.g] : [server.f, server.g]))
        let early = try #require(seen.all.first)
        #expect(early == (folded ? nil : rows))
        let fromDevice = try #require(await vault.recentsFromDevice(limit: 2))
        #expect(fromDevice.rows.map { "\($0.id) \($0.recentAt?.description ?? "-")" } == rows)
    }

    /* A drive whose workspace key two grants of the account open: the one saved on this device is the older, opening another key. */
    struct Granted {
        let feed: FeedServer
        let accountKey: Data
        let saved: WorkspaceView
        let current: WorkspaceView
        let file: URL
    }

    /* The drive synced once into a new mirror, with the older grant's workspace saved beside it as a launch finds it. */
    func granted() async throws -> Granted {
        let accountKey = try randomBytes(length: 32)
        var old: WorkspaceGrant?
        var new: WorkspaceGrant?
        let feed = try FeedServer { userId, workspace in
            old = try workspaceGrantCreate(userId: userId, accountKey: accountKey, workspaceId: workspace, keyVersion: 1)
            let made = try workspaceGrantCreate(userId: userId, accountKey: accountKey, workspaceId: workspace, keyVersion: 2)
            new = made
            return try workspaceOpen(userId: userId, accountKey: accountKey, grant: made)
        }
        let file = Self.newMirror()
        #expect(try await vault(feed, at: file).buildCatalogue())
        let saved = Self.view(feed.drive, try #require(old))
        try #require(Mirror(url: file)).putDocument("workspace:\(feed.drive.session.userId)", try JSONEncoder().encode(saved),
                                                                gate: TemporaryCopies.copyGate(familyWorkspace: nil, account: CopyEpoch()))
        return Granted(feed: feed, accountKey: accountKey, saved: saved, current: Self.view(feed.drive, try #require(new)), file: file)
    }

    /* The same, the workspace saved with the grant the server has now, so the copy's rows open. */
    func openable() async throws -> Granted {
        let drive = try await granted()
        try #require(Mirror(url: drive.file)).putDocument("workspace:\(drive.feed.drive.session.userId)", try JSONEncoder().encode(drive.current),
                                                          gate: TemporaryCopies.copyGate(familyWorkspace: nil, account: CopyEpoch()))
        return drive
    }

    /* A launch's vault: nothing of the workspace set by hand, so it reads the copy saved on this device. */
    func launched(_ drive: Granted, account: CopyEpoch = CopyEpoch()) async throws -> Vault {
        let server = drive.feed.drive
        let vault = Vault(api: DriveAPI(session: server.session, configuration: FeedServer.configuration), session: server.session, account: account)
        await vault.adopt(accountKey: drive.accountKey)
        await vault.adopt(identity: server.identity)
        await vault.adopt(signers: try server.ownerTrusts())
        await vault.useMirror(try #require(Mirror(url: drive.file)), page: 2)
        return vault
    }

    /*
     * The workspace copy kept on this device opens the drive with no round trip; its grant is older than the server's (the
     * workspace key changed meanwhile), so the rows don't open under it, and the server can't be reached the first time it is
     * asked. The app's next syncs ask again, open the new key, open what didn't open, and tell the lists. Fails if the copy's
     * key stays in use, if a failed read of the workspace is never asked again, if rows that failed under the old key wait for
     * a change that never comes, or if the sync that opens them says nothing changed.
     */
    @Test func aGrantNewerThanTheSavedCopyOpensWhatFailedUnderTheOldOne() async throws {
        let drive = try await granted()
        let (feed, server) = (drive.feed, drive.feed.drive)
        // The server's read after the copy: out of reach the first time, the current grant after that.
        let reads = HookLog<Int>()
        server.intercept = { method, parts, _ in
            guard method == "GET", parts.last == "workspace" else { return nil }
            reads.add(1)
            if reads.all.count == 1 { return (503, ["error": "busy"]) }
            return (200, try JSONSerialization.jsonObject(with: JSONEncoder().encode(drive.current)))
        }

        let vault = try await launched(drive)
        #expect(await vault.buildCatalogue())
        #expect(await vault.catalogueChildren(of: server.root) == nil, "opened under a key the copy's grant doesn't give")
        #expect(await listed(vault).isEmpty)

        // The app's next sync asks for the workspace again, after the launch's (busy) read; where the feed stands is the
        // server's once it answers. The rows are told by whichever sync opens them.
        await vault.workspaceRead()
        var touched = try await vault.sync() ?? []
        #expect(try await vault.loadWorkspace() == drive.current)
        #expect(await vault.workspaceKeyData() == server.workspaceKey)
        touched.formUnion(try #require(try await vault.sync()))
        #expect(touched.isSuperset(of: [server.root, server.a, server.b]), "\(touched)")
        #expect(await listed(vault) == feed.all)
        #expect(await vault.catalogueChildren(of: server.root)?.map(\.id) == [server.a, server.b])
    }

    /*
     * A 401 elsewhere (another request, the Files extension) suspended the session before the drive opened: the copy saved on
     * this device opens nothing, as the server's read of the workspace would have been refused. Fails if a launch unlocks the
     * saved workspace, or shows its rows, under a suspended session.
     */
    @Test func aSuspendedSessionOpensNothingFromTheDevice() async throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("sessions-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: home) }
        try await SessionVerdicts.$home.withValue(home) {
            let drive = try await granted()
            let server = drive.feed.drive
            let vault = try await launched(drive)
            SessionVerdicts.suspend(server.session)
            #expect(await !vault.buildCatalogue())
            #expect(await vault.workspaceKeyData() == nil)
            #expect(await vault.catalogueChildren(of: server.root) == nil)
            #expect(await vault.contentsFromDevice(of: server.root) == nil)
            #expect(await listed(vault).isEmpty)
        }
    }

    /* `body` with this test's own record of what was heard of sessions, as the app group's would be. */
    func sessions<T>(_ body: () async throws -> T) async throws -> T {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("sessions-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: home) }
        return try await SessionVerdicts.$home.withValue(home) { try await body() }
    }

    /*
     * The drive drew from this device's copy; then another process (Files or Finder asking the session route, or meeting a 401)
     * records that the session ended, that this phone was removed, or that it is suspended. Whichever read the screens make
     * next, a folder listed from the catalogue or one from the device, the catalogue answers nothing more (the listings,
     * search's pool, Recent, the Trash, the reads from the device) and the screens are told once to let go of what they drew.
     * Fails if the catalogue goes on answering under a session that is out, or if a read from the device refuses without
     * withdrawing what was drawn.
     */
    @Test(arguments: [SessionVerdict.ended, .removed, .suspended], [false, true])
    func aSessionOutInAnyProcessTakesBackWhatTheDeviceDrew(heard: SessionVerdict, fromDevice: Bool) async throws {
        try await sessions {
            let feed = try FeedServer()
            let server = feed.drive
            let vault = try await vault(feed)
            #expect(try await vault.buildCatalogue())
            #expect(await vault.catalogueChildren(of: server.root) != nil)
            #expect(await !vault.catalogueAll().isEmpty)
            #expect(await vault.catalogueRecents() != nil)
            #expect(await vault.catalogueTrash() != nil)
            #expect(await !vault.takeCatalogueWithdrawn())

            if heard == .suspended { SessionVerdicts.suspend(server.session) } else { SessionVerdicts.record(heard, server.session) }
            if fromDevice {
                #expect(await vault.contentsFromDevice(of: server.root) == nil)
            } else {
                #expect(await vault.catalogueChildren(of: server.root) == nil)
            }
            #expect(await vault.takeCatalogueWithdrawn(), "the first read after the end let it pass without withdrawing")
            #expect(await vault.catalogueChildren(of: server.root) == nil)
            #expect(await vault.catalogueAll().isEmpty)
            #expect(await vault.catalogueRecents() == nil)
            #expect(await vault.catalogueTrash() == nil)
            #expect(await vault.contentsFromDevice(of: server.root) == nil)
            #expect(await vault.recentsFromDevice() == nil)
            #expect(await vault.trashFromDevice() == nil)
            #expect(await !vault.takeCatalogueWithdrawn(), "told more than once")
        }
    }

    /*
     * Signed out while this device's copy is still opening, after Recent's rows picked from it have opened: Recent answers
     * nothing after that, and what was drawn is withdrawn, once: the build that then hears the same end doesn't tell the
     * screens again. Fails if the early Recent outlives the session, or if the screens are told twice (they cleared their
     * lists a second time, over whatever they drew since from the server).
     */
    @Test func aSignOutWhileTheCopyOpensStopsTheEarlyRecent() async throws {
        try await sessions {
            let feed = try FeedServer()
            let server = feed.drive
            for (index, id) in [server.f, server.g, server.a, server.b, server.root].enumerated() {
                server.nodes[id] = server.nodes[id]!.stamped("2026-12-0\(9 - index)T10:00:00.000Z")
            }
            let file = Self.newMirror()
            #expect(try await vault(feed, at: file).buildCatalogue())
            let account = CopyEpoch()
            let vault = try await vault(feed, at: file, account: account)
            await vault.pickRecent(2)
            let seen = HookLog<String>()
            await vault.setAfterOpenBatch {
                guard seen.all.isEmpty, await vault.catalogueState == .building, await vault.wantedRecents(limit: 2) != nil else { return }
                TemporaryCopies.endAccount(account)
                let recent = await vault.recentsFromDevice(limit: 2)
                seen.add("recent \(recent == nil ? "none" : "shown"), withdrawn \(await vault.takeCatalogueWithdrawn())")
            }
            _ = await vault.buildCatalogue()
            #expect(seen.all == ["recent none, withdrawn true"])
            #expect(await !vault.takeCatalogueWithdrawn(), "the build told the same withdrawal again")
        }
    }

    /*
     * The session ended here (a sign-out, another session adopted: `TemporaryCopies.endAccount`), with nothing recorded for the
     * other processes. A folder (the own drive's, or one named by its workspace, which would ask for the workspace first), the
     * Trash and Recent, which the catalogue no longer answers, are refused, never asked of the server: its gate knows only the
     * recorded verdicts, so a fallback would go out under the ended vault. They are given up as cancelled, never said as a
     * 401: during an adoption the store still holds this vault, and a 401 would suspend the session being adopted (the Trash
     * refreshed then sent the new session to sign-in). Fails if any of them sends a request, or is refused as a session's end.
     */
    @Test func aVaultWhoseSessionEndedHereAsksTheServerNothing() async throws {
        try await sessions {
            let feed = try FeedServer()
            let server = feed.drive
            let account = CopyEpoch()
            let vault = try await vault(feed, account: account)
            #expect(try await vault.buildCatalogue())
            let sent = HookLog<String>()
            server.intercept = { method, parts, _ in
                sent.add("\(method) \(parts.joined(separator: "/"))")
                return nil
            }
            let pages = feed.asked.count
            TemporaryCopies.endAccount(account)
            await #expect(throws: CancellationError.self) { _ = try await vault.contents(of: server.root) }
            await #expect(throws: CancellationError.self) { _ = try await vault.contents(of: server.root, in: server.workspace) }
            await #expect(throws: CancellationError.self) { _ = try await vault.trash() }
            await #expect(throws: CancellationError.self) { _ = try await vault.recents() }
            #expect(sent.all.isEmpty, "\(sent.all)")
            #expect(feed.asked.count == pages, "the feed was asked")
            #expect(SessionVerdicts.of(server.session) == nil)
        }
    }

    /*
     * The adoption interleaving: Files signed the same account in again after its old session was suspended, and the app is
     * adopting the new session, its store still on the old vault (its copies ended, a 401 recorded against its session).
     * A Trash refresh, a folder and Recent on the old vault are given up as cancelled, never said as the session's end,
     * which would suspend the session being adopted. Fails if what is recorded of the old session outranks its supersession.
     */
    @Test func aSupersededVaultsReadsAreCancelledWhateverItsSessionRecorded() async throws {
        try await sessions {
            let feed = try FeedServer()
            let server = feed.drive
            let account = CopyEpoch()
            let vault = try await vault(feed, account: account)
            #expect(try await vault.buildCatalogue())
            SessionVerdicts.suspend(server.session)
            TemporaryCopies.endAccount(account)
            await #expect(throws: CancellationError.self) { _ = try await vault.trash() }
            await #expect(throws: CancellationError.self) { _ = try await vault.contents(of: server.root) }
            await #expect(throws: CancellationError.self) { _ = try await vault.recents() }
        }
    }

    /*
     * The adoption interleaving again: the old vault's copies ended here, a read withdrew its catalogue, and a refresh still
     * on it then syncs, with a change waiting on the server. Nothing is asked, nothing built, and nothing written to the
     * mirror, which is the next session's: the sync is given up as cancelled. Fails if a superseded vault starts a build,
     * asks for a page or commits one.
     */
    @Test func aSupersededVaultsSyncSendsAndWritesNothing() async throws {
        try await sessions {
            let feed = try FeedServer()
            let server = feed.drive
            let file = Self.newMirror()
            let account = CopyEpoch()
            let vault = try await vault(feed, at: file, account: account)
            #expect(try await vault.buildCatalogue())
            let workspace = server.workspace
            let cursor = try #require(Mirror(url: file)).state(workspace)?.cursor
            feed.trash(server.f, at: 50)
            let sent = HookLog<String>()
            server.intercept = { method, parts, _ in
                sent.add("\(method) \(parts.joined(separator: "/"))")
                return nil
            }
            let pages = feed.asked.count
            TemporaryCopies.endAccount(account)
            #expect(await vault.catalogueChildren(of: server.root) == nil)
            await #expect(throws: CancellationError.self) { _ = try await vault.sync() }
            #expect(sent.all.isEmpty, "\(sent.all)")
            #expect(feed.asked.count == pages, "the feed was asked")
            #expect(try #require(Mirror(url: file)).state(workspace)?.cursor == cursor)
        }
    }

    /*
     * The old vault's copies end here (another session adopted) with its catalogue ready, and the first thing asked of it is
     * the store's sync. It is given up as cancelled, and what the screens drew from the catalogue is withdrawn first, so the
     * store lets go of the old listings, Recent and search. Fails if the sync is cancelled with the catalogue still answering
     * for the screens.
     */
    @Test func aSupersededVaultsFirstSyncWithdrawsWhatWasDrawn() async throws {
        try await sessions {
            let feed = try FeedServer()
            let account = CopyEpoch()
            let vault = try await vault(feed, account: account)
            #expect(try await vault.buildCatalogue())
            #expect(await !vault.takeCatalogueWithdrawn())
            TemporaryCopies.endAccount(account)
            await #expect(throws: CancellationError.self) { _ = try await vault.sync() }
            #expect(await vault.takeCatalogueWithdrawn(), "cancelled with the catalogue still drawn")
        }
    }

    /*
     * The store's first sync on a new vault waits for the build, whose first batch is about to be written when the vault is
     * superseded here (another session adopted). The sync is cancelled, never refused as the session's end: the store would
     * report the stored session ended and stop polling. Fails if a build that lost its copies leaves a 401 for the sync.
     */
    @Test func aSyncWaitingOnASupersededBuildIsCancelled() async throws {
        try await sessions {
            let feed = try FeedServer()
            let account = CopyEpoch()
            let vault = try await vault(feed, account: account)
            let raced = HookLog<Int>()
            await vault.setBeforeMirrorCommit {
                guard raced.all.isEmpty else { return }
                raced.add(1)
                TemporaryCopies.endAccount(account)
            }
            await #expect(throws: CancellationError.self) { _ = try await vault.sync() }
            #expect(raced.all.count == 1)
        }
    }

    /*
     * A first build's batch is about to be written to the mirror when the account ends (another session adopted) and the
     * mirror is wiped for the next one. The batch is not written after the wipe: the mirror stays empty. Fails if a batch
     * whose session ended between its check and its write puts the old account's rows back.
     */
    @Test func aBatchRacingTheAccountsEndWritesNothingBack() async throws {
        try await sessions {
            let feed = try FeedServer()
            let server = feed.drive
            let file = Self.newMirror()
            let account = CopyEpoch()
            let vault = try await vault(feed, at: file, account: account)
            let raced = HookLog<Int>()
            await vault.setBeforeMirrorCommit {
                guard raced.all.isEmpty else { return }
                raced.add(1)
                TemporaryCopies.endAccount(account)
                Mirror(url: file)?.wipe()
            }
            _ = await vault.buildCatalogue()
            #expect(raced.all.count == 1)
            let mirror = try #require(Mirror(url: file))
            #expect(mirror.state(server.workspace)?.cursor == 0)
            #expect(mirror.workspaces().isEmpty, "\(mirror.workspaces())")
        }
    }

    /*
     * Recent from the server's feed, before the catalogue: each row resolved by listing its folder. Files hears a 401 while
     * the first of those listings is out. Recent is refused as the session's end, with nothing more resolved after it.
     * Fails if the refusal is taken for one row that didn't open and a shorter Recent is answered as whole.
     */
    @Test func aSessionEndWhileRecentResolvesItsRowsEndsTheRead() async throws {
        try await sessions {
            let feed = try FeedServer()
            let server = feed.drive
            let vault = try await vault(feed)
            let listings = HookLog<Int>()
            await vault.listingPage {
                listings.add(1)
                SessionVerdicts.suspend(server.session)
            }
            await #expect(throws: DriveAPIError.self) { _ = try await vault.recents() }
            #expect(listings.all.count == 1, "\(listings.all.count) listings")
        }
    }

    /* An index of where rows sit, of a test's own, and each write of it. */
    static func newIndex() -> (index: ParentIndex, writes: HookLog<Int>) {
        let writes = HookLog<Int>()
        var index = ParentIndex(file: AppGroup.temporary.appendingPathComponent("parents-\(UUID().uuidString).json"))
        index.wrote = { writes.add(1) }
        return (index, writes)
    }

    /*
     * The first load files every row of the drive, and where each sits goes in one file, read and written whole. Once for the
     * top folder, which opens first, and once for the rest (up to 2,000 rows a time). Fails if a row at a time is written, four
     * times here: a drive of 10,000 items then writes a file of up to 10,000 lines 10,000 times before Files shows it. And if
     * any row is left out: Files couldn't find it by its id alone in a process that just started.
     */
    @Test func aFirstLoadWritesWhereItsRowsSitOnceABatch() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed, page: 100)
        let (index, writes) = Self.newIndex()
        await vault.adopt(index: index)
        #expect(await vault.buildCatalogue())
        #expect(index.read() == [server.a: server.root, server.b: server.root, server.f: server.a, server.g: server.b])
        #expect(writes.all.count == 2, "\(writes.all.count) writes")
    }

    /*
     * Recent before the catalogue is built: five items changed, in three folders. Fails if a folder is listed again for each
     * item in it (a folder of 10,000 is many pages, once for every one of its files that changed), or if the file of where
     * rows sit is written for each.
     */
    @Test func recentOnAFirstLoadListsEachFolderOnce() async throws {
        let feed = try FeedServer(sibling: true)
        let server = feed.drive
        // The listings number rows as the feed does, as the server's do.
        for (id, seq) in [(server.root, 1), (server.a, 2), (server.b, 3), (server.f, 5), (server.g, 6), (server.f2, 7)] {
            server.nodes[id] = server.nodes[id]!.sequenced(seq)
        }
        let vault = try await vault(feed)
        let (index, writes) = Self.newIndex()
        await vault.adopt(index: index)
        let listings = HookLog<Int>()
        await vault.listingPage { listings.add(1) }
        let recents = try await vault.recents()
        #expect(Set(recents.latest.map(\.id)) == [server.a, server.b, server.f, server.f2, server.g])
        #expect(listings.all.count <= 3, "\(listings.all.count) listings of three folders")
        #expect(writes.all.count == 1, "\(writes.all.count) writes")
        #expect(index.read()[server.f2] == server.a)
    }

    /*
     * A file held from an earlier listing changes elsewhere. Fails if Recent answers with the row held because there is one:
     * its old name, and its old place in the list.
     */
    @Test func recentReadsARowAgainThatChangedSinceItWasHeld() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        server.nodes[server.f] = server.nodes[server.f]!.sequenced(5)
        let vault = try await vault(feed)
        _ = try await vault.listChildren(of: server.a)
        #expect(await vault.item(server.f)?.node.changeSeq == 5)
        server.nodes[server.f] = server.nodes[server.f]!.sequenced(9)
        feed.show(server.f, at: 9)
        let recents = try await vault.recents()
        #expect(recents.latest.first { $0.id == server.f }?.node.changeSeq == 9)
    }

    /*
     * A folder's only page is on its way when Files hears a 401 (the session suspended). What it brings is neither opened nor
     * indexed, and the listing is refused as the session's end. Fails if a page that landed after the session went out is
     * taken in (a withdrawn folder drawn again under a suspended session).
     */
    @Test func aPageThatLandsAfterTheSessionWentOutIsNotTakenIn() async throws {
        try await sessions {
            let feed = try FeedServer()
            let server = feed.drive
            let vault = try await vault(feed)
            await vault.listingPage { SessionVerdicts.suspend(server.session) }
            await #expect(throws: DriveAPIError.self) { _ = try await vault.contents(of: server.root) }
            #expect(await vault.openedItem(server.a) == nil)
            #expect(await vault.openedItem(server.b) == nil)
        }
    }

    /*
     * A folder named by its workspace, on a vault that hasn't read its workspace yet, after the session ended here: the
     * workspace isn't asked for either (finding whether the folder is the own drive's would ask). Fails if anything is sent.
     */
    @Test func aFolderNamedByItsWorkspaceAsksNothingUnderAnEndedSession() async throws {
        try await sessions {
            let feed = try FeedServer()
            let server = feed.drive
            FakeDrive.current = server
            Auth.testTransport = FakeDrive.configuration
            FeedServer.current = feed
            let account = CopyEpoch()
            let vault = Vault(api: DriveAPI(session: server.session, configuration: FeedServer.configuration), session: server.session, account: account)
            let sent = HookLog<String>()
            server.intercept = { method, parts, _ in
                sent.add("\(method) \(parts.joined(separator: "/"))")
                return nil
            }
            TemporaryCopies.endAccount(account)
            await #expect(throws: CancellationError.self) { _ = try await vault.contents(of: server.root, in: server.workspace) }
            #expect(sent.all.isEmpty, "\(sent.all)")
        }
    }

    /*
     * A folder listed from the server a page at a time; the session ends here after the first page (another session adopted).
     * The next page isn't asked for: the listing is given up. Fails if a listing begun under the session goes on asking after
     * it ended.
     */
    @Test func aListingStopsAtThePageItsSessionEndedOn() async throws {
        try await sessions {
            let feed = try FeedServer()
            let server = feed.drive
            server.childrenPage = 1
            let account = CopyEpoch()
            let vault = try await vault(feed, account: account)
            let pages = HookLog<String>()
            server.intercept = { method, parts, _ in
                if method == "GET", parts.contains("children") { pages.add(parts.joined(separator: "/")) }
                return nil
            }
            await vault.listingPage { TemporaryCopies.endAccount(account) }
            await #expect(throws: CancellationError.self) { _ = try await vault.contents(of: server.root) }
            #expect(pages.all.count == 1, "\(pages.all)")
        }
    }

    /*
     * A 401 suspended the session and a read withdrew this device's copy, so the screens let go of every row; the session route
     * then lifts it (something in front of the server had answered) and nothing changed on the server. The sync that builds
     * again returns every row, so the screens draw them again, and only that once. Fails if it returns nothing new and the
     * listings, Recent and search stay empty.
     */
    @Test func aLiftedSuspensionRedrawsWhatTheWithdrawalTookAway() async throws {
        try await sessions {
            let feed = try FeedServer()
            let server = feed.drive
            let vault = try await vault(feed)
            #expect(try await vault.buildCatalogue())
            _ = try await vault.sync()
            SessionVerdicts.suspend(server.session)
            #expect(await vault.catalogueChildren(of: server.root) == nil)
            #expect(await vault.takeCatalogueWithdrawn())
            SessionVerdicts.lift(SessionVerdicts.suspensions(server.session), server.session)
            let touched = try #require(try await vault.sync())
            #expect(touched.isSuperset(of: [server.a, server.b, server.f, server.g]), "\(touched)")
            #expect(await vault.catalogueChildren(of: server.root) != nil)
            #expect(try await vault.sync()?.isEmpty == true, "owed again after it was told")
        }
    }

    /*
     * Signing out wipes the mirror while the server's read of the workspace is out: what it answers is never written back.
     * Fails if the former account's workspace lands in the emptied mirror for the next one to find.
     */
    @Test func aWorkspaceReadThatLandsAfterSignOutWritesNothing() async throws {
        let drive = try await granted()
        let server = drive.feed.drive
        let came = DispatchSemaphore(value: 0)
        let gate = DispatchSemaphore(value: 0)
        server.intercept = { method, parts, _ in
            guard method == "GET", parts.last == "workspace" else { return nil }
            came.signal()
            gate.wait()
            return (200, try JSONSerialization.jsonObject(with: JSONEncoder().encode(drive.current)))
        }
        let account = CopyEpoch()
        let vault = try await launched(drive, account: account)
        #expect(try await vault.displayWorkspace() == drive.saved)
        await withCheckedContinuation { done in DispatchQueue.global().async { came.wait(); done.resume() } }
        // The sign-out: the account's session ends, then everything of it is wiped.
        TemporaryCopies.endAccount(account)
        try #require(Mirror(url: drive.file)).wipe()
        gate.signal()
        await vault.workspaceRead()
        #expect(try #require(Mirror(url: drive.file)).document("workspace:\(server.session.userId)") == nil)
        #expect(await vault.workspaceKeyData() == nil, "a read for a session that ended was taken in")
    }

    /*
     * Another device trashed a file since this one last synced, and the pull after the launch doesn't get through: the Trash
     * isn't counted from this device's copy, which lacks the file, since Empty Trash deletes everything the server holds.
     * Once a pull reaches the end of the feed, it is. Fails if the Trash answers from a copy no pull has caught up.
     */
    @Test func theTrashWaitsForAPullBeforeItAnswersFromTheDevice() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let file = Self.newMirror()
        #expect(try await vault(feed, at: file).buildCatalogue())
        feed.trash(server.g, at: 7)
        let vault = try await vault(feed, at: file)
        feed.failing = [feed.asked.count + 1]
        #expect(await !vault.buildCatalogue())
        #expect(await vault.catalogueState == .ready)
        #expect(await vault.catalogueTrash() == nil)
        #expect(await vault.catalogueUnreadTrash().isEmpty)
        _ = try await vault.sync()
        #expect(try #require(await vault.catalogueTrash()).map(\.item.id) == [server.g])
    }

    /*
     * The server emptied the Trash, and the feed hasn't said so yet. Fails if what went is listed again from the catalogue, to
     * be restored or counted; if the catalogue never answers again once a pull has brought it; or if the mark its question was
     * asked with isn't sent as the server wrote it, or something is sent in its place where there was none.
     */
    @Test func whatTheServerEmptiedIsNotListedFromTheCatalogue() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        feed.trash(server.g, at: 7)
        let sent = HookLog<String>()
        server.intercept = { method, parts, body in
            guard method == "POST", parts.suffix(2) == ["trash", "empty"] else { return nil }
            sent.add(body.filter { $0.key == "upTo" }.map { "\($0.value)" }.first ?? "everything")
            return (200, ["purged": 1, "remaining": 0])
        }
        let vault = try await vault(feed, at: Self.newMirror())
        #expect(await vault.buildCatalogue())
        #expect(await vault.catalogueTrash()?.map(\.item.id) == [server.g])
        let mark = "0004711"
        let figures = try JSONDecoder().decode(StorageBreakdown.self, from: Data(
            #"{"trashBytes":"9","trashItems":1,"supersededBytes":"0","supersededVersions":0,"trashUpTo":"\#(mark)"}"#.utf8))
        for shown in [TrashShown.of(figures), .of(nil)] { #expect(try await vault.emptyTrash(shown, allowed: { true }).remaining == 0) }
        #expect(sent.all == [mark, "everything"])
        #expect(await vault.catalogueTrash() == nil)
        feed.bury(server.g, at: 8)
        _ = try await vault.sync()
        #expect(await vault.catalogueTrash()?.isEmpty == true)
    }

    /*
     * More files came in through links while the Trash was being emptied. Fails if a batch doesn't carry what was said and the mark it was
     * asked with, if a refused one is sent again without asking, or if the next answer goes by the figures or the list from before, or by a
     * time that was made into a date and back.
     */
    @Test @MainActor func moreFilesCameInWhileTheTrashWasEmptied() async throws {
        let feed = try FeedServer(), vault = try await vault(feed, at: Self.newMirror())
        struct Batch: Equatable { let upTo: String?, waiting: String }
        func text(_ told: [[String: Any]]) -> String { String(decoding: (try? JSONSerialization.data(withJSONObject: told, options: .sortedKeys)) ?? Data(), as: UTF8.self) }
        let sent = HookLog<Batch>(), since = Locked(false)
        let first = WaitingTold(linkId: "l1", files: 2, until: "2026-12-30T10:11:12.123456Z"), second = WaitingTold(linkId: "l1", files: 3, until: "2026-12-30T10:11:12.123457Z")
        feed.drive.intercept = { method, parts, body in
            if parts.last == "capabilities" { return (200, ["addLinks": true]) }
            if method == "GET", parts.last == "counts" {
                let now = since.value ? second : first
                return (200, ["links": [["linkId": now.linkId, "workspaceId": "w", "nodeId": "n", "path": ["n"], "trashed": ["n"], "files": Int(now.files), "until": now.until] as [String: Any]]])
            }
            guard method == "POST", parts.suffix(2) == ["trash", "empty"] else { return nil }
            let told = body["waiting"] as? [[String: Any]] ?? []
            sent.add(Batch(upTo: body["upTo"] as? String, waiting: text(told)))
            switch sent.all.count {
            case 1, 2: return (200, ["purged": 1, "remaining": 2])
            case 3:
                since.value = true
                return (409, ["code": "files-waiting", "message": "More files came in.", "data": ["waiting": [second].wire]])
            case 4: return (200, ["purged": 1, "remaining": 1])
            default: return (200, ["purged": 1, "remaining": 0])
            }
        }
        func figures(_ items: Int, upTo: String) throws -> StorageBreakdown {
            try JSONDecoder().decode(StorageBreakdown.self, from: Data(
                #"{"trashBytes":"9","trashItems":\#(items),"supersededBytes":"0","supersededVersions":0,"trashUpTo":"\#(upTo)"}"#.utf8))
        }
        func asks(_ items: Int, upTo: String, after: EmptyTrashAsk.Refused? = nil) async throws -> EmptyTrashAsk {
            let figures = try figures(items, upTo: upTo)
            return await EmptyTrashAsk.of(after: after, figures: { figures }, waiting: { shown in
                do { return try await vault.waitingInTrash(upTo: shown).map { .of($0.map(\.told)) } } catch { return .failed }
            })
        }
        let asked = try await asks(4, upTo: "4711")
        #expect(asked.words.hasSuffix("This can’t be undone. 2 files sent through links aren’t added yet and are deleted too."))
        let run = await TrashRuns.drain { try await vault.emptyTrash(asked.shown, allowed: { true }) }
        #expect(sent.all.count == 3 && run.gone == 2)
        let again = try await asks(3, upTo: "4712", after: EmptyTrashAsk.Refused(asked.shown, try #require(run.refused), gone: run.gone))
        #expect(again.words.hasSuffix("3 files sent through links aren’t added yet and are deleted too. More files came in. 2 items are already deleted."))
        #expect(await TrashRuns.drain { try await vault.emptyTrash(again.shown, allowed: { true }) }.empty)
        #expect(sent.all == Array(repeating: Batch(upTo: "4711", waiting: text([first].wire)), count: 3) + Array(repeating: Batch(upTo: "4712", waiting: text([second].wire)), count: 2))
    }

    /*
     * A page from something between the app and the server answers a batch. Fails if that is taken for HushOS's no, after which every row
     * is taken to be there still; or if HushOS's own no isn't.
     */
    @Test @MainActor func aPageInBetweenIsNoAnswerToAnEmptying() async throws {
        let feed = try FeedServer(), vault = try await vault(feed, at: Self.newMirror())
        for (status, body, touched) in [(403, ["error": "blocked"], true), (404, ["message": "Not found"], true), (409, ["code": "frozen", "message": "Not now."], false)] as [(Int, [String: String], Bool)] {
            feed.drive.intercept = { method, parts, _ in method == "POST" && parts.suffix(2) == ["trash", "empty"] ? (status, body) : nil }
            let run = await TrashRuns.drain { try await vault.emptyTrash(.of(nil), allowed: { true }) }
            #expect(!run.empty && run.why != nil && run.touched == touched, "\(status)")
        }
    }

    /* Another device emptied the Trash, which only the figures said so far. Fails if what went is listed again from the catalogue. */
    @Test func aTrashFoundEmptyIsReadFromTheServer() async throws {
        let feed = try FeedServer()
        feed.trash(feed.drive.g, at: 7)
        let vault = try await vault(feed, at: Self.newMirror())
        #expect(await vault.buildCatalogue())
        #expect(await vault.catalogueTrash()?.count == 1)
        await vault.trashFoundEmpty()
        #expect(await vault.catalogueTrash() == nil)
        feed.bury(feed.drive.g, at: 8)
        _ = try await vault.sync()
        #expect(await vault.catalogueTrash()?.isEmpty == true)
    }

    /*
     * The Trash as this device last had it is there to look at: its rows open ahead of the rest of the drive, and it answers
     * while the server is out of reach. Fails if it waits for the whole drive or for the server, or if what was trashed on
     * another device since is told from a copy that can't know it.
     */
    @Test func theTrashShowsFromThisDeviceBeforeTheServerAnswers() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        feed.trash(server.g, at: 7)
        let file = Self.newMirror()
        #expect(try await vault(feed, at: file).buildCatalogue())
        feed.trash(server.f, at: 8)

        let vault = try await vault(feed, at: file)
        await vault.pickRecent(0)
        feed.failing = [feed.asked.count + 1]
        let asked = feed.asked.count
        let seen = HookLog<String>()
        await vault.setAfterOpenBatch {
            guard seen.all.isEmpty else { return }
            var untried: [String] = []
            let rows = await vault.heldTrash(&untried)?.rows.map { "\($0.item.name) in \($0.above.first?.name ?? "-")" }
            // F, a file of A's that nobody waits for, is still to open.
            let rest = await vault.catalogueChildren(of: server.a) == nil
            seen.add("\(rows ?? []), the rest to open \(rest), asked \(feed.asked.count - asked)")
        }
        let shown = try #require(await vault.trashFromDevice())
        #expect(shown.rows.map(\.item.id) == [server.g])
        #expect(await !vault.buildCatalogue())
        let g = try #require(shown.rows.first)
        #expect(seen.all == ["[\"\(g.item.name) in \(try #require(g.above.first?.name))\"], the rest to open true, asked 0"])
        #expect(await vault.catalogueTrash() == nil, "counted before the server answered")
        _ = try await vault.sync()
        #expect(Set(try await vault.trashList().rows.map(\.item.id)) == [server.f, server.g])
    }

    /*
     * The tag list kept sealed on this phone is there before the server answers, opens under this account's key alone, and is
     * gone with the session. Fails if it waits for the server, or shows after a sign-out.
     */
    @Test func theTagsKeptHereShowBeforeTheServerAnswers() async throws {
        try await sessions {
            let feed = try FeedServer()
            let server = feed.drive
            var kept = TagRegistry.empty
            _ = try kept.add(name: "Recipes")
            let envelope = base64urlEncode(bytes: try documentSeal(ctx: DocumentContext(workspaceId: server.workspace, kind: "tags", version: 3),
                                                                   workspaceKey: server.workspaceKey, json: try kept.json()))
            let sent = HookLog<String>()
            server.intercept = { method, parts, _ in
                sent.add("\(method) \(parts.last ?? "")")
                guard parts.suffix(2) == ["documents", "tags"] else { return nil }
                return (200, ["document": ["kind": "tags", "version": 3, "envelope": envelope, "updatedAt": ""]])
            }
            let file = Self.newMirror(), account = CopyEpoch()
            let first = try await vault(feed, at: file)
            #expect(await first.tagsFromDevice() == nil, "none was kept yet")
            _ = try await first.tags()

            let later = try await vault(feed, at: file, account: account)
            let before = sent.all
            #expect(before.contains("GET tags"))
            #expect(await later.tagsFromDevice()?.tags.map(\.name) == ["Recipes"])
            // The screens' own confirmation of the workspace, had one been set off, would have been sent by now.
            #expect(await later.confirmingWorkspace == nil && sent.all == before, "asked for before it was shown")
            // A phone that kept nothing says so, and doesn't ask either.
            let fresh = try FeedServer()
            fresh.drive.intercept = { method, parts, _ in
                sent.add("\(method) \(parts.last ?? "")")
                return nil
            }
            #expect(await try vault(fresh, at: Self.newMirror()).tagsFromDevice() == nil)
            #expect(sent.all == before)
            TemporaryCopies.endAccount(account)
            #expect(await later.tagsFromDevice() == nil)
        }
    }

    /*
     * A server too old for this app took this device's copy off the screens: the tags kept beside it are not shown again from
     * the disk. Fails if they are read past the withdrawal.
     */
    @Test func theTagsKeptHereGoWithTheCopy() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let envelope = base64urlEncode(bytes: try documentSeal(ctx: DocumentContext(workspaceId: server.workspace, kind: "tags", version: 1),
                                                               workspaceKey: server.workspaceKey, json: try TagRegistry.empty.json()))
        server.intercept = { _, parts, _ in
            parts.suffix(2) == ["documents", "tags"] ? (200, ["document": ["kind": "tags", "version": 1, "envelope": envelope, "updatedAt": ""]]) : nil
        }
        let file = Self.newMirror()
        let first = try await vault(feed, at: file)
        #expect(await first.buildCatalogue())
        _ = try await first.tags()
        let later = try await vault(feed, at: file)
        #expect(await later.tagsFromDevice() != nil)
        await later.withdrawCatalogue(because: DriveAPIError.server(426, "Update HushOS."))
        #expect(await later.tagsFromDevice() == nil)
    }

    /*
     * Many files in the Trash of a drive larger than one batch: every one is listed once all are open. Fails if the list is
     * given with some still to open.
     */
    @Test func aTrashOfSeveralBatchesIsListedWhole() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let ids = try server.more(4_500, in: server.a)
        for (number, id) in ids.enumerated() { feed.trash(id, at: 7 + number) }
        let file = Self.newMirror()
        #expect(try await vault(feed, page: 500, at: file).buildCatalogue())
        let vault = try await vault(feed, page: 500, at: file)
        await vault.pickRecent(0)
        #expect(Set(try #require(await vault.trashFromDevice()).rows.map(\.item.id)) == Set(ids))
    }

    /*
     * The pull after this device's copy opened finds a server that won't serve this account, or one too old for this app: the
     * copy stops answering, as it would have had the server been asked first, and a server too old is said. Fails if the
     * cached tree keeps answering, or the store is never told why.
     */
    @Test(arguments: ["refused", "outdated"]) func aServerThatStopsThePullAfterTheCopyOpenedStopsTheCopy(answer: String) async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let file = Self.newMirror()
        #expect(try await vault(feed, at: file).buildCatalogue())
        let vault = try await vault(feed, at: file)
        if answer == "refused" { feed.refusing = true } else { feed.outdated = true }
        #expect(await !vault.buildCatalogue())
        guard case .failed = await vault.catalogueState else {
            Issue.record("still answering from the copy after the server \(answer)")
            return
        }
        #expect(await vault.catalogueChildren(of: server.root) == nil)
        #expect(await (vault.catalogueBlocked != nil) == (answer == "outdated"))
        // The screens are told once to let go of what they drew from the copy, whenever the failure came.
        #expect(await vault.takeCatalogueWithdrawn())
        #expect(await !vault.takeCatalogueWithdrawn())
    }

    /*
     * Two screens wait for the build's pull and one is given up (its tab left): what the pull changed stays for the sync whose
     * answer is shown. Fails if a cancelled wait takes the changes, and the lists and Files never redraw them.
     */
    @Test func aSyncGivenUpWhileItWaitedLeavesTheChangesForTheNext() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let file = Self.newMirror()
        #expect(try await vault(feed, at: file).buildCatalogue())
        feed.trash(server.g, at: 7)
        let vault = try await vault(feed, at: file)
        let held = feed.hold(request: feed.asked.count + 1)
        let build = Task { await vault.buildCatalogue() }
        await held.arrived()
        let leaving = Task { try await vault.sync() }
        leaving.cancel()
        held.release()
        #expect(await build.value)
        _ = try? await leaving.value
        let touched = try #require(try await vault.sync())
        #expect(touched.contains(server.g), "\(touched)")
    }

    /*
     * Another device gave folder A a new key while this one was away. Launched over its own copy, this device shows A with the
     * key it had, and a move of A, asked for before the pull got the new one, would wrap that old key under B: the server
     * checks only B's epoch, and A could never be opened again. The move waits for the pull and wraps the key A has now.
     * Fails if a write goes out on a row opened from the device before this session reached the server's head.
     */
    @Test func aMoveMadeBeforeThePullUsesTheKeyTheServerHasNow() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let file = Self.newMirror()
        #expect(try await vault(feed, at: file).buildCatalogue())
        try server.locked { try server.rekeyHeld(server.a) }
        feed.show(server.a, at: 7)

        let vault = try await vault(feed, at: file)
        let released = HookLog<Bool>()
        let moves = HookLog<Bool>()
        server.intercept = { method, parts, _ in
            if method == "POST", parts.last == "parent" { moves.add(!released.all.isEmpty) }
            return nil
        }
        let held = feed.hold(request: feed.asked.count + 1)
        let build = Task { await vault.buildCatalogue() }
        await held.arrived()
        // Shown from the device, with the key it had: the screens may list it, and a move may be asked for.
        #expect(await vault.catalogueChildren(of: server.root)?.map(\.id) == [server.a, server.b])
        let moving = Task { try await vault.move(server.a, to: server.b) }
        try await Task.sleep(for: .milliseconds(300))
        released.add(true)
        held.release()
        #expect(await build.value)
        _ = try await moving.value
        #expect(moves.all == [true], "a move went out before the pull: \(moves.all)")

        // Another device lists B from the server and opens A: its name is sealed under the key A has now, which the move wrapped.
        let other = try await self.vault(feed)
        #expect(try await other.children(of: server.b).map(\.id).contains(server.a))
    }

    /*
     * Another device gives folder A a new key while this device's batch of A's file F is opening away from the actor, and a
     * listing of A from the server lands meanwhile and takes A's new key in. F's row was opened under the key A had when the
     * batch began; it is filed only as the keys the vault holds now open it (here not at all: F is still wrapped under A's key
     * before, which nothing here keeps), never under the key the listing replaced. Fails if a batch that opened away from the
     * actor is filed without asking again what the vault holds once it is back.
     */
    @Test func aBatchOpenedAwayIsNotFiledUnderAKeyReplacedMeanwhile() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed, page: 10)
        // Every batch the screens didn't ask for opens away: here F and G, after the top folder's.
        await vault.openAway(from: 1)
        let landed = HookLog<String>()
        await vault.setWhileOpeningAway {
            guard landed.all.isEmpty else { return }
            do {
                try server.locked { try server.rekeyHeld(server.a) }
                try await vault.openFolderChain(server.a, in: server.workspace)
                landed.add("listed")
            } catch {
                landed.add("\(error)")
            }
        }
        #expect(await vault.buildCatalogue())
        #expect(landed.all == ["listed"])
        #expect(await vault.openedItem(server.a)?.node.keyEpoch == 2, "the listing took A's new key in")
        #expect(await vault.openedItem(server.g) != nil, "the rest of the batch is filed")
        #expect(await vault.openedItem(server.f) == nil, "F was filed under the key A had before the listing")
    }

    /*
     * A sync's batch away from the actor holds folder A and its file F. Another device gives A a new key meanwhile, and a
     * listing of A from the server lands while the batch opens and takes A's newer row in. The batch must not file the feed's
     * older copy of A over it (a move would then wrap a key A no longer has), and F, still under A's key before, opens under
     * the key A has now or not at all. Fails if a batch files a row over a newer one that landed while it opened.
     */
    @Test func aNewerRowListedWhileABatchOpensAwayIsKept() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed, page: 10)
        #expect(await vault.buildCatalogue())
        // Elsewhere: A and F changed, so the next sync's batch opens both, away from the actor.
        feed.show(server.a, at: 7)
        feed.show(server.f, at: 8)
        await vault.openAway(from: 1)
        let landed = HookLog<String>()
        await vault.setWhileOpeningAway {
            guard landed.all.isEmpty else { return }
            do {
                try server.locked {
                    try server.rekeyHeld(server.a)
                    server.nodes[server.a] = server.nodes[server.a]?.sequenced(9)
                }
                try await vault.openFolderChain(server.a, in: server.workspace)
                landed.add("listed")
            } catch {
                landed.add("\(error)")
            }
        }
        _ = try await vault.sync()
        #expect(landed.all == ["listed"])
        let a = try #require(await vault.openedItem(server.a))
        #expect(a.node.changeSeq == 9 && a.node.keyEpoch == 2, "A's newer row was replaced by the feed's copy")
        #expect(await vault.openedItem(server.f) == nil, "F was filed under the key A had before the listing")
    }

    /*
     * A rotation of folder A (a share revoked on this phone) is asked for while a sync's batch holding A and its file is
     * opening away from the actor. The rotation gives A a fresh key and drops A's row, so no newer row stands for it: the
     * batch must never file the feed's older key of A over the rotation's. The rotation waits for the feed's turn, as every
     * write does, and A ends with the key the server holds. Fails if a rotation runs while a batch is away.
     */
    @Test func aRotationAskedForWhileABatchOpensAwayKeepsItsKey() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed, page: 10)
        #expect(await vault.buildCatalogue())
        let item = try #require(await vault.item(server.a))
        feed.show(server.a, at: 7)
        feed.show(server.f, at: 8)
        await vault.openAway(from: 1)
        let rotated = HookLog<Bool>()
        let rotation = HookLog<Task<RotationOutcome, Error>>()
        await vault.setWhileOpeningAway {
            guard rotation.all.isEmpty else { return }
            // Detached, as the screens ask for it: never inside the feed's turn this batch holds.
            rotation.add(Task.detached { defer { rotated.add(true) }; return try await vault.rotate(item) })
            // As long as a rotation that doesn't wait would take to land.
            for _ in 0 ..< 100 where rotated.all.isEmpty { try? await Task.sleep(for: .milliseconds(10)) }
        }
        _ = try await vault.sync()
        await vault.setWhileOpeningAway(nil)
        _ = try await #require(rotation.all.first).value
        let held = await vault.heldKey(server.a)
        #expect(held != nil && held == server.currentKey(server.a), "A holds a key the rotation replaced")
    }

    /*
     * The pull before a write doesn't get through, and a sync that lands while the write is on its way to the server brings
     * the rows up to date: the write was refused before it was prepared, so nothing it made from the device's rows goes out.
     * Fails if a write is prepared from rows the server hasn't been asked about, whatever they are by the time it is sent.
     */
    @Test func aWriteWhosePullFailsIsRefusedBeforeItIsPrepared() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let file = Self.newMirror()
        #expect(try await vault(feed, at: file).buildCatalogue())
        try server.locked { try server.rekeyHeld(server.a) }
        feed.show(server.a, at: 7)
        let vault = try await vault(feed, at: file)
        // The launch's pull, and the write's own.
        feed.failing = [feed.asked.count + 1, feed.asked.count + 2]
        #expect(await !vault.buildCatalogue())
        let moves = HookLog<Bool>()
        server.intercept = { method, parts, _ in
            if method == "POST", parts.last == "parent" { moves.add(true) }
            return nil
        }
        await vault.setBeforeGate { _ in
            feed.failing = []
            _ = try? await vault.sync()
        }
        await #expect(throws: CatchingUp.self) { try await vault.move(server.a, to: server.b) }
        #expect(moves.all.isEmpty)
    }

    /*
     * A write the final gate holds back while the own drive's rows are this device's copy is one that was never sent: ending
     * a share or link puts its grant back in the settings ledger on that error, so the next key change still reaches it.
     * Fails if the refusal reads as a request that may have landed.
     */
    @Test func aWriteHeldBackAtTheGateReadsAsNeverSent() async throws {
        let feed = try FeedServer()
        let file = Self.newMirror()
        #expect(try await vault(feed, at: file).buildCatalogue())
        let vault = try await vault(feed, at: file)
        feed.failing = [feed.asked.count + 1]
        #expect(await !vault.buildCatalogue())
        do {
            try await vault.finalGate(feed.drive.workspace)
            Issue.record("a write went through on rows the server wasn't asked about")
        } catch {
            #expect(error is CatchingUp)
            #expect(!Vault.endMayHaveLanded(error))
        }
    }

    /*
     * The session ends just before a write is sent, while the rows are still ahead of the server. Fails if it is said as
     * catching up, which puts words over the sign-in screen.
     */
    @Test func aWriteTheSessionEndsUnderEndsAsThat() async throws {
        let feed = try FeedServer()
        let file = Self.newMirror()
        #expect(try await vault(feed, at: file).buildCatalogue())
        let vault = try await vault(feed, at: file)
        feed.failing = [feed.asked.count + 1]
        #expect(await !vault.buildCatalogue())
        await #expect(throws: SessionOver.self) {
            try await SendPermit.$current.withValue({ _ = vault.api.calls.end(); return true }) { try await vault.finalGate(feed.drive.workspace) }
        }
    }

    /*
     * The server's answer for the workspace lands between two batches of a launch's rows, with a key other than the saved
     * copy's: the batch already chosen holds rows under folders that failed under the old key. They are tried again once their
     * folders open. Fails if they are taken for unreadable, and stay out of every list.
     */
    @Test func rowsChosenBeforeANewWorkspaceKeyAreTriedAgain() async throws {
        let drive = try await granted()
        let (feed, server) = (drive.feed, drive.feed.drive)
        let reads = HookLog<Int>()
        server.intercept = { method, parts, _ in
            guard method == "GET", parts.last == "workspace" else { return nil }
            reads.add(1)
            if reads.all.count == 1 { return (503, ["error": "busy"]) }
            return (200, try JSONSerialization.jsonObject(with: JSONEncoder().encode(drive.current)))
        }
        let vault = try await launched(drive)
        await vault.pickRecent(0)
        let batches = HookLog<Int>()
        await vault.setAfterOpenBatch {
            batches.add(1)
            // After the launch's own read (the busy one), the next gets through: between the first batch and the second.
            if batches.all.count == 1 {
                await vault.workspaceRead()
                _ = try? await vault.loadWorkspace()
            }
        }
        #expect(await vault.buildCatalogue())
        #expect(await vault.workspaceKeyData() == server.workspaceKey)
        #expect(await listed(vault) == feed.all)
        #expect(await vault.catalogueChildren(of: server.a)?.map(\.id) == [server.f])
    }

    /*
     * Files and Finder read the server's changes with no catalogue of their own. The workspace copy kept on this device has an
     * older grant: their changes are opened under the server's, so a row under the top folder isn't taken for damaged and
     * skipped while the anchor moves past it. Fails if Files' changes use the copy kept on this device.
     */
    @Test func filesChangesOpenUnderTheServersWorkspaceNotTheSavedCopy() async throws {
        let drive = try await granted()
        let server = drive.feed.drive
        server.intercept = { method, parts, _ in
            guard method == "GET", parts.last == "workspace" else { return nil }
            return (200, try JSONSerialization.jsonObject(with: JSONEncoder().encode(drive.current)))
        }
        let vault = try await launched(drive)
        let changes = try #require(try await vault.changes(since: 0))
        #expect(Set(changes.updated.map(\.id)).isSuperset(of: [server.a, server.b, server.f, server.g]), "\(changes.updated.map(\.id))")
    }

    /*
     * The first tag is made while the screens draw from the copy kept on this device, whose grant the server has replaced:
     * the registry is sealed under the workspace key the server's grant opens. Fails if a personal document is sealed under
     * the saved copy's key, which the server accepts and nobody can read again.
     */
    @Test func aTagRegistryIsSealedUnderTheServersWorkspaceKey() async throws {
        let drive = try await granted()
        let server = drive.feed.drive
        let sealed = HookLog<String>()
        server.intercept = { method, parts, body in
            if method == "GET", parts.last == "workspace" { return (200, try JSONSerialization.jsonObject(with: JSONEncoder().encode(drive.current))) }
            guard parts.suffix(2) == ["documents", "tags"] else { return nil }
            if method == "GET" { return (200, ["document": NSNull()]) }
            let envelope = body["envelope"] as? String ?? ""
            sealed.add(envelope)
            return (200, ["document": ["kind": "tags", "version": 1, "envelope": envelope, "updatedAt": ""]])
        }
        let vault = try await launched(drive)
        await vault.openCatalogue()
        _ = try await vault.saveTags { registry in _ = try registry.add(name: "Recipes") }
        let envelope = try base64urlDecode(value: try #require(sealed.all.first))
        let json = try documentOpen(ctx: DocumentContext(workspaceId: server.workspace, kind: "tags", version: 1),
                                    workspaceKey: server.workspaceKey, envelope: envelope)
        #expect(json.contains("Recipes"))
    }

    /*
     * A sync after the launch's: folder B changed (opened in the first batch, with what the screens want) and folder D, inside
     * A, got a new key on another device (opened in a later batch). A move of D asked for between the two batches would take
     * D's old key, which the tree already knows is replaced: it waits for the session, and wraps the key D has now. Fails if a
     * write goes out while a session's rows are half opened.
     */
    @Test func aWriteWaitsForASyncsRowsToFinishOpening() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let file = Self.newMirror()
        let other = try await vault(feed, at: file)
        #expect(await other.buildCatalogue())
        let deep = try await other.createFolder(in: server.a, name: "Deep")
        feed.show(deep.id, at: 7)
        let vault = try await vault(feed, at: file)
        await vault.pickRecent(0)
        #expect(await vault.buildCatalogue())
        #expect(await vault.catalogueChildren(of: server.a)?.map(\.id).contains(deep.id) == true)

        try server.locked { try server.rekeyHeld(deep.id) }
        feed.show(deep.id, at: 8)
        feed.show(server.b, at: 9)
        let moves = HookLog<Bool>()
        server.intercept = { method, parts, _ in
            if method == "POST", parts.last == "parent" { moves.add(true) }
            return nil
        }
        let moving = HookLog<Task<Opened, Error>>()
        let midSession = HookLog<Int>()
        await vault.setAfterOpenBatch {
            guard moving.all.isEmpty else { return }
            // From a screen, as a write is asked for: not from inside the session.
            moving.add(Task.detached { try await vault.move(deep.id, to: server.b) })
            // The session stays between its batches a while: long enough for a move that doesn't wait to reach the server.
            for _ in 0 ..< 50 where moves.all.isEmpty { try? await Task.sleep(for: .milliseconds(10)) }
            midSession.add(moves.all.count)
        }
        _ = try await vault.sync()
        #expect(midSession.all == [0], "a write went out while the sync's rows were half opened")
        _ = try await try #require(moving.all.first).value

        // Another device lists B from the server and opens D: its name is sealed under the key D has now.
        let fresh = try await self.vault(feed)
        #expect(try await fresh.children(of: server.b).map(\.id).contains(deep.id))
    }

    /*
     * A 401 anywhere (the identity read beside the launch, the Files extension) suspends the session between two batches of
     * the launch's rows: nothing more opens. Fails if rows of a suspended session are decrypted and held, reachable by id.
     */
    @Test func aSessionSuspendedBetweenBatchesOpensNothingMore() async throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("sessions-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: home) }
        try await SessionVerdicts.$home.withValue(home) {
            let feed = try FeedServer()
            let server = feed.drive
            let file = Self.newMirror()
            #expect(try await vault(feed, at: file).buildCatalogue())
            let vault = try await vault(feed, at: file)
            await vault.pickRecent(0)
            await vault.setAfterOpenBatch { SessionVerdicts.suspend(server.session) }
            #expect(await !vault.buildCatalogue())
            // The first batch: the top folder and what it holds. The second, the files, never opened.
            #expect(await vault.item(server.f) == nil)
            #expect(await vault.item(server.g) == nil)
            guard case .failed = await vault.catalogueState else {
                Issue.record("the catalogue answers under a suspended session")
                return
            }
            // A sync that waited for this build hears the session's end, not nothing.
            guard case DriveAPIError.notAuthenticated? = await vault.catalogueBuildError else {
                Issue.record("the build kept why it stopped as \(String(describing: await vault.catalogueBuildError))")
                return
            }
        }
    }

    /*
     * The server is out of reach when the workspace is first read: the copy kept here answers for reading, but not as the
     * server's. A tag can't be sealed under its key meanwhile, and once the server answers its grant is the one used.
     * Fails if a read out of reach is taken for the server's answer and never asked again.
     */
    @Test func aWorkspaceReadOutOfReachStaysUnconfirmed() async throws {
        let drive = try await granted()
        let server = drive.feed.drive
        let offline = HookLog<Bool>()
        offline.add(true)
        let sealed = HookLog<String>()
        server.intercept = { method, parts, body in
            if method == "GET", parts.last == "workspace" {
                if offline.all.last == true { throw URLError(.notConnectedToInternet) }
                return (200, try JSONSerialization.jsonObject(with: JSONEncoder().encode(drive.current)))
            }
            guard parts.suffix(2) == ["documents", "tags"] else { return nil }
            if method == "GET" { return (200, ["document": NSNull()]) }
            let envelope = body["envelope"] as? String ?? ""
            sealed.add(envelope)
            return (200, ["document": ["kind": "tags", "version": 1, "envelope": envelope, "updatedAt": ""]])
        }
        let vault = try await launched(drive)
        #expect(try await vault.loadWorkspace() == drive.saved)
        await #expect(throws: CatchingUp.self) { _ = try await vault.saveTags { registry in _ = try registry.add(name: "Recipes") } }
        #expect(sealed.all.isEmpty)

        offline.add(false)
        #expect(try await vault.loadWorkspace() == drive.current)
        #expect(await vault.workspaceKeyData() == server.workspaceKey)
    }

    /*
     * A tag made while the launch's pull is still out waits for it, rather than failing at the last gate after sealing.
     * Fails if a personal document write prepares before the own drive is caught up.
     */
    @Test func aTagSavedWhileThePullIsOutWaitsForIt() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let file = Self.newMirror()
        #expect(try await vault(feed, at: file).buildCatalogue())
        let sealed = HookLog<String>()
        server.intercept = { method, parts, body in
            guard parts.suffix(2) == ["documents", "tags"] else { return nil }
            if method == "GET" { return (200, ["document": NSNull()]) }
            let envelope = body["envelope"] as? String ?? ""
            sealed.add(envelope)
            return (200, ["document": ["kind": "tags", "version": 1, "envelope": envelope, "updatedAt": ""]])
        }
        let vault = try await vault(feed, at: file)
        let held = feed.hold(request: feed.asked.count + 1)
        let build = Task { await vault.buildCatalogue() }
        await held.arrived()
        let saving = Task { try await vault.saveTags { registry in _ = try registry.add(name: "Recipes") } }
        try await Task.sleep(for: .milliseconds(200))
        #expect(sealed.all.isEmpty, "sealed before the pull came back")
        held.release()
        #expect(await build.value)
        _ = try await saving.value
        #expect(sealed.all.count == 1)
    }

    /*
     * An upload's part is on its way to the store when a sync is asked for: the sync goes ahead and finishes, and the upload
     * completes after. Only the upload's begin and completion take the write's turn. Fails if a sync (or the launch's build)
     * waits for a whole transfer.
     */
    @Test func aSyncFinishesWhileAnUploadsPartsAreInFlight() async throws {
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
        feed.trash(server.g, at: 7)
        let synced = HookLog<Set<String>>()
        let syncing = Task {
            let touched = try await vault.sync() ?? []
            synced.add(touched)
        }
        for _ in 0 ..< 200 where synced.all.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        #expect(synced.all.first?.contains(server.g) == true, "the sync waited for the upload's parts")
        held.release()
        _ = try await syncing.value
        #expect(try await uploading.value.name == "notes.txt")
    }

    /*
     * A sync after the launch's takes in that folder D, inside A, got a new key on another device, and is stopped by a 401
     * between two batches, before D opens again. Once the session stands again, a move of D pulls first: the tree took the
     * change, and D's old key is still what this vault holds. Fails if a sync that broke off leaves the drive counted as
     * caught up, and a write wraps a folder's replaced key.
     */
    @Test func aSyncStoppedBetweenBatchesLeavesTheDriveToCatchUpBeforeAWrite() async throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("sessions-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: home) }
        try await SessionVerdicts.$home.withValue(home) {
            let feed = try FeedServer()
            let server = feed.drive
            let file = Self.newMirror()
            let other = try await vault(feed, at: file)
            #expect(await other.buildCatalogue())
            let deep = try await other.createFolder(in: server.a, name: "Deep")
            feed.show(deep.id, at: 7)
            let vault = try await vault(feed, at: file)
            await vault.pickRecent(0)
            #expect(await vault.buildCatalogue())

            try server.locked { try server.rekeyHeld(deep.id) }
            feed.show(deep.id, at: 8)
            feed.show(server.b, at: 9)
            let batches = HookLog<Int>()
            await vault.setAfterOpenBatch {
                batches.add(1)
                if batches.all.count == 1 { SessionVerdicts.suspend(server.session) }
            }
            await #expect(throws: DriveAPIError.self) { try await vault.sync() }
            #expect(await vault.rowsAheadOfServer, "a sync that broke off left the drive counted as caught up")
            await vault.setAfterOpenBatch(nil)
            // The session route says it stands: the 401s heard are lifted, and the app's next sync builds the catalogue again.
            SessionVerdicts.lift(SessionVerdicts.suspensions(server.session), server.session)
            _ = try await vault.sync()

            let pulls = feed.asked.count
            let sentAfter = HookLog<Int>()
            server.intercept = { method, parts, _ in
                if method == "POST", parts.last == "parent" { sentAfter.add(feed.asked.count) }
                return nil
            }
            _ = try await vault.move(deep.id, to: server.b)
            #expect(!sentAfter.all.isEmpty && pulls > 0)
            let fresh = try await self.vault(feed)
            #expect(try await fresh.children(of: server.b).map(\.id).contains(deep.id))
        }
    }

    /*
     * A write refused while the own drive catches up with the server was never sent, and is to be tried again: a queued
     * upload whose completion meets it (a background relaunch out of reach) keeps its sealed parts; a family's write takes it
     * for no answer; a share or link ended keeps its grant. One whose pull the server refused is said as that, never as one
     * to try again. Fails if a temporary outage reads as a refusal, and a transfer is given up with its only copy.
     */
    @Test func aWriteRefusedWhileCatchingUpIsTriedAgainAndARefusalIsNot() async throws {
        #expect(Resumable.retryable(CatchingUp()))
        #expect(FamilySync.unanswered(CatchingUp()))
        #expect(!Vault.endMayHaveLanded(CatchingUp()))
        #expect(!SaveRuns.noAnswer(CatchingUp()))

        let feed = try FeedServer()
        let server = feed.drive
        let file = Self.newMirror()
        #expect(try await vault(feed, at: file).buildCatalogue())
        let vault = try await vault(feed, at: file)
        feed.failing = [feed.asked.count + 1]
        #expect(await !vault.buildCatalogue())
        feed.refusing = true
        do {
            _ = try await vault.move(server.f, to: server.b)
            Issue.record("moved on rows the server refused to bring up to date")
        } catch {
            #expect(!(error is CatchingUp), "a refusal said as catching up: \(error)")
        }
        // And the copy the refused pull was to bring up to date goes, as a refused launch pull's does.
        #expect(await vault.takeCatalogueWithdrawn())
        #expect(await vault.catalogueChildren(of: server.root) == nil)
    }

    /*
     * A 401 anywhere suspends the session between two batches of the pull after this device's copy opened: the build ends as a
     * session that ended (the catalogue stops answering, the screens are told), and a sync that waited for it says so, never
     * that the network failed. Then an ordinary sync broken off the same way says the same. Fails if a session's end between
     * batches reads as a network's failure, and the app never checks whether this phone was signed out.
     */
    @Test func aSessionEndedBetweenBatchesIsSaidAsThatNotAsTheNetwork() async throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("sessions-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: home) }
        try await SessionVerdicts.$home.withValue(home) {
            let feed = try FeedServer()
            let server = feed.drive
            let file = Self.newMirror()
            #expect(try await vault(feed, at: file).buildCatalogue())
            feed.show(server.b, at: 7)
            feed.show(server.g, at: 8)
            let vault = try await vault(feed, at: file)
            await vault.pickRecent(0)
            // The launch's own copy opens; the suspension lands in the pull's first batch, once the copy is ready.
            await vault.setAfterOpenBatch {
                if await vault.catalogueState == .ready { SessionVerdicts.suspend(server.session) }
            }
            #expect(await !vault.buildCatalogue())
            guard case .failed = await vault.catalogueState else {
                Issue.record("the copy still answers after the session ended")
                return
            }
            #expect(await vault.takeCatalogueWithdrawn())

            // An ordinary sync, once the session stood again, broken off the same way.
            SessionVerdicts.lift(SessionVerdicts.suspensions(server.session), server.session)
            let caughtUp = try await self.vault(feed, at: file)
            await caughtUp.pickRecent(0)
            #expect(await caughtUp.buildCatalogue())
            feed.show(server.b, at: 9)
            feed.show(server.g, at: 10)
            await caughtUp.setAfterOpenBatch { SessionVerdicts.suspend(server.session) }
            do {
                _ = try await caughtUp.sync()
                Issue.record("a sync broken off by the session's end said nothing")
            } catch DriveAPIError.notAuthenticated {
            } catch {
                Issue.record("the session's end said as \(error)")
            }
        }
    }

    /*
     * The launch's pull asks the server, and a 401 from another request suspends the session while the answer is out; the
     * answer is an empty page. It isn't taken in: the copy stops answering, as it would between two batches. Fails if a
     * report that came back under a suspended session marks this device's copy caught up.
     */
    @Test func aPullAnsweredAfterTheSessionWasSuspendedIsNotTakenIn() async throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("sessions-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: home) }
        try await SessionVerdicts.$home.withValue(home) {
            let feed = try FeedServer()
            let server = feed.drive
            let file = Self.newMirror()
            #expect(try await vault(feed, at: file).buildCatalogue())
            let vault = try await vault(feed, at: file)
            let held = feed.hold(request: feed.asked.count + 1)
            let build = Task { await vault.buildCatalogue() }
            await held.arrived()
            SessionVerdicts.suspend(server.session)
            held.release()
            #expect(await !build.value)
            guard case .failed = await vault.catalogueState else {
                Issue.record("the copy answers after a pull that came back under a suspended session")
                return
            }
            #expect(await vault.takeCatalogueWithdrawn())
            #expect(await vault.contentsFromDevice(of: server.root) == nil)
        }
    }

    /*
     * The screens drew from the workspace copy kept here, and the server refuses the drive (this account no longer has it): by
     * its workspace, by a workspace with no key for this account, or by its feed. The copy and what was drawn from it go, from
     * the disk too: nothing lists at the next build, nor at the next start without a network. Once the server serves the drive
     * again, it is all fetched afresh. Fails if the saved workspace or its rows are left on disk, or answer once more.
     */
    @Test(arguments: ["workspace", "no key", "feed"]) func aWorkspaceTheServerRefusesTakesTheCopyAway(refusedBy: String) async throws {
        let drive = try await openable()
        let (feed, server) = (drive.feed, drive.feed.drive)
        answers(drive, refusedBy: refusedBy)
        let vault = try await launched(drive)
        // Settled: the build that drew the copy, the read behind it, and whichever of them the refusal came to first.
        await vault.openCatalogue()
        await vault.workspaceRead()
        _ = await vault.buildCatalogue()
        await vault.workspaceRead()
        guard case .failed = await vault.catalogueState else {
            Issue.record("the copy answers after the server refused the drive")
            return
        }
        #expect(await vault.takeCatalogueWithdrawn())
        #expect(await vault.contentsFromDevice(of: server.root) == nil)
        #expect(await vault.catalogueChildren(of: server.root) == nil)
        let disk = try #require(Mirror(url: drive.file))
        #expect(disk.workspaces().isEmpty, "the refused drive's rows are still on disk")
        if refusedBy != "feed" { #expect(disk.document("workspace:\(server.session.userId)") == nil, "the workspace that opens them is still on disk") }

        outOfReach(drive)
        #expect(await !vault.buildCatalogue())
        #expect(await vault.contentsFromDevice(of: server.root) == nil, "the next build showed the refused drive")
        let next = try await launched(drive)
        #expect(await !next.buildCatalogue())
        #expect(await next.contentsFromDevice(of: server.root) == nil, "the next start showed the refused drive")

        feed.failing = []
        answers(drive, refusedBy: nil)
        let back = try await launched(drive)
        #expect(await back.buildCatalogue())
        #expect(await listed(back) == feed.all)
    }

    /*
     * Finder and the Files app ask for the drive's changes in a process of their own, with the app closed: a refusal they hear
     * takes the copy off the disk they share, and the app's next start without a network has nothing to draw. The same for one
     * they hear as they look up where an item they save over is. Fails if only a refusal the app hears does it.
     */
    @Test(arguments: ["changes", "save"]) func aRefusalFilesHearsTakesTheCopyAway(asking: String) async throws {
        let drive = try await openable()
        let server = drive.feed.drive
        answers(drive, refusedBy: nil)
        let files = try await launched(drive)
        _ = try await files.loadWorkspace()
        answers(drive, refusedBy: "feed")
        await #expect(throws: DriveAPIError.self) {
            if asking == "save" { _ = try await files.now(UUID().uuidString, after: 0) } else { _ = try await files.changes(since: 0) }
        }
        let disk = try #require(Mirror(url: drive.file))
        #expect(disk.workspaces().isEmpty)
        #expect(disk.document("workspace:\(server.session.userId)") == nil)
        outOfReach(drive)
        let next = try await launched(drive)
        #expect(await !next.buildCatalogue())
        #expect(await next.contentsFromDevice(of: server.root) == nil)
    }

    /*
     * A pass of photo backup is the first to need the drive, or its list, and is stopped as it does. Everybody waits for the one read of
     * it. Fails if that ends with the pass: the screens would show a drive that can't be opened.
     */
    @Test(arguments: ["workspace", "catalogue"]) func whatEverybodyWaitsForOutlastsAPass(_ it: String) async throws {
        let drive = try await openable()
        answers(drive, refusedBy: nil)
        let vault = try await launched(drive), turn = BackupTurn()
        if it == "catalogue" { _ = try await vault.loadWorkspace() }
        turn.stops()
        let read = await BackupTurn.$current.withValue(turn) {
            // The list, and what changed in it since.
            if it == "catalogue" { return await vault.buildCatalogue() }
            return (try? await vault.loadWorkspace()) != nil
        }
        #expect(read)
    }

    /* Recent asks for the feed itself before the catalogue is built: a refusal it hears takes the copy too. Fails if only a sync's does. */
    @Test func aRefusalRecentHearsTakesTheCopyAway() async throws {
        let drive = try await openable()
        answers(drive, refusedBy: nil)
        let vault = try await launched(drive)
        _ = try await vault.loadWorkspace()
        answers(drive, refusedBy: "feed")
        await #expect(throws: DriveAPIError.self) { _ = try await vault.recents() }
        let disk = try #require(Mirror(url: drive.file))
        #expect(disk.workspaces().isEmpty && disk.document("workspace:\(drive.feed.drive.session.userId)") == nil)
    }

    /*
     * The workspace is out when the feed refuses the drive: its answer, from before, isn't saved over the copy that has just
     * gone, nor opened from. Fails if a next start without a network has it to open the drive with.
     */
    @Test func aWorkspaceOutWhenTheDriveIsRefusedIsNotSaved() async throws {
        let drive = try await openable()
        let (feed, server) = (drive.feed, drive.feed.drive)
        answers(drive, refusedBy: nil)
        let held = feed.hold(answerTo: "workspace")
        let vault = try await launched(drive)
        let reading = Task { try await vault.loadWorkspace() }
        await held.arrived()
        feed.refusal = 404
        #expect(await !vault.buildCatalogue())
        let disk = try #require(Mirror(url: drive.file))
        #expect(disk.document("workspace:\(server.session.userId)") == nil)
        held.release()
        await #expect(throws: DriveAPIError.self) { _ = try await reading.value }
        #expect(disk.document("workspace:\(server.session.userId)") == nil, "saved after the refusal")
        #expect(await vault.displayKeyData() == nil)
    }

    /*
     * Recent is listing its folders when another request hears the refusal: it ends with that refusal. Fails if it answers with
     * the rows it had, which the screens would draw after they let go of the drive.
     */
    @Test func aRecentOutWhenTheDriveIsRefusedAnswersNothing() async throws {
        let drive = try await openable()
        let (feed, server) = (drive.feed, drive.feed.drive)
        // The listings number rows as the feed does, as the server's do.
        for (id, seq) in [(server.a, 2), (server.b, 3), (server.f, 5), (server.g, 6)] { server.nodes[id] = server.nodes[id]!.sequenced(seq) }
        answers(drive, refusedBy: nil)
        let vault = try await launched(drive)
        _ = try await vault.loadWorkspace()
        #expect(try await !vault.recents().rows.isEmpty)
        let held = feed.hold(answerTo: "children")
        let reading = Task { try await vault.recents() }
        await held.arrived()
        feed.refusal = 404
        await #expect(throws: DriveAPIError.self) { try await vault.changes(since: 0) }
        held.release()
        await #expect(throws: DriveAPIError.self) { _ = try await reading.value }
    }

    /*
     * An editor is open when the drive is refused: what is typed after it is still kept as a draft, and read back by the next
     * start, which has no key of the drive. Fails if a draft needs anything the refusal took.
     */
    @Test func anOpenEditorsTextIsKeptAfterTheRefusal() async throws {
        let drive = try await openable()
        let server = drive.feed.drive
        answers(drive, refusedBy: nil)
        let vault = try await launched(drive)
        #expect(await vault.buildCatalogue())
        let file = try #require(await vault.item(server.f))
        answers(drive, refusedBy: "feed")
        await #expect(throws: DriveAPIError.self) { try await vault.changes(since: 0) }
        #expect(await vault.workspaceKeyData() == nil)
        let store = DraftStore(folder: FileManager.default.temporaryDirectory.appendingPathComponent("refused-\(UUID().uuidString)/drafts"))
        let base = try #require(file.node.currentVersion?.id)
        let typed = Draft(frame: DraftFrame(baseVersionId: base, format: TextFormat(encoding: .utf8, lineEnding: .lf, mixed: false), savedAt: DraftStore.clock()),
                          text: "typed after", selection: DraftSelection(from: 0, to: 0), sourceVersionId: base)
        #expect(await vault.writeDraft(typed, of: file, asked: store.generation, store: store))
        let next = try await launched(drive)
        #expect(await next.readDraft(of: file, store: store).draft?.text == "typed after")
    }

    /*
     * What is no refusal of the drive takes nothing from the disk: no answer, a server in trouble, a session that ended (a
     * sign-out wipes by its own rule), a second step that is due (`forbidden`, as every 403 of a Drive route) and a server too
     * old for this app, whoever asked: the app, or Files and Finder. Fails if any of them deletes the copy, which a start
     * without a network then can't show, or if a second step that is due takes the drive off the screens.
     */
    @Test(arguments: [0, 500, 503, 401, 403, 426], ["workspace", "feed"]) func anAnswerThatIsNoRefusalLeavesTheCopyOnDisk(status: Int, from: String) async throws {
        try await sessions {
            let drive = try await openable()
            let (feed, server) = (drive.feed, drive.feed.drive)
            answers(drive, refusedBy: nil)
            if from == "feed" {
                if status == 0 { feed.failing = Set(1 ... 40) } else { feed.refusal = status }
            } else {
                server.intercept = { method, parts, _ in
                    guard method == "GET", parts.last == "workspace" else { return nil }
                    if status == 0 { throw URLError(.notConnectedToInternet) }
                    return (status, ["message": "Not now.", "code": status == 403 ? "forbidden" : "unsupported"])
                }
            }
            let vault = try await launched(drive)
            await vault.openCatalogue()
            await vault.workspaceRead()
            _ = await vault.buildCatalogue()
            await vault.workspaceRead()
            if status == 403 { #expect(await vault.contentsFromDevice(of: server.root)?.items.isEmpty == false, "the lists let go of the drive") }
            _ = try? await vault.changes(since: 0)
            let disk = try #require(Mirror(url: drive.file))
            #expect(disk.document("workspace:\(server.session.userId)") != nil)
            #expect(disk.shapes(server.workspace)?.rows.count == feed.all.count)

            SessionVerdicts.lift(SessionVerdicts.suspensions(server.session), server.session)
            outOfReach(drive)
            let next = try await launched(drive)
            await next.openCatalogue()
            #expect(await next.contentsFromDevice(of: server.root)?.items.isEmpty == false, "the next start has nothing to show")
        }
    }

    /*
     * A page of the feed is out when the workspace's read refuses the drive: the page isn't written back, nor the drive fetched
     * again. Fails if the pull under way fills the disk again after the copy went.
     */
    @Test func aPageOutWhenTheDriveIsRefusedIsNotWrittenBack() async throws {
        let drive = try await openable()
        let (feed, server) = (drive.feed, drive.feed.drive)
        let refused = HookLog<Bool>()
        server.intercept = { method, parts, _ in
            guard method == "GET", parts.last == "workspace" else { return nil }
            return refused.all.isEmpty ? (503, ["message": "Busy.", "code": "busy"]) : FeedServer.noDrive
        }
        // Something new, so the page has a row to write.
        feed.show(server.f, at: 7)
        let held = feed.hold(request: feed.asked.count + 1)
        let vault = try await launched(drive)
        await vault.openCatalogue()
        await vault.workspaceRead()
        await held.arrived()
        let asked = feed.asked.count
        refused.add(true)
        await #expect(throws: DriveAPIError.self) { _ = try await vault.loadWorkspace() }
        held.release()
        _ = await vault.buildCatalogue()
        #expect(try #require(Mirror(url: drive.file)).workspaces().isEmpty, "the page out was written over the copy that went")
        #expect(feed.asked.count == asked, "the refused drive was asked for again")
    }

    /*
     * Another process is writing when the refusal comes, longer than a write waits, so the copy can't leave the disk then: this
     * vault never shows it again, and it goes the next time it would be read. Fails if a refusal the disk refused is forgotten.
     */
    @Test func aCopyTheDiskHeldOnToGoesBeforeItIsReadAgain() async throws {
        let drive = try await openable()
        let server = drive.feed.drive
        answers(drive, refusedBy: "workspace")
        let vault = try await launched(drive)
        let disk = try #require(Mirror(url: drive.file))
        var other: OpaquePointer?
        #expect(sqlite3_open(drive.file.path, &other) == SQLITE_OK)
        defer { sqlite3_close(other) }
        #expect(sqlite3_exec(other, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_OK)
        await vault.openCatalogue()
        await vault.workspaceRead()
        #expect(disk.document("workspace:\(server.session.userId)") != nil, "the disk let go at once: nothing is tested")
        await #expect(throws: DriveAPIError.self) { _ = try await vault.displayRootId() }
        #expect(sqlite3_exec(other, "ROLLBACK", nil, nil, nil) == SQLITE_OK)

        outOfReach(drive)
        // The build that was under way, then one of its own.
        _ = await vault.buildCatalogue()
        #expect(await !vault.buildCatalogue())
        #expect(await vault.contentsFromDevice(of: server.root) == nil)
        #expect(disk.workspaces().isEmpty && disk.document("workspace:\(server.session.userId)") == nil)
    }

    /*
     * The app is open with nothing under way when Finder hears the refusal in its own process: the next folder asked for isn't
     * answered from the tree the app still holds, and the screens are told. Fails if the app goes on showing it until it next
     * asks the server.
     */
    @Test func anOpenAppLetsGoOfADriveAnotherProcessHeardRefused() async throws {
        let drive = try await openable()
        let server = drive.feed.drive
        answers(drive, refusedBy: nil)
        let (app, files) = (try await launched(drive), try await launched(drive))
        #expect(await app.buildCatalogue())
        #expect(await app.catalogueChildren(of: server.root) != nil)
        _ = try await files.loadWorkspace()
        answers(drive, refusedBy: "feed")
        await #expect(throws: DriveAPIError.self) { try await files.changes(since: 0) }
        #expect(await app.catalogueChildren(of: server.root) == nil)
        #expect(await app.takeCatalogueWithdrawn())
        // Served again: asked for afresh, and shown.
        answers(drive, refusedBy: nil)
        #expect(await app.buildCatalogue())
        #expect(await listed(app) == drive.feed.all)
    }

    /*
     * The server refuses the drive, and the session ends before the vault acts on it. Fails if it counts as a refusal still: the
     * copy the same person's next session starts from would go.
     */
    @Test func aRefusalHeardAsItEndsTakesNothing() async throws {
        let drive = try await openable()
        answers(drive, refusedBy: nil)
        let vault = try await launched(drive)
        #expect(await vault.buildCatalogue())
        let (disk, key) = (try #require(Mirror(url: drive.file)), "workspace:\(drive.feed.drive.session.userId)")
        vault.close()
        await vault.letGoOfRefused(nil, because: DriveAPIError.notFound(DriveAPIError.unloaded))
        #expect(disk.document(key) != nil && disk.driveRefusals == 0)
    }

    /*
     * The same, and the app syncs before it lists anything again: before that sync, or with a page of it out, so that it reads
     * where this device's copy stands a second time. The feed is out of reach by then. Fails if the sync takes the count of
     * refusals for its own without letting go, and the app goes on showing the drive; or if it takes the copy away once more,
     * which would throw out what was fetched since.
     */
    @Test(arguments: [false, true]) func aSyncHearsARefusalAnotherProcessHeard(pageOut: Bool) async throws {
        let drive = try await openable()
        let (feed, server) = (drive.feed, drive.feed.drive)
        answers(drive, refusedBy: nil)
        let (app, files) = (try await launched(drive), try await launched(drive))
        #expect(await app.buildCatalogue())
        _ = try await files.loadWorkspace()
        let held = pageOut ? feed.hold(request: feed.asked.count + 1) : nil
        if pageOut { feed.show(server.f, at: 7) }
        let syncing = pageOut ? Task { _ = try? await app.sync() } : nil
        await held?.arrived()
        answers(drive, refusedBy: "feed")
        await #expect(throws: DriveAPIError.self) { try await files.changes(since: 0) }
        outOfReach(drive)
        held?.release()
        if let syncing { await syncing.value } else { _ = try? await app.sync() }
        #expect(await app.contentsFromDevice(of: server.root) == nil, "the app still shows the refused drive")
        #expect(await app.takeCatalogueWithdrawn())
        #expect(try #require(Mirror(url: drive.file)).driveRefusals == 1, "taken away again")

        feed.failing = []
        answers(drive, refusedBy: nil)
        #expect(await app.buildCatalogue())
        #expect(await listed(app) == feed.all)
    }

    /*
     * The workspace was never kept (the disk was busy when it came), the rows were: a refusal takes them all the same, with the
     * drive's thumbnails and tags, and nothing of a family's folder. Fails if they stay because no document names the drive, or
     * if the family's go too.
     */
    @Test func aRefusedDriveGoesThoughItsWorkspaceWasNeverKept() async throws {
        let drive = try await openable()
        let (own, user, family) = (drive.feed.drive.workspace, drive.feed.drive.session.userId, UUID().uuidString.lowercased())
        answers(drive, refusedBy: nil)
        let app = try await launched(drive)
        #expect(await app.buildCatalogue())
        // Its read of the workspace goes on behind the build, and keeps the document: first that, then it is taken away below.
        await app.workspaceRead()
        let disk = try #require(Mirror(url: drive.file))
        let gate = TemporaryCopies.copyGate(familyWorkspace: nil, account: CopyEpoch())
        let pictures = try #require(disk.thumbnails)
        for (id, whose) in [("own", own), ("family", family), ("alone", "a drive with no rows")] {
            try pictures.keep(id, of: whose, Data([1]), gate: gate, asked: pictures.letGoes)
            if id != "alone" { try disk.putDocument(Mirror.tagsKey(whose), Data([2]), gate: gate) }
        }
        var other: OpaquePointer?
        #expect(sqlite3_open(drive.file.path, &other) == SQLITE_OK)
        defer { sqlite3_close(other) }
        #expect(sqlite3_exec(other, """
            DELETE FROM documents WHERE key = 'workspace:\(user)';
            INSERT INTO documents (key, json) VALUES ('let-goes:\(family)', '0');
            INSERT INTO feed_rows SELECT '\(family)', id, parent, kind, change_seq, trashed, key_epoch, body, updated_at FROM feed_rows;
            INSERT INTO feed_states (workspace_id, generation, cursor, whole) VALUES ('\(family)', 1, 1, 1);
            """, nil, nil, nil) == SQLITE_OK)
        #expect(disk.workspaces().count == 2)

        answers(drive, refusedBy: "workspace")
        await #expect(throws: DriveAPIError.self) { _ = try await (try launched(drive)).loadWorkspace() }
        #expect(disk.workspaces() == [family], "the refused drive's rows are still on disk, or the family's went")
        #expect(pictures.sealed("own") == nil && disk.document(Mirror.tagsKey(own)) == nil)
        #expect(pictures.sealed("alone") == nil, "only the pictures were kept, and they stayed")
        #expect(disk.shapes(family)?.rows.isEmpty == false)
        #expect(pictures.sealed("family") != nil && disk.document(Mirror.tagsKey(family)) != nil)
    }

    /*
     * The app heard the refusal itself, and the drive is served again: a folder asked for while the workspace is still on its
     * way doesn't take the drive for refused once more. Fails if the first sync after a fault at the server fails for it.
     */
    @Test func anAppsOwnRefusalIsHeardOnce() async throws {
        let drive = try await openable()
        let (feed, server) = (drive.feed, drive.feed.drive)
        answers(drive, refusedBy: nil)
        let app = try await launched(drive)
        #expect(await app.buildCatalogue())
        answers(drive, refusedBy: "feed")
        await #expect(throws: DriveAPIError.self) { _ = try await app.now(UUID().uuidString, after: 0) }
        answers(drive, refusedBy: nil)
        let held = feed.hold(answerTo: "workspace")
        let building = Task { await app.buildCatalogue() }
        await held.arrived()
        _ = await app.catalogueChildren(of: server.root)
        held.release()
        #expect(await building.value)
        #expect(await listed(app) == feed.all)
    }

    /*
     * The thumbnails and the tags kept of a refused drive go with its rows; what is kept of a family's folder stays, and an
     * answer asked for before the refusal isn't kept after it. Fails if either is left behind, or the family's goes too.
     */
    @Test func thumbnailsAndTagsGoWithARefusedDrive() async throws {
        let drive = try await openable()
        let (own, user) = (drive.feed.drive.workspace, drive.feed.drive.session.userId)
        let disk = try #require(Mirror(url: drive.file))
        let gate = TemporaryCopies.copyGate(familyWorkspace: nil, account: CopyEpoch())
        let pictures = try #require(disk.thumbnails)
        let (before, refusals) = (pictures.letGoes, disk.driveRefusals)
        try pictures.keep("own", of: own, Data([1]), gate: gate, asked: before)
        try pictures.keep("family", of: "a family's", Data([2]), gate: gate, asked: before)
        try disk.putDriveDocument(Mirror.tagsKey(own), Data([3]), gate: gate, asked: refusals)
        try disk.putDocument(Mirror.tagsKey("a family's"), Data([4]), gate: gate)
        #expect(disk.forgetDrive(own, document: "workspace:\(user)"))
        #expect(pictures.sealed("own") == nil && disk.document(Mirror.tagsKey(own)) == nil)
        #expect(pictures.sealed("family") != nil && disk.document(Mirror.tagsKey("a family's")) != nil)
        try pictures.keep("late", of: own, Data([5]), gate: gate, asked: before)
        try? disk.putDriveDocument(Mirror.tagsKey(own), Data([6]), gate: gate, asked: refusals)
        #expect(pictures.sealed("late") == nil && disk.document(Mirror.tagsKey(own)) == nil)
    }

    /*
     * The app has asked for the drive, and the server has answered, when Finder hears the refusal in its own process: that
     * answer, from before, isn't written over the copy that has just gone. The app may be closed before it asks again, so the
     * next start without a network is what counts. A workspace, and the whole of a mirror's first page, after which nothing
     * more is asked. Fails if only the process that heard the refusal keeps to it.
     */
    @Test(arguments: ["workspace", "feed"]) func anAnswerFromBeforeARefusalAnotherProcessHeardIsNotSaved(out: String) async throws {
        let drive = try await openable()
        let (feed, server) = (drive.feed, drive.feed.drive)
        answers(drive, refusedBy: nil)
        let (app, files) = (try await launched(drive), try await launched(drive))
        _ = try await files.loadWorkspace()
        let disk = try #require(Mirror(url: drive.file))
        let held: FeedServer.Held
        if out == "workspace" {
            held = feed.hold(answerTo: "workspace")
        } else {
            _ = try await app.loadWorkspace()
            await app.useMirror(try #require(Mirror(url: drive.file)), page: 500)
            // An empty mirror looks the same before the refusal as after it.
            disk.clear(server.workspace)
            held = feed.hold(request: feed.asked.count + 1)
        }
        let reading = Task {
            if out == "workspace" { _ = try? await app.loadWorkspace() } else { _ = await app.buildCatalogue() }
        }
        await held.arrived()
        answers(drive, refusedBy: "workspace")
        feed.refusal = 404
        await #expect(throws: DriveAPIError.self) { try await files.changes(since: 0) }
        held.release()
        await reading.value
        #expect(disk.document("workspace:\(server.session.userId)") == nil, "the workspace from before the refusal was saved")
        #expect(disk.workspaces().isEmpty, "the page from before the refusal was saved")
        outOfReach(drive)
        let next = try await launched(drive)
        #expect(await !next.buildCatalogue())
        #expect(await next.contentsFromDevice(of: server.root) == nil)
    }

    /*
     * The disk held on to a refused copy, and the server serves the drive again before that was tried once more, with something
     * gone meanwhile: the drive is fetched afresh, and what is saved of it stays. The disk lets go before the workspace is
     * read, or only after. Fails if the rows from before the refusal are read back, which say nothing of what went, or if the
     * late delete takes the new copy.
     */
    @Test(arguments: [true, false]) func aDriveServedAgainIsNotReadFromACopyStillToGo(letsGoFirst: Bool) async throws {
        let drive = try await openable()
        let (feed, server) = (drive.feed, drive.feed.drive)
        answers(drive, refusedBy: "workspace")
        let vault = try await launched(drive)
        let disk = try #require(Mirror(url: drive.file))
        var other: OpaquePointer?
        #expect(sqlite3_open(drive.file.path, &other) == SQLITE_OK)
        defer { sqlite3_close(other) }
        #expect(sqlite3_exec(other, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_OK)
        await #expect(throws: DriveAPIError.self) { _ = try await vault.loadWorkspace() }
        #expect(!disk.workspaces().isEmpty, "the disk let go at once: nothing is tested")

        answers(drive, refusedBy: nil)
        feed.hide([server.f])
        if letsGoFirst { #expect(sqlite3_exec(other, "ROLLBACK", nil, nil, nil) == SQLITE_OK) }
        _ = try await vault.loadWorkspace()
        if !letsGoFirst { #expect(sqlite3_exec(other, "ROLLBACK", nil, nil, nil) == SQLITE_OK) }
        #expect(await vault.buildCatalogue())
        #expect(await listed(vault) == feed.all)
        #expect(disk.shapes(server.workspace)?.rows.count == feed.all.count)
        // Kept from the first read once the disk had let go; else at the next start, never beside the old rows.
        #expect((disk.document("workspace:\(server.session.userId)") != nil) == letsGoFirst)
    }

    /* What the server says of an item that is gone, and of every item in a drive it refuses. */
    private static var itemGone: (Int, Any) { (404, ["message": "This item no longer exists.", "code": "not-found"]) }
    private struct Unexpected: Error {}

    /*
     * The server says of every item in a drive it refuses that it no longer exists, while the system asks for one, lists a
     * folder, or sends what was changed in it. Fails if any of these is answered with the item or its folder being gone, as
     * the system then lets go of it, or takes what was asked for done.
     */
    @Test(arguments: ["feed", "workspace", "no key"]) func whatIsInARefusedDriveIsNotCalledGone(refusedBy: String) async throws {
        let drive = try await openable()
        let server = drive.feed.drive
        // Each by a vault that still holds the workspace, as each hears the refusal first.
        func answer<T>(_ ask: (Vault) async throws -> T) async throws -> Error? {
            answers(drive, refusedBy: nil)
            let vault = try await launched(drive)
            _ = try await vault.listChildren(of: server.a)
            answers(drive, refusedBy: refusedBy)
            let refusing = server.intercept
            server.intercept = { method, parts, body in parts.last == "workspace" ? try refusing?(method, parts, body) : Self.itemGone }
            do { _ = try await ask(vault) } catch { return error }
            return nil
        }
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("new-\(UUID().uuidString).txt")
        try Data("New".utf8).write(to: file)
        let contents = DiskContents(file: file, mime: nil, thumbnail: nil)
        let said = [
            try await answer { try await $0.list(server.a) },
            try await answer { try await $0.placeFromDisk(server.f, in: server.b, name: "Mine.txt") },
            try await answer { try await $0.addFromDisk("one", contents, name: "New.txt", in: server.a) },
            try await answer { try await $0.addFolderFromDisk("two", name: "New", in: server.a) },
            try await answer { try await $0.saveFromDisk(server.f, contents, base: "older", name: "f.txt", in: server.a) },
            try await answer { try await $0.trashFromDisk(server.f, withContents: true) },
            // As the extension passes them on (`FileProviderExtension.said`).
            try await answer { vault in
                do { _ = try await vault.listChildren(of: server.a) } catch { throw await vault.verdict(of: error, on: server.a) }
            },
            try await answer { vault in
                do { _ = try await vault.listChildren(of: server.root) } catch { throw await vault.verdict(of: error, on: nil) }
            },
        ]
        for (number, answer) in said.enumerated() {
            guard let error = answer else { Issue.record("\(number): answered as if the drive were served"); continue }
            #expect(!(error is DiskFolderGone) && !DiskSaver<Vault>.gone(error), "\(number)")
        }
        #expect(server.nodes[server.f]?.trashedAt == nil)
    }

    /*
     * The drive is refused for a moment and served again, which is when the system asks for everything. Fails if the answer from
     * before counts for a folder that is there, if one said twice counts though the drive was refused in between, or if a folder
     * that is gone is never said to be.
     */
    @Test func anItemIsGoneOnlyWhenAServedDriveSaysSoAgain() async throws {
        let drive = try await openable()
        answers(drive, refusedBy: nil)
        let (feed, server) = (drive.feed, drive.feed.drive)
        let vault = try await launched(drive)
        _ = try await vault.listChildren(of: server.a)
        // Nothing new of the file in the feed, so only its folder's answer says anything of it.
        feed.hide([server.f])
        let served = server.intercept
        let left = OSAllocatedUnfairLock(initialState: 0)
        server.intercept = { method, parts, body in
            guard parts.last == "children", left.withLock({ $0 -= 1; return $0 >= 0 }) else { return try served?(method, parts, body) }
            return Self.itemGone
        }
        for ask in [{ try await vault.list(server.a) == nil }, { try await vault.now(server.f) == nil }] as [() async throws -> Bool] {
            left.withLock { $0 = 1 }
            #expect(try await ask() == false)
            #expect(left.withLock { $0 } < 0)
        }

        left.withLock { $0 = 2 }
        let held = feed.hold(answerTo: "children")
        let asking = Task { try await vault.list(server.a) == nil }
        await held.arrived()
        feed.refusal = 404
        await #expect(throws: DriveAPIError.self) { _ = try await vault.ownChanges(server.workspace, since: 0) }
        feed.refusal = nil
        held.release()
        await #expect(throws: DriveAPIError.self) { _ = try await asking.value }

        left.withLock { $0 = 2 }
        #expect(try await vault.list(server.a) == nil)
    }

    /*
     * A folder is said to be gone twice, and what else is known makes that say nothing: the account has another drive by then,
     * another process hears the drive refused, the server refuses it from the second question on, how often one did can't be
     * read, or the session ends, before the second question, while it is out or after it. Fails if the folder is taken for gone all the same, or if a session that ended asks anything more.
     */
    @Test(arguments: ["another drive", "refused elsewhere", "refused at last", "unread count", "ended at first", "ended at last", "ended after"])
    func twiceSaidIsNotAlwaysGone(meanwhile: String) async throws {
        let drive = try await openable()
        answers(drive, refusedBy: nil)
        let (server, account) = (drive.feed.drive, CopyEpoch())
        let vault = try await launched(drive, account: account)
        _ = try await vault.listChildren(of: server.a)
        if meanwhile == "unread count" {
            try #require(Mirror(url: drive.file)).putDocument("drive-refusals", Data("?".utf8), gate: TemporaryCopies.copyGate(familyWorkspace: nil, account: CopyEpoch()))
        }
        let feed = drive.feed
        let held = meanwhile == "ended after" ? feed.hold(request: feed.asked.count + 2) : nil
        let (served, file, asked) = (server.intercept, drive.file, HookLog<String>())
        let (own, saved) = (server.workspace, "workspace:\(server.session.userId)")
        server.intercept = { method, parts, body in
            asked.add(parts.last ?? "")
            if parts.last == "workspace", meanwhile == "another drive" {
                var other = try #require(try served?(method, parts, body)?.1 as? [String: Any])
                other["workspaceId"] = "another"
                return (200, other)
            }
            guard parts.last == "children" else { return try served?(method, parts, body) }
            let last = asked.all.filter { $0 == "children" }.count == 2
            if meanwhile == "refused at last", last { feed.refusal = 404 }
            if meanwhile == "refused elsewhere", last { #expect(Mirror(url: file)?.forgetDrive(own, document: saved) == true) }
            if meanwhile == (last ? "ended at last" : "ended at first") { TemporaryCopies.endAccount(account) }
            return Self.itemGone
        }
        let asking = Task { try await vault.list(server.a) }
        if let held {
            await held.arrived()
            TemporaryCopies.endAccount(account)
            held.release()
        }
        await #expect(throws: (any Error).self) { _ = try await asking.value }
        if meanwhile == "ended at first" { #expect(asked.all == ["children"]) }
        if meanwhile == "ended at last" { #expect(asked.all == ["children", "workspace", "children"]) }
    }

    /*
     * A folder is said to be gone, and the workspace asked for then is refused. Fails if that isn't heard as any refusal of the
     * drive is: another question under way would take what it is told for true, and the next start without a network would show
     * the drive.
     */
    @Test(arguments: ["workspace", "no key"]) func aRefusalHeardWhileMakingSureCounts(refusedBy: String) async throws {
        let drive = try await openable()
        answers(drive, refusedBy: nil)
        let server = drive.feed.drive
        let vault = try await launched(drive)
        _ = try await vault.listChildren(of: server.a)
        let disk = try #require(Mirror(url: drive.file))
        let before = await vault.driveRefusals
        answers(drive, refusedBy: refusedBy)
        let refusing = server.intercept
        server.intercept = { method, parts, body in parts.last == "children" ? Self.itemGone : try refusing?(method, parts, body) }
        await #expect(throws: DriveAPIError.self) { _ = try await vault.list(server.a) }
        #expect(await vault.driveRefusals > before)
        #expect(disk.workspaces().isEmpty && disk.document("workspace:\(server.session.userId)") == nil)
    }

    /*
     * A file deleted on disk, of which the server says that no such file exists. Fails if one that is still there counts as
     * deleted, since it would be on the server and never on this device again; or if one that is really gone is asked to be
     * deleted for ever.
     */
    @Test func aDeletionIsDoneOnlyWhenTheFileIsGone() async throws {
        let drive = try await openable()
        answers(drive, refusedBy: nil)
        let server = drive.feed.drive
        let vault = try await launched(drive)
        for folder in [server.a, server.b] { _ = try await vault.listChildren(of: folder) }
        let other = try await launched(drive)
        for folder in [server.root, server.b] { _ = try await other.listChildren(of: folder) }
        try await other.trash(server.g)
        let served = server.intercept
        server.intercept = { method, parts, body in method == "POST" && parts.last == "trash" ? Self.itemGone : try served?(method, parts, body) }
        do {
            try await vault.trashFromDisk(server.f, withContents: true)
            Issue.record("said to be deleted")
        } catch { #expect(!DiskSaver<Vault>.gone(error)) }
        try await vault.trashFromDisk(server.g, withContents: true)
    }

    /*
     * An extension that just started knows only the folder a file was last in. Another device moved the file since, or that
     * folder's listing leaves it out. Fails if the system hears that the file is gone, which takes it off the disk, or if it
     * never hears so of one that is in the trash.
     */
    @Test func aFileMissingFromItsLastFolderIsntGone() async throws {
        let drive = try await openable()
        answers(drive, refusedBy: nil)
        let server = drive.feed.drive
        // As the extension answers for one item, by a process that has met nothing yet.
        func gone(lastIn folder: String) async throws -> Bool {
            let vault = try await launched(drive)
            await vault.rememberParent(server.f, parent: folder)
            do { _ = try await vault.resolve(server.f) } catch { return DiskSaver<Vault>.gone(await vault.verdict(of: error, on: server.f)) }
            throw Unexpected()
        }
        #expect(try await !gone(lastIn: server.root))
        // The listing leaves it out, and the feed says it is in there.
        server.trashed.insert(server.f)
        #expect(try await !gone(lastIn: server.a))
        drive.feed.trash(server.f, at: 9)
        #expect(try await gone(lastIn: server.a))
    }

    /*
     * A file changed, and its folder can't be listed, twice, while the change feed answers in between. Fails if anything but
     * the server's own word that the folder is gone takes the file out of the location: the feed has moved on by then, so it
     * would stay away. Or if that word, said twice, never does, as the location would ask for ever.
     */
    @Test(arguments: ["gone", "refused", "no words", "other words", "busy", "no answer"]) func onlyTheServersWordTakesAFileFromTheLocation(_ answer: String) async throws {
        let drive = try await openable()
        answers(drive, refusedBy: nil)
        let (feed, server) = (drive.feed, drive.feed.drive)
        let vault = try await launched(drive)
        let served = server.intercept
        server.intercept = { method, parts, body in
            guard parts.last == "children", parts.contains(server.a) else { return try served?(method, parts, body) }
            switch answer {
            case "no words": return (404, ["error": "nothing here"])
            case "other words": return (404, ["message": "Not found.", "code": "not-found"])
            case "busy": return (503, ["message": "Busy."])
            case "no answer": throw URLError(.networkConnectionLost)
            case "refused": feed.refusal = 404
            default: break
            }
            return Self.itemGone
        }
        for time in 1 ... 3 {
            feed.refusal = nil
            let changes = try? await vault.changes(since: 0)
            if answer == "gone", time > 1 { #expect(changes?.deleted.contains(server.f) == true) } else { #expect(changes == nil, "\(time)") }
            if answer == "gone", time == 2 { return }
        }
        feed.refusal = nil
        server.intercept = served
        let changes = try #require(try await vault.changes(since: 0))
        #expect(changes.updated.contains { $0.id == server.f } && !changes.deleted.contains(server.f))
    }

    /* How the server answers for the drive from here on: whole, or refusing it as `refusedBy` says. */
    func answers(_ drive: Granted, refusedBy: String?) {
        drive.feed.refusal = refusedBy == "feed" ? 404 : nil
        drive.feed.drive.intercept = { method, parts, _ in
            guard method == "GET", parts.last == "workspace" else { return nil }
            if refusedBy == "workspace" { return FeedServer.noDrive }
            var view = try JSONSerialization.jsonObject(with: JSONEncoder().encode(drive.current)) as? [String: Any] ?? [:]
            if refusedBy == "no key" { view["grant"] = NSNull() }
            return (200, view)
        }
    }

    /* No network from here on. */
    private func outOfReach(_ drive: Granted) {
        drive.feed.refusal = nil
        drive.feed.failing = Set(1 ... 80)
        drive.feed.drive.intercept = { method, parts, _ in
            guard method == "GET", parts.last == "workspace" else { return nil }
            throw URLError(.notConnectedToInternet)
        }
    }

    /*
     * A 403 or 404 that isn't the server's own answer about the drive: a hotel's sign-in page, a proxy's JSON, a server
     * without the route; and a 200 that is no workspace, or one that doesn't say whether this account has a key. It is no
     * answer, to the workspace or to the feed: the copy goes on answering, now and at the next launch. Fails if any refusal but
     * the server's own takes someone's offline drive away.
     */
    @Test(arguments: [(403, #"["Sign in to the Wi-Fi"]"#), (403, #"{"message":"Forbidden"}"#), (403, #"{"message":"No.","code":"AccessDenied"}"#), (404, #"{"message":"Not found."}"#),
                      (200, "[]"), (200, #"{"workspaceId":"w","changeSeq":6,"root":null}"#)])
    func aRefusalThatIsNotTheServersLeavesTheCopy(status: Int, body: String) async throws {
        let answer = try JSONSerialization.jsonObject(with: Data(body.utf8))
        let drive = try await openable()
        let server = drive.feed.drive
        server.intercept = { method, parts, _ in
            guard method == "GET", parts.last == "workspace" else { return nil }
            return (status, answer)
        }
        drive.feed.foreignRefusal = (status, Data(body.utf8))
        for start in ["this launch", "the next"] {
            let vault = try await launched(drive)
            await vault.openCatalogue()
            await vault.workspaceRead()
            #expect(await !vault.buildCatalogue(), "\(start): the feed wasn't read")
            #expect(await !vault.takeCatalogueWithdrawn(), "\(start): withdrawn on a proxy's word")
            #expect(await vault.contentsFromDevice(of: server.root)?.items.isEmpty == false, "\(start): the copy no longer lists")
            // As Files and Finder ask, in a process of their own.
            _ = try? await vault.changes(since: 0)
        }
    }

    static func view(_ server: FakeDrive, _ grant: WorkspaceGrant) -> WorkspaceView {
        WorkspaceView(workspaceId: server.workspace, changeSeq: 6,
                      grant: GrantView(version: grant.version, workspaceId: grant.workspaceId, keyVersion: grant.keyVersion,
                                       workspaceKeyVersion: grant.workspaceKeyVersion, wrappingSalt: grant.wrappingSalt,
                                       wrappingNonce: grant.wrappingNonce, encryptedKey: grant.encryptedKey),
                      root: server.nodes[server.root])
    }
}
}

extension Vault {
    /* The mirror's file didn't open as this vault was made; `again` says whether it does now. */
    func mirrorDidNotOpen(_ again: @escaping @Sendable () -> Mirror?) { (mirror, mirrorOnDisk) = (nil, again) }

    /* As the end of a key change made here leaves the rows of its folder. */
    func dropAllRows(in workspaceId: String) {
        for id in opened.values(in: workspaceId).keys { opened[NodeRef(workspaceId: workspaceId, nodeId: id)] = nil }
    }

    func useMirror(_ mirror: Mirror, page: Int) {
        self.mirror = mirror
        feedPage = page
    }

    /* For a test that saves over a file: what its record is owed is noted in the mirror, and nothing lands without. */
    func useMirrorOfItsOwn() throws {
        mirror = try #require(Mirror(url: AppGroup.temporary.appendingPathComponent("mirror-\(UUID().uuidString).sqlite")))
    }

    func mirroredIds(_ workspaceId: String) -> Set<String> {
        Set(mirror?.shapes(workspaceId)?.rows.filter { $0.kind != .gone }.map(\.id) ?? [])
    }

    func pickRecent(_ count: Int) { recentPick = count }
    func openAway(from rows: Int) { openAwayFrom = rows }
    func heldKey(_ id: String) -> Data? { nodeKeys[NodeRef(workspaceId: workspace?.workspaceId ?? "", nodeId: id)] }
    func setWhileOpeningAway(_ hook: (@Sendable () async -> Void)?) { whileOpeningAway = hook }
    func workspaceRead() async { await confirmingWorkspace?.value }
}

/* What a test's hook saw, in order: kept across the threads the hook runs on. */
final class HookLog<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var held: [T] = []
    func add(_ value: T) { lock.withLock { held.append(value) } }
    var all: [T] { lock.withLock { held } }
}

extension NodeView {
    /* The same row, at another change. */
    func sequenced(_ changeSeq: Int) -> NodeView {
        var node = NodeView(id: id, workspaceId: workspaceId, parentId: parentId, kind: kind, keyEpoch: keyEpoch, parentKeyEpoch: parentKeyEpoch,
                            keyEnvelope: keyEnvelope, metadataVersion: metadataVersion, metadataEnvelope: metadataEnvelope,
                            currentVersion: currentVersion, trashedAt: trashedAt, changeSeq: changeSeq, createdAt: createdAt, updatedAt: updatedAt)
        node.envelopeSuite = envelopeSuite
        node.metadataSigner = metadataSigner
        node.metadataSignature = metadataSignature
        node.metadataRekey = metadataRekey
        return node
    }

    /* The same row, as the server last changed it at `updatedAt`. */
    func stamped(_ updatedAt: String) -> NodeView {
        var node = NodeView(id: id, workspaceId: workspaceId, parentId: parentId, kind: kind, keyEpoch: keyEpoch, parentKeyEpoch: parentKeyEpoch,
                            keyEnvelope: keyEnvelope, metadataVersion: metadataVersion, metadataEnvelope: metadataEnvelope,
                            currentVersion: currentVersion, trashedAt: trashedAt, changeSeq: changeSeq, createdAt: createdAt, updatedAt: updatedAt)
        node.envelopeSuite = envelopeSuite
        node.metadataSigner = metadataSigner
        node.metadataSignature = metadataSignature
        node.metadataRekey = metadataRekey
        return node
    }
}

/*
 * The change feed of FakeDrive's five nodes (root ─ A ─ F, root ─ B ─ G), as the server pages it:
 * every live node once, at the sequence it last changed, and `resync` for any cursor above zero
 * below the tombstones it dropped. Everything else goes to FakeDrive.
 */
final class FeedServer: @unchecked Sendable {
    nonisolated(unsafe) static var current: FeedServer?
    static var configuration: URLSessionConfiguration {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [FeedServerProtocol.self]
        return configuration
    }

    let drive: FakeDrive
    private let lock = NSLock()
    private var seqs: [String: Int]
    /* Nodes deleted for good whose tombstones the feed still has, at the sequence each was made. */
    private var buried: [String: Int] = [:]
    var dropped = 0
    /* The `since` of every feed request, in order. */
    var asked: [Int] = []
    /* Feed requests (counted from 1) that fail as a dropped connection would. */
    var failing: Set<Int> = []
    /* Nodes not in the feed yet; and nodes the next request leaves out, as a page this device missed. */
    private var hidden: Set<String> = []
    var hideOnce: Set<String> = []
    private var holding: (number: Int, gate: Held)?
    /* Each part an upload sends to the store waits on this, when set, off the loading thread (`Held`). */
    var partHold: Held?
    /* The next answer to a read whose path ends so (`hold(answerTo:)`). */
    private var answerHolds: [String: Held] = [:]
    /* Every feed request refused (404), or answered as a server from before pages said where the feed stands. */
    var refusing: Bool {
        get { refusal != nil }
        set { refusal = newValue ? 404 : nil }
    }
    /* The status every feed request is refused with, when set. */
    var refusal: Int?
    /* What something in front of the server answers every feed request with, when set. */
    var foreignRefusal: (status: Int, body: Data)?
    /* The server's own answer when this account has no drive (packages/drive/src/server.ts, workspace). */
    static var noDrive: (Int, Any) { (404, ["message": "Finish account setup to open Drive.", "code": "not-found"]) }
    var outdated = false
    /* After this many requests every one fails: a pull that loops ends in an error, not a hung suite. */
    var cap = 40

    init(sibling: Bool = false, workspaceKey: ((_ userId: String, _ workspace: String) throws -> Data)? = nil) throws {
        drive = try FakeDrive(sibling: sibling, workspaceKey: workspaceKey)
        seqs = [drive.root: 1, drive.a: 2, drive.b: 3, drive.f: 5, drive.g: 6]
        if sibling { seqs[drive.f2] = 7 }
    }

    /* Every live node the feed serves. */
    var all: Set<String> { lock.withLock { Set(seqs.keys).subtracting(hidden) } }

    func purge(_ id: String, tombstone: Int) { lock.withLock { seqs[id] = nil; dropped = tombstone } }
    /* `id` deleted for good, its tombstone in the feed; what was inside is still served, as until the server's purge reaches it. */
    func bury(_ id: String, at seq: Int) { lock.withLock { seqs[id] = nil; buried[id] = seq; hidden.remove(id) } }
    /* `id` changed at `seq` to a name record nobody can open, as a changed client with the right key could leave it. */
    func damage(_ id: String, at seq: Int) { lock.withLock { drive.damage(id); seqs[id] = seq } }
    func trash(_ id: String, at seq: Int) { lock.withLock { drive.nodes[id] = drive.nodes[id]!.with(trashedAt: "2026-12-01T00:00:00.000Z"); seqs[id] = seq } }
    func hide(_ ids: Set<String>) { lock.withLock { hidden.formUnion(ids) } }
    func show(_ id: String, at seq: Int) { lock.withLock { hidden.remove(id); seqs[id] = seq } }

    final class Held: @unchecked Sendable {
        private let came = DispatchSemaphore(value: 0)
        private let gate = DispatchSemaphore(value: 0)
        /* The answer goes back once released, off the loading thread, so the session's other requests go on meanwhile. */
        func arrive(then deliver: @escaping @Sendable () -> Void) {
            came.signal()
            DispatchQueue.global().async { self.gate.wait(); deliver() }
        }
        /* A request that never comes fails the test that waits for it, rather than hold up the whole run. */
        func arrived(sourceLocation: SourceLocation = #_sourceLocation) async {
            let came = await withCheckedContinuation { done in
                DispatchQueue.global().async { done.resume(returning: self.came.wait(timeout: .now() + 60) == .success) }
            }
            if !came { Issue.record("the request never came", sourceLocation: sourceLocation) }
        }
        func release() { gate.signal() }
    }

    func hold(request number: Int) -> Held {
        let held = Held()
        lock.withLock { holding = (number, held) }
        return held
    }

    /* The next answer to a read whose path ends in `name` (`workspace`, `children`) waits until it is released, made before it waits. */
    func hold(answerTo name: String) -> Held {
        let held = Held()
        lock.withLock { answerHolds[name] = held }
        return held
    }
    func heldAnswer(to name: String) -> Held? { lock.withLock { answerHolds.removeValue(forKey: name) } }

    /* The page for `since`, and the hold it waits on before going back, if any; nil fails the request. */
    func page(_ url: URL) throws -> (Any, Held?)? {
        lock.lock()
        defer { lock.unlock() }
        let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let since = Int(items.first { $0.name == "since" }?.value ?? "0") ?? 0
        let limit = Int(items.first { $0.name == "limit" }?.value ?? "500") ?? 500
        asked.append(since)
        let number = asked.count
        if failing.contains(number) || number > cap { return nil }
        let left = hidden.union(hideOnce)
        hideOnce = []
        let after = seqs.merging(buried) { _, tombstone in tombstone }.filter { !left.contains($0.key) && $0.value > since }.sorted { $0.value < $1.value }
        let served = after.prefix(limit)
        var changes: [[String: Any]] = []
        for (id, seq) in served {
            if buried[id] != nil {
                changes.append(["kind": "tombstone", "changeSeq": seq, "nodeId": id, "parentId": NSNull()])
                continue
            }
            var node = try JSONSerialization.jsonObject(with: JSONEncoder().encode(drive.nodes[id]!)) as! [String: Any]
            node["changeSeq"] = seq
            // As the server sends them: never left out, null when there is none (the crate refuses a row without them).
            for key in ["parentId", "trashedAt"] where node[key] == nil { node[key] = NSNull() }
            changes.append(["kind": "node", "changeSeq": seq, "node": node])
        }
        // The newest change there ever was, a deletion no longer in the feed too: where the last page ends.
        // What isn't in the feed yet doesn't exist yet: no change of it counts.
        let made = seqs.filter { !hidden.contains($0.key) }
        let head = max(since, made.values.max() ?? 0, buried.values.max() ?? 0, dropped)
        let more = after.count > limit
        var reply: [String: Any] = [
            "changes": changes,
            "nextCursor": more ? served.last!.value : head,
            "hasMore": more,
            "resync": since > 0 && since < dropped,
            "head": head,
            "droppedThrough": dropped,
        ]
        if outdated { (reply["head"], reply["droppedThrough"]) = (nil, nil) }
        let held = holding?.number == number ? holding?.gate : nil
        return (reply, held)
    }
}

class FeedServerProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let parts = (request.url?.path ?? "").split(separator: "/").map(String.init)
        do {
            if parts.count == 5, parts[2] == "workspaces", parts[4] == "changes", let feed = FeedServer.current {
                if let foreign = feed.foreignRefusal { return deliver(foreign.status, foreign.body) }
                if let status = feed.refusal { return deliver(status, try JSONSerialization.data(withJSONObject: ["message": "refused \(status)", "code": status == 404 ? "not-found" : status == 403 ? "forbidden" : "unsupported"])) }
                guard let (page, held) = try feed.page(request.url!) else { throw URLError(.networkConnectionLost) }
                let data = try JSONSerialization.data(withJSONObject: page)
                if let held {
                    nonisolated(unsafe) let me = self
                    held.arrive { me.deliver(200, data) }
                } else {
                    deliver(200, data)
                }
            } else {
                guard let server = FakeDrive.current else { throw URLError(.cannotConnectToHost) }
                // URLSession hands a protocol the body as a stream: read whole, as FakeDriveProtocol does.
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
                let (status, reply) = try server.answer(request, body: body)
                let data = try JSONSerialization.data(withJSONObject: reply)
                let hold = request.httpMethod == "PUT" && parts.first == "store" ? FeedServer.current?.partHold
                    : request.httpMethod == "GET" ? parts.last.flatMap { FeedServer.current?.heldAnswer(to: $0) } : nil
                if let held = hold {
                    nonisolated(unsafe) let me = self
                    held.arrive { me.deliver(status, data) }
                } else {
                    deliver(status, data)
                }
            }
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    private func deliver(_ status: Int, _ data: Data) {
        // A part's PUT answers with the ETag completion needs, as FakeDriveProtocol's does.
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
                                       headerFields: ["Content-Type": "application/json", "ETag": "\"part\""])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

extension Mirror {
    func putDocument(_ key: String, _ json: Data, gate: FamilyCopyGate) throws { try changeDocument(key, gate: gate) { _ in json } }
}
