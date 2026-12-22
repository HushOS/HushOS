import CoreGraphics
import Foundation
import HushOSCore
import ImageIO
import UniformTypeIdentifiers

/*
 * Convert, then Format or size (docs/file-tools-design.md, feature (e)), as the web converts: each
 * image to JPEG, PNG or WebP, upright, optionally brought down to a longest side (never enlarged),
 * its colour profile kept, its EXIF kept with the orientation reset to upright unless the person
 * asked for location and camera details to be removed. ImageIO decodes (HEIC included, section 6)
 * and writes JPEG and PNG; it can't write WebP, so the core's libwebp does (`imageWebpEncode`). The
 * sizes and names are the core's (`imageConvertSize`, `imageConvertedName`), held with the web's to
 * one table. Each image is converted in a tool run of its own (ToolRuns: one at a time, the
 * watchdog over it), charged to the budget until it is saved, and saved beside its source through
 * the save path, so a stop at any point leaves nothing.
 */
public enum ImageConvert {
    public static var limits: ImageConvertLimits { imageConvertLimits(deviceMemoryBytes: ProcessInfo.processInfo.physicalMemory) }

    /* The images Convert takes: the same as One PDF (JPEG, PNG, HEIC, WebP, AVIF, GIF, BMP). */
    public static func takes(_ item: Opened) -> Bool { ImagesPdf.takes(item) }

    /* Past 200 images or one past 64 MB, nothing is converted here. */
    public static func refusesSelection(_ items: [Opened]) -> Bool {
        items.count > Int(limits.maxImages) || items.contains { ($0.size ?? 0) > limits.maxBytes }
    }

    public static let mixedFolders = "These images are in different folders. Convert images from one folder at a time."

    public static let longestSides: [UInt32] = [1024, 2048, 4096]

    /* A custom longest side as typed: whole pixels from 16 to 65,500, or nil. */
    public static func parseLongest(_ text: String) -> UInt32? {
        let trimmed = text.trimmingCharacters(in: .whitespaces)
        guard (1...6).contains(trimmed.count), trimmed.allSatisfy(\.isASCII), trimmed.allSatisfy(\.isNumber),
              let value = UInt32(trimmed), (16...65_500).contains(value) else { return nil }
        return value
    }

    public static func mime(_ format: ImageFormat) -> String {
        switch format {
        case .jpeg: "image/jpeg"
        case .png: "image/png"
        case .webp: "image/webp"
        }
    }

    /* The person's words for a refusal, naming the image. */
    public static func words(code: String, name: String) -> String {
        switch code {
        case "too-many-pixels": "“\(name)” is too large to convert on this phone."
        case "too-large-source": "“\(name)” is larger than 64 MB, too large to convert here."
        case "too-large": "“\(name)” would be larger than 256 MB converted. Choose a smaller size or another format."
        case "animated": "“\(name)” moves, and only its first frame would be kept, so it wasn’t cleaned or shared."
        case "motion": "“\(name)” is a motion photo, and its video would be lost, so it wasn’t cleaned or shared."
        default: "“\(name)” is damaged, or isn’t an image HushOS can convert."
        }
    }

    public struct Refused: Error, Equatable { public let code: String }

    public struct Converted: Sendable {
        public let bytes: Data
        public let thumbnail: Data?
        public let size: ConvertedSize
    }

    /* JPEG and lossy WebP at 92, as editing saves (editing-design.md, "The engine"). */
    static let quality = 0.92
    /* The largest result: what one in-memory upload holds (the web's RESULT_MAX_BYTES). */
    public static let resultMaxBytes = 256 << 20

    /*
     * One image converted, synchronously (a tool run's work): refused past `maxPixels` by its header,
     * before a pixel is decoded. `check` is called between steps, so a stopped run ends there.
     */
    public static func convert(
        _ bytes: Data, format: ImageFormat, longest: UInt32?, strip: Bool, maxPixels: UInt64, check: () throws -> Void = {}
    ) throws -> Converted {
        guard let source = CGImageSourceCreateWithData(bytes as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
              CGImageSourceGetCount(source) > 0,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int, width > 0, height > 0
        else { throw Refused(code: "damaged") }
        if UInt64(width) * UInt64(height) > maxPixels { throw Refused(code: "too-many-pixels") }
        let orientation = (properties[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1
        let turned = (5...8).contains(orientation)
        let size = imageConvertSize(width: UInt32(turned ? height : width), height: UInt32(turned ? width : height), longest: longest)
        try check()
        // Upright, at the size asked (ImageIO scales as it decodes), in the image's own colour space.
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: max(size.width, size.height),
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard var image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { throw Refused(code: "damaged") }
        if image.width != Int(size.width) || image.height != Int(size.height) {
            image = try redraw(image, width: Int(size.width), height: Int(size.height), opaque: false)
        }
        image = try withProfileAlone(image)
        try check()
        let lossless = isLossless(bytes)
        let metadata = strip ? nil : kept(properties)
        let encoded: Data
        switch format {
        case .jpeg:
            if hasAlpha(image) { image = try redraw(image, width: image.width, height: image.height, opaque: true) }
            encoded = try write(image, type: UTType.jpeg, metadata: metadata, quality: quality)
        case .png:
            encoded = try write(image, type: UTType.png, metadata: metadata, quality: nil)
        case .webp:
            // Tagged with the space the pixels were drawn in, never a grey or CMYK source's own.
            let (rgba, space) = try unpremultipliedRGBA(image)
            // The tiny JPEG's 8 x 8 written over by this picture's size.
            let exif = try metadata.flatMap { try exifBlock($0) }.map {
                imageExifResize(tiff: $0, width: UInt32(image.width), height: UInt32(image.height))
            }
            do {
                encoded = try imageWebpEncode(
                    rgba: rgba, width: UInt32(image.width), height: UInt32(image.height), lossless: lossless,
                    quality: Float(quality * 100), icc: space.copyICCData() as Data?, exif: exif)
            } catch ImageConvertError.Refused(let code) {
                throw Refused(code: code)
            }
        }
        if encoded.count > resultMaxBytes { throw Refused(code: "too-large") }
        try check()
        return Converted(bytes: encoded, thumbnail: ImagesPdfImages.thumbnail(encoded), size: size)
    }

    /* A PNG, GIF or BMP is converted to lossless WebP; anything else (a photo) to lossy, as the web does. */
    static func isLossless(_ bytes: Data) -> Bool {
        ImagesPdfImages.isPng(bytes) || bytes.starts(with: Array("GIF8".utf8)) || bytes.starts(with: Array("BM".utf8))
    }

    /*
     * What the output keeps of the source's metadata: everything (EXIF, GPS, TIFF, IPTC, makers'
     * own), the orientation upright now the pixels are, and the sizes left for ImageIO to write.
     */
    static func kept(_ properties: [CFString: Any]) -> [CFString: Any] {
        var kept = properties
        for key in [kCGImagePropertyPixelWidth, kCGImagePropertyPixelHeight, kCGImagePropertyDepth, kCGImagePropertyHasAlpha,
                    kCGImagePropertyColorModel, kCGImagePropertyProfileName, kCGImagePropertyFileSize] {
            kept.removeValue(forKey: key)
        }
        kept[kCGImagePropertyOrientation] = 1
        if var tiff = kept[kCGImagePropertyTIFFDictionary] as? [CFString: Any] {
            tiff[kCGImagePropertyTIFFOrientation] = 1
            kept[kCGImagePropertyTIFFDictionary] = tiff
        }
        if var exif = kept[kCGImagePropertyExifDictionary] as? [CFString: Any] {
            exif.removeValue(forKey: kCGImagePropertyExifPixelXDimension)
            exif.removeValue(forKey: kCGImagePropertyExifPixelYDimension)
            kept[kCGImagePropertyExifDictionary] = exif
        }
        return kept
    }

    static func write(_ image: CGImage, type: UTType, metadata: [CFString: Any]?, quality: Double?) throws -> Data {
        let out = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil) else {
            throw Refused(code: "damaged")
        }
        var properties = metadata ?? [:]
        if let quality { properties[kCGImageDestinationLossyCompressionQuality] = quality }
        CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw Refused(code: "damaged") }
        return out as Data
    }

    /*
     * The EXIF as WebP's EXIF chunk holds it (the TIFF structure), from what ImageIO writes into a
     * JPEG: an 8 x 8 picture is written with the metadata and its APP1 taken back. Nil when it has none.
     */
    static func exifBlock(_ metadata: [CFString: Any]) throws -> Data? {
        guard let context = CGContext(data: nil, width: 8, height: 8, bitsPerComponent: 8, bytesPerRow: 32,
                                      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue),
              let tiny = context.makeImage() else { return nil }
        let jpeg = [UInt8](try write(tiny, type: .jpeg, metadata: metadata, quality: 0.5))
        var at = 2
        while at + 4 <= jpeg.count, jpeg[at] == 0xFF {
            let marker = jpeg[at + 1]
            let length = Int(jpeg[at + 2]) << 8 | Int(jpeg[at + 3])
            if marker == 0xDA || length < 2 || at + 2 + length > jpeg.count { return nil }
            let body = jpeg[(at + 4)..<(at + 2 + length)]
            if marker == 0xE1, body.starts(with: Array("Exif\0\0".utf8)) { return Data(body.dropFirst(6)) }
            at += 2 + length
        }
        return nil
    }

    /*
     * The image, where its colour profile is one and nothing else; else drawn in Display P3. A profile says how long it is
     * (ICC.1, 7.2), and Core Graphics writes into a file whatever the source had after it. It can't be told to drop that: a
     * space made from the profile alone is the one it already has, what follows it included.
     */
    static func withProfileAlone(_ image: CGImage) throws -> CGImage {
        guard let profile = image.colorSpace?.copyICCData() as Data?, !isWhole([UInt8](profile)) else { return image }
        return try redraw(image, width: image.width, height: image.height, opaque: !hasAlpha(image), in: CGColorSpace(name: CGColorSpace.displayP3)!)
    }

    /* A profile exactly as long as it says, its table and every tag inside that (the web's declaredProfile). */
    static func isWhole(_ profile: [UInt8]) -> Bool {
        func u32(_ at: Int) -> Int { profile[at..<(at + 4)].reduce(0) { $0 << 8 | Int($1) } }
        guard profile.count >= 132, u32(0) == profile.count, profile[36..<40].elementsEqual("acsp".utf8) else { return false }
        let table = 132 + 12 * u32(128)
        return table <= profile.count && stride(from: 132, to: table, by: 12).allSatisfy { u32($0 + 4) + u32($0 + 8) <= profile.count }
    }

    static func hasAlpha(_ image: CGImage) -> Bool {
        switch image.alphaInfo {
        case .none, .noneSkipLast, .noneSkipFirst: false
        default: true
        }
    }

    /* Drawn again at exactly this size in the image's own colour space (RGB), on white when `opaque`. */
    static func redraw(_ image: CGImage, width: Int, height: Int, opaque: Bool, in other: CGColorSpace? = nil) throws -> CGImage {
        let space = other ?? image.colorSpace.flatMap { $0.model == .rgb ? $0 : nil } ?? CGColorSpace(name: CGColorSpace.sRGB)!
        guard let context = CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space,
            bitmapInfo: (opaque ? CGImageAlphaInfo.noneSkipLast : CGImageAlphaInfo.premultipliedLast).rawValue
        ) else { throw Refused(code: "damaged") }
        context.interpolationQuality = .high
        if opaque {
            context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
            context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        }
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let drawn = context.makeImage() else { throw Refused(code: "damaged") }
        return drawn
    }

    /*
     * The pixels as libwebp takes them: RGBA, not premultiplied, in the image's own colour space
     * when it is RGB, else sRGB; with the space they were drawn in, which the output is tagged with.
     */
    static func unpremultipliedRGBA(_ image: CGImage) throws -> (Data, CGColorSpace) {
        let width = image.width, height = image.height
        let space = image.colorSpace.flatMap { $0.model == .rgb ? $0 : nil } ?? CGColorSpace(name: CGColorSpace.sRGB)!
        var rgba = Data(count: width * height * 4)
        let drawn = rgba.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(
                data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else { return false }
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard drawn else { throw Refused(code: "damaged") }
        rgba.withUnsafeMutableBytes { buffer in
            let bytes = buffer.bindMemory(to: UInt8.self)
            for at in stride(from: 0, to: bytes.count, by: 4) {
                let alpha = Int(bytes[at + 3])
                guard alpha != 255 else { continue }
                for channel in 0..<3 {
                    bytes[at + channel] = alpha == 0 ? 0 : UInt8(min(255, (Int(bytes[at + channel]) * 255 + alpha / 2) / alpha))
                }
            }
        }
        return (rgba, space)
    }
}

/* Why a conversion stopped before anything was saved, in the person's words. */
public struct ImageConvertRefused: Error, Equatable, WordedError {
    public let message: String
    public init(_ message: String) { self.message = message }
    public var errorDescription: String? { message }
}

// MARK: Making and saving

extension ImageConvert {
    /*
     * Converts `images` into `folder` (where they are), each beside its source under the next free
     * name: the room checked and the run recorded first, then each image read, converted and saved
     * in turn. `progress` hears images done of all. Any failure, a cancel included, removes what
     * the run saved and throws: SaveRefused (nothing was started), ImageConvertRefused,
     * ToolCancelled, ToolFailed or SaveRunStopped.
     */
    public static func make(
        vault: Vault, images: [Opened], folder: Opened, format: ImageFormat, longest: UInt32?, strip: Bool,
        progress: @escaping @Sendable (Int, Int) -> Void = { _, _ in }
    ) async throws -> [Opened] {
        guard ImagesPdf.oneFolder(images), images.allSatisfy({ $0.node.parentId == folder.id }) else {
            throw ImageConvertRefused(mixedFolders)
        }
        if let large = images.first(where: { ($0.size ?? 0) > limits.maxBytes }) {
            throw ImageConvertRefused(words(code: "too-large-source", name: large.name))
        }
        let run = try await SaveRun.start(writer: vault, targets: [folder],
                                          results: images.map { .fromSources(sourcesSize: $0.size ?? 0, thumbnail: true) })
        do {
            var saved: [Opened] = []
            let maxPixels = limits.maxPixels
            for (index, image) in images.enumerated() {
                progress(index, images.count)
                var sources: [SaveSource] = []
                if case let .from(each) = try await vault.copySources(of: image) { sources.append(contentsOf: each) }
                let lease = ImagesPdf.Lease()
                defer { lease.release() }
                let converted = try await produce(vault: vault, image: image, lease: lease) { bytes, check in
                    try convert(bytes, format: format, longest: longest, strip: strip, maxPixels: maxPixels, check: check)
                }
                let name = imageConvertedName(source: image.name, format: format, resized: converted.size.resized)
                saved.append(try await run.file(converted.bytes, name: name, mime: mime(format), sources: .from(sources),
                                                thumbnail: converted.thumbnail, in: folder))
                lease.release()
                // Stopped while it uploaded: what landed goes (the catch below cancels the run), never kept.
                try Task.checkCancellation()
            }
            progress(images.count, images.count)
            _ = await TextSave.end(run)
            return saved
        } catch {
            throw stopped(error, await run.cancel())
        }
    }

    /*
     * One image read and converted in a tool run of its own (ToolRuns: one at a time, the watchdog
     * over it) by `transform` (convert, as asked), its result charged to the budget through `lease`
     * until the caller has saved it. A refusal is thrown in the person's words (ImageConvertRefused).
     */
    static func produce(vault: Vault, image: Opened, lease: ImagesPdf.Lease,
                        transform: @escaping @Sendable (Data, () throws -> Void) throws -> Converted) async throws -> Converted {
        let refusal = Refusal()
        let refusals = SessionRefusals()
        do {
            return try await ToolRuns.shared.run("Converting \(image.name)") { control in
                let reader = try ImagesPdf.blocking {
                    do { return try await vault.toolReader(image, control: control, refusals: refusals) } catch {
                        refusals.note(error)
                        throw error
                    }
                }
                let bytes = try ImagesPdf.readWhole(size: reader.size()) { offset, length in try reader.readAt(offset: offset, length: length) }
                do {
                    let converted = try transform(bytes) { try control.progress() }
                    // Waits while the process holds 512 MB of results not yet uploaded.
                    lease.take(UInt64(converted.bytes.count),
                               try ToolRuns.budget.produce(bytes: UInt64(converted.bytes.count), control: control))
                    return converted
                } catch let refused as Refused {
                    let worded = ImageConvertRefused(words(code: refused.code, name: image.name))
                    refusal.set(worded)
                    throw worded
                }
            }
        } catch {
            if let refused = refusals.refused { throw refused }
            if let refused = refusal.value { throw refused }
            throw error
        }
    }

    /*
     * What a failed run says: a cancel, how its clean-up ended; a refusal, itself, with what may
     * still be there when the clean-up couldn't remove everything saved before it.
     */
    static func stopped(_ error: Error, _ stopped: SaveRunStopped) -> Error {
        if error is ToolCancelled || error is CancellationError { return stopped }
        if stopped.refusedSession != nil { return stopped }
        // A lost session stays itself, whatever the clean-up did: the app's session check must see it.
        if endsSession(error) { return error }
        guard stopped.cleanup.leavesSome else { return error }
        let reason = (error as? ImageConvertRefused)?.message ?? (error as? ToolFailed)?.message ?? ErrorWords.say(error) ?? toolFailedMessage()
        return ImageConvertRefused("\(reason) \(stopped.message)")
    }

    final class Refusal: @unchecked Sendable {
        private let lock = NSLock()
        private var held: ImageConvertRefused?
        var value: ImageConvertRefused? { lock.withLock { held } }
        func set(_ refused: ImageConvertRefused) { lock.withLock { if held == nil { held = refused } } }
    }
}
