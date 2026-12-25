import ImageIO
import PDFKit
import SwiftUI
import UIKit
import HushOSKit

/*
 * Images and PDFs drawn in the app rather than by QuickLook. QuickLook draws in another process, and a touch on what it
 * draws never reaches the app's own gesture recognizers, so a swipe across it could not page between files. These keep
 * what QuickLook offered for them: pinch and double-tap to zoom a picture, scroll and pinch a PDF. Anything they can't
 * read, and an animated image (which QuickLook plays), goes to QuickLook as before.
 */

/* A picture that zooms (up to five times) by pinching or a double tap, decoded off the main thread to at most 4096 pixels on its longest side. */
struct ZoomableImageView: UIViewRepresentable {
    let url: URL
    let name: String
    /* Whether it is larger than the page now. */
    var zoomed: (Bool) -> Void = { _ in }
    /* Said when the picture is on screen, and again when the same copy is shown anew. */
    var drawn: () -> Void
    var failed: () -> Void

    func makeUIView(context: Context) -> ZoomingImage { ZoomingImage() }

    func updateUIView(_ view: ZoomingImage, context: Context) {
        view.zoomed = zoomed
        view.show(url, name: name, drawn: drawn, failed: failed)
    }

    static func dismantleUIView(_ view: ZoomingImage, coordinator: ()) { view.stop() }
}

final class ZoomingImage: UIScrollView, UIScrollViewDelegate {
    /* The longest side drawn: about 64 MB of pixels at most, Android's viewer's cap. */
    static let longestSide = 4096

    private let picture = UIImageView()
    private var shown: URL?
    private var loading: Task<Void, Never>?
    var zoomed: (Bool) -> Void = { _ in }
    private var isLarger = false

    init() {
        super.init(frame: .zero)
        delegate = self
        minimumZoomScale = 1
        maximumZoomScale = 5
        showsHorizontalScrollIndicator = false
        showsVerticalScrollIndicator = false
        contentInsetAdjustmentBehavior = .never
        picture.contentMode = .scaleAspectFit
        picture.isAccessibilityElement = true
        picture.accessibilityTraits = .image
        addSubview(picture)
        let twice = UITapGestureRecognizer(target: self, action: #selector(doubleTapped(_:)))
        twice.numberOfTapsRequired = 2
        addGestureRecognizer(twice)
    }

    required init?(coder: NSCoder) { nil }

    override func layoutSubviews() {
        super.layoutSubviews()
        // At its own size the picture is fitted to the view and centred, so nothing scrolls and a swipe across is the
        // viewer's. The zoomed view is the fitted picture, never the view with its letterbox (ZoomFit).
        if zoomScale <= minimumZoomScale, let image = picture.image {
            let fitted = ZoomFit.fitted(image: image.size, in: bounds.size)
            if picture.bounds.size != fitted || picture.frame.origin != .zero {
                picture.frame = CGRect(origin: .zero, size: fitted)
                contentSize = fitted
            }
        }
        centre()
    }

    /* Centred by insets while the picture is smaller than the view on an axis; none where it overhangs. */
    private func centre() {
        let (h, v) = ZoomFit.centring(content: contentSize, in: bounds.size)
        let insets = UIEdgeInsets(top: v, left: h, bottom: v, right: h)
        if contentInset != insets { contentInset = insets }
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { picture }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        centre()
        let larger = zoomScale > minimumZoomScale + 0.01
        guard larger != isLarger else { return }
        isLarger = larger
        // Its page is being drawn when a new picture sets the zoom back.
        DispatchQueue.main.async { self.zoomed(larger) }
    }

    @objc private func doubleTapped(_ tap: UITapGestureRecognizer) {
        if zoomScale > minimumZoomScale {
            setZoomScale(minimumZoomScale, animated: true)
            return
        }
        // Into where it was tapped.
        let at = tap.location(in: picture)
        let scale: CGFloat = 2.5
        let size = CGSize(width: bounds.width / scale, height: bounds.height / scale)
        zoom(to: CGRect(x: at.x - size.width / 2, y: at.y - size.height / 2, width: size.width, height: size.height), animated: true)
    }

    func show(_ url: URL, name: String, drawn: @escaping () -> Void, failed: @escaping () -> Void) {
        picture.accessibilityLabel = name
        guard url != shown else {
            // The same copy asked for again (the viewer's task begun anew): its picture is on screen already. Said after this
            // update, which may not change the viewer's state.
            if picture.image != nil { Task { drawn() } }
            return
        }
        shown = url
        loading?.cancel()
        picture.image = nil
        setZoomScale(minimumZoomScale, animated: false)
        picture.frame = .zero
        contentSize = .zero
        loading = Task { [weak self] in
            // One decode at a time, the latest first: a picture paged past before its turn is never decoded.
            guard let decoded = await Self.decodes.run({ Self.decode(url) }) else { return }
            guard let self, !Task.isCancelled, self.shown == url else { return }
            if let image = decoded.image {
                self.picture.image = image
                self.setNeedsLayout()
                self.layoutIfNeeded()
                drawn()
            } else {
                failed()
            }
        }
    }

    func stop() { loading?.cancel() }

    private static let decodes = LatestWins(label: "com.hushos.viewer.decode")

    /* A decode's result, its picture nil when ImageIO couldn't read it. */
    struct Decoded: @unchecked Sendable { let image: UIImage? }

    nonisolated static func decode(_ url: URL) -> Decoded { Decoded(image: picture(url)) }

    /* Upright, at most `longestSide` on its longest side; nil when ImageIO can't read it (an SVG, a damaged file). */
    nonisolated static func picture(_ url: URL) -> UIImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: longestSide,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }
}

/* How far a file has come down, said only once it takes a moment: over a thumbnail that already shows the picture. */
struct LateProgress: View {
    let value: Double
    @State private var late = false

    var body: some View {
        ProgressView(value: value).tint(Alpine.primary).frame(maxWidth: 200)
            .padding(.horizontal, Alpine.Space.s4).padding(.vertical, Alpine.Space.s3)
            .background(Alpine.surface, in: Capsule()).alpineRaised(Capsule())
            .opacity(late ? 1 : 0)
            .task {
                try? await Task.sleep(for: .milliseconds(700))
                late = !Task.isCancelled
            }
    }
}

/*
 * A PDFView whose smallest zoom is the page fitted to its width. PDFKit's own is far smaller, so a page at rest counted as
 * zoomed in and kept every swipe across it (SwipeHandler.keeps): no PDF could be swiped past.
 */
private final class FittedPDFView: PDFView {
    override func layoutSubviews() {
        super.layoutSubviews()
        let fit = scaleFactorForSizeToFit
        guard document != nil, fit > 0, abs(minScaleFactor - fit) > 0.001 else { return }
        maxScaleFactor = max(fit * 8, 5)
        minScaleFactor = fit
    }
}

/* A PDF in PDFKit: its pages one under the other, scrolled and pinched as QuickLook does. */
struct PDFPagesView: UIViewRepresentable {
    let url: URL
    var failed: () -> Void

    func makeUIView(context: Context) -> PDFView {
        let view = FittedPDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.backgroundColor = .clear
        return view
    }

    func updateUIView(_ view: PDFView, context: Context) {
        guard view.document?.documentURL != url else { return }
        if let document = PDFDocument(url: url) {
            view.document = document
        } else {
            // Said after this update, never during it.
            DispatchQueue.main.async(execute: failed)
        }
    }
}
