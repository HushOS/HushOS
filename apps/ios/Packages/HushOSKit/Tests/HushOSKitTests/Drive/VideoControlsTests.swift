import Foundation
import Testing
@testable import HushOSKit

/*
 * When a video's controls stand and go. Fails if they are hidden before anything was tapped, go from a paused video or from
 * under a finger, go too early after a touch, or never come back.
 */
@Suite struct VideoControlsTests {
    private func playing() -> VideoControls {
        var controls = VideoControls()
        controls.plays(true)
        return controls
    }

    @Test func theyStandBeforeItPlaysAndAfter() throws {
        var controls = VideoControls()
        #expect(controls.shown)
        controls.tapped()
        #expect(controls.shown && controls.wait == nil)
        controls.plays(true)
        controls.rested(try #require(controls.wait))
        #expect(!controls.shown)
        // Paused, by a call or at its end: back, and they stay.
        controls.plays(false)
        #expect(controls.shown && controls.wait == nil)
        controls.plays(true)
        #expect(controls.shown)
    }

    @Test func aTouchMeanwhileStartsTheWaitOver() throws {
        var controls = playing()
        let first = try #require(controls.wait)
        controls.touched()
        controls.rested(first)
        #expect(controls.shown)
        controls.rested(try #require(controls.wait))
        #expect(!controls.shown)
    }

    @Test func aTapPutsThemAwayAndBringsThemBack() {
        var controls = playing()
        controls.tapped()
        #expect(!controls.shown && controls.wait == nil)
        controls.tapped()
        #expect(controls.shown && controls.wait != nil)
    }

    @Test func theyStayUnderAFingerAndForAScreenReader() throws {
        var controls = playing()
        controls.hold(true)
        #expect(controls.shown && controls.wait == nil)
        controls.hold(false)
        #expect(controls.wait != nil)
        controls.tapped()
        controls.stay = true
        #expect(controls.shown && controls.wait == nil)
    }

    /*
     * Fails if a video keeps playing once it is slid past, if there is none after sliding back to it, if it starts over, or if
     * the next file's, or the same one's fetched anew, begins where this one was left.
     */
    @Test func aVideoSlidAwayFromAndBackToIsThereAgain() {
        let (clip, other) = (URL(filePath: "/clip.mp4"), URL(filePath: "/other.mp4"))
        var here = VideoHere()
        func page(_ copy: URL?, video: Bool = true, shown: Bool = true) -> VideoHere.Page { .init(copy: copy, video: video, shown: shown) }
        #expect(here.next(page(nil), at: 0) == .stays)
        #expect(here.next(page(clip), at: 0) == .comes(clip, at: 0))
        #expect(here.next(page(clip), at: 3) == .stays)
        #expect(here.next(page(clip, shown: false), at: 4) == .goes)
        #expect(here.next(page(clip), at: 0) == .comes(clip, at: 4))
        #expect(here.next(page(other), at: 5) == .comes(other, at: 0))
        #expect(here.next(page(clip), at: 1) == .comes(clip, at: 0))
        #expect(here.next(page(nil), at: 6) == .goes)
        #expect(here.next(page(clip), at: 0) == .comes(clip, at: 0))
        // It can't be played, or isn't a video.
        #expect(here.next(page(clip, video: false), at: 0) == .goes)
    }

    private let screen = CGRect(x: 0, y: 0, width: 400, height: 800)
    private let standing = CGRect(x: 0, y: 100, width: 400, height: 500)

    /*
     * Zoomed in. Fails if it can be panned off to where there is only ground, not as far as its own edges, or if it jumps as
     * the controls go or come back.
     */
    @Test func aZoomedOneIsPannedToItsEdgesAndStaysAsTheControlsGo() {
        let large = CGSize(width: 1000, height: 700)
        let shown = VideoPlace.room(large, standing: standing, screen: screen, shown: true)
        let alone = VideoPlace.room(large, standing: standing, screen: screen, shown: false)
        #expect(shown == .init(within: standing, left: 0, right: 0, top: 0, bottom: 0))
        // Not as high as the screen: nearest to where it stood, and nothing to pan to up or down.
        #expect(alone == .init(within: screen, left: 0, right: 0, top: 0, bottom: 100))
        #expect(VideoPlace.kept(CGPoint(x: -220, y: 40), size: large, in: alone) == CGPoint(x: -220, y: 0))
        #expect(VideoPlace.kept(CGPoint(x: -220, y: 0), size: large, in: shown) == CGPoint(x: -220, y: 0))
        #expect(VideoPlace.kept(CGPoint(x: 30, y: 130), size: large, in: shown) == CGPoint(x: 0, y: 100))
        #expect(VideoPlace.kept(CGPoint(x: -999, y: -999), size: large, in: shown) == CGPoint(x: -600, y: -100))
        // Larger than the screen both ways: it doesn't move at all.
        for controls in [true, false] {
            let huge = CGSize(width: 1500, height: 2000)
            let room = VideoPlace.room(huge, standing: standing, screen: screen, shown: controls)
            #expect(VideoPlace.kept(CGPoint(x: -300, y: -600), size: huge, in: room) == CGPoint(x: -300, y: -600))
        }
    }

    /* Fails if a small zoom of a tall video is lost once the controls, which leave it less room, went and came back. */
    @Test func aZoomIsKeptThoughTheLeastGrowsPastIt() {
        let tall = CGSize(width: 900, height: 1800)
        let zoom = VideoZoom(at: CGRect(x: 50, y: 60, width: 300, height: 600), on: screen.size, times: 1.2)
        #expect(VideoPlace.rect(zoom, video: tall, standing: standing, screen: screen, shown: false) == screen)
        #expect(VideoPlace.rect(zoom, video: tall, standing: standing, screen: screen, shown: true) == CGRect(x: 50, y: 60, width: 300, height: 600))
    }

    /* Fails if the controls go from under fingers that zoom or pan, too early after them, or come back for them. */
    @Test func fingersOnThePictureHoldTheWait() throws {
        var controls = VideoControls()
        controls.plays(true)
        let wait = try #require(controls.wait)
        controls.pictured(true)
        #expect(controls.shown && controls.wait == nil)
        controls.rested(wait)
        #expect(controls.shown)
        controls.pictured(false)
        controls.rested(wait)
        #expect(controls.shown)
        controls.rested(try #require(controls.wait))
        #expect(!controls.shown)
        controls.pictured(true)
        controls.pictured(false)
        #expect(!controls.shown && controls.wait == nil)
    }
}
