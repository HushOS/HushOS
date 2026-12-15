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
        #expect(FolderRelist.after([], shown: shown, withdrawn: ["g", "h"]) == ["g", "h"])
        #expect(FolderRelist.after(["f"], shown: shown, withdrawn: ["g"]) == ["a", "g"])
        #expect(FolderRelist.after(["root"], shown: shown, withdrawn: []) == ["root"])
        #expect(FolderRelist.after([], shown: shown, withdrawn: []).isEmpty)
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
        owed.interrupted("m", shown: false)
        owed.interrupted("a", shown: true)
        let shown = ["a": ["m"]]
        #expect(FolderRelist.after([], shown: shown, withdrawn: owed.ids) == ["m"])
        let offline = owed.failed("m", DriveAPIError.transport("offline"))
        #expect(!offline)
        let unknown = owed.answered("m", standing: .absent)
        #expect(unknown == .wait)
        #expect(FolderRelist.after([], shown: shown, withdrawn: owed.ids) == ["m"])
        let live = owed.answered("m", standing: .live(opened("m", parent: "a")))
        #expect(live == .show)
        owed.listed("m")
        #expect(FolderRelist.after([], shown: ["a": ["m"], "m": []], withdrawn: owed.ids).isEmpty)
        // Found trashed or gone instead: nothing is owed for it either.
        owed.interrupted("n", shown: false)
        let trashed = owed.failed("n", DriveAPIError.trashed("in the trash"))
        #expect(trashed)
        #expect(owed.isEmpty)
    }
}
