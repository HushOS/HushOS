import Foundation
import Testing
@testable import HushOSKit

/* What the notice on screen gives way to (`NoticeStack`). */
@Suite struct NoticeStackTests {
    struct Notice: Identifiable { let id: String }

    /*
     * "Maya may still be able to open it" is on screen when a link is copied, then a file moved: each shows for its moment, and
     * Maya's is back after, until it is read. Fails if a later notice takes it away unread, or if one whose time ran out takes
     * away the notice that followed it.
     */
    @Test func aNoticeToBeReadComesBackAfterLaterOnes() {
        var stack = NoticeStack<Notice>()
        stack.show(Notice(id: "maya"), stays: true)
        stack.show(Notice(id: "copied"), stays: false)
        stack.show(Notice(id: "moved"), stays: false)
        #expect(stack.current?.id == "moved")
        stack.end("copied")
        #expect(stack.current?.id == "moved")
        stack.end("moved")
        #expect(stack.current?.id == "maya")
        // Two to be read: each until its own OK.
        stack.show(Notice(id: "link"), stays: true)
        stack.show(Notice(id: "copied again"), stays: false)
        stack.end("copied again")
        #expect(stack.current?.id == "link")
        stack.end("link")
        stack.end("maya")
        #expect(stack.current == nil)
    }

    /*
     * Two things said of Maya, one covered by the other and by a later notice, stop being true. Both go, wherever they are, the
     * later notice stays, and the one about Sam is back after it. Fails if a covered one comes back untrue.
     */
    @Test func whatIsNoLongerTrueGoesWhereverItIs() {
        var stack = NoticeStack<Notice>()
        stack.show(Notice(id: "sam"), stays: true)
        stack.show(Notice(id: "maya 1"), stays: true)
        stack.show(Notice(id: "maya 2"), stays: true)
        stack.show(Notice(id: "copied"), stays: false)
        let covered = stack.withdraw { $0.id.hasPrefix("maya") }
        #expect(covered?.id == "maya 2" && stack.current?.id == "copied")
        stack.end("copied")
        #expect(stack.current?.id == "sam")
        // On screen itself.
        let shown = stack.withdraw { $0.id == "sam" }
        let none = stack.withdraw { $0.id == "sam" }
        #expect(shown?.id == "sam" && stack.current == nil && none == nil)
    }

    /* Signed out with one covered: neither shows again. Fails if a name of the last account comes back over sign-in. */
    @Test func nothingSaidOfAnAccountOutlivesIt() {
        var stack = NoticeStack<Notice>()
        stack.show(Notice(id: "maya"), stays: true)
        stack.show(Notice(id: "copied"), stays: false)
        stack.clear()
        stack.show(Notice(id: "signed out"), stays: false)
        stack.end("signed out")
        #expect(stack.current == nil)
    }

    /* The app locks before somebody read how many files Files can still open. Fails if that is never said again, or if a name is. */
    @Test func whatNamesNothingIsBackAfterALock() {
        var stack = NoticeStack<Notice>()
        stack.show(Notice(id: "files"), stays: true)
        stack.show(Notice(id: "maya"), stays: true)
        stack.show(Notice(id: "copied"), stays: false)
        stack.clear { $0.id == "files" }
        #expect(stack.current?.id == "files")
        stack.end("files")
        #expect(stack.current == nil)
    }
}
