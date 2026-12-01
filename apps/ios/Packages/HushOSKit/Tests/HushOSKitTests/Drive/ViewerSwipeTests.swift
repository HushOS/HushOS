import Testing
@testable import HushOSKit

/*
 * The viewer's swipe between files on an iPhone 402 points wide. A swipe that should change the file and doesn't strands
 * the person on it; one that changes it when they meant to scroll, tap or pan a zoomed picture loses their place.
 */
@Suite struct ViewerSwipeTests {
    let width = 402.0

    @Test func aScrollDownOrADiagonalIsNotASwipe() {
        #expect(ViewerSwipe.isAcross(dx: -30, dy: 4))
        #expect(!ViewerSwipe.isAcross(dx: 12, dy: 40))
        #expect(!ViewerSwipe.isAcross(dx: 20, dy: 20))
    }

    @Test func aShortSlowMoveStays() {
        #expect(ViewerSwipe.step(dx: -60, dy: 3, velocity: -120, width: width) == 0)
        #expect(ViewerSwipe.step(dx: 60, dy: 0, velocity: 50, width: width) == 0)
    }

    @Test func aLongMoveGoesOnLeftToTheNextRightToThePrevious() {
        #expect(ViewerSwipe.step(dx: -120, dy: 8, velocity: 0, width: width) == 1)
        #expect(ViewerSwipe.step(dx: 120, dy: -8, velocity: 0, width: width) == -1)
        // The boundary: a quarter of the width, and a point short of it.
        #expect(ViewerSwipe.step(dx: -width / 4, dy: 0, velocity: 0, width: width) == 1)
        #expect(ViewerSwipe.step(dx: -(width / 4 - 1), dy: 0, velocity: 0, width: width) == 0)
    }

    @Test func aMoveThatEndedMoreDownThanAcrossStays() {
        #expect(ViewerSwipe.step(dx: -200, dy: 260, velocity: -900, width: width) == 0)
    }

    @Test func aFlickGoesOnThoughShortButATapThatSlipsOrAFlickBackDoesNot() {
        #expect(ViewerSwipe.step(dx: -40, dy: 2, velocity: -600, width: width) == 1)
        #expect(ViewerSwipe.step(dx: 40, dy: 2, velocity: 600, width: width) == -1)
        #expect(ViewerSwipe.step(dx: -8, dy: 0, velocity: -900, width: width) == 0)
        // Dragged left, then flicked back right as it lifted: it settles.
        #expect(ViewerSwipe.step(dx: -60, dy: 0, velocity: 800, width: width) == 0)
    }

    @Test func noSwipeWithOneFileOnAVersionInTheEditorOverAZipOrZoomedIn() {
        #expect(ViewerSwipe.allowed(files: 3, version: false, editing: false, archive: false, zoomed: false))
        #expect(!ViewerSwipe.allowed(files: 1, version: false, editing: false, archive: false, zoomed: false))
        #expect(!ViewerSwipe.allowed(files: 3, version: true, editing: false, archive: false, zoomed: false))
        #expect(!ViewerSwipe.allowed(files: 3, version: false, editing: true, archive: false, zoomed: false))
        #expect(!ViewerSwipe.allowed(files: 3, version: false, editing: false, archive: true, zoomed: false))
        #expect(!ViewerSwipe.allowed(files: 3, version: false, editing: false, archive: false, zoomed: true))
    }
}
