import CoreGraphics
import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Choosing a crop on the phone (ImageCropping), by the table every client is held to (e2e/fixtures/images/edit/crop.json):
 * a run from Crop's opening, a step at a time as the screen calls it. The rules themselves are the core's own tests.
 */
@MainActor @Suite struct ImageCroppingTests {
    private static let picks: [String: CropPick] = [
        "free": .free, "square": .square, "4:3": .fourThree, "3:2": .threeTwo, "16:9": .sixteenNine, "custom": .custom,
    ]

    private func point(_ value: Any?) -> CGPoint {
        let value = value as! [NSNumber]
        return CGPoint(x: value[0].doubleValue, y: value[1].doubleValue)
    }

    @Test func aCropGoesStepByStepAsTheTableSays() throws {
        let table = try JSONSerialization.jsonObject(with: EditFixture.data("crop.json")) as! [String: Any]
        let rows = table["runs"] as! [[String: Any]]
        #expect(rows.count >= 13)
        for row in rows {
            let crop = ImageCropping(width: UInt32(row["width"] as! Int), height: UInt32(row["height"] as! Int))
            var from = CGPoint.zero
            for step in row["steps"] as! [[String: Any]] {
                let what = step["do"] as! String, fields = step["fields"] as? [String]
                switch what {
                case "pick": crop.pick(Self.picks[step["pick"] as! String]!)
                case "type": crop.type(across: fields![0], down: fields![1])
                case "swap": crop.swap()
                case "shift": crop.shift(step["down"] as! Bool)
                case "grab": from = point(step["at"])
                case "drag": crop.drag(.southEast, from: from, to: point(step["to"]))
                case "release": crop.release()
                default: Issue.record("no step \(what)")
                }
                let area = crop.now.area
                if what != "grab", let box = step["box"] as? [Int] {
                    #expect([area.left, area.top, area.width, area.height].map(Int.init) == box, "\(row["name"]!): \(step)")
                }
                if let fields { #expect([crop.now.across, crop.now.down] == fields, "\(row["name"]!): \(step)") }
                if !["grab", "drag", "release"].contains(what) {
                    #expect([crop.now.acrossWrong, crop.now.downWrong] == step["wrong"] as? [Bool] ?? [false, false], "\(row["name"]!): \(step)")
                }
            }
        }
    }

    /* The whole picture is no crop; any other box is one, as it is. */
    @Test func theWholePictureIsNoCrop() {
        let crop = ImageCropping(width: 400, height: 300)
        #expect(crop.operation == nil)
        crop.pick(.square)
        #expect(crop.operation == .crop(left: 50, top: 0, width: 300, height: 300))
        crop.pick(.fourThree)
        #expect(crop.operation == nil)
    }

    /* Shift already down when a ratio is let go of for Free: the next drag keeps the shape. */
    @Test func shiftHeldThroughARatioHoldsTheFreeBoxAfterIt() {
        let crop = ImageCropping(width: 400, height: 300)
        crop.shift(true)
        crop.pick(.square)
        crop.pick(.free)
        crop.drag(.southEast, from: CGPoint(x: 350, y: 300), to: CGPoint(x: 250, y: 200))
        #expect([crop.now.area.width, crop.now.area.height] == [200, 200])
        crop.drag(.southEast, from: CGPoint(x: 350, y: 300), to: CGPoint(x: 250, y: 300))
        #expect([crop.now.area.width, crop.now.area.height] == [250, 250])
        crop.shift(false)
        #expect([crop.now.area.width, crop.now.area.height] == [200, 300])
    }
}
