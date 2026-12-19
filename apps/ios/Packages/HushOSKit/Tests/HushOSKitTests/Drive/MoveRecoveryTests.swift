import Foundation
import Testing
@testable import HushOSKit

/* Where the Move picker goes from a folder found unavailable (`MoveRecovery`), as its `leaveUnavailable` asks. */
@Suite struct MoveRecoveryTests {
    /*
     * Items in someone's share S move within S only, and the crumbs there stop at S. S itself found unavailable stays said
     * (nothing above it the move can use); a folder in S whose row isn't known goes to S; with S not known either it stays.
     * One's own files go up the crumbs, then to Files, and Files stays. Fails if a share's recovery falls back to one's own
     * Files (the picker offered folders the move can't go to).
     */
    @Test func insideAShareTheRecoveryNeverLeavesTheShare() {
        #expect(MoveRecovery.from("s", trail: ["s"], filesRoot: "root", inShare: true, shareRoot: "s") == nil)
        #expect(MoveRecovery.from("x", trail: [], filesRoot: "root", inShare: true, shareRoot: "s") == "s")
        #expect(MoveRecovery.from("x", trail: [], filesRoot: "root", inShare: true, shareRoot: nil) == nil)
        #expect(MoveRecovery.from("y", trail: ["s", "x", "y"], filesRoot: "root", inShare: true, shareRoot: "s") == "x")

        #expect(MoveRecovery.from("y", trail: ["root", "x", "y"], filesRoot: "root", inShare: false, shareRoot: nil) == "x")
        #expect(MoveRecovery.from("y", trail: [], filesRoot: "root", inShare: false, shareRoot: nil) == "root")
        #expect(MoveRecovery.from("family", trail: ["root", "family"], filesRoot: "root", inShare: false, shareRoot: nil) == "root")
        #expect(MoveRecovery.from("root", trail: ["root"], filesRoot: "root", inShare: false, shareRoot: nil) == nil)
    }

    static func mount(_ root: Opened) -> ShareMount {
        ShareMount(share: SharedWithMeView(id: "share-" + root.id, workspaceId: root.node.workspaceId, role: "editor", keyEpoch: 1, shareEnvelope: "",
                                           prevShareEnvelope: nil, prevKeyEpoch: nil, createdAt: "",
                                           granter: .init(id: "maya", name: "Maya", email: "", encryptionPublicKey: ""), node: root.node),
                   root: root, error: nil)
    }

    /*
     * A file shared by itself, with edit rights: its folder in its owner's drive doesn't list here, and there is nowhere else
     * for it to go. Inside a shared folder it may move within that folder. Fails if the picker takes the file for a folder and
     * offers to move it into itself.
     */
    @Test func aFileSharedByItselfIsInNoSharedFolder() {
        let folder = opened("s", parent: "theirs")
        let alone = opened("alone", parent: "elsewhere", version: "v1")
        let inside = opened("deep", parent: "sub", version: "v2")
        let mounts = [Self.mount(folder), Self.mount(alone), Self.mount(inside)]
        let parents = ["sub": "s", "s": "theirs"]
        #expect(mounts.folder(holding: alone) { parents[$0] } == nil)
        #expect(mounts.folder(holding: inside) { parents[$0] } == "s")
        // The shared folder itself isn't in itself.
        #expect(mounts.folder(holding: folder) { parents[$0] } == nil)
        // What was shared, and only that, offers no Move: it would open on a folder that isn't available.
        #expect(mounts.shares(alone) && mounts.shares(folder) && !mounts.shares(opened("sub", parent: "s")))
        #expect(!mounts.shares(opened("alone", parent: "root", workspace: "mine")))
        let editor = FolderCapabilities(.shared(editor: true, toolsBeside: false))
        #expect(!ListCapabilities(editor, top: mounts.shares(alone)).move && ListCapabilities(editor, top: false).move)
    }
}
