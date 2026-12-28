import AVFoundation
import Foundation
import ImageIO
import UniformTypeIdentifiers

/* A small JPEG for the Files app and the in-app lists, as the web makes one at upload; nil when the file is neither an image nor a video, or it would not fit. */
public enum Thumbnails {
    public static let maxBytes = 65_536
    /* The long edge, as the web's: large enough for a grid tile on a dense screen. */
    public static let side = 512
    /* What a picture or a video is waited for, as on the web: then the file goes up without one. */
    static let wait = Duration.seconds(30)

    /*
     * `name`: the file's own, since a copy on its way has none. It tells a picture or a video whose type says nothing, as in the
     * lists. `room`: how much memory it may take, in a process iOS ends for taking too much; a file that needs more gets none.
     */
    public static func make(for fileURL: URL, name: String, mime: String?, room: Int? = nil) async -> Data? {
        await inTime(wait) { await drawn(fileURL, name: name, mime: mime, room: room) } late: {}
    }

    /* A picture or a video, by its type or its name: nothing else has a small picture. */
    static func has(name: String, mime: String?) -> Bool {
        let kind = ItemKind.file(name: name, mime: mime)
        return kind == .video || kind == .image || (mime == nil && UTType(filenameExtension: (name as NSString).pathExtension)?.conforms(to: .image) == true)
    }

    /* The same, for as long as it takes: a picture's decoder can't be told to stop. */
    static func drawn(_ fileURL: URL, name: String, mime: String?, room: Int?) async -> Data? {
        let named = UTType(filenameExtension: (name as NSString).pathExtension)
        let kind = ItemKind.file(name: name, mime: mime)
        if kind == .video {
            let type = mime.flatMap { $0.lowercased().hasPrefix("video/") ? $0 : nil } ?? named?.preferredMIMEType
            guard let frame = await frame(of: fileURL, mime: type, room: room) else { return nil }
            return encoded { edge in scaled(frame, to: edge) }
        }
        guard has(name: name, mime: mime) else { return nil }
        // On a thread of its own: one that never ends takes none of those everything else here runs on.
        return await withCheckedContinuation { made in
            Thread.detachNewThread { made.resume(returning: picture(of: fileURL, room: room)) }
        }
    }

    private static func picture(of fileURL: URL, room: Int?) -> Data? {
        guard var source = CGImageSourceCreateWithURL(fileURL as CFURL, nil) else { return nil }
        var whole = true
        if let room {
            guard let plan = PreviewPlan(source, at: fileURL, room: room) else { return nil }
            (source, whole) = (plan.source, plan.whole)
        }
        return encoded { edge in
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: whole,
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
     * HDR one would come out grey). Nil for one this device can't decode, or not in time: then nothing more is asked of the
     * system, and what it is still doing is not waited for.
     */
    private static func frame(of url: URL, mime: String?, room: Int?) async -> CGImage? {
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
        return await inTime(wait) {
            if let room {
                guard let track = try? await asset.loadTracks(withMediaType: .video).first,
                      let (size, kinds) = try? await track.load(.naturalSize, .formatDescriptions), let kind = kinds.first,
                      PreviewPlan.video(width: size.width, height: size.height, codec: kind.mediaSubType.rawValue) <= room else { return nil }
            }
            guard let seconds = try? await asset.load(.duration).seconds, !Task.isCancelled else { return nil }
            let at = seconds.isFinite ? min(1, max(0, seconds / 2)) : 0
            if let near = try? await generator.image(at: CMTime(seconds: at, preferredTimescale: 600)).image { return near }
            guard !Task.isCancelled else { return nil }
            // Its pictures end long before its sound: the first one it has.
            generator.requestedTimeToleranceAfter = .positiveInfinity
            return try? await generator.image(at: .zero).image
        } late: {
            asset.cancelLoading()
            generator.cancelAllCGImageGeneration()
        }
    }

    /* What `work` makes, or nil once `wait` is over, whether or not it stops then: it is cancelled, and `late` runs. */
    static func inTime<T: Sendable>(_ wait: Duration, _ work: @escaping @Sendable () async -> T?, late: @escaping @Sendable () -> Void) async -> T? {
        let (answers, answer) = AsyncStream.makeStream(of: T?.self, bufferingPolicy: .bufferingOldest(1))
        let working = Task { answer.yield(await work()) }
        let timer = Task {
            try await Task.sleep(for: wait, clock: .continuous)
            working.cancel()
            answer.yield(nil)
            late()
        }
        defer { timer.cancel() }
        for await made in answers { return made }
        // The upload it is for was cancelled.
        working.cancel()
        late()
        return nil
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
