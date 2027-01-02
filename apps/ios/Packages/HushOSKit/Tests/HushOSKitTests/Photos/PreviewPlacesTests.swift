import CoreGraphics
import Testing
@testable import HushOSKit

/* Where the small pictures under a photo stand: a mistake opens the one beside the one that was tapped. */
@Suite struct PreviewPlacesTests {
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
