import CoreGraphics
import HushOSCore
import Observation

/*
 * A crop while its box is chosen (docs/editing-design.md, "As built: a crop's shape"; the web's edit-crop.ts): the
 * ratio picked or typed, the shape a keyboard's Shift holds, and the box a finger drags. Every rule is the core's
 * (image_crop.rs); this holds its one value for the screen. Points and boxes are the picture's full-resolution pixels.
 */
@MainActor @Observable public final class ImageCropping {
    public let width: UInt32
    public let height: UInt32
    public private(set) var now: ImageCrop
    /* Whether Shift is down: a ratio let go of for Free finds it held. */
    private var shift = false

    public init(width: UInt32, height: UInt32) {
        self.width = width
        self.height = height
        now = imageCropStarted(width: width, height: height)
    }

    public var area: CGRect {
        CGRect(x: Double(now.area.left), y: Double(now.area.top), width: Double(now.area.width), height: Double(now.area.height))
    }

    public func pick(_ ratio: CropPick) { now = imageCropPicked(width: width, height: height, crop: now, pick: ratio) }

    public func type(across: String? = nil, down: String? = nil) {
        now = imageCropTyped(width: width, height: height, crop: now, across: across ?? now.across, down: down ?? now.down)
    }

    public func swap() { now = imageCropSwapped(width: width, height: height, crop: now) }

    public func shift(_ down: Bool) {
        shift = down
        now = imageCropShifted(width: width, height: height, crop: now, down: down)
    }

    /* A finger on the box or a corner: the first call of a drag takes hold where it began. */
    public func drag(_ handle: MarkHandle, from start: CGPoint, to: CGPoint) {
        if now.grab == nil {
            shift(shift)
            now = imageCropGrabbed(crop: now, handle: handle, at: EditSpot(x: start.x, y: start.y))
        }
        now = imageCropDragged(width: width, height: height, crop: now, to: EditSpot(x: to.x, y: to.y))
    }

    public func release() { now = imageCropReleased(crop: now) }

    /* The operation it ends as; none for the whole picture. */
    public var operation: ImageEditOp? {
        let area = now.area
        guard (area.left, area.top, area.width, area.height) != (0, 0, width, height) else { return nil }
        return .crop(left: area.left, top: area.top, width: area.width, height: area.height)
    }
}
