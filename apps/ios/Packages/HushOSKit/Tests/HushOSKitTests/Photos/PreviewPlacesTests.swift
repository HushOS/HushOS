import CoreGraphics
import Testing
@testable import HushOSKit

/* Where the small pictures under a photo stand: a mistake draws one over another, or a tap opens the one beside it. */
@Suite struct PreviewPlacesTests {
    private func left(_ off: CGFloat) -> CGFloat { PreviewPlaces.middle(off) - PreviewPlaces.width(off) / 2 }
    private func right(_ off: CGFloat) -> CGFloat { PreviewPlaces.middle(off) + PreviewPlaces.width(off) / 2 }

    @Test func theOneInTheMiddleIsWiderAndHasAGapOnBothSidesWhereverTheRowIs() {
        #expect(PreviewPlaces.width(0) > PreviewPlaces.width(1))
        #expect(PreviewPlaces.width(1) == PreviewPlaces.width(4))
        let plain = left(3) - right(2)
        #expect(left(1) - right(0) > plain && left(0) - right(-1) > plain)
        // Slid on, none ever covers another.
        for part in stride(from: 0, through: 1, by: 0.1) {
            for next in -4 ... 4 { #expect(left(CGFloat(next) + 1 - part) - right(CGFloat(next) - part) >= plain - 0.001) }
        }
    }

    @Test func aTapFindsThePictureUnderIt() {
        for off in -5 ... 5 {
            for edge in [-0.49, 0, 0.49] {
                #expect(PreviewPlaces.under(PreviewPlaces.middle(CGFloat(off)) + edge * PreviewPlaces.width(CGFloat(off))) == off)
            }
        }
        // Rows are made for what fits, and one more on each side.
        #expect(PreviewPlaces.middle(CGFloat(PreviewPlaces.reach(390))) - PreviewPlaces.side / 2 >= 195 - PreviewPlaces.step)
        #expect(PreviewPlaces.reach(390) < 10)
    }
}
