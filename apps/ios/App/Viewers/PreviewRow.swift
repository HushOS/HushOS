import HushOSCore
import HushOSKit
import SwiftUI
import UIKit

/* A file's small picture, as its list has it. `none`: there is none, so it has its kind's mark. */
struct SmallPicture {
    var picture: UIImage?
    var none = false
    var video = false
}

/*
 * The photos beside the one that is open, small, under it: tapped, one opens; slid along, the photo changes as each comes to the
 * middle. `at`: where the photo above stands among them, a part of one on while a finger moves it.
 */
struct PreviewRow: View, @MainActor Animatable {
    var at: CGFloat
    let count: Int
    /* Which drawing of the timeline they are: a newer one may have another picture in the same place. */
    var drawing: ObjectIdentifier?
    /* Its small picture, asked for when it isn't here yet. */
    let small: (Int) -> SmallPicture
    /* What is on the screen, for a list whose pictures are asked for together. */
    var shows: (Range<Int>) -> Void = { _ in }
    /* One came to the middle under the finger: only its small picture is shown. */
    let passes: (Int) -> Void
    /* It rests on one, or one was tapped. */
    let rests: (Int) -> Void

    var animatableData: CGFloat {
        get { at }
        set { at = newValue }
    }

    var body: some View { Row(row: self).frame(height: PreviewPlaces.height) }

    private struct Row: UIViewRepresentable {
        let row: PreviewRow
        func makeUIView(context _: Context) -> PreviewRowView { PreviewRowView() }
        func updateUIView(_ view: PreviewRowView, context _: Context) { view.take(row) }
    }
}

/* The system's own scrolling, a picture's step apart; only those on the screen are there, however many there are. */
final class PreviewRowView: UIScrollView, UIScrollViewDelegate {
    private var row: PreviewRow?
    private var tiles: [Int: PreviewTile] = [:]
    private var spare: [PreviewTile] = []
    /* The finger has it, or it still rolls: the photo follows the row, and else the row the photo. */
    private var held = false
    private var passed: Int?
    private var shown = 0 ..< 0
    private var asked = 0 ..< 0

    init() {
        super.init(frame: .zero)
        delegate = self
        showsHorizontalScrollIndicator = false
        showsVerticalScrollIndicator = false
        contentInsetAdjustmentBehavior = .never
        decelerationRate = .fast
        alwaysBounceHorizontal = true
        clipsToBounds = true
        addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(tapped(_:))))
        isAccessibilityElement = true
        accessibilityTraits = .adjustable
        accessibilityLabel = "Photo"
    }

    required init?(coder: NSCoder) { nil }

    private var count: Int { row?.count ?? 0 }
    private var at: CGFloat { contentOffset.x / PreviewPlaces.step }
    private var middle: Int { min(count - 1, max(0, Int(at.rounded()))) }

    func take(_ row: PreviewRow) {
        if row.drawing != self.row?.drawing { asked = 0 ..< 0 }
        self.row = row
        if !held { stand(row.at) }
        shown = 0 ..< 0
        setNeedsLayout()
    }

    private func stand(_ at: CGFloat) {
        let x = at * PreviewPlaces.step
        if abs(contentOffset.x - x) > 0.01 { contentOffset.x = x }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let size = CGSize(width: bounds.width + CGFloat(max(0, count - 1)) * PreviewPlaces.step, height: bounds.height)
        if contentSize != size {
            contentSize = size
            if !held, let row { stand(row.at) }
        }
        guard let row, count > 0, bounds.width > 0 else { return }
        let reach = PreviewPlaces.reach(bounds.width)
        let now = max(0, middle - reach) ..< min(count, middle + reach + 1)
        for (place, tile) in tiles where !now.contains(place) {
            tile.isHidden = true
            spare.append(tile)
            tiles[place] = nil
        }
        for place in now {
            let tile = tiles[place] ?? {
                let tile = spare.popLast() ?? PreviewTile()
                if tile.superview == nil { addSubview(tile) }
                tile.isHidden = false
                tiles[place] = tile
                return tile
            }()
            let off = CGFloat(place) - at
            let width = PreviewPlaces.width(off)
            tile.frame = CGRect(x: contentOffset.x + bounds.width / 2 + PreviewPlaces.middle(off) - width / 2, y: (bounds.height - PreviewPlaces.side) / 2, width: width, height: PreviewPlaces.side)
        }
        guard now != shown else { return }
        shown = now
        for (place, tile) in tiles { tile.show(row.small(place)) }
        guard now != asked else { return }
        asked = now
        // Not while the viewer is being drawn: what it answers may draw it again.
        DispatchQueue.main.async { row.shows(now) }
    }

    // MARK: Under the finger

    @objc private func tapped(_ tap: UITapGestureRecognizer) {
        let to = middle + PreviewPlaces.under(tap.location(in: self).x - contentOffset.x - bounds.width / 2)
        if to >= 0, to < count { go(to) }
    }

    /* Straight there: nothing between is shown on the way. */
    private func go(_ to: Int) {
        held = !UIAccessibility.isReduceMotionEnabled && to != middle
        passed = to
        row?.at = CGFloat(to)
        if held { setContentOffset(CGPoint(x: CGFloat(to) * PreviewPlaces.step, y: 0), animated: true) } else { stand(CGFloat(to)) }
        row?.rests(to)
    }

    func scrollViewWillBeginDragging(_: UIScrollView) { (held, passed) = (true, middle) }

    func scrollViewDidScroll(_: UIScrollView) {
        guard held, isTracking || isDecelerating || isDragging, middle != passed else { return }
        passed = middle
        row?.passes(middle)
    }

    func scrollViewWillEndDragging(_: UIScrollView, withVelocity _: CGPoint, targetContentOffset target: UnsafeMutablePointer<CGPoint>) {
        target.pointee.x = min(CGFloat(count - 1), max(0, (target.pointee.x / PreviewPlaces.step).rounded())) * PreviewPlaces.step
    }

    func scrollViewDidEndDragging(_: UIScrollView, willDecelerate goesOn: Bool) { if !goesOn { rest() } }
    func scrollViewDidEndDecelerating(_: UIScrollView) { rest() }
    /* It got to the one that was tapped. If that one couldn't be opened, the photo before it still is, and the row goes back to it. */
    func scrollViewDidEndScrollingAnimation(_: UIScrollView) {
        guard !isTracking, !isDragging else { return }
        held = false
        if let row { stand(row.at) }
    }

    private func rest() {
        let on = middle
        held = false
        row?.at = CGFloat(on)
        stand(CGFloat(on))
        row?.rests(on)
    }

    // MARK: VoiceOver has it as one thing to adjust, a photo at a time

    override var accessibilityValue: String? {
        get { row.map { "\(Int($0.at.rounded()) + 1) of \(count)" } }
        set {}
    }

    override func accessibilityIncrement() { if middle + 1 < count { go(middle + 1) } }
    override func accessibilityDecrement() { if middle > 0 { go(middle - 1) } }
}

private final class PreviewTile: UIView {
    private let picture = UIImageView()
    private let mark = UIImageView()
    private let play = UIImageView(image: UIImage(systemName: "play.circle.fill", withConfiguration: UIImage.SymbolConfiguration(paletteColors: [.white, .black.withAlphaComponent(0.45)]).applying(UIImage.SymbolConfiguration(pointSize: 18))))

    init() {
        super.init(frame: .zero)
        backgroundColor = UIColor(Alpine.rule)
        layer.cornerRadius = 6
        layer.cornerCurve = .continuous
        clipsToBounds = true
        isUserInteractionEnabled = false
        picture.contentMode = .scaleAspectFill
        (mark.contentMode, play.contentMode) = (.center, .center)
        mark.tintColor = UIColor(Alpine.inkMuted)
        for view in [mark, picture, play] {
            view.frame = bounds
            view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            addSubview(view)
        }
    }

    required init?(coder: NSCoder) { nil }

    func show(_ small: SmallPicture) {
        if picture.image !== small.picture { picture.image = small.picture }
        mark.isHidden = !small.none
        if small.none { mark.image = UIImage(systemName: small.video ? "video" : "photo") }
        play.isHidden = !small.video || small.picture == nil
    }
}
