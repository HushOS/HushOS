import Foundation

/*
 * Swiping between the folder's files in the viewer (FileViewer): whether a pan is a swipe at all, and whether a finished
 * one goes to the previous or the next file. The web's lib/viewers/swipe.ts and Android's pager decide the same way: a
 * quarter of the width, or a flick of 400 points a second.
 */
public enum ViewerSwipe {
    /* A pan is across when it goes this many times further sideways than down. */
    public static let across: Double = 1.2
    /* A swipe past this share of the viewer's width goes on to the next file. */
    public static let distance: Double = 0.25
    /* A flick this fast (points a second) goes on however short it was... */
    public static let flick: Double = 400
    /* ...once it has moved this far: a tap that slips is not a flick. */
    public static let flickMin: Double = 20

    /* Whether a pan starting with this movement is a swipe across, not a scroll down (or a diagonal, which is the page's). */
    public static func isAcross(dx: Double, dy: Double) -> Bool {
        abs(dx) > abs(dy) * across
    }

    /*
     * Where a finished swipe goes: -1 to the previous file (the finger moved right), 1 to the next, 0 to stay. `velocity`
     * is the finger's speed across as it lifted, in points a second.
     */
    public static func step(dx: Double, dy: Double, velocity: Double, width: Double) -> Int {
        // Ended up more down than across: a scroll that wandered, not a swipe.
        if abs(dy) >= abs(dx) { return 0 }
        let far = width > 0 && abs(dx) >= width * distance
        // A flick counts only in the direction the finger went.
        let flicked = abs(dx) >= flickMin && abs(velocity) >= flick && (velocity < 0) == (dx < 0)
        guard far || flicked else { return 0 }
        return dx < 0 ? 1 : -1
    }

    /*
     * Whether a swipe may start: more than one file, not an earlier version or the editor (where stepping is off), not over
     * a zip's list (its rows run to the edges; the bar has its arrows), and not while the content is zoomed in, when the
     * finger pans the picture.
     */
    public static func allowed(files: Int, version: Bool, editing: Bool, archive: Bool, zoomed: Bool) -> Bool {
        files > 1 && !version && !editing && !archive && !zoomed
    }
}
