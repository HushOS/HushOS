import Testing
@testable import HushOSKit

@Suite struct PageReadTests {
    @Test func onlyTheNewestQuestionDecidesWhateverOrderTheAnswersComeIn() {
        var page = PageRead<String>()
        let first = page.ask(), second = page.ask()
        // The newer one failed: the older's answer, late, takes neither its words nor its way to try again.
        page.fail("Couldn’t be loaded.", to: second)
        let late = page.answer("old", to: first)
        #expect(!late && page.problem == "Couldn’t be loaded." && page.current == nil && !page.reading)
        // Tried again: an older failure doesn't cover what was read since.
        let third = page.ask(), fourth = page.ask()
        page.answer("new", to: fourth)
        page.fail("Couldn’t be loaded.", to: third)
        #expect(page.current == "new" && page.problem == nil)
        page.answer("old", to: first)
        #expect(page.current == "new")
    }

    @Test func whatWasReadBeforeAChangeStaysOutOfSightUntilItIsReadAgain() {
        var page = PageRead<String>()
        page.answer("before", to: page.ask())
        // Asked before the change, answered after it.
        let before = page.ask()
        let since = page.ask(changed: true)
        #expect(page.current == nil && page.reading)
        page.answer("before", to: before)
        #expect(page.current == nil && page.reading)
        // It couldn't be read, and is tried again: still nothing of before.
        page.fail("Couldn’t be loaded.", to: since)
        let again = page.ask()
        #expect(page.current == nil)
        page.answer("after", to: again)
        #expect(page.current == "after" && page.problem == nil)
    }
}
