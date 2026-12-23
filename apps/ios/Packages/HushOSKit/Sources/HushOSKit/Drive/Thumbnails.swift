import AVFoundation
import Foundation
import ImageIO
import UniformTypeIdentifiers

/* A small JPEG for the Files app and the in-app lists, as the web makes one at upload; nil when the file is neither an image nor a video, or it would not fit. */
public enum Thumbnails {
    public static let maxBytes = 65_536
    /* The long edge, as the web's: large enough for a grid tile on a dense screen. */
    public static let side = 512
    /* What a video is waited for, as on the web: then it goes up without a picture. */
    private static let videoWait = Duration.seconds(30)

    public static func make(for fileURL: URL, mime: String?) async -> Data? {
        let type = mime.flatMap { UTType(mimeType: $0) } ?? UTType(filenameExtension: fileURL.pathExtension)
        guard let type else { return nil }
        if type.conforms(to: .movie) {
            guard let frame = await frame(of: fileURL, mime: type.preferredMIMEType) else { return nil }
            return encoded { edge in scaled(frame, to: edge) }
        }
        guard type.conforms(to: .image), let source = CGImageSourceCreateWithURL(fileURL as CFURL, nil) else { return nil }
        return encoded { edge in
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceThumbnailMaxPixelSize: edge,
                kCGImageSourceCreateThumbnailWithTransform: true,
            ]
            // JPEG has no alpha: transparent images sit on the sheet colour, not on black.
            return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary).flatMap { flattened($0) }
        }
    }

    private static func encoded(_ picture: (Int) -> CGImage?) -> Data? {
        // Size first, then quality, as the web does: a sharp picture a little smaller beats a large smeared one.
        // The smallest step keeps the old 256 and its qualities, so nothing that fitted before stops fitting.
        for edge in [side, side * 3 / 4, side / 2] {
            guard let image = picture(edge) else { return nil }
            for quality in edge == side / 2 ? [0.7, 0.5, 0.3] : [0.7, 0.5] {
                let out = NSMutableData()
                guard let destination = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
                CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
                guard CGImageDestinationFinalize(destination) else { return nil }
                if out.length <= maxBytes { return out as Data }
            }
        }
        return nil
    }

    /*
     * A video's frame a second in, or halfway through a shorter one, as the web takes it: upright, and in ordinary range (an
     * HDR one would come out grey). Nil for one this device can't decode, or not in time.
     */
    private static func frame(of url: URL, mime: String?) async -> CGImage? {
        // The queue's copies have no ending to tell the kind of file by.
        let asset = AVURLAsset(url: url, options: mime.map { [AVURLAssetOverrideMIMETypeKey: $0] })
        // Told to stop from another thread, which it allows.
        nonisolated(unsafe) let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: side, height: side)
        generator.dynamicRangePolicy = .forceSDR
        // Within half a second: near enough, and far fewer frames to decode than the exact one.
        generator.requestedTimeToleranceBefore = CMTime(value: 1, timescale: 2)
        generator.requestedTimeToleranceAfter = CMTime(value: 1, timescale: 2)
        let end = ContinuousClock.now + videoWait
        let late = Task {
            try await Task.sleep(until: end, clock: .continuous)
            asset.cancelLoading()
            generator.cancelAllCGImageGeneration()
        }
        defer { late.cancel() }
        guard let seconds = try? await asset.load(.duration).seconds else { return nil }
        let at = seconds.isFinite ? min(1, max(0, seconds / 2)) : 0
        if let near = try? await generator.image(at: CMTime(seconds: at, preferredTimescale: 600)).image { return near }
        guard ContinuousClock.now < end else { return nil }
        // Its pictures end long before its sound: the first one it has.
        generator.requestedTimeToleranceAfter = .positiveInfinity
        return try? await generator.image(at: .zero).image
    }

    private static func scaled(_ image: CGImage, to edge: Int) -> CGImage? {
        let scale = min(1, Double(edge) / Double(max(image.width, image.height)))
        return flattened(image, width: max(1, Int((Double(image.width) * scale).rounded())), height: max(1, Int((Double(image.height) * scale).rounded())))
    }

    private static func flattened(_ image: CGImage) -> CGImage? { flattened(image, width: image.width, height: image.height) }

    private static func flattened(_ image: CGImage, width: Int, height: Int) -> CGImage? {
        guard let context = CGContext(
            data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
        ) else { return nil }
        context.interpolationQuality = .high
        context.setFillColor(CGColor(red: 0.988, green: 0.984, blue: 0.969, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return context.makeImage()
    }
}
