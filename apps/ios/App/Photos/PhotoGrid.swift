import HushOSCore
import HushOSKit
import SwiftUI
import UIKit

/*
 * The timeline: every photo by the month it was taken in, squares with a small gap, and the date's handle at the right while it
 * scrolls. UIKit's, not SwiftUI's: a jump of ten years needs every height known (`PhotoPlaces`), and it has the system's own drag
 * to select. `above` scrolls with the photos, on top of the first month.
 */
struct PhotoGrid<Above: View>: UIViewRepresentable {
    let now: PhotosNow
    let pictures: PhotoPictures
    @Binding var size: PhotoSize
    /* A photo is open over it: what comes in meanwhile waits. */
    let covered: Bool
    let onOpen: (Int, PhotosNow) -> Void
    let onWhole: (Bool) -> Void
    @ViewBuilder let above: () -> Above

    func makeUIView(context: Context) -> PhotoGridView {
        let view = PhotoGridView(pictures: pictures, size: size, above: configuration)
        update(view)
        return view
    }

    func updateUIView(_ view: PhotoGridView, context: Context) { update(view) }

    private var configuration: any UIContentConfiguration { UIHostingConfiguration(content: above).margins(.all, 0) }

    private func update(_ view: PhotoGridView) {
        view.onOpen = onOpen
        view.onWhole = onWhole
        view.onSize = { size = $0 }
        view.change(to: size)
        view.covered = covered
        view.above = configuration
        view.take(now)
    }

    static func dismantleUIView(_ view: PhotoGridView, coordinator: ()) { view.end() }
}

/* Where everything stands, from the months alone: 50,000 photos are laid out without a word about one of them. */
private final class PhotoLayout: UICollectionViewLayout {
    var places = PhotoPlaces([], width: 1, heading: 1)

    override var collectionViewContentSize: CGSize { CGSize(width: places.width, height: places.height) }

    override func layoutAttributesForElements(in rect: CGRect) -> [UICollectionViewLayoutAttributes]? {
        places.months(from: rect.minY, to: rect.maxY).flatMap { month in
            let first = places.months[month].first
            let tiles = places.photos(of: month, from: rect.minY, to: rect.maxY).map { tile(IndexPath(item: $0 - first, section: month), photo: $0) }
            // Held larger than the page is wide for, a row reaches over its edges.
            return tiles.filter { $0.frame.maxX > 0 && $0.frame.minX < places.width } + [heading(month)]
        }
    }

    override func layoutAttributesForItem(at path: IndexPath) -> UICollectionViewLayoutAttributes? {
        guard path.section < places.months.count else { return nil }
        return tile(path, photo: places.months[path.section].first + path.item)
    }

    override func layoutAttributesForSupplementaryView(ofKind _: String, at path: IndexPath) -> UICollectionViewLayoutAttributes? {
        path.section < places.months.count ? heading(path.section) : nil
    }

    private func tile(_ path: IndexPath, photo: Int) -> UICollectionViewLayoutAttributes {
        let at = UICollectionViewLayoutAttributes(forCellWith: path)
        at.frame = places.frame(of: photo)
        return at
    }

    private func heading(_ month: Int) -> UICollectionViewLayoutAttributes {
        let at = UICollectionViewLayoutAttributes(forSupplementaryViewOfKind: UICollectionView.elementKindSectionHeader, with: IndexPath(item: 0, section: month))
        at.frame = places.headingFrame(of: month)
        return at
    }
}

final class PhotoGridView: UICollectionView, UICollectionViewDataSource, UICollectionViewDelegate {
    var onOpen: (Int, PhotosNow) -> Void = { _, _ in }
    var onSize: (PhotoSize) -> Void = { _ in }
    var onWhole: (Bool) -> Void = { _ in }
    /* All of them stand on the screen: nothing to scroll. */
    private var whole = false
    var covered = false { didSet { if oldValue, !covered { settle() } } }
    /* Of one type from the start: its view traps on any other. */
    var above: any UIContentConfiguration { didSet { aboveView.configuration = above; setNeedsLayout() } }

    private let photoLayout = PhotoLayout()
    private let pictures: PhotoPictures
    private let handle = DateHandle()
    private lazy var aboveView = above.makeContentView()
    private var now: PhotosNow?
    /* Newer than what is shown: it waits while a finger is down, the page moves, or a photo is open over it. */
    private var waiting: PhotosNow?
    private var later: Task<Void, Never>?
    /* Looks whether the page rests, while what isn't on this phone isn't fetched. */
    private var resting: Task<Void, Never>?
    private var pages: PhotoPages?
    private var shown = 0 ..< 0
    private var places: PhotoPlaces { photoLayout.places }
    private var size: PhotoSize
    private lazy var pinch = PhotoPinch(target: self, action: #selector(pinched))
    /* What two fingers hold, and how large a tile was as they took it; `settling`: they let go of it at `from`, on its way to a size. */
    private struct Held { let grip: PhotoPlaces.Grip, tile: CGFloat; var point: CGPoint, now: CGFloat }
    private var held: Held?
    private var settling: (link: CADisplayLink, from: CGFloat, to: PhotoSize, begun: CFTimeInterval)?
    /* The rows as they were before others took their place, going. */
    private var before: UIView?
    /* On its way to the top by a tap on the clock. */
    private var toTop = false

    init(pictures: PhotoPictures, size: PhotoSize, above: any UIContentConfiguration) {
        (self.pictures, self.size) = (pictures, size)
        self.above = above
        super.init(frame: .zero, collectionViewLayout: photoLayout)
        backgroundColor = UIColor(Alpine.ground)
        // The photos fade out under the title instead of ending in a line.
        topEdgeEffect.style = .soft
        contentInsetAdjustmentBehavior = .always
        alwaysBounceVertical = true
        register(PhotoCell.self, forCellWithReuseIdentifier: "photo")
        register(MonthHeading.self, forSupplementaryViewOfKind: UICollectionView.elementKindSectionHeader, withReuseIdentifier: "month")
        (dataSource, delegate) = (self, self)
        addSubview(aboveView)
        addSubview(handle)
        handle.onReach = { [weak self] in self?.reach($0) }
        handle.onEnd = { [weak self] in self?.rested() }
        handle.onYear = { [weak self] in self?.goToYear($0) }
        panGestureRecognizer.require(toFail: handle.press)
        pinch.delegate = self
        addGestureRecognizer(pinch)
        pictures.came = { [weak self] in self?.came($0) }
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (view: Self, _) in view.lay(anew: true, at: view.lookedAt()) }
    }

    required init?(coder: NSCoder) { nil }

    func end() {
        pictures.came = nil
        pictures.hide(for: self)
        settling?.link.invalidate()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        // Another tab, or a page over it: nothing is fetched for what nobody sees.
        if window == nil { pictures.hide(for: self) } else { ask(anew: true) }
    }

    // MARK: What it shows

    func take(_ next: PhotosNow) {
        guard next.timeline !== now?.timeline, next.timeline !== waiting?.timeline else { return }
        waiting = next
        settle()
    }

    private var moving: Bool { isTracking || isDragging || isDecelerating || handle.held || held != nil || toTop }

    private func settle() {
        guard let next = waiting, !covered else { return }
        later?.cancel()
        // A finger that was lifted without a drag is said by nobody, so it is looked at again meanwhile.
        guard !moving else {
            later = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(200))
                if !Task.isCancelled { self?.settle() }
            }
            return
        }
        waiting = nil
        let spot = lookedAt(opened)
        (now, pages) = (next, PhotoPages(next))
        lay(anew: true, at: spot)
    }

    /* The top of what can be seen, below the bars, in the photos' own heights. */
    private var topSeen: CGFloat { contentOffset.y + adjustedContentInset.top }
    /* Nobody has begun anything: the page stays at its top, where new photos come in. */
    private var atTop: Bool { topSeen <= 1 }

    /* The photo that was opened last: the page keeps it where it is, at the very top too, until it is scrolled. */
    private var opened: String?

    private struct Spot { let ids: [String], offsets: [CGFloat] }

    /* The photos looked at and how far each is from the top, so the page can be put back however much came in above them. Nil at the top. */
    private func lookedAt(_ opened: String? = nil) -> Spot? {
        guard let now else { return nil }
        let some = places.looked(top: topSeen, screen: bounds.height, opened: opened.flatMap { now.timeline.indexOf(id: $0) }.map(Int.init))
            .compactMap { at, below in photo(at).map { ($0.id, below) } }
        return some.isEmpty ? nil : Spot(ids: some.map(\.0), offsets: some.map(\.1))
    }

    /* Everything's place again: for other photos, another width, or another text size. `spot`: what was looked at. */
    private func lay(anew: Bool, at spot: Spot? = nil) {
        let width = bounds.width - adjustedContentInset.left - adjustedContentInset.right
        guard width > 0, let now else { return }
        letGo()
        let spot = spot ?? (anew || width == places.width ? nil : lookedAt())
        let wasAtTop = atTop
        photoLayout.places = PhotoPlaces(now.months, width: width, heading: MonthHeading.height(compatibleWith: traitCollection), size: size)
        photoLayout.invalidateLayout()
        if anew { reloadData() }
        handle.places = places
        if let spot, let (at, photo) = spot.ids.lazy.enumerated().compactMap({ at, id in now.timeline.indexOf(id: id).map { (at, Int($0)) } }).first {
            put(places.frame(of: photo).minY - spot.offsets[at])
        } else if wasAtTop {
            put(0)
        }
        shown = 0 ..< 0
        setNeedsLayout()
    }

    /* Moves the page so that this height is the top of what is seen, or as near as there are photos. */
    private func put(_ top: CGFloat) {
        let highest = -adjustedContentInset.top
        let lowest = max(highest, places.height + adjustedContentInset.bottom - bounds.height)
        contentOffset = CGPoint(x: -adjustedContentInset.left, y: min(lowest, max(highest, top + highest)))
    }

    func photo(_ at: Int) -> Photo? { pages?.photo(at) }

    // MARK: Its layout

    override func layoutSubviews() {
        let width = bounds.width - adjustedContentInset.left - adjustedContentInset.right
        if now != nil, width > 0, width != places.width { lay(anew: false) }
        super.layoutSubviews()
        standAbove(width)
        if let before {
            before.frame.origin = contentOffset
            bringSubviewToFront(before)
        }
        bringSubviewToFront(handle)
        handle.stand(places: places, top: topSeen, screen: screen, edge: contentOffset.y + adjustedContentInset.top, right: contentOffset.x + bounds.width - safeAreaInsets.right)
        // One or the other: which is known once everything stands.
        if showsVerticalScrollIndicator == handle.wanted { showsVerticalScrollIndicator = !handle.wanted }
        ask()
        tellWhole()
    }

    private func tellWhole() {
        let now = held == nil && places.height + adjustedContentInset.top + adjustedContentInset.bottom <= bounds.height
        guard now != whole else { return }
        whole = now
        // Not in the middle of a layout, which it changes.
        DispatchQueue.main.async { [weak self] in self.map { $0.onWhole($0.whole) } }
    }

    /* What stands above the first month makes its own room, and none while it is empty. */
    private func standAbove(_ width: CGFloat) {
        guard width > 0 else { return }
        let height = aboveView.systemLayoutSizeFitting(CGSize(width: width, height: 0), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height
        aboveView.frame = CGRect(x: 0, y: -height, width: width, height: height)
        guard contentInset.top != height else { return }
        let stay = atTop
        contentInset.top = height
        if stay { put(0) }
    }

    override func adjustedContentInsetDidChange() {
        super.adjustedContentInsetDidChange()
        setNeedsLayout()
    }

    // MARK: The pictures

    private func ask(anew: Bool = false) {
        guard window != nil, now != nil else { return }
        let seen = places.photos(from: topSeen, to: contentOffset.y + bounds.height)
        guard anew || seen != shown else { return }
        shown = seen
        // Of hundreds of small ones flying by, those on this phone; the rest once it rests. The same between two sizes.
        if held != nil || (places.tile < PhotoCell.marked && moving) {
            askAtRest()
            return pictures.show(seen.compactMap(photo), beside: [], side: min(places.tile, size.tile(width: places.width)) * traitCollection.displayScale, fetching: false, for: self)
        }
        let ahead = places.photos(from: topSeen - bounds.height / 2, to: contentOffset.y + 2 * bounds.height)
        let beside = Array(seen.upperBound ..< max(seen.upperBound, ahead.upperBound)) + (ahead.lowerBound ..< max(ahead.lowerBound, seen.lowerBound)).reversed()
        pictures.show(seen.compactMap(photo), beside: beside.compactMap(photo), side: places.tile * traitCollection.displayScale, for: self)
    }

    /* A finger that only stopped the page and was lifted is said by nobody, so whether it rests is looked at meanwhile. */
    private func askAtRest() {
        guard resting == nil else { return }
        resting = Task { [weak self] in
            repeat { try? await Task.sleep(for: .milliseconds(200)) } while self?.moving == true
            guard let self else { return }
            resting = nil
            // The row under an open photo asks for its own then; the page does again once it is back.
            if !covered { ask(anew: true) }
        }
    }

    private func came(_ key: PhotoPictures.Key) {
        for case let cell as PhotoCell in visibleCells where cell.key == key { cell.show(pictures) }
    }

    // MARK: How large they are

    /* Chosen in the page's menu: what is in the middle stays there, or the top if it is at its top. */
    func change(to next: PhotoSize) {
        guard next != size, held == nil else { return }
        let top = atTop
        let middle = CGPoint(x: places.width / 2, y: bounds.height / 2)
        let grip = places.months.isEmpty ? nil : places.grip(at: CGPoint(x: middle.x, y: contentOffset.y + middle.y))
        size = next
        // The same photos may be on the screen at another size, and need other pictures.
        shown = 0 ..< 0
        guard let now, let grip else { return }
        stand(PhotoPlaces(now.months, width: places.width, heading: places.heading, size: next), holding: top ? nil : grip, at: middle)
        if top { put(0) }
    }

    @objc private func pinched() {
        guard let now, places.width > 0 else { return }
        switch pinch.state {
        case .began:
            letGo()
            guard places.count > 0 else { return }
            opened = nil
            // Whatever one finger had begun to scroll ends here.
            panGestureRecognizer.isEnabled = false
            panGestureRecognizer.isEnabled = true
            let at = pinch.location(in: self)
            held = Held(grip: places.grip(at: at), tile: places.tile, point: CGPoint(x: at.x, y: at.y - contentOffset.y), now: places.tile)
        case .changed:
            guard var held, settling == nil, pinch.numberOfTouches > 1 else { return }
            let at = pinch.location(in: self)
            held.point = CGPoint(x: at.x, y: at.y - contentOffset.y)
            held.now = held.tile * pinch.scale
            self.held = held
            if UIAccessibility.isReduceMotionEnabled {
                let next = PhotoSize.nearest(to: held.now, width: places.width)
                if next != size { take(next) } else { stand(places, holding: held.grip, at: held.point) }
            } else {
                stand(PhotoPlaces(now.months, width: places.width, heading: places.heading, pinchedTo: held.now), holding: held.grip, at: held.point)
            }
        case .ended, .cancelled, .failed:
            guard let held, settling == nil else { return }
            let to = PhotoSize.nearest(to: held.now, width: places.width)
            // Already at a size: a finger may scroll at once.
            if UIAccessibility.isReduceMotionEnabled || abs(places.tile - to.tile(width: places.width)) < 0.5 {
                if to != size { take(to) }
                return letGo()
            }
            let link = CADisplayLink(target: self, selector: #selector(settles))
            settling = (link, places.tile, to, CACurrentMediaTime())
            link.add(to: .main, forMode: .common)
        default: break
        }
    }

    /* Let go of between two sizes, they go on to the nearer. */
    @objc private func settles() {
        guard let settling, let held, let now else { return letGo() }
        let part = min(1, (CACurrentMediaTime() - settling.begun) / 0.22)
        guard part < 1 else { return letGo() }
        let to = settling.to.tile(width: places.width)
        let tile = settling.from * pow(to / settling.from, 1 - pow(1 - part, 3))
        stand(PhotoPlaces(now.months, width: places.width, heading: places.heading, pinchedTo: tile), holding: held.grip, at: held.point)
    }

    /* Nothing is held any more: they stand at a size's own places. */
    private func letGo() {
        guard held != nil else { return }
        take(settling?.to ?? size)
        settling?.link.invalidate()
        (held, settling) = (nil, nil)
        shown = 0 ..< 0
        setNeedsLayout()
        DispatchQueue.main.async { self.settle() }
    }

    private func take(_ next: PhotoSize) {
        guard let now, let held else { return }
        size = next
        stand(PhotoPlaces(now.months, width: places.width, heading: places.heading, size: next), holding: held.grip, at: held.point)
        onSize(next)
    }

    /* Everything's place anew, with what is held under its point. Other rows in place of these come in over them. */
    private func stand(_ next: PhotoPlaces, holding grip: PhotoPlaces.Grip?, at point: CGPoint) {
        var next = next
        let top = grip.map { next.hold($0, at: point) }
        // Two fingers may move together, and what they hold with them.
        guard next != places else {
            if let top { put(top + adjustedContentInset.top) }
            return
        }
        if next.columns != places.columns, !UIAccessibility.isReduceMotionEnabled, let picture = snapshotView(afterScreenUpdates: false) {
            before?.removeFromSuperview()
            before = picture
            picture.isUserInteractionEnabled = false
            addSubview(picture)
            UIView.animate(withDuration: 0.18, delay: 0, options: [.curveEaseOut, .allowUserInteraction]) { picture.alpha = 0 } completion: { _ in
                picture.removeFromSuperview()
                if self.before === picture { self.before = nil }
            }
        }
        photoLayout.places = next
        photoLayout.invalidateLayout()
        handle.places = next
        if let top { put(top + adjustedContentInset.top) }
        setNeedsLayout()
    }

    // MARK: The date's handle

    /* What of the page is between the bars. */
    private var screen: CGFloat { bounds.height - adjustedContentInset.top - adjustedContentInset.bottom }

    /* `part`: how much of the timeline is above, from 0 to 1. */
    private func reach(_ part: CGFloat) {
        opened = nil
        put(part * max(0, places.height - screen))
    }

    private func goToYear(_ month: Int) {
        opened = nil
        put(places.top(handleIn: month, screen: screen))
    }

    // MARK: UICollectionView

    func numberOfSections(in _: UICollectionView) -> Int { places.months.count }
    func collectionView(_: UICollectionView, numberOfItemsInSection section: Int) -> Int { places.months[section].count }

    func collectionView(_ view: UICollectionView, cellForItemAt path: IndexPath) -> UICollectionViewCell {
        let cell = view.dequeueReusableCell(withReuseIdentifier: "photo", for: path) as! PhotoCell
        if let photo = photo(places.months[path.section].first + path.item) { cell.set(photo, pictures) }
        return cell
    }

    /* It may have been made ready before its picture came. */
    func collectionView(_: UICollectionView, willDisplay cell: UICollectionViewCell, forItemAt _: IndexPath) { (cell as? PhotoCell)?.show(pictures) }

    func collectionView(_ view: UICollectionView, viewForSupplementaryElementOfKind kind: String, at path: IndexPath) -> UICollectionReusableView {
        let heading = view.dequeueReusableSupplementaryView(ofKind: kind, withReuseIdentifier: "month", for: path) as! MonthHeading
        heading.name = places.months[path.section].name
        return heading
    }

    func collectionView(_ view: UICollectionView, didSelectItemAt path: IndexPath) {
        view.deselectItem(at: path, animated: false)
        guard let now, !pinch.twoFingers else { return }
        let at = places.months[path.section].first + path.item
        opened = photo(at)?.id
        onOpen(at, now)
    }

    func scrollViewWillBeginDragging(_: UIScrollView) { opened = nil }

    func scrollViewDidScroll(_: UIScrollView) { if isDragging || isDecelerating { handle.moved() } }
    func scrollViewDidEndDragging(_: UIScrollView, willDecelerate goesOn: Bool) { if !goesOn { rested() } }
    func scrollViewDidEndDecelerating(_: UIScrollView) { rested() }
    func scrollViewShouldScrollToTop(_: UIScrollView) -> Bool {
        toTop = !atTop
        return true
    }
    func scrollViewDidScrollToTop(_: UIScrollView) {
        toTop = false
        opened = nil
        rested()
    }

    private func rested() {
        DispatchQueue.main.async {
            self.settle()
            if !self.moving, !self.covered { self.ask(anew: true) }
        }
    }
}

extension PhotoGridView: UIGestureRecognizerDelegate {
    /* One finger scrolls until the second comes down. */
    func gestureRecognizer(_ one: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { one === pinch && other === panGestureRecognizer }
}

/* It knows that a second finger was down until all are up again: two never open a photo. */
private final class PhotoPinch: UIPinchGestureRecognizer {
    private(set) var twoFingers = false

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        super.touchesBegan(touches, with: event)
        twoFingers = twoFingers || numberOfTouches > 1
    }

    override func reset() {
        super.reset()
        twoFingers = false
    }
}

/* A photo or a video's frame, filling its square; its kind's mark where there is no picture of it. */
private final class PhotoCell: UICollectionViewCell {
    /* Smaller than this, what is written on a photo would cover it. */
    static let marked: CGFloat = 64
    private let picture = UIImageView()
    private let mark = UIImageView()
    private let length = UILabel()
    private(set) var key: PhotoPictures.Key?
    private var photo: Photo?

    override init(frame: CGRect) {
        super.init(frame: frame)
        contentView.backgroundColor = UIColor(Alpine.rule)
        contentView.clipsToBounds = true
        picture.contentMode = .scaleAspectFill
        mark.tintColor = UIColor(Alpine.inkMuted)
        mark.contentMode = .center
        mark.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 22)
        for view in [mark, picture] {
            view.frame = contentView.bounds
            view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            contentView.addSubview(view)
        }
        length.font = .monospacedDigitSystemFont(ofSize: 12, weight: .semibold)
        length.textColor = .white
        length.layer.shadowOpacity = 0.66
        length.layer.shadowRadius = 1.5
        length.layer.shadowOffset = CGSize(width: 0, height: 1)
        length.translatesAutoresizingMaskIntoConstraints = false
        contentView.addSubview(length)
        NSLayoutConstraint.activate([
            length.trailingAnchor.constraint(equalTo: contentView.trailingAnchor, constant: -6),
            length.bottomAnchor.constraint(equalTo: contentView.bottomAnchor, constant: -5),
        ])
        isAccessibilityElement = true
        accessibilityTraits = [.image, .button]
    }

    required init?(coder: NSCoder) { nil }

    func set(_ photo: Photo, _ pictures: PhotoPictures) {
        (self.photo, key) = (photo, PhotoPictures.Key(photo))
        let words = PhotoWords.length(ms: photo.lengthMs)
        mark.image = UIImage(systemName: photo.video ? "video" : "photo")
        accessibilityLabel = PhotoWords.name(video: photo.video, clock: photo.clock)
        accessibilityValue = words
        show(pictures)
    }

    func show(_ pictures: PhotoPictures) {
        guard let photo else { return }
        switch pictures[photo] {
        case .picture(let image): (picture.image, mark.isHidden) = (image, true)
        // Said to have none: its mark, never a square that looks as if it were loading.
        case PhotoPictures.Held.none?: (picture.image, mark.isHidden) = (nil, false)
        case nil: (picture.image, mark.isHidden) = (nil, true)
        }
        // On its mark's grey, white can't be read.
        let bare = !mark.isHidden
        let ink = bare ? UIColor(Alpine.inkMuted) : .white
        // Where nobody knows how long it is, that it is a video.
        if let words = PhotoWords.length(ms: photo.lengthMs) {
            (length.attributedText, length.textColor, length.text) = (nil, ink, words)
        } else if photo.video {
            let play = UIImage(systemName: "play.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 11))!.withTintColor(ink, renderingMode: .alwaysOriginal)
            length.attributedText = NSAttributedString(attachment: NSTextAttachment(image: play))
        } else {
            length.attributedText = nil
        }
        length.layer.shadowOpacity = bare ? 0 : 0.66
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        length.isHidden = bounds.width < Self.marked
    }

    override var isHighlighted: Bool { didSet { picture.alpha = isHighlighted ? 0.75 : 1 } }
}

private final class MonthHeading: UICollectionReusableView {
    private let label = UILabel()
    var name: String { get { label.text ?? "" } set { label.text = newValue; accessibilityLabel = newValue } }

    private static func font(compatibleWith traits: UITraitCollection?) -> UIFont {
        UIFontMetrics(forTextStyle: .title3).scaledFont(for: .systemFont(ofSize: 20, weight: .bold), compatibleWith: traits)
    }
    /* One line at any size, with 18 points above it and 8 below. */
    static func height(compatibleWith traits: UITraitCollection?) -> CGFloat { font(compatibleWith: traits).lineHeight.rounded(.up) + 26 }

    override init(frame: CGRect) {
        super.init(frame: frame)
        label.textColor = UIColor(Alpine.ink)
        label.adjustsFontSizeToFitWidth = true
        label.minimumScaleFactor = 0.5
        label.translatesAutoresizingMaskIntoConstraints = false
        addSubview(label)
        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16),
            label.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -16),
            label.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -8),
        ])
        isAccessibilityElement = true
        accessibilityTraits = .header
        label.font = Self.font(compatibleWith: traitCollection)
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (view: Self, _) in view.label.font = Self.font(compatibleWith: view.traitCollection) }
    }

    required init?(coder: NSCoder) { nil }
}
