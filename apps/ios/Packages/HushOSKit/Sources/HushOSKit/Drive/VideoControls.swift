import CoreGraphics
import Foundation

/*
 * When a video's controls stand. Paused, at its end, with a finger on the scrubber, or while a screen reader runs
 * they stay; while it plays they go `rests` after the last touch, or at a tap on the picture, and a tap brings them back.
 */
public struct VideoControls: Sendable, Equatable {
    public static let rests: Duration = .seconds(3)

    public private(set) var playing = false
    /* A finger is on the scrubber. */
    public private(set) var held = false
    /* A screen reader or a switch is in use: they never go. */
    public var stay = false
    private var away = false
    private var touches = 0

    public init() {}

    public var shown: Bool { !away || !mayGo }
    /* Which wait is on, nil where they stay: a new one starts over with each touch. */
    public var wait: Int? { mayGo && !away ? touches : nil }
    private var mayGo: Bool { playing && !held && !stay }

    public mutating func touched() { (away, touches) = (false, touches + 1) }

    public mutating func plays(_ playing: Bool) {
        guard playing != self.playing else { return }
        self.playing = playing
        touched()
    }

    public mutating func hold(_ held: Bool) {
        self.held = held
        touched()
    }

    /* The picture was tapped. */
    public mutating func tapped() {
        if mayGo, !away { away = true } else { touched() }
    }

    /* The wait is over, unless something was touched meanwhile. */
    public mutating func rested(_ wait: Int) {
        if wait == self.wait { away = true }
    }
}

/* Where a video is drawn: between the header and its controls while they stand, and as large as the screen lets it once they are gone. */
public enum VideoPlace {
    /*
     * It grows from where it stood, moved no further than it takes to stay on the screen: one as wide as the screen already
     * doesn't move at all.
     */
    public static func rect(video: CGSize, standing: CGRect, screen: CGRect, shown: Bool) -> CGRect {
        let size = ZoomFit.fitted(image: video, in: shown ? standing.size : screen.size)
        let at = CGRect(x: standing.midX - size.width / 2, y: standing.midY - size.height / 2, width: size.width, height: size.height)
        guard !shown else { return at }
        return at.offsetBy(dx: max(0, screen.minX - at.minX) - max(0, at.maxX - screen.maxX), dy: max(0, screen.minY - at.minY) - max(0, at.maxY - screen.maxY))
    }
}
