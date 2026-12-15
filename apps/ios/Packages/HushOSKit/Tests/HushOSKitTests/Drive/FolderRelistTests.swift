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
}
