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
}
