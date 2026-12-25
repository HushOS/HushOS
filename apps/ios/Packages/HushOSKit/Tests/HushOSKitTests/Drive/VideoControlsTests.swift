import CoreGraphics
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

    private let screen = CGRect(x: 0, y: 0, width: 400, height: 800)
    private let standing = CGRect(x: 0, y: 100, width: 400, height: 500)

    @Test func aWideVideoDoesNotMoveAsTheControlsGo() {
        let wide = CGSize(width: 1600, height: 900)
        let there = VideoPlace.rect(video: wide, standing: standing, screen: screen, shown: true)
        #expect(there == CGRect(x: 0, y: 237.5, width: 400, height: 225))
        #expect(VideoPlace.rect(video: wide, standing: standing, screen: screen, shown: false) == there)
    }

    @Test func aTallOneGrowsAndStaysOnTheScreen() {
        let tall = CGSize(width: 900, height: 1800)
        #expect(VideoPlace.rect(video: tall, standing: standing, screen: screen, shown: true) == CGRect(x: 75, y: 100, width: 250, height: 500))
        #expect(VideoPlace.rect(video: tall, standing: standing, screen: screen, shown: false) == screen)
        // Nearer the lower edge it is the other way it is moved.
        #expect(VideoPlace.rect(video: tall, standing: standing.offsetBy(dx: 0, dy: 150), screen: screen, shown: false) == screen)
    }
}
