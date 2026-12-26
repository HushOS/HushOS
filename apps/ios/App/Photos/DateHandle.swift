import HushOSKit
import SwiftUI
import UIKit

/*
 * The handle at the timeline's right: dragged, it goes through the years and says the month it is at. Seen only while the page
 * scrolls; VoiceOver has it at any time, as an adjustable control that goes a year on or back.
 */
final class DateHandle: UIView {
    var onReach: (CGFloat) -> Void = { _ in }
    var onYear: (Int) -> Void = { _ in }
    var onEnd: () -> Void = {}
    var places = PhotoPlaces([], width: 1, heading: 1)
    /* There are enough photos for it: about two screens. It stands in for the scroll bar then. */
    private(set) var wanted = false
    private(set) var held = false
    let press = UILongPressGestureRecognizer()

    private static let side: CGFloat = 44
    private static let edge: CGFloat = 20
    private let bar = UIView()
    private let label = UILabel()
    private let pill = UIView()
    private var month = 0
    private var gone: CGFloat = 0
    private var travel: CGFloat = 1
    /* Where the finger took hold of it, so it doesn't jump to it. */
    private var grip: CGFloat = 0
    private var still: Task<Void, Never>?
    private let tick = UISelectionFeedbackGenerator()

    init() {
        super.init(frame: CGRect(x: 0, y: 0, width: Self.side, height: Self.side))
        bar.backgroundColor = UIColor(Alpine.inkMuted)
        bar.layer.cornerRadius = 3.5
        bar.layer.borderWidth = 1
        bar.frame = CGRect(x: Self.side - 11, y: 0, width: 7, height: Self.side)
        pill.backgroundColor = UIColor(Alpine.primary)
        label.textColor = UIColor(Alpine.onPrimary)
        label.adjustsFontForContentSizeCategory = true
        label.font = UIFontMetrics(forTextStyle: .body).scaledFont(for: .systemFont(ofSize: 16, weight: .semibold))
        pill.addSubview(label)
        for view in [pill, bar] { view.alpha = 0; addSubview(view) }
        press.minimumPressDuration = 0
        press.addTarget(self, action: #selector(pressed))
        addGestureRecognizer(press)
        isAccessibilityElement = true
        accessibilityLabel = "Date"
        accessibilityTraits = .adjustable
        borders()
        registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (view: Self, _) in view.borders() }
    }

    required init?(coder: NSCoder) { nil }

    private func borders() { bar.layer.borderColor = UIColor(Alpine.ground).resolvedColor(with: traitCollection).cgColor }

    /*
     * Unseen, it takes no tap from the photo under it. VoiceOver finds it by its place at any time, and leaves it where it can't:
     * its outer edge does for that, clear of the middle of the smallest photo.
     */
    override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
        guard super.point(inside: point, with: event) else { return false }
        return seen || held || (UIAccessibility.isVoiceOverRunning && point.x >= bounds.width - Self.edge)
    }
    override var accessibilityActivationPoint: CGPoint {
        get { UIAccessibility.convertToScreenCoordinates(CGRect(x: bounds.width - Self.edge / 2, y: bounds.midY, width: 0, height: 0), in: self).origin }
        set {}
    }

    private var seen: Bool { bar.alpha > 0 }

    /* `top`: of what is seen, in the photos' heights. `edge`: where that is in the page's own coordinates. */
    func stand(places: PhotoPlaces, top: CGFloat, screen: CGFloat, edge: CGFloat, right: CGFloat) {
        wanted = places.hasHandle(screen: screen, had: wanted)
        isHidden = !wanted
        guard wanted else { return }
        let room: CGFloat = 8
        travel = max(1, screen - Self.side - 2 * room)
        gone = min(1, max(0, top / max(1, places.height - screen)))
        frame = CGRect(x: right - Self.side, y: edge + room + gone * travel, width: Self.side, height: Self.side)
        say(places.month(handleAt: top, screen: screen))
    }

    private var months: [PhotoPlaces.Month] { places.months }

    private func say(_ now: Int) {
        guard months.indices.contains(now) else { return }
        if held, months.indices.contains(month), months[now].year != months[month].year { tick.selectionChanged() }
        month = now
        let name = months[now].name
        accessibilityValue = name
        guard label.text != name else { return }
        label.text = name
        let size = label.sizeThatFits(CGSize(width: 1000, height: 1000))
        let (width, height) = (size.width.rounded(.up) + 36, size.height.rounded(.up) + 20)
        pill.frame = CGRect(x: Self.side - 52 - width, y: (Self.side - height) / 2, width: width, height: height)
        pill.layer.cornerRadius = height / 2
        label.frame = CGRect(x: 18, y: 10, width: size.width.rounded(.up), height: size.height.rounded(.up))
    }

    /* The page scrolled: there for a moment more. */
    func moved() {
        guard wanted else { return }
        show(true)
        still?.cancel()
        still = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(1200))
            guard !Task.isCancelled, let self, !self.held else { return }
            self.show(false)
        }
    }

    private func show(_ on: Bool) {
        UIView.animate(withDuration: UIAccessibility.isReduceMotionEnabled ? 0 : 0.2, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
            (self.bar.alpha, self.pill.alpha) = (on ? 1 : 0, self.held ? 1 : 0)
        }
    }

    @objc private func pressed() {
        guard let page = superview as? UIScrollView else { return }
        // In the window's heights: the page moves under the finger.
        let y = press.location(in: page.superview).y
        switch press.state {
        case .began:
            held = true
            show(true)
            tick.prepare()
            grip = y - gone * travel
        case .changed:
            onReach(min(1, max(0, (y - grip) / travel)))
        default:
            held = false
            moved()
            onEnd()
        }
    }

    /* Up is later, as it is on the page. */
    override func accessibilityIncrement() { aYear(1) }
    override func accessibilityDecrement() { aYear(-1) }

    private func aYear(_ by: Int) {
        guard months.indices.contains(month), let to = places.month(yearsOn: by, from: month) else { return }
        onYear(to)
        say(to)
    }
}
