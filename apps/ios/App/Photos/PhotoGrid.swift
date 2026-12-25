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
    /* A photo is open over it: what comes in meanwhile waits. */
    let covered: Bool
    let onOpen: (Int, PhotosNow) -> Void
    @ViewBuilder let above: () -> Above

    func makeUIView(context: Context) -> PhotoGridView {
        let view = PhotoGridView(pictures: pictures, above: configuration)
        update(view)
        return view
    }

    func updateUIView(_ view: PhotoGridView, context: Context) { update(view) }

    private var configuration: any UIContentConfiguration { UIHostingConfiguration(content: above).margins(.all, 0) }

    private func update(_ view: PhotoGridView) {
        view.onOpen = onOpen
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
            return places.photos(of: month, from: rect.minY, to: rect.maxY).map { tile(IndexPath(item: $0 - first, section: month), photo: $0) } + [heading(month)]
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
    /* The photos as they were asked for, a page at a time. */
    private var pages: [Int: [Photo]] = [:]
    private static let page = 120
    private var shown = 0 ..< 0
    private var places: PhotoPlaces { photoLayout.places }

    init(pictures: PhotoPictures, above: any UIContentConfiguration) {
        self.pictures = pictures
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
        handle.onEnd = { [weak self] in self?.settle() }
        handle.onYear = { [weak self] in self?.goToYear($0) }
        panGestureRecognizer.require(toFail: handle.press)
        pictures.came = { [weak self] in self?.came($0) }
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (view: Self, _) in view.lay(anew: true, at: view.lookedAt()) }
    }

    required init?(coder: NSCoder) { nil }

    func end() {
        pictures.came = nil
        pictures.hide()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        // Another tab, or a page over it: nothing is fetched for what nobody sees.
        if window == nil { pictures.hide() } else { ask(anew: true) }
    }

    // MARK: What it shows

    func take(_ next: PhotosNow) {
        guard next.timeline !== now?.timeline, next.timeline !== waiting?.timeline else { return }
        waiting = next
        settle()
    }

    private var moving: Bool { isTracking || isDragging || isDecelerating || handle.held }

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
        (now, pages) = (next, [:])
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
        let spot = spot ?? (anew || width == places.width ? nil : lookedAt())
        let wasAtTop = atTop
        photoLayout.places = PhotoPlaces(now.months, width: width, heading: MonthHeading.height(compatibleWith: traitCollection))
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

    func photo(_ at: Int) -> Photo? {
        guard let now, at >= 0, at < now.count else { return nil }
        let (page, inPage) = at.quotientAndRemainder(dividingBy: Self.page)
        if pages[page] == nil {
            // About ten screens: what is far away is asked for again.
            if pages.count > 8 { pages = [:] }
            pages[page] = now.timeline.photos(first: UInt32(page * Self.page), count: UInt32(Self.page))
        }
        guard let some = pages[page], inPage < some.count else { return nil }
        return some[inPage]
    }

    // MARK: Its layout

    override func layoutSubviews() {
        let width = bounds.width - adjustedContentInset.left - adjustedContentInset.right
        if now != nil, width > 0, width != places.width { lay(anew: false) }
        super.layoutSubviews()
        standAbove(width)
        bringSubviewToFront(handle)
        handle.stand(places: places, top: topSeen, screen: screen, edge: contentOffset.y + adjustedContentInset.top, right: contentOffset.x + bounds.width - safeAreaInsets.right)
        // One or the other: which is known once everything stands.
        if showsVerticalScrollIndicator == handle.wanted { showsVerticalScrollIndicator = !handle.wanted }
        ask()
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
        let ahead = places.photos(from: topSeen - bounds.height / 2, to: contentOffset.y + 2 * bounds.height)
        let beside = Array(seen.upperBound ..< max(seen.upperBound, ahead.upperBound)) + (ahead.lowerBound ..< max(ahead.lowerBound, seen.lowerBound)).reversed()
        pictures.show(seen.compactMap(photo), beside: beside.compactMap(photo), side: places.tile * traitCollection.displayScale)
    }

    private func came(_ key: PhotoPictures.Key) {
        for case let cell as PhotoCell in visibleCells where cell.key == key { cell.show(pictures) }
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
        layoutIfNeeded()
        UIAccessibility.post(notification: .layoutChanged, argument: handle)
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
        guard let now else { return }
        let at = places.months[path.section].first + path.item
        opened = photo(at)?.id
        onOpen(at, now)
    }

    func scrollViewWillBeginDragging(_: UIScrollView) { opened = nil }

    func scrollViewDidScroll(_: UIScrollView) { if isDragging || isDecelerating { handle.moved() } }
    func scrollViewDidEndDragging(_: UIScrollView, willDecelerate goesOn: Bool) { if !goesOn { DispatchQueue.main.async { self.settle() } } }
    func scrollViewDidEndDecelerating(_: UIScrollView) { DispatchQueue.main.async { self.settle() } }
    func scrollViewDidScrollToTop(_: UIScrollView) { opened = nil; settle() }
}

/* A photo or a video's frame, filling its square; its kind's mark where there is no picture of it. */
private final class PhotoCell: UICollectionViewCell {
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
