import Foundation
import CoreGraphics
import ImageIO

/*
 * What the viewer (FileViewer) draws itself rather than handing to QuickLook. QuickLook draws in another process, where a
 * swipe never reaches the app, so a still image, a video, a PDF, text and tables are drawn in the app and page with a swipe. An animated image
 * stays with QuickLook, which plays it.
 */
public enum ViewerDrawing {
    public enum Kind: Sendable, Equatable { case image, video, pdf, text }

    /* An image, a PDF, text to read (TextReading) or a video by its recorded type and name; nil for anything else (QuickLook). */
    public static func kind(name: String, mime: String?) -> Kind? {
        if ItemKind.file(name: name, mime: mime) == .image { return .image }
        if mime?.lowercased() == "application/pdf" || name.lowercased().hasSuffix(".pdf") { return .pdf }
        if TextReading.takes(name: name, mime: mime) { return .text }
        return ItemKind.file(name: name, mime: mime) == .video ? .video : nil
    }

    /*
     * Whether the copy fetched for `fetched` (a file's id and version) may be drawn for the file on screen, `showing`:
     * never while the previous file's copy is still the one loaded (paging from an image to a PDF), nor once the app
     * failed to read that very file and version (`unreadable`).
     */
    public static func draws(fetched: String?, showing: String, unreadable: String?) -> Bool {
        fetched == showing && unreadable != showing
    }

    /* Whether the image at `url` has more than one frame (an animated GIF, PNG or WebP): QuickLook plays it. */
    public static func animated(at url: URL) -> Bool {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return false }
        return CGImageSourceGetCount(source) > 1
    }
}

/*
 * A picture's zoom geometry (ZoomingImage): the zoomed view is the picture fitted to the viewport, never the viewport with
 * its letterbox, and it sits centred by insets until it overhangs, so zooming and panning always show picture.
 */
public enum ZoomFit {
    /* `image` scaled to fit within `bounds`, keeping its shape. */
    public static func fitted(image: CGSize, in bounds: CGSize) -> CGSize {
        guard image.width > 0, image.height > 0, bounds.width > 0, bounds.height > 0 else { return .zero }
        let scale = min(bounds.width / image.width, bounds.height / image.height)
        return CGSize(width: image.width * scale, height: image.height * scale)
    }

    /* The insets that centre `content` (the fitted picture at its zoom) in `bounds`: none on an axis where it overhangs. */
    public static func centring(content: CGSize, in bounds: CGSize) -> (horizontal: CGFloat, vertical: CGFloat) {
        (max(0, (bounds.width - content.width) / 2), max(0, (bounds.height - content.height) / 2))
    }
}

/*
 * One decode at a time, the latest asked for first: a request overtaken before its turn comes is skipped without its work
 * running (paging past pictures quickly never decodes the ones flicked past). Nil for a skipped request.
 */
public final class LatestWins: @unchecked Sendable {
    private let queue: DispatchQueue
    private let lock = NSLock()
    private var latest = 0

    public init(label: String) { queue = DispatchQueue(label: label, qos: .userInitiated) }

    /* Tests: returns once `count` runs have been asked for (each takes its ticket as it is asked). */
    func waitUntilAsked(_ count: Int) async {
        while lock.withLock({ latest }) < count { await Task.yield() }
    }

    public func run<T: Sendable>(_ work: @escaping @Sendable () -> T) async -> T? {
        let ticket = lock.withLock { latest += 1; return latest }
        return await withCheckedContinuation { done in
            queue.async {
                let current = self.lock.withLock { self.latest == ticket }
                done.resume(returning: current ? work() : nil)
            }
        }
    }
}
