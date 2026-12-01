import HushOSKit
import SwiftUI
import UIKit

/*
 * A pan across the viewer's content: the previous or next file (ViewerSwipe decides). A UIKit recognizer, so it can leave
 * a move to the content: it doesn't begin over a scroll view that is zoomed in or can still scroll sideways the way the
 * finger moves (a zoomed photo, a wide page), and it recognizes beside the content's own gestures rather than in place of
 * them. A scroll down never begins it. It never sees a touch on what QuickLook draws (another process), which is why
 * images and PDFs are drawn in the app (PagedContent.swift).
 */
struct SwipeRule {
    var files: Int
    var version: Bool
    var archive: Bool
    /* The finger's move across so far, while it moves. */
    var moved: (CGFloat) -> Void
    /* Lifted: how far across and down it went, its speed across (points a second), and the width it moved over. */
    var lifted: (_ dx: CGFloat, _ dy: CGFloat, _ velocity: CGFloat, _ width: CGFloat) -> Void
    var cancelled: () -> Void
}

/* The recognizer's delegate, and what its moves do. */
final class SwipeHandler: NSObject, UIGestureRecognizerDelegate {
    var rule: SwipeRule?

    func pan(_ recognizer: UIPanGestureRecognizer) {
        guard let rule else { return }
        let move = recognizer.translation(in: recognizer.view)
        switch recognizer.state {
        case .began, .changed: rule.moved(move.x)
        case .ended: rule.lifted(move.x, move.y, recognizer.velocity(in: recognizer.view).x, recognizer.view?.bounds.width ?? 0)
        case .cancelled, .failed: rule.cancelled()
        default: break
        }
    }

    func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
        guard let rule, let pan = recognizer as? UIPanGestureRecognizer, let view = pan.view else { return false }
        let speed = pan.velocity(in: view)
        guard ViewerSwipe.isAcross(dx: speed.x, dy: speed.y) else { return false }
        let zoomed = Self.keeps(view.hitTest(pan.location(in: view), with: nil), until: view, towards: speed.x)
        return ViewerSwipe.allowed(files: rule.files, version: rule.version, editing: false, archive: rule.archive, zoomed: zoomed)
    }

    /* Whether a scroll view between the touched view and `until` wants this move: zoomed in, or able to scroll that way. */
    static func keeps(_ touched: UIView?, until: UIView, towards dx: CGFloat) -> Bool {
        var at = touched
        while let view = at, view !== until {
            if let scroll = view as? UIScrollView {
                if scroll.zoomScale > scroll.minimumZoomScale + 0.01 { return true }
                let inset = scroll.adjustedContentInset
                let room = scroll.contentSize.width + inset.left + inset.right - scroll.bounds.width
                if room > 1 {
                    let x = scroll.contentOffset.x + inset.left
                    // The finger moving left shows what is to the right.
                    if dx < 0, x < room - 1 { return true }
                    if dx > 0, x > 1 { return true }
                }
            }
            at = view.superview
        }
        return false
    }

    // Beside the content's own gestures, never in place of them.
    func gestureRecognizer(_ recognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
}

/* The swipe over SwiftUI content. */
struct SwipeAcross: UIGestureRecognizerRepresentable {
    var rule: SwipeRule

    func makeCoordinator(converter: CoordinateSpaceConverter) -> SwipeHandler { SwipeHandler() }

    func makeUIGestureRecognizer(context: Context) -> UIPanGestureRecognizer {
        let pan = UIPanGestureRecognizer()
        pan.maximumNumberOfTouches = 1
        pan.delegate = context.coordinator
        return pan
    }

    func updateUIGestureRecognizer(_ recognizer: UIPanGestureRecognizer, context: Context) {
        context.coordinator.rule = rule
    }

    func handleUIGestureRecognizerAction(_ recognizer: UIPanGestureRecognizer, context: Context) {
        context.coordinator.pan(recognizer)
    }
}
