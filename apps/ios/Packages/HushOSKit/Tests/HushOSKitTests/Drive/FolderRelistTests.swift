import Foundation
import Testing
@testable import HushOSKit

/* Which folders a pull lists again (`FolderRelist`), as DriveStore.pull asks after the server answers. */
@Suite struct FolderRelistTests {
    /*
     * A withdrawal of the catalogue took the Move picker's folder and another folder's list off the screens; the session route
     * lifted the suspension, and the pull after it changed nothing. Both are listed again, however little changed, and a
     * folder still shown that nothing touched is not; a change lists the folder that holds it. Fails if only the touched
     * folders on screen are listed (the Move picker stayed on its spinner, the folder empty).
     */
    @Test func aWithdrawnFolderIsListedAgainEvenWhenNothingChanged() {
        let shown = ["root": ["a", "b"], "a": ["f"]]
        func owed(_ ids: String...) -> OwedListings { ids.reduce(into: OwedListings()) { $0.withdrawn($1) } }
        #expect(FolderRelist.after([], shown: shown, owed: owed("g", "h"), drive: { _ in nil }).map(\.id).sorted() == ["g", "h"])
        #expect(FolderRelist.after(["f"], shown: shown, owed: owed("g"), drive: { _ in nil }).map(\.id).sorted() == ["a", "g"])
        #expect(FolderRelist.after(["root"], shown: shown, owed: owed(), drive: { _ in nil }).map(\.id) == ["root"])
        #expect(FolderRelist.after([], shown: shown, owed: owed(), drive: { _ in nil }).map(\.id).isEmpty)
    }

    /*
     * The Move picker went into M, and the session was suspended before M's first listing answered: nothing of M was on screen,
     * so no withdrawal took it away, and the picker's task runs again only when its folder changes. The suspension lifted and
     * the pull after it changed nothing: M is listed then, and stays owed through an offline try and a listing that can't yet
     * say where M stands, until one is shown. A folder on screen whose listing stopped too keeps its rows and is owed nothing.
     * Fails if a first listing the session stopped is owed nothing (the picker spun for good).
     */
    @Test func aFirstListingTheSessionStoppedIsListedOnceItIsBack() throws {
        var owed = OwedListings()
        var order = ListingOrder()
        owed.interrupted("m", shown: false)
        owed.interrupted("a", shown: true)
        let shown = ["a": ["m"]]
        #expect(FolderRelist.after([], shown: shown, owed: owed, drive: { _ in nil }).map(\.id) == ["m"])
        let folder = try #require(FolderRelist.after([], shown: shown, owed: owed, drive: { _ in nil }).first)
        let offline = owed.answered(folder, .wait, ticket: order.begin(), in: &order)
        #expect(offline == nil)
        #expect(FolderRelist.after([], shown: shown, owed: owed, drive: { _ in nil }).map(\.id) == ["m"])
        let live = owed.answered(folder, .listed(FolderContents(items: [opened("x", parent: "m")])), ticket: order.begin(), in: &order)
        #expect(live?.items.map(\.id) == ["x"])
        owed.listed("m")
        #expect(FolderRelist.after([], shown: ["a": ["m"], "m": []], owed: owed, drive: { _ in nil }).isEmpty)
    }

    /*
     * The Move picker's own listing of M is still out when a pull finds M trashed (or gone) elsewhere and the picker leaves
     * it. The older listing lands after, and shows nothing. Fails if what it read before the trash is put back, and a trashed
     * folder is offered to move into again.
     */
    @Test func aListingBegunBeforeAFolderWasFoundTrashedShowsNothing() throws {
        var owed = OwedListings()
        var order = ListingOrder()
        owed.withdrawn("m")
        let older = order.begin()
        let pull = order.begin()
        let folder = try #require(FolderRelist.after([], shown: [:], owed: owed, drive: { _ in nil }).first)
        let shown = owed.answered(folder, .gone, ticket: pull, in: &order)
        #expect(shown == nil && owed.isEmpty)
        let shows = order.admits(older, of: "m")
        #expect(!shows)
        // Restored since, and listed again: that one shows.
        let later = order.begin()
        let restored = order.admits(later, of: "m")
        #expect(restored)
    }

    /*
     * The drive a folder is in: its rows say, or a family's top folder, its own row, or the share whose top it is, which is in
     * no listing here. Fails if the top of a share is asked for in one's own drive.
     */
    @Test func theDriveOfAFolderIsWhatIsDrawnOfItSays() throws {
        let top = opened("top", parent: "theirs", workspace: "maya")
        let mounts = [MoveRecoveryTests.mount(top)]
        func drive(_ id: String, child: Opened? = nil, row: Opened? = nil) -> String? { FolderDrive.of(id, child: child, families: [], row: row, mounts: mounts) }
        #expect(drive("top") == "maya")
        #expect(drive("top", child: opened("x", parent: "top", workspace: "maya")) == "maya")
        #expect(drive("mine", row: opened("mine", workspace: "own")) == "own")
        #expect(drive("below") == nil)
    }

    /* A folder picked for Maya's, while one's own of the same id is on screen. Fails if hers is drawn over it, or where nothing is drawn yet isn't. */
    @Test func aListIsNeverDrawnOverAnotherDrives() {
        #expect(!FolderDrive.shows("maya", over: "own") && FolderDrive.shows("maya", over: "Maya"))
        #expect(FolderDrive.shows("maya", over: nil) && FolderDrive.shows(nil, over: "own"))
    }
}

extension OnFakeDrive {
/* `Vault.relist`: what a pull does with each folder it lists again, against the fake drive. */
@Suite struct RelistTests {
    /*
     * Two pulls list the owed folder A at once, and A was trashed on another device. The first lets go of it; the second,
     * planned while it was still owed, finds it gone too, though nothing is owed by then and the catalogue still lists what A
     * holds. Fails if that listing is taken for an ordinary folder's, and what is in the trash is shown.
     */
    @Test func aSecondPullListingAnOwedFolderStillAsksWhereItStands() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await CatalogueFeedTests().vault(feed)
        #expect(await vault.buildCatalogue())
        var owed = OwedListings()
        var order = ListingOrder()
        owed.withdrawn(server.a)
        owed.withdrawn(server.b)
        feed.trash(server.a, at: 7)
        _ = try await vault.sync()
        let first = FolderRelist.after([], shown: [:], owed: owed, drive: { _ in server.workspace })
        let second = FolderRelist.after([server.f], shown: [server.root: [server.f]], owed: owed, drive: { _ in server.workspace })
        #expect(try await vault.contents(of: server.a).items.map(\.id) == [server.f])
        for plan in [first, second] {
            for folder in plan where folder.id != server.root {
                let found = await vault.relist(folder)
                let shown = owed.answered(folder, found, ticket: order.begin(), in: &order)
                #expect(shown?.items.map(\.id) == (folder.id == server.a ? nil : [server.g]))
            }
        }
        #expect(owed.ids == [server.b])
    }

    /*
     * The server refuses the drive while A and B are open, and A is trashed on another device before it serves the drive again.
     * The listings the refusal stopped are owed, and the pull that answers puts B back and finds A gone, though the catalogue
     * lists what A holds. Fails if either stays unlisted, or if a folder in the trash is shown, to be moved into again.
     */
    @Test func aRefusedDrivesFoldersComeBackOnlyWhereTheyStillLive() async throws {
        let suite = CatalogueFeedTests()
        let drive = try await suite.openable()
        let (feed, server) = (drive.feed, drive.feed.drive)
        suite.answers(drive, refusedBy: nil)
        let vault = try await suite.launched(drive)
        #expect(await vault.buildCatalogue())
        suite.answers(drive, refusedBy: "feed")
        let refused = await #expect(throws: DriveAPIError.self) { try await vault.sync() }
        #expect(DriveAPIError.refusesDrive(try #require(refused)))
        var owed = OwedListings()
        var order = ListingOrder()
        for id in [server.a, server.b] { owed.interrupted(id, shown: false) }
        feed.trash(server.a, at: 7)
        suite.answers(drive, refusedBy: nil)
        _ = try #require(try await vault.sync())
        #expect(try await vault.contents(of: server.a).items.map(\.id) == [server.f])
        var shown: [String: [String]] = [:]
        for folder in FolderRelist.after([], shown: [:], owed: owed, drive: { _ in server.workspace }) {
            shown[folder.id] = owed.answered(folder, await vault.relist(folder), ticket: order.begin(), in: &order)?.items.map(\.id)
        }
        #expect(shown == [server.b: [server.g]])
        #expect(owed.ids == [server.b])
    }

    /*
     * The drive goes between a pull and the read of its tags, which hears the refusal first. Fails if it is passed on as the
     * server's own sentence, which the screens put in an alert, rather than as the drive's.
     */
    @Test func aRefusalTheTagsHearFirstIsTheDrives() async throws {
        let suite = CatalogueFeedTests()
        let drive = try await suite.openable()
        let server = drive.feed.drive
        suite.answers(drive, refusedBy: nil)
        let vault = try await suite.launched(drive)
        #expect(await vault.buildCatalogue())
        let served = server.intercept
        server.intercept = { method, parts, body in
            if parts.contains("documents") { return (404, ["message": "This workspace does not exist.", "code": "not-found"]) }
            return try served?(method, parts, body)
        }
        let refused = await #expect(throws: DriveAPIError.self) { try await vault.tags() }
        #expect(DriveAPIError.refusesDrive(try #require(refused)))
    }

    /*
     * Something in front of the server answers for the tags with a 404 of its own. Fails if that is taken for the server
     * refusing the drive, which empties the Trash and takes every list off the screens.
     */
    @Test func aProxysPageIsNoRefusalOfTheDrive() async throws {
        let suite = CatalogueFeedTests()
        let drive = try await suite.openable()
        let server = drive.feed.drive
        suite.answers(drive, refusedBy: nil)
        let vault = try await suite.launched(drive)
        #expect(await vault.buildCatalogue())
        let served = server.intercept
        var asked = false
        server.intercept = { method, parts, body in
            if parts.contains("documents") { asked = true; return (404, ["message": "Not Found"]) }
            return try served?(method, parts, body)
        }
        do { _ = try await vault.tags() } catch { #expect(!DriveAPIError.refusesDrive(error)) }
        #expect(asked)
    }

    /*
     * A folder inside a share, whose row no screen has, is owed its first listing. The screens can't say its drive; the vault,
     * which opened it through the share, can: listed there, and shown. Out of reach it stays owed. Fails if it is looked for
     * in one's own drive, where it never is, and listed at every pull for good.
     */
    @Test func aFolderInAShareNoScreenHasIsPutBack() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        FakeDrive.current = server
        FeedServer.current = feed
        // Someone else's phone, whose own drive is another.
        let vault = Vault(api: DriveAPI(session: server.session, configuration: FeedServer.configuration), session: server.session, account: CopyEpoch())
        let mine = UUID().uuidString.lowercased()
        await vault.adopt(workspace: WorkspaceView(workspaceId: mine, changeSeq: nil, grant: nil, root: nil), key: try randomBytes(length: 32))
        let owner = try await CatalogueFeedTests().vault(feed)
        _ = try await owner.listChildren(of: server.root)
        let shared = try #require(await owner.openedItem(server.b))
        _ = try await vault.adopt(shared.node, nodeKey: try #require(await owner.heldKey(server.b)), metadata: shared.metadata, in: server.workspace)
        var owed = OwedListings()
        var order = ListingOrder()
        owed.interrupted(server.b, shown: false)
        let folder = try #require(FolderRelist.after([], shown: [:], owed: owed, drive: { _ in nil }).first)
        server.intercept = { _, _, _ in throw URLError(.networkConnectionLost) }
        let offline = owed.answered(folder, await vault.relist(folder), ticket: order.begin(), in: &order)
        #expect(offline == nil && owed.ids == [server.b])
        server.intercept = nil
        let found = await vault.relist(folder)
        let shown = owed.answered(folder, found, ticket: order.begin(), in: &order)
        #expect(shown?.items.map(\.id) == [server.g])
    }
}
}
