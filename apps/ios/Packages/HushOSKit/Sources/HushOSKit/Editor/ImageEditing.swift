import Accelerate
import CoreGraphics
import CoreText
import Foundation
import HushOSCore
import ImageIO
import UniformTypeIdentifiers

/*
 * The image editor (editing milestone 3; docs/editing-design.md section 2, "Images"; the web's
 * lib/images/edit-ops.ts). What an edit is, the core decides (image_edit.rs): one list of
 * ImageEditOp, each on the image as the ones before it left it, at full resolution, upright. The
 * phone draws them here with Core Graphics and Accelerate and encodes with ImageIO (WebP through the
 * core's libwebp, as conversion does), held to e2e/fixtures/images/edit/edit.json.
 *
 * A save keeps the source's colour profile and, unless the person asked for them to go, the photo's
 * details: an EXIF block the core rebuilds from a list of tags (image_edit_exif: the date, the camera,
 * the place; never a thumbnail, a maker note, XMP or IPTC, which hold pictures of the original),
 * never ImageIO's own copy of the metadata. The orientation is baked into the pixels. A HEIC is saved
 * as a new JPEG beside it; a redaction, and a shared image's location being removed, ask before a new
 * version would keep the original in the file's history (ImageSaveState.plan).
 */
public enum ImageEditing {
    /* What the editor opens, by its bytes: never GIF, SVG, RAW or AVIF. */
    public enum Kind: Sendable, Equatable {
        case jpeg, png, webp, heic

        /* What a save writes: the same format, a HEIC as JPEG. */
        public var saved: Kind { self == .heic ? .jpeg : self }

        public var mime: String {
            switch self {
            case .jpeg: "image/jpeg"
            case .png: "image/png"
            case .webp: "image/webp"
            case .heic: "image/heic"
            }
        }
    }

    /* The largest file the editor opens (IMAGE_CONVERT_MAX_BYTES, 64 MiB), and the most pixels (100 MP, or this phone's decode cap). */
    public static var maxBytes: UInt64 { ImageConvert.limits.maxBytes }
    public static var maxPixels: UInt64 { ImageConvert.limits.maxPixels }

    /* The core's bounds (image_edit.rs), which uniffi doesn't carry across as constants. */
    public static let maxOperations = 1_000
    public static let maxPoints = 10_000
    public static let maxText = 500
    public static let maxStroke: UInt32 = 2_048
    public static let maxTextSize: UInt32 = 4_096
    public static let highlightAlpha = 0.4

    public static let tooLarge = "This image is too large to edit here."
    public static let notOpened = "This image couldn’t be opened for editing."
    public static let removeDetails = "Remove location and camera details"
    public static let heicLine = "Saved as a new JPEG beside the original."
    public static let resultTooLarge = "This image would be too large to save."
    public static let motion = "This is a motion photo. Removing its details would lose its video."
    public static let animated = "This image is animated, so HushOS can’t edit it without losing its frames."

    /* Why an image doesn't open or doesn't save, in the person's words. */
    public struct Refused: Error, Equatable, WordedError {
        public let message: String
        public init(_ message: String) { self.message = message }
        public var errorDescription: String? { message }
    }

    // MARK: Which images

    /* The kind of image these bytes are, by their first bytes; nil for anything the editor doesn't take. */
    public static func kind(_ bytes: Data) -> Kind? {
        let head = [UInt8](bytes.prefix(64))
        if head.starts(with: [0xFF, 0xD8, 0xFF]) { return .jpeg }
        if head.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) { return .png }
        if head.count >= 12, head[0..<4].elementsEqual(Array("RIFF".utf8)), head[8..<12].elementsEqual(Array("WEBP".utf8)) { return .webp }
        if isHeif(head) { return .heic }
        return nil
    }

    /* The same for a file on this phone, reading only its first bytes. */
    public static func kind(fileAt url: URL) -> Kind? {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        guard let head = try? handle.read(upToCount: 64) else { return nil }
        return kind(head)
    }

    /* An ISO-BMFF file branded HEIC or HEIF, never AVIF (which shares the container). */
    static func isHeif(_ head: [UInt8]) -> Bool {
        guard head.count >= 16, head[4..<8].elementsEqual(Array("ftyp".utf8)) else { return false }
        let size = min(head.count, Int(head[0]) << 24 | Int(head[1]) << 16 | Int(head[2]) << 8 | Int(head[3]))
        guard size >= 16 else { return false }
        var brands: [String] = [String(decoding: head[8..<12], as: UTF8.self)]
        var at = 16
        while at + 4 <= size {
            brands.append(String(decoding: head[at..<(at + 4)], as: UTF8.self))
            at += 4
        }
        if brands.contains(where: { $0 == "avif" || $0 == "avis" }) { return false }
        let heif: Set<String> = ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1", "heif"]
        return brands.contains { heif.contains($0) }
    }

    /* A WebP whose image is VP8L (lossless): saved lossless again. A lossy one (VP8) is saved lossy at 92. */
    static func isLosslessWebp(_ bytes: Data) -> Bool { webpChunks(bytes).types.first { $0 == "VP8L" || $0 == "VP8 " } == "VP8L" }

    /*
     * A WebP's chunk types in order, walked through the whole file by each header's declared length (an ICC
     * profile or metadata may come before the image), never reading a payload, and stopping at a length that runs
     * past the end or after 4,096 chunks.
     */
    /* A WebP's chunk types, by declared length, bounded; `more` when the bound stopped it with another header left. */
    static func webpChunks(_ bytes: Data) -> (types: [String], more: Bool) {
        guard bytes.count >= 12 else { return ([], false) }
        let start = bytes.startIndex
        func byte(_ at: Int) -> Int { Int(bytes[start + at]) }
        var types: [String] = []
        var at = 12
        while at + 8 <= bytes.count {
            if types.count == chunkBound { return (types, true) }
            let length = byte(at + 4) | byte(at + 5) << 8 | byte(at + 6) << 16 | byte(at + 7) << 24
            // A chunk whose declared payload runs past the end isn't one: the walk stops before it.
            guard at + 8 + length <= bytes.count else { break }
            types.append(String(decoding: bytes[(start + at)..<(start + at + 4)], as: UTF8.self))
            at += 8 + length + (length & 1)
        }
        return (types, false)
    }

    /*
     * An image with more than one frame (an animated WebP or PNG, an image sequence): a save keeps one frame, so it
     * isn't edited (nor cleaned for sharing). Known by ImageIO's frame count, a WebP's VP8X animation flag or ANMF
     * frames, a PNG's acTL chunk. A chunk walk that reaches its bound before it could tell answers yes: refused, never
     * taken for a still.
     */
    static func isAnimated(_ bytes: Data, source: CGImageSource?) -> Bool {
        if let source, CGImageSourceGetCount(source) > 1 { return true }
        switch kind(bytes) {
        case .webp:
            let start = bytes.startIndex
            if bytes.count >= 21, String(decoding: bytes[(start + 12)..<(start + 16)], as: UTF8.self) == "VP8X",
               bytes[start + 20] & 0x02 != 0 { return true }
            let walk = webpChunks(bytes)
            // Stopped at its bound with another chunk still to read: it can't tell, so it says yes.
            return walk.more || walk.types.contains { $0 == "ANIM" || $0 == "ANMF" }
        case .png:
            let walk = pngChunks(bytes)
            return walk.more || walk.types.contains("acTL")
        default:
            return false
        }
    }

    /* How many chunks a walk reads. */
    static let chunkBound = 4_096

    /* A PNG's chunk types before its image data (where acTL must come), by declared length, bounded. */
    static func pngChunks(_ bytes: Data) -> (types: [String], more: Bool) {
        let start = bytes.startIndex
        func byte(_ at: Int) -> Int { Int(bytes[start + at]) }
        var types: [String] = []
        var at = 8
        while at + 12 <= bytes.count {
            // Stopped at its bound with another header left, short of the image data.
            if types.count == chunkBound { return (types, true) }
            let type = String(decoding: bytes[(start + at + 4)..<(start + at + 8)], as: UTF8.self)
            types.append(type)
            if type == "IDAT" || type == "IEND" { break }
            let length = byte(at) << 24 | byte(at + 1) << 16 | byte(at + 2) << 8 | byte(at + 3)
            at += 12 + length
        }
        return (types, false)
    }

    /* Whether the photo carries a location, as the core finds it (EXIF GPS, XMP, IPTC, PNG and WebP metadata): never ImageIO's own reading. */
    public static func hasLocation(_ bytes: Data) -> Bool { imageHasLocation(bytes: bytes) }

    // MARK: Opening

    /* The source as the editor holds it: its kind, its upright size, a copy small enough for the screen, and whether it has a location. */
    public struct Source: @unchecked Sendable {
        public let kind: Kind
        public let width: UInt32
        public let height: UInt32
        public let preview: CGImage
        public let hasLocation: Bool
        /* It has a video beside its picture: its details are never removed, which would lose it (ImageClean). */
        public let motion: Bool
    }

    /*
     * The bytes opened for editing: refused past `maxPixels` by the header before a pixel is decoded, and
     * anything that isn't a JPEG, PNG, WebP or HEIC, or doesn't decode. The preview is upright, at most
     * `previewSide` on its longer side.
     */
    public static func open(_ bytes: Data, maxPixels: UInt64 = maxPixels, previewSide: Int = 2048) throws -> Source {
        guard let kind = kind(bytes) else { throw Refused(notOpened) }
        let (source, width, height) = try header(bytes, maxPixels: maxPixels)
        if isAnimated(bytes, source: source) { throw Refused(animated) }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: min(previewSide, max(width, height)),
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard let preview = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { throw Refused(notOpened) }
        return Source(kind: kind, width: UInt32(width), height: UInt32(height), preview: preview, hasLocation: hasLocation(bytes),
                      motion: ImageClean.isMotionPhoto(bytes))
    }

    /* The source and its upright size, by its header: refused past `maxPixels`. */
    static func header(_ bytes: Data, maxPixels: UInt64) throws -> (CGImageSource, Int, Int) {
        // An animated file is refused before ImageIO is asked anything else (it may describe only its first frame).
        if isAnimated(bytes, source: nil) { throw Refused(animated) }
        guard let source = CGImageSourceCreateWithData(bytes as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(source) > 0,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int, width > 0, height > 0
        else { throw Refused(notOpened) }
        if UInt64(width) * UInt64(height) > maxPixels { throw Refused(tooLarge) }
        let orientation = (properties[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1
        return (5...8).contains(orientation) ? (source, height, width) : (source, width, height)
    }

    /* The source at full resolution, upright, in its own colour space (ImageIO applies the orientation). */
    static func decode(_ bytes: Data, maxPixels: UInt64) throws -> CGImage {
        let (source, width, height) = try header(bytes, maxPixels: maxPixels)
        if isAnimated(bytes, source: source) { throw Refused(animated) }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: max(width, height),
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
              image.width == width, image.height == height else { throw Refused(notOpened) }
        return image
    }

    // MARK: Drawing

    /*
     * `operations` drawn on `image` (the whole upright source, `fullWidth` by `fullHeight` at full
     * resolution, or a smaller copy of it for the screen): each operation's pixels are full
     * resolution, scaled here to the copy's. `check` is called between operations.
     */
    static func render(_ image: CGImage, fullWidth: UInt32, fullHeight: UInt32, operations: [ImageEditOp],
                       check: () throws -> Void = {}) throws -> EditCanvas {
        var canvas = try EditCanvas(image)
        var full = (width: Double(fullWidth), height: Double(fullHeight))
        for operation in operations {
            try check()
            let sx = Double(canvas.width) / full.width, sy = Double(canvas.height) / full.height
            switch operation {
            case .crop(let left, let top, let width, let height):
                let x = min(canvas.width - 1, Int((Double(left) * sx).rounded()))
                let y = min(canvas.height - 1, Int((Double(top) * sy).rounded()))
                let w = max(1, min(canvas.width - x, Int((Double(width) * sx).rounded())))
                let h = max(1, min(canvas.height - y, Int((Double(height) * sy).rounded())))
                canvas = try canvas.cropped(x: x, y: y, width: w, height: h)
                full = (Double(width), Double(height))
            case .rotate(let turns):
                canvas = try canvas.rotated(turns: Int(turns))
                if turns % 2 == 1 { full = (full.height, full.width) }
            case .flip(let horizontal):
                try canvas.flip(horizontal: horizontal)
            case .resize(let width, let height):
                let w = max(1, min(canvas.width, Int((Double(width) * sx).rounded())))
                let h = max(1, min(canvas.height, Int((Double(height) * sy).rounded())))
                if w != canvas.width || h != canvas.height { canvas = try canvas.resized(width: w, height: h) }
                full = (Double(width), Double(height))
            case .redact(let left, let top, let width, let height, let colour):
                let x0 = Int((Double(left) * sx).rounded(.down)), y0 = Int((Double(top) * sy).rounded(.down))
                let x1 = Int((Double(left + width) * sx).rounded(.up)), y1 = Int((Double(top + height) * sy).rounded(.up))
                canvas.fill(x: x0, y: y0, width: x1 - x0, height: y1 - y0, rgb: [UInt8](imageEditRgb(colour: colour)))
            case .arrow, .box, .highlight, .text:
                canvas.draw(operation, sx: sx, sy: sy)
            }
        }
        return canvas
    }

    // MARK: Saving

    /* An edit ready to save: the bytes in the saved format, its thumbnail (from these pixels), and its size. */
    public struct Edited: Sendable {
        public let bytes: Data
        public let thumbnail: Data?
        public let kind: Kind
        public let width: UInt32
        public let height: UInt32
    }

    /* JPEG and lossy WebP at 92 (editing-design.md, "The engine"). */
    static let quality = 0.92

    /*
     * The source `bytes` with `operations`, at full resolution, encoded as `kind.saved` with its colour
     * profile and the details the core rebuilds (none of them with `removeDetails`). A list the core refuses (image_edit_size) saves
     * nothing. Synchronous: a tool run's work.
     */
    public static func edit(_ bytes: Data, operations: [ImageEditOp], removeDetails: Bool = false, motion: Bool = true, maxPixels: UInt64 = maxPixels, maxBytes: Int = ImageConvert.resultMaxBytes,
                            check: () throws -> Void = {}) throws -> Edited {
        guard let kind = kind(bytes) else { throw Refused(notOpened) }
        // As a cleaned copy is refused: the save would be the picture without its video.
        if removeDetails, motion, ImageClean.isMotionPhoto(bytes) { throw Refused(Self.motion) }
        let image = try decode(bytes, maxPixels: maxPixels)
        guard let size = imageEditSize(width: UInt32(image.width), height: UInt32(image.height), operations: operations) else {
            throw Refused(notSaved)
        }
        try check()
        let canvas = try render(image, fullWidth: UInt32(image.width), fullHeight: UInt32(image.height), operations: operations, check: check)
        guard canvas.width == Int(size.width), canvas.height == Int(size.height) else { throw Refused(notSaved) }
        try check()
        let alpha = ImageConvert.hasAlpha(image)
        let lossless = kind == .png || (kind == .webp && isLosslessWebp(bytes))
        let bare = try encode(canvas, as: kind.saved, alpha: alpha, lossless: lossless)
        // Before its details are put in, which copies it whole across the core's boundary.
        if bare.count > maxBytes { throw Refused(resultTooLarge) }
        let encoded = removeDetails ? bare : try detailed(bare, from: bytes, width: size.width, height: size.height)
        // And the finished file's, its details included.
        if encoded.count > maxBytes { throw Refused(resultTooLarge) }
        try check()
        return Edited(bytes: encoded, thumbnail: ImagesPdfImages.thumbnail(bare), kind: kind.saved, width: size.width, height: size.height)
    }

    /* `encoded` with the source's details, as the core rebuilds them; as it is when the source has none. */
    private static func detailed(_ encoded: Data, from source: Data, width: UInt32, height: UInt32) throws -> Data {
        guard let exif = imageEditExif(source: source, width: width, height: height) else { return encoded }
        do {
            return try imageAddExif(encoded: encoded, exif: exif)
        } catch {
            // Never saved without what the person was told is kept.
            throw Refused(notSaved)
        }
    }

    public static let notSaved = "This edit couldn’t be saved."

    /* The pixels in `kind`, tagged with the canvas's colour profile and nothing else. */
    static func encode(_ canvas: EditCanvas, as kind: Kind, alpha: Bool, lossless: Bool) throws -> Data {
        switch kind {
        case .jpeg, .heic:
            var image = try canvas.image(alpha: alpha)
            if alpha { image = try ImageConvert.redraw(image, width: image.width, height: image.height, opaque: true) }
            return try bare(ImageConvert.write(image, type: .jpeg, metadata: nil, quality: quality))
        case .png:
            return try bare(ImageConvert.write(canvas.image(alpha: alpha), type: .png, metadata: nil, quality: nil))
        case .webp:
            let image = try canvas.image(alpha: alpha)
            let (rgba, space) = try ImageConvert.unpremultipliedRGBA(image)
            do {
                return try imageWebpEncode(rgba: rgba, width: UInt32(image.width), height: UInt32(image.height), lossless: lossless,
                                           quality: Float(quality * 100), icc: space.copyICCData() as Data?, exif: nil)
            } catch {
                throw Refused(notSaved)
            }
        }
    }

    /*
     * The file without any metadata block ImageIO adds of its own accord: a JPEG's APP1 (EXIF, XMP) and
     * APP13 (IPTC), a PNG's eXIf, iTXt, tEXt and zTXt chunks. The colour profile (a JPEG's APP2, a PNG's
     * iCCP) stays.
     */
    static func bare(_ data: Data) -> Data {
        let bytes = [UInt8](data)
        if bytes.starts(with: [0xFF, 0xD8]) {
            var out: [UInt8] = [0xFF, 0xD8]
            var at = 2
            while at + 4 <= bytes.count, bytes[at] == 0xFF {
                let marker = bytes[at + 1]
                if marker == 0xDA { break }
                let length = Int(bytes[at + 2]) << 8 | Int(bytes[at + 3])
                guard length >= 2, at + 2 + length <= bytes.count else { return data }
                if marker != 0xE1 && marker != 0xED { out.append(contentsOf: bytes[at..<(at + 2 + length)]) }
                at += 2 + length
            }
            out.append(contentsOf: bytes[at...])
            return Data(out)
        }
        if bytes.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
            var out = Array(bytes[0..<8])
            var at = 8
            while at + 12 <= bytes.count {
                let length = Int(bytes[at]) << 24 | Int(bytes[at + 1]) << 16 | Int(bytes[at + 2]) << 8 | Int(bytes[at + 3])
                guard at + 12 + length <= bytes.count else { return data }
                let type = String(decoding: bytes[(at + 4)..<(at + 8)], as: UTF8.self)
                if !["eXIf", "iTXt", "tEXt", "zTXt"].contains(type) { out.append(contentsOf: bytes[at..<(at + 12 + length)]) }
                at += 12 + length
            }
            return Data(out)
        }
        return data
    }

    // MARK: Defaults

    /* A tool's size at full resolution, from the image's shorter side when the tool is picked. */
    public static func arrowStroke(shorter: UInt32) -> UInt32 { max(2, UInt32((Double(shorter) / 150).rounded())) }
    public static func highlightStroke(shorter: UInt32) -> UInt32 { max(8, UInt32((Double(shorter) / 30).rounded())) }
    public static func textSize(shorter: UInt32) -> UInt32 { max(16, UInt32((Double(shorter) / 18).rounded())) }

    /*
     * A crop ratio in the image's current orientation: width over height, a portrait image's 4:3 being 3
     * wide by 4 tall. Nil for Free.
     */
    public static func ratio(_ ratio: CropRatio, width: UInt32, height: UInt32) -> Double? {
        let portrait = height > width
        switch ratio {
        case .free: return nil
        case .square: return 1
        case .fourThree: return portrait ? 3.0 / 4.0 : 4.0 / 3.0
        case .threeTwo: return portrait ? 2.0 / 3.0 : 3.0 / 2.0
        case .sixteenNine: return portrait ? 9.0 / 16.0 : 16.0 / 9.0
        }
    }

    public enum CropRatio: String, CaseIterable, Sendable, Identifiable {
        case free = "Free", square = "Square", fourThree = "4:3", threeTwo = "3:2", sixteenNine = "16:9"
        public var id: String { rawValue }
    }

    /*
     * The largest box of `ratio` (width over height) centred in a `width` by `height` image, in whole pixels:
     * what a ratio picked starts from.
     */
    public static func fitted(ratio: Double, width: UInt32, height: UInt32) -> (left: UInt32, top: UInt32, width: UInt32, height: UInt32) {
        let w = Double(width), h = Double(height)
        let (fw, fh) = w / h > ratio ? (h * ratio, h) : (w, w / ratio)
        let bw = max(1, min(width, UInt32(fw.rounded()))), bh = max(1, min(height, UInt32(fh.rounded())))
        return ((width - bw) / 2, (height - bh) / 2, bw, bh)
    }

    /* A resize's other side, proportions kept, never larger than the image and never under one pixel. */
    public static func keptHeight(width: UInt32, of size: (width: UInt32, height: UInt32)) -> UInt32 {
        let width = min(width, size.width)
        return max(1, min(size.height, UInt32((Double(width) * Double(size.height) / Double(size.width)).rounded())))
    }

    public static func keptWidth(height: UInt32, of size: (width: UInt32, height: UInt32)) -> UInt32 {
        let height = min(height, size.height)
        return max(1, min(size.width, UInt32((Double(height) * Double(size.width) / Double(size.height)).rounded())))
    }
}

// MARK: The save's choices

extension ImageEditing {
    /* Why a save asks before a new version: a redaction, or a shared image's location. */
    public enum Reason: Sendable, Equatable { case redaction, location }

    /* How an edit is saved: a new version, a new file beside it (a HEIC), or asked first. */
    public enum Plan: Sendable, Equatable {
        case version
        case newFile(EditedMark)
        case ask(Reason)
    }

    /* The operations recorded since the list as last saved: what follows the longest prefix the two share. */
    public static func sinceSave(_ operations: [ImageEditOp], saved: [ImageEditOp]) -> [ImageEditOp] {
        let shared = zip(operations, saved).prefix { $0 == $1 }.count
        return Array(operations.dropFirst(shared))
    }

    public static func mark(_ reason: Reason) -> EditedMark { reason == .redaction ? .redacted : .noLocation }

    public static func askTitle(_ reason: Reason) -> String {
        reason == .redaction ? "Save the redacted image" : "Save without the location"
    }

    public static func askText(_ reason: Reason) -> String {
        reason == .redaction
            ? "A new version would keep the unredacted original in this file’s history, where anyone who can open the file can see it."
            : "A new version would keep the original, with its location, in this file’s history, where anyone who can open the file can see it."
    }

    public static let saveNewFile = "Save as a new file"
    public static let replaceAndDelete = "Replace and delete the original"
    public static let confirmTitle = "Delete the original for good?"
    public static let confirmButton = "Replace and delete"

    /* The confirmation's text, and who could already have the original when the file is shared. */
    public static func confirmText(_ reason: Reason, who: String?) -> String {
        let lost = reason == .redaction
            ? "The unredacted original and its earlier versions are deleted for good."
            : "The original, with its location and camera details, and its earlier versions are deleted for good."
        guard let who else { return lost }
        return "\(lost) \(who) could already have opened or kept it."
    }

    /* "Sam, Alex and anyone with the link": everyone the file and its folders are shared with, by first name, the link last. */
    public static func who(people: [String], links: Bool) -> String? {
        var seen = Set<String>()
        let names = people.filter { seen.insert($0).inserted } + (links ? ["anyone with the link"] : [])
        switch names.count {
        case 0: return nil
        case 1: return names[0].prefix(1).uppercased() + names[0].dropFirst()
        default:
            let list = names.dropLast().joined(separator: ", ") + " and " + names.last!
            return list.prefix(1).uppercased() + list.dropFirst()
        }
    }

    /* Someone else's share or a family folder, or sharing this phone doesn't know: who can open it isn't listed. */
    public static let peopleWhoCanOpen = "People who can open this folder"

    /* Whether the file a save writes may be shared, for its question, and who to name in the confirmation. */
    public struct Audience: Equatable, Sendable {
        public let shared: Bool
        public let who: String?
        /* Someone else's place, a family folder, or an answer that can't be had or isn't whole: possibly shared, never private. */
        public static let unknown = Audience(shared: true, who: peopleWhoCanOpen)
    }

    /*
     * The audience of a file of the own drive, from the server's answers (Vault.sharingNow): what is shared, and each
     * folder above the file with its own parent. Only folders that lead to the drive's top one, none of them shared, say
     * private; a folder the answer doesn't have is possibly shared.
     */
    static func audience(of file: String, in fileParent: String?, folders: [String: String?], entry: (String) -> SharingIndex.Entry?,
                         firstName: (ShareView.Grantee) -> String) -> Audience {
        var people: [String] = []
        var links = false
        func look(_ id: String) {
            guard let here = entry(id) else { return }
            people += here.people.map(firstName)
            links = links || here.links > 0
        }
        look(file)
        var cursor = fileParent
        var steps = 0
        while let id = cursor {
            look(id)
            steps += 1
            guard steps < 256, let above = folders[id] else { return .unknown }
            cursor = above
        }
        let named = who(people: people, links: links)
        return Audience(shared: named != nil, who: named)
    }

    /*
     * The row whose name and mark the editor's header shows after a save: the landed row only when it lists the very
     * version this save published in the editor's folder (TextEditing.speaksFor), else the one it showed before. Someone
     * else's newer version, or the file elsewhere, never takes the mark off the image that was read.
     */
    public static func marked(_ shown: Opened, after landed: Opened, versionId: String?, at destination: EditDestination?) -> Opened {
        TextEditing.speaksFor(landed, versionId: versionId, at: destination) ? landed : shown
    }

    /* Whether the viewer offers the image editor: an image by its bytes, small enough, the current version, and the edit tools of its place. */
    public static func offersEdit(image: Bool, size: UInt64?, earlierVersion: Bool, editTools: Bool) -> Bool {
        image && !earlierVersion && (size ?? 0) <= maxBytes && editTools
    }

    public static let savedPurged = "Saved. Earlier versions deleted."
    public static let savedNotPurged = "Saved. An earlier version couldn’t be deleted: delete it from Versions."
    public static let savedServerTooOld =
        "Saved. This server can’t yet delete earlier versions only while yours is the newest, so nothing was deleted: delete them from Versions. Whoever runs it needs to update HushOS."
}

/* What a save renders: the operations, and whether the photo's details go. An opened image as it is: none, kept. */
public struct ImageEdit: Equatable, Sendable {
    public var operations: [ImageEditOp]
    /* Remove location and camera details: off each time the editor opens. */
    public var removeDetails: Bool

    public init(_ operations: [ImageEditOp] = [], removeDetails: Bool = false) {
        self.operations = operations
        self.removeDetails = removeDetails
    }
}

/*
 * What a version of the file shows, or may: the operations it has, so a redaction past these isn't in it, and whether it may
 * name a place.
 */
public struct ImageShown: Equatable, Sendable {
    public let operations: [ImageEditOp]
    public let location: Bool

    /* A version this session never read: it may hold anything an edit removes. */
    public static let unread = ImageShown(operations: [], location: true)
}

/*
 * The versions of the file written that this session knows, by id: the one it opened (`from`) and every one it saved since
 * (docs/editing-design.md, "As built: the photo's details", the table; the web's `Known`, Android's).
 */
struct ImageKnown: Equatable, Sendable {
    let from: String?
    var versions: [String: ImageShown] = [:]

    init(_ versionId: String?, _ shown: ImageShown) {
        from = versionId
        saved(versionId, shown)
    }

    mutating func saved(_ versionId: String?, _ shown: ImageShown) {
        if let versionId { versions[versionId] = shown }
    }

    /*
     * What a save over the version `over` would leave in the history: what every version there shows together, from the
     * file's list as the server has it now, newest first. Those older than the one opened were there before and aren't this
     * edit's. Any other this session doesn't know is someone else's, whatever version is current: one saved and then set
     * aside by a restore too. No list, or one without the version the save goes over, says nothing.
     */
    func behind(_ listed: [String]?, over: String?) -> ImageShown {
        guard let listed, let over, listed.contains(over) else { return .unread }
        let left = listed.firstIndex { $0 == from }.map { listed[...$0] } ?? listed[...]
        let shown = left.map { versions[$0] ?? .unread }
        let alike = shown.dropFirst().reduce(shown[0].operations) { all, one in
            Array(zip(all, one.operations).prefix { $0 == $1 }.map(\.0))
        }
        return ImageShown(operations: alike, location: shown.contains(where: \.location))
    }
}

/*
 * One editing session's saves and the question each asks first (docs/editing-design.md, "Redaction"; the web's
 * edit-save.ts `savePlan`). History is no hiding place: an earlier version stays for everyone who can open the file. So a
 * redaction that a version behind the save doesn't have asks, and a shared photo's location asks of a save that removes it
 * while a version behind it may still show it (ImageKnown.behind). While the editor still writes to a HEIC, a save is a new JPEG
 * beside it; once it writes to that JPEG, the same rules apply.
 */
public struct ImageSaveState: Equatable, Sendable {
    /* The edit as last saved in this session (the image as opened before the first save). */
    public private(set) var saved = ImageEdit()
    private let hasLocation: Bool
    private var known: ImageKnown
    /* The file written is the HEIC opened: a save makes a new JPEG beside it. */
    public private(set) var writingHeic: Bool
    /* The file written has a video beside its picture, which a save without its details would lose: a new file never has. */
    public private(set) var motion: Bool

    /* `versionId`: the version opened. */
    public init(heic: Bool, motion: Bool = false, hasLocation: Bool, versionId: String?) {
        writingHeic = heic
        self.motion = motion
        self.hasLocation = hasLocation
        known = ImageKnown(versionId, ImageShown(operations: [], location: hasLocation))
    }

    /* Changes to save or lose: the edit isn't the one last saved. */
    public func changed(_ edit: ImageEdit) -> Bool { edit != saved }

    /* Behind a save over `over`, where the server lists `versions` now. A new JPEG beside a HEIC leaves the HEIC: its name says what that shows. */
    func behind(_ versions: [String]?, over: String?) -> ImageShown {
        writingHeic ? known.from.flatMap { known.versions[$0] } ?? .unread : known.behind(versions, over: over)
    }

    /* Whether `edit` takes away anything a version behind it could show: only then is the server asked what is there. */
    func removes(_ edit: ImageEdit) -> Bool { ![.version, .newFile(.none)].contains(plan(edit, shared: true, behind: .unread)) }

    /*
     * How the next save of `edit` goes over what is `behind` it. `shared`: the file this save writes is shared now (people, a
     * link, someone else's place, a family).
     */
    func plan(_ edit: ImageEdit, shared: Bool, behind: ImageShown) -> ImageEditing.Plan {
        let redacts = imageEditRedacts(operations: ImageEditing.sinceSave(edit.operations, saved: behind.operations))
        let location = edit.removeDetails && behind.location && shared
        if writingHeic { return .newFile(redacts ? .redacted : location ? .noLocation : .none) }
        if redacts { return .ask(.redaction) }
        if location { return .ask(.location) }
        return .version
    }

    /* How a save landed. A new file that can't be found is never counted: the next save asks again. */
    public enum Landed: Equatable, Sendable {
        case version
        case newFile
        /* Replace and delete: the new version, and what its purge did. */
        case replaced(ImagePurge?)
    }

    /* A save of `edit` landed as `versionId` (nil when it can't be told: never known then), and the editor writes its result from here. */
    public mutating func landed(_ edit: ImageEdit, as versionId: String?, _ how: Landed) {
        saved = edit
        let shown = ImageShown(operations: edit.operations, location: hasLocation && !edit.removeDetails)
        switch how {
        case .version: known.saved(versionId, shown)
        case .newFile:
            known = ImageKnown(versionId, shown)
            writingHeic = false
            motion = false
        case .replaced(let purge):
            known.saved(versionId, shown)
            owesPurgeNotice = purge == .notAll || purge == .unsupported
        }
    }

    /*
     * A Replace and delete whose new version landed and whose purge left an earlier version (`notAll`: one refused, or
     * stopped by someone else's newer version): the person is told, and the editor never closes before they acknowledged it.
     */
    public private(set) var owesPurgeNotice = false

    public mutating func acknowledged() { owesPurgeNotice = false }

    /* What a close does now: tell about an unfinished purge first, ask about unsaved changes, or close. */
    public enum Close: Sendable, Equatable { case acknowledgePurge, askDiscard, close }

    public func close(_ edit: ImageEdit) -> Close {
        if owesPurgeNotice { return .acknowledgePurge }
        return changed(edit) ? .askDiscard : .close
    }
}

/*
 * The editor's operations, what Undo took back and Remove location and camera details (never part of Undo), with one
 * rule: while a question about them is open (the save's question, the deletion's confirmation, the stale choices) or
 * their save is on its way, nothing changes them (a gesture, Undo or Redo from the bar, the switch, a menu or a hardware
 * keyboard), and the save renders exactly the edit the question described (`asking`, taken when it opened).
 */
public struct ImageEditList: Equatable, Sendable {
    public private(set) var operations: [ImageEditOp]
    public private(set) var undone: [ImageEditOp]
    public private(set) var removeDetails: Bool
    /* The edit a question or a save is about, frozen until it is answered; nil when nothing is asked. */
    public private(set) var asking: ImageEdit?

    public init(operations: [ImageEditOp] = [], undone: [ImageEditOp] = [], removeDetails: Bool = false) {
        self.operations = operations
        self.undone = undone
        self.removeDetails = removeDetails
    }

    public var edit: ImageEdit { ImageEdit(operations, removeDetails: removeDetails) }
    public var frozen: Bool { asking != nil }

    /* Remove location and camera details turned on or off; refused while frozen. */
    @discardableResult public mutating func remove(_ details: Bool) -> Bool {
        guard asking == nil else { return false }
        removeDetails = details
        return true
    }

    /* Records `operation` (Redo's list cleared); refused while frozen. */
    @discardableResult public mutating func add(_ operation: ImageEditOp) -> Bool {
        guard asking == nil else { return false }
        operations.append(operation)
        undone = []
        return true
    }

    @discardableResult public mutating func undo() -> Bool {
        guard asking == nil, let last = operations.popLast() else { return false }
        undone.append(last)
        return true
    }

    @discardableResult public mutating func redo() -> Bool {
        guard asking == nil, let next = undone.popLast() else { return false }
        operations.append(next)
        return true
    }

    /* A question about the edit opens (or its save starts): the edit as it is now, frozen until `answered`. */
    public mutating func ask() -> ImageEdit {
        if let asking { return asking }
        asking = edit
        return edit
    }

    public mutating func answered() { asking = nil }
}

// MARK: Saving through the save path

/* What a replace-and-delete did once its version landed: every earlier version deleted, or not all. */
public enum ImagePurge: Sendable, Equatable {
    case deleted
    case notAll
    /* The server is from before deletes held to a version (404 on their route): nothing was deleted. */
    case unsupported
}

public enum ImageSave {
    /*
     * A new version of `file` holding the edit (its thumbnail made from the saved pixels), through the
     * text editor's session (TextSave's rules: one version per session, `stale` when someone else saved),
     * signed as the person's own writing.
     */
    public static func version(_ edited: ImageEditing.Edited, of file: Opened, in folder: Opened, startedFrom: String?,
                               start: TextSave.Start, session: EditSessionSave? = nil,
                               stillOn: @Sendable () async -> Bool = { true }) async throws -> TextSaved {
        guard await stillOn() else { throw TextEditing.SessionEnded() }
        let run = try await start([file], [.known(size: UInt64(edited.bytes.count), thumbnail: edited.thumbnail != nil)])
        guard await stillOn() else {
            await TextSave.end(run)
            throw TextEditing.SessionEnded()
        }
        let saved: VersionSaved
        do {
            saved = try await run.version(edited.bytes, of: file, in: folder, startedFrom: startedFrom, sources: .ownWriting,
                                          mime: edited.kind.mime, thumbnail: edited.thumbnail, editSession: session)
        } catch {
            if error is SaveRunStopped { throw error }
            let stopped = await run.cancel()
            throw ImageConvert.stopped(error, stopped)
        }
        await TextSave.end(run)
        switch saved {
        case .saved(let landed, let versionId): return .saved(landed, versionId: versionId)
        case .stale(let current): return .stale(currentVersionId: current)
        }
    }

    /* A new file beside `file` named `name` (the next free one there), signed as its source (`sources`). */
    public static func file(_ edited: ImageEditing.Edited, named name: String, in folder: Opened, sources: SaveSources,
                            start: TextSave.Start, stillOn: @Sendable () async -> Bool = { true }) async throws -> TextCopy {
        guard await stillOn() else { throw TextEditing.SessionEnded() }
        let run = try await start([folder], [.known(size: UInt64(edited.bytes.count), thumbnail: edited.thumbnail != nil)])
        guard await stillOn() else {
            await TextSave.end(run)
            throw TextEditing.SessionEnded()
        }
        let minted = MintedVersion()
        let made: Opened
        do {
            made = try await run.file(edited.bytes, name: name, mime: edited.kind.mime, sources: sources, thumbnail: edited.thumbnail,
                                      in: folder, minted: minted)
        } catch {
            if error is SaveRunStopped { throw error }
            let stopped = await run.cancel()
            throw ImageConvert.stopped(error, stopped)
        }
        await TextSave.end(run)
        return TextCopy(file: made, versionId: minted.id)
    }

    /*
     * A file's history as Replace and delete reads and deletes it: the versions listing, and one earlier version
     * deleted while the version named (`whileCurrent`) is still the current one (the server refuses with 409 `stale`
     * in the deletion's own transaction otherwise).
     */
    public struct History: Sendable {
        public let versions: @Sendable () async throws -> [VersionListView]
        public let discard: @Sendable (_ version: VersionListView, _ whileCurrent: String) async throws -> Void
        public init(versions: @escaping @Sendable () async throws -> [VersionListView],
                    discard: @escaping @Sendable (_ version: VersionListView, _ whileCurrent: String) async throws -> Void) {
            self.versions = versions
            self.discard = discard
        }

        /* Through the vault, as the Versions screen deletes: its family guard checked before every request. */
        public static func vault(_ vault: Vault, file: Opened) -> History {
            History(versions: { try await vault.versions(of: file.id) },
                    discard: { version, current in try await vault.discardVersion(version, of: file, whileCurrent: current) })
        }
    }

    /*
     * Replace and delete the original (docs/editing-design.md, "Redaction"): asked first (`confirm`, the
     * "Delete the original for good?" question), and nothing is drawn, saved or deleted unless it answers
     * yes. Then the edit drawn (`render`, its charge given back once the save has it) and saved as a new
     * version (`version`'s rules), then every earlier version purged (`purge`).
     */
    public static func replace(_ render: @Sendable () async throws -> RenderedEdit, of file: Opened, in folder: Opened, startedFrom: String?,
                               start: TextSave.Start, session: EditSessionSave? = nil,
                               confirm: @Sendable () async -> Bool, history: History,
                               stillOn: @Sendable () async -> Bool = { true }) async throws -> (saved: TextSaved, purge: ImagePurge?) {
        guard await confirm() else { throw CancellationError() }
        let rendered = try await render()
        defer { rendered.release() }
        let saved = try await version(rendered.edited, of: file, in: folder, startedFrom: startedFrom, start: start, session: session,
                                      stillOn: stillOn)
        guard case .saved(_, let versionId) = saved else { return (saved, nil) }
        guard let versionId else { return (saved, .notAll) }
        return (saved, await purge(keeping: versionId, history: history, stillOn: stillOn))
    }

    /*
     * Every earlier version deleted, as the Versions screen deletes one, each only while `versionId` (the version the
     * save just made) is current: nothing when the listing names another current, and no more once the server answers
     * that another is (`stale`), or that it has no such delete (a server from before them: `unsupported`, nothing
     * deleted). A version that won't go for any other reason leaves the rest to go on; then the history is read again,
     * and a delete that landed with its answer lost counts as done: only `versionId` left, and current, is `deleted`.
     */
    public static func purge(keeping versionId: String, history: History, stillOn: @Sendable () async -> Bool = { true }) async -> ImagePurge {
        guard let listed = try? await history.versions(), listed.first(where: \.current)?.id == versionId else { return .notAll }
        var failed = false
        for earlier in listed where !earlier.current && earlier.status == "ready" {
            guard await stillOn() else { return .notAll }
            do {
                try await history.discard(earlier, versionId)
            } catch DriveAPIError.stale {
                return .notAll
            } catch is HeldDeleteUnsupported {
                return .unsupported
            } catch {
                failed = true
            }
        }
        guard failed else { return .deleted }
        guard await stillOn(), let now = try? await history.versions() else { return .notAll }
        return now.count == 1 && now[0].id == versionId && now[0].current ? .deleted : .notAll
    }

    /*
     * The edit drawn and encoded in a tool run (ToolRuns: one at a time, on a thread of its own, the
     * watchdog over it, cancelled with the calling task), its bytes charged to the tools' budget until the
     * save has them (`release` once uploaded or dropped). The source stays in memory; nothing is written.
     */
    public static func rendered(_ source: Data, _ edit: ImageEdit, name: String, motion: Bool = true,
                                maxPixels: UInt64 = ImageEditing.maxPixels) async throws -> RenderedEdit {
        let lease = ImagesPdf.Lease()
        let refusal = RefusalBox()
        do {
            let edited = try await ToolRuns.shared.run("Editing \(name)") { control in
                do {
                    let edited = try ImageEditing.edit(source, operations: edit.operations, removeDetails: edit.removeDetails, motion: motion,
                                                          maxPixels: maxPixels) { try control.progress() }
                    lease.take(UInt64(edited.bytes.count), try ToolRuns.budget.produce(bytes: UInt64(edited.bytes.count), control: control))
                    return edited
                } catch let refused as ImageEditing.Refused {
                    refusal.set(refused)
                    throw refused
                }
            }
            return RenderedEdit(edited: edited, lease: lease)
        } catch {
            lease.release()
            if error is ToolFailed, let refused = refusal.value { throw refused }
            throw error
        }
    }

    final class RefusalBox: @unchecked Sendable {
        private let lock = NSLock()
        private var held: ImageEditing.Refused?
        var value: ImageEditing.Refused? { lock.withLock { held } }
        func set(_ refused: ImageEditing.Refused) { lock.withLock { if held == nil { held = refused } } }
    }
}

/* An edit rendered for a save, charged to the tools' budget until `release` (once it is uploaded or dropped). */
public final class RenderedEdit: @unchecked Sendable {
    public let edited: ImageEditing.Edited
    private let lease: ImagesPdf.Lease

    init(edited: ImageEditing.Edited, lease: ImagesPdf.Lease) {
        self.edited = edited
        self.lease = lease
    }

    public func release() { lease.release() }
    deinit { lease.release() }
}

// MARK: The pixels

/* 8-bit RGBA, premultiplied, top row first, in one RGB colour space: what the operations change. */
final class EditCanvas {
    let width: Int
    let height: Int
    let space: CGColorSpace
    private(set) var pixels: UnsafeMutableRawPointer
    var rowBytes: Int { width * 4 }

    init(width: Int, height: Int, space: CGColorSpace) throws {
        guard width > 0, height > 0 else { throw ImageEditing.Refused(ImageEditing.notSaved) }
        self.width = width
        self.height = height
        self.space = space
        pixels = UnsafeMutableRawPointer.allocate(byteCount: width * height * 4, alignment: 16)
        pixels.initializeMemory(as: UInt8.self, repeating: 0, count: width * height * 4)
    }

    /* The image drawn as it is, in its own colour space when that is RGB (else sRGB): its values never converted. */
    convenience init(_ image: CGImage) throws {
        let own = image.colorSpace.flatMap { $0.model == .rgb ? Self.alone($0) : nil }
        // The same values, now in the space as its profile alone has it.
        let image = own.flatMap { image.copy(colorSpace: $0) } ?? image
        let space = own ?? CGColorSpace(name: CGColorSpace.sRGB)!
        try self.init(width: image.width, height: image.height, space: space)
        let context = try self.context()
        context.interpolationQuality = .none
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    }

    /*
     * The colour space with its profile alone: a profile says how long it is (ICC.1, 7.2), and Core Graphics keeps, and
     * writes into a saved file, whatever the source had after it. Nil when it says it is longer than it is, so is none.
     */
    private static func alone(_ space: CGColorSpace) -> CGColorSpace? {
        guard let profile = space.copyICCData() as Data?, profile.count >= 4 else { return space }
        let length = profile.prefix(4).reduce(0) { $0 << 8 | Int($1) }
        if length == profile.count { return space }
        return length < profile.count ? CGColorSpace(iccData: profile.prefix(length) as CFData) : nil
    }

    deinit { pixels.deallocate() }

    func context() throws -> CGContext {
        guard let context = CGContext(data: pixels, width: width, height: height, bitsPerComponent: 8, bytesPerRow: rowBytes,
                                      space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        else { throw ImageEditing.Refused(ImageEditing.notSaved) }
        return context
    }

    /* A copy of the pixels as an image: with its alpha, or opaque (every pixel's alpha skipped). */
    func image(alpha: Bool) throws -> CGImage {
        let data = Data(bytes: pixels, count: rowBytes * height)
        guard let provider = CGDataProvider(data: data as CFData),
              let image = CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: rowBytes, space: space,
                                  bitmapInfo: CGBitmapInfo(rawValue: (alpha ? CGImageAlphaInfo.premultipliedLast : .noneSkipLast).rawValue),
                                  provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
        else { throw ImageEditing.Refused(ImageEditing.notSaved) }
        return image
    }

    /* The pixel at (x, y), top row first: red, green, blue, alpha (premultiplied). */
    func at(_ x: Int, _ y: Int) -> [UInt8] {
        let row = pixels.advanced(by: y * rowBytes + x * 4).assumingMemoryBound(to: UInt8.self)
        return (0..<4).map { row[$0] }
    }

    private var buffer: vImage_Buffer {
        vImage_Buffer(data: pixels, height: vImagePixelCount(height), width: vImagePixelCount(width), rowBytes: rowBytes)
    }

    func cropped(x: Int, y: Int, width: Int, height: Int) throws -> EditCanvas {
        let out = try EditCanvas(width: width, height: height, space: space)
        for row in 0..<height {
            out.pixels.advanced(by: row * out.rowBytes).copyMemory(from: pixels.advanced(by: (y + row) * rowBytes + x * 4), byteCount: out.rowBytes)
        }
        return out
    }

    /* Turned clockwise by quarter turns (vImage counts them the other way). */
    func rotated(turns: Int) throws -> EditCanvas {
        let swap = turns % 2 == 1
        let out = try EditCanvas(width: swap ? height : width, height: swap ? width : height, space: space)
        var source = buffer
        var target = out.buffer
        let constant: UInt8 = [0, UInt8(kRotate90DegreesClockwise), UInt8(kRotate180DegreesClockwise), UInt8(kRotate270DegreesClockwise)][turns % 4]
        var back: [UInt8] = [0, 0, 0, 0]
        guard vImageRotate90_ARGB8888(&source, &target, constant, &back, vImage_Flags(kvImageNoFlags)) == kvImageNoError else {
            throw ImageEditing.Refused(ImageEditing.notSaved)
        }
        return out
    }

    func flip(horizontal: Bool) throws {
        var source = buffer
        var target = buffer
        let done = horizontal
            ? vImageHorizontalReflect_ARGB8888(&source, &target, vImage_Flags(kvImageNoFlags))
            : vImageVerticalReflect_ARGB8888(&source, &target, vImage_Flags(kvImageNoFlags))
        guard done == kvImageNoError else { throw ImageEditing.Refused(ImageEditing.notSaved) }
    }

    /* Brought down to exactly this size, Lanczos (premultiplied, so a transparent edge never darkens). */
    func resized(width: Int, height: Int) throws -> EditCanvas {
        let out = try EditCanvas(width: width, height: height, space: space)
        var source = buffer
        var target = out.buffer
        guard vImageScale_ARGB8888(&source, &target, nil, vImage_Flags(kvImageHighQualityResampling)) == kvImageNoError else {
            throw ImageEditing.Refused(ImageEditing.notSaved)
        }
        return out
    }

    /* A solid box, opaque whatever was under it: written into the pixels, never blended. */
    func fill(x: Int, y: Int, width w: Int, height h: Int, rgb: [UInt8]) {
        let x0 = max(0, x), y0 = max(0, y), x1 = min(width, x + w), y1 = min(height, y + h)
        guard x0 < x1, y0 < y1, rgb.count == 3 else { return }
        let pixel = [rgb[0], rgb[1], rgb[2], 255]
        for row in y0..<y1 {
            let line = pixels.advanced(by: row * rowBytes).assumingMemoryBound(to: UInt8.self)
            for column in x0..<x1 {
                let at = column * 4
                line[at] = pixel[0]
                line[at + 1] = pixel[1]
                line[at + 2] = pixel[2]
                line[at + 3] = 255
            }
        }
    }

    /* An annotation drawn over the pixels, its geometry scaled by (sx, sy) from full resolution to this canvas. */
    func draw(_ operation: ImageEditOp, sx: Double, sy: Double) {
        guard let context = try? context() else { return }
        // Top-left origin, y down, as the operations' pixels are.
        context.translateBy(x: 0, y: CGFloat(height))
        context.scaleBy(x: 1, y: -1)
        context.setShouldAntialias(true)
        context.setLineCap(.round)
        context.setLineJoin(.round)
        let scale = CGFloat((sx + sy) / 2)
        func point(_ x: Int32, _ y: Int32) -> CGPoint { CGPoint(x: Double(x) * sx, y: Double(y) * sy) }
        switch operation {
        case .box(let left, let top, let width, let height, let colour, let stroke):
            context.setStrokeColor(Self.colour(colour))
            context.setLineJoin(.miter)
            context.setLineWidth(CGFloat(stroke) * scale)
            context.stroke(CGRect(x: Double(left) * sx, y: Double(top) * sy, width: Double(width) * sx, height: Double(height) * sy))
        case .arrow(let x1, let y1, let x2, let y2, let colour, let stroke):
            let tail = point(x1, y1), tip = point(x2, y2)
            let length = CGFloat(max(12, 4 * Double(stroke))) * scale
            let back = atan2(tail.y - tip.y, tail.x - tip.x)
            let spread = 28 * Double.pi / 180
            let path = CGMutablePath()
            path.move(to: tail)
            path.addLine(to: tip)
            path.move(to: CGPoint(x: tip.x + length * cos(back + spread), y: tip.y + length * sin(back + spread)))
            path.addLine(to: tip)
            path.addLine(to: CGPoint(x: tip.x + length * cos(back - spread), y: tip.y + length * sin(back - spread)))
            context.setStrokeColor(Self.colour(colour))
            context.setLineWidth(CGFloat(stroke) * scale)
            context.addPath(path)
            context.strokePath()
        case .highlight(let points, let colour, let stroke):
            guard let first = points.first else { return }
            let path = CGMutablePath()
            path.move(to: point(first.x, first.y))
            // One point is a dot: a line to itself, drawn with its round caps.
            for each in points.count == 1 ? points : Array(points.dropFirst()) { path.addLine(to: point(each.x, each.y)) }
            // One stroke at 40 %: where the line crosses itself it is covered once, never twice.
            context.setStrokeColor(Self.colour(colour, alpha: ImageEditing.highlightAlpha))
            context.setLineWidth(CGFloat(stroke) * scale)
            context.addPath(path)
            context.strokePath()
        case .text(let x, let y, let text, let colour, let size):
            let px = CGFloat(size) * CGFloat(sy)
            let font = CTFontCreateUIFontForLanguage(.emphasizedSystem, px, nil) ?? CTFontCreateWithName("Helvetica-Bold" as CFString, px, nil)
            let ascent = CTFontGetAscent(font), descent = CTFontGetDescent(font)
            // The em box's top at y: the baseline an em's share of the ascent below it.
            let baseline = Double(y) * sy + Double(px * ascent / max(1, ascent + descent))
            let attributes: [NSAttributedString.Key: Any] = [
                NSAttributedString.Key(kCTFontAttributeName as String): font,
                NSAttributedString.Key(kCTForegroundColorAttributeName as String): Self.colour(colour),
            ]
            let line = CTLineCreateWithAttributedString(NSAttributedString(string: text, attributes: attributes))
            context.textMatrix = CGAffineTransform(scaleX: 1, y: -1)
            context.textPosition = CGPoint(x: Double(x) * sx, y: baseline)
            CTLineDraw(line, context)
        default:
            return
        }
    }

    static func colour(_ colour: EditColour, alpha: Double = 1) -> CGColor {
        let rgb = imageEditRgb(colour: colour)
        return CGColor(colorSpace: CGColorSpace(name: CGColorSpace.sRGB)!,
                       components: [CGFloat(rgb[0]) / 255, CGFloat(rgb[1]) / 255, CGFloat(rgb[2]) / 255, CGFloat(alpha)])!
    }
}

// MARK: The screen's copy

extension ImageEditing {
    /* The operations drawn on the screen's copy (`opened.preview`): what the editor shows after each change. */
    /*
     * `cancelled` is asked before each operation and before the copy is made: a render a newer one superseded (or
     * the editor closed) stops there and gives nothing.
     */
    public static func preview(_ opened: Source, operations: [ImageEditOp], cancelled: () -> Bool = { false }) -> CGImage? {
        struct Superseded: Error {}
        guard !cancelled(),
              let canvas = try? render(opened.preview, fullWidth: opened.width, fullHeight: opened.height, operations: operations,
                                       check: { if cancelled() { throw Superseded() } }),
              !cancelled() else { return nil }
        return try? canvas.image(alpha: true)
    }

    /* The size the operations leave the image at (the core's image_edit_size), nil when it refuses them. */
    public static func size(_ opened: Source, operations: [ImageEditOp]) -> (width: UInt32, height: UInt32)? {
        imageEditSize(width: opened.width, height: opened.height, operations: operations).map { ($0.width, $0.height) }
    }
}
