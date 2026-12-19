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
        #expect(FolderRelist.after([], shown: shown, owed: owed("g", "h")).ids == ["g", "h"])
        #expect(FolderRelist.after(["f"], shown: shown, owed: owed("g")).ids == ["a", "g"])
        #expect(FolderRelist.after(["root"], shown: shown, owed: owed()).ids == ["root"])
        #expect(FolderRelist.after([], shown: shown, owed: owed()).ids.isEmpty)
    }

    /*
     * The Move picker went into M, and the session was suspended before M's first listing answered: nothing of M was on screen,
     * so no withdrawal took it away, and the picker's task runs again only when its folder changes. The suspension lifted and
     * the pull after it changed nothing: M is listed then, and stays owed through an offline try and a listing that can't yet
     * say where M stands, until one is shown. A folder on screen whose listing stopped too keeps its rows and is owed nothing.
     * Fails if a first listing the session stopped is owed nothing (the picker spun for good).
     */
    @Test func aFirstListingTheSessionStoppedIsListedOnceItIsBack() {
        var owed = OwedListings()
        var order = ListingOrder()
        owed.interrupted("m", shown: false)
        owed.interrupted("a", shown: true)
        let shown = ["a": ["m"]]
        #expect(FolderRelist.after([], shown: shown, owed: owed).ids == ["m"])
        let offline = owed.failed("m", DriveAPIError.transport("offline"), ticket: order.begin(), in: &order)
        #expect(!offline)
        let unknown = owed.answered("m", standing: .absent, ticket: order.begin(), in: &order)
        #expect(unknown == .wait)
        #expect(FolderRelist.after([], shown: shown, owed: owed).ids == ["m"])
        let live = owed.answered("m", standing: .live(opened("m", parent: "a")), ticket: order.begin(), in: &order)
        #expect(live == .show)
        owed.listed("m")
        #expect(FolderRelist.after([], shown: ["a": ["m"], "m": []], owed: owed).ids.isEmpty)
        // Found trashed or gone instead: nothing is owed for it either.
        owed.interrupted("n", shown: false)
        let trashed = owed.failed("n", DriveAPIError.trashed("in the trash"), ticket: order.begin(), in: &order)
        #expect(trashed)
        #expect(owed.isEmpty)
    }

    /*
     * The Move picker's own listing of M is still out when a pull finds M trashed (or gone) elsewhere and the picker leaves
     * it. The older listing lands after, and shows nothing. Fails if what it read before the trash is put back, and a trashed
     * folder is offered to move into again.
     */
    @Test(arguments: [true, false]) func aListingBegunBeforeAFolderWasFoundTrashedShowsNothing(answered: Bool) {
        var owed = OwedListings()
        var order = ListingOrder()
        owed.withdrawn("m")
        let older = order.begin()
        let pull = order.begin()
        if answered {
            let answer = owed.answered("m", standing: .held, ticket: pull, in: &order)
            #expect(answer == .gone)
        } else {
            let gone = owed.failed("m", DriveAPIError.notFound("gone"), ticket: pull, in: &order)
            #expect(gone)
        }
        let shows = order.admits(older, of: "m")
        #expect(!shows)
        // Restored since, and listed again: that one shows.
        let later = order.begin()
        let restored = order.admits(later, of: "m")
        #expect(restored)
    }

    /*
     * Two pulls list the owed folder M at once, and M is in the trash. The first lets go of it; the second's listing, which
     * answers after, is still held to where M stands. Fails if it is taken for an ordinary folder's once nothing is owed, and
     * what the trashed folder holds is shown.
     */
    @Test func aSecondPullListingAnOwedFolderStillAsksWhereItStands() {
        var owed = OwedListings()
        var order = ListingOrder()
        owed.withdrawn("m")
        let first = FolderRelist.after([], shown: [:], owed: owed)
        let second = FolderRelist.after(["f"], shown: ["a": ["f"]], owed: owed)
        #expect(first.owes("m"))
        let answer = owed.answered("m", standing: .held, ticket: order.begin(), in: &order)
        #expect(answer == .gone && owed.isEmpty)
        #expect(second.owes("m"))
        #expect(!second.owes("a"))
    }
}
