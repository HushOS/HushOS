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

/*
 * Whether a video's player is there: for the copy on screen, and only while nothing is slid past it. One slid away from and
 * back to is there again where it was left, paused; the next file's never is.
 */
public struct VideoHere: Sendable, Equatable {
    public struct Page: Sendable, Equatable {
        /* What came down for the page, if it is a video this phone plays, and whether the page is what one sees. */
        let copy: URL?, video: Bool, shown: Bool
        public init(copy: URL?, video: Bool, shown: Bool) { (self.copy, self.video, self.shown) = (copy, video, shown) }
    }

    public enum Next: Sendable, Equatable { case stays, goes, comes(URL, at: Double) }

    private var playing: URL?
    private var left: (copy: URL, at: Double)?

    public init() {}

    /* `at`: where the one that is there stands. */
    public mutating func next(_ page: Page, at: Double) -> Next {
        if left?.copy != page.copy { left = nil }
        let wanted = page.video && page.shown ? page.copy : nil
        guard wanted != playing else { return .stays }
        if let playing, playing == page.copy { left = (playing, at) }
        playing = wanted
        return wanted.map { .comes($0, at: left?.at ?? 0) } ?? .goes
    }

    public static func == (one: Self, other: Self) -> Bool { one.playing == other.playing && one.left?.copy == other.left?.copy && one.left?.at == other.left?.at }
}

/* Where a video is drawn: between the header and its controls while they stand, and on the whole screen once they are gone. */
public enum VideoPlace {
    /* The part of the screen it has, and how far it stays from each side there: none where it is larger, and may be panned. */
    public struct Room: Sendable, Equatable {
        public let within: CGRect
        public let left: CGFloat, right: CGFloat, top: CGFloat, bottom: CGFloat
    }

    /*
     * For a picture drawn at `size`. Once the controls go it stays where it stood, moved no further than it takes to be on
     * the screen: one as wide as the screen already doesn't move at all.
     */
    public static func room(_ size: CGSize, standing: CGRect, screen: CGRect, shown: Bool) -> Room {
        let within = shown ? standing : screen
        func sides(_ long: CGFloat, middle: CGFloat, from: CGFloat, to: CGFloat) -> (CGFloat, CGFloat) {
            guard long < to - from else { return (0, 0) }
            let at = min(max(middle - long / 2, from), to - long)
            return (at - from, to - long - at)
        }
        let (left, right) = sides(size.width, middle: standing.midX, from: within.minX, to: within.maxX)
        let (top, bottom) = sides(size.height, middle: standing.midY, from: within.minY, to: within.maxY)
        return Room(within: within, left: left, right: right, top: top, bottom: bottom)
    }

    /* Not zoomed in. */
    public static func rect(video: CGSize, standing: CGRect, screen: CGRect, shown: Bool) -> CGRect {
        let size = ZoomFit.fitted(image: video, in: shown ? standing.size : screen.size)
        let room = room(size, standing: standing, screen: screen, shown: shown)
        return CGRect(origin: CGPoint(x: room.within.minX + room.left, y: room.within.minY + room.top), size: size)
    }

    /* Where a zoomed one of `size` is, for one that is `at`: there, unless that leaves room without a picture it has more of. */
    public static func kept(_ at: CGPoint, size: CGSize, in room: Room) -> CGPoint {
        CGPoint(x: max(room.within.maxX - room.right - size.width, min(at.x, room.within.minX + room.left)),
                y: max(room.within.maxY - room.bottom - size.height, min(at.y, room.within.minY + room.top)))
    }
}
