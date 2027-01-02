import CoreGraphics
import CoreImage
import Foundation
import Testing
@testable import HushOSKit

/*
 * The branded QR code (`BrandQR`). What these hold: every code the apps draw (a link, an approval
 * code), in dots or squares, reads back to exactly its text through the system's own
 * barcode reader with the mark in the middle; it is made at error correction H, which is what pays
 * for the mark; and it is never drawn as its mirror image.
 */
struct BrandQRTests {
    /* A share link as long as a real one, key in the fragment, and an approval code's payload at its real length (48 bytes). */
    static let link = "https://hushos.com/s/5f0c2a9e-4b7d-4c1e-9a3b-2d8e6f1a7c40#k=Qm9vbS1zaGFrYWxha2EtYm9vbS1zaGFrYWxha2EtYm9vbS1zaGFr"
    static let approval = "hushos-approve:AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8gISIjJCUmJygpKissLS4v"

    /* Core Image's own QR reader: Vision's needs a neural engine the simulator does not have. */
    static func read(_ image: CGImage) throws -> (text: String?, level: CIQRCodeDescriptor.ErrorCorrectionLevel?) {
        let detector = try #require(CIDetector(ofType: CIDetectorTypeQRCode, context: nil, options: [CIDetectorAccuracy: CIDetectorAccuracyHigh]))
        let found = detector.features(in: CIImage(cgImage: image)).first as? CIQRCodeFeature
        return (found?.messageString, found?.symbolDescriptor?.errorCorrectionLevel)
    }

    @Test(arguments: [(BrandQRTests.link, true), (BrandQRTests.link, false), (BrandQRTests.approval, false), (BrandQRTests.approval, true)])
    func readsBackExactly(text: String, dots: Bool) throws {
        let image = try #require(BrandQR.image(text, dots: dots, unit: 6))
        let read = try Self.read(image)
        #expect(read.text == text)
        #expect(read.level == .levelH)
    }

    /* The code's rows read back top first: a flipped matrix scans in lenient readers but is a mirror image. */
    @Test func findersSitInTheTopCornersAndBottomLeft() throws {
        let grid = try #require(BrandQR.matrix(Self.link))
        let n = grid.count
        func finder(_ left: Int, _ top: Int) -> Bool {
            (0..<7).allSatisfy { y in (0..<7).allSatisfy { x in grid[top + y][left + x] == (max(abs(x - 3), abs(y - 3)) != 2) } }
        }
        #expect(finder(0, 0) && finder(n - 7, 0) && finder(0, n - 7))
        #expect(!finder(n - 7, n - 7))
    }
}
