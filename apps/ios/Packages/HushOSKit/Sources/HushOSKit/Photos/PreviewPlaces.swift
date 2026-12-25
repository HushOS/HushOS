import CoreGraphics

/*
 * Where the small pictures under a photo stand, from the middle of their row, for one that is `off` from the middle: 1 is the
 * next. The one in the middle is wider, with a gap on both sides that opens and closes as it comes and goes.
 */
public enum PreviewPlaces {
    public static let height: CGFloat = 56
    public static let side: CGFloat = 46
    /* From one to the next: what each has to touch. */
    public static let step: CGFloat = 48
    private static let more: CGFloat = 26
    private static let apart = more / 2 + 8

    public static func width(_ off: CGFloat) -> CGFloat { side + more * max(0, 1 - abs(off)) }
    public static func middle(_ off: CGFloat) -> CGFloat { off * step + min(1, max(-1, off)) * apart }
    /* The one a tap `x` from the middle is on, counted from the one that is there. Between two it is the nearer one's. */
    public static func under(_ x: CGFloat) -> Int {
        let wide = (middle(1) - side / 2 + width(0) / 2) / 2
        return abs(x) <= wide ? 0 : (x < 0 ? -1 : 1) * max(1, Int(((abs(x) - apart) / step).rounded()))
    }
    /* How many fit on either side, with the one that comes in. */
    public static func reach(_ width: CGFloat) -> Int { max(1, under(width / 2)) + 1 }
}
