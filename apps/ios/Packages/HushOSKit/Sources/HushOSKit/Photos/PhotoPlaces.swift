import Foundation
import CoreGraphics
import HushOSCore

/* How large the photos are: at least this many stand in a row, and more where there is room for them at about `side` points. */
public enum PhotoSize: Int, CaseIterable, Sendable {
    case two = 2, three = 3, five = 5, eight = 8

    static let key = "photoSize"
    /* The one chosen on this phone, until the account leaves it: kept where Files, which signs in too, clears it as the app does. */
    public static var kept: PhotoSize {
        get { PhotoSize(rawValue: AppGroup.defaults.integer(forKey: key)) ?? .three }
        set { AppGroup.defaults.set(newValue.rawValue, forKey: key) }
    }

    var side: CGFloat {
        switch self {
        case .two: 194
        case .three: 128
        case .five: 80
        case .eight: 51
        }
    }
    public var larger: PhotoSize? { Self.allCases.last { $0.rawValue < rawValue } }
    public var smaller: PhotoSize? { Self.allCases.first { $0.rawValue > rawValue } }

    func columns(width: CGFloat) -> Int { max(rawValue, Int(((width + PhotoPlaces.gap) / (side + PhotoPlaces.gap)).rounded())) }
    public func tile(width: CGFloat) -> CGFloat {
        let columns = columns(width: width)
        return max(1, (width - PhotoPlaces.gap * CGFloat(columns - 1)) / CGFloat(columns))
    }

    /* The one that photos of this size are nearest to: as many times larger as the other is smaller. */
    public static func nearest(to tile: CGFloat, width: CGFloat) -> PhotoSize {
        allCases.min { abs(log($0.tile(width: width) / tile)) < abs(log($1.tile(width: width) / tile)) }!
    }
}

/*
 * Where every photo of the timeline stands on the page, worked out from the months alone: tiles are squares and headings one
 * height, so nothing has to be drawn to know where 2014 is. The web's twin is apps/web/src/lib/photos/layout.ts.
 */
public struct PhotoPlaces: Equatable, Sendable {
    public struct Month: Equatable, Sendable {
        public let year: Int, month: Int
        /* Its first photo's place in the timeline, and how many it has. */
        public let first: Int, count: Int
        public let top: CGFloat, bottom: CGFloat
        let rows: Int

        public var name: String { PhotoWords.month(year: year, month: month) }
    }

    public static let gap: CGFloat = 2
    public let columns: Int
    public let tile: CGFloat
    public let heading: CGFloat
    public let months: [Month]
    public let width: CGFloat
    /* How far the photos are moved aside: nothing, or less while fingers hold them larger than the page is wide for. */
    public var left: CGFloat = 0

    public var height: CGFloat { months.last?.bottom ?? 0 }
    public var count: Int { months.last.map { $0.first + $0.count } ?? 0 }
    private var step: CGFloat { tile + Self.gap }

    public init(_ counted: [PhotoMonth], width: CGFloat, heading: CGFloat, size: PhotoSize = .three) {
        self.init(counted, width: width, heading: heading, columns: size.columns(width: width), tile: size.tile(width: width))
    }

    /*
     * While two fingers hold them at a size between two others: in the rows of the smaller, which reach across the page and beyond
     * it. At a size's own tile they are exactly that size's, so one becomes the other without a jump.
     */
    public init(_ counted: [PhotoMonth], width: CGFloat, heading: CGFloat, pinchedTo tile: CGFloat) {
        let sizes = PhotoSize.allCases
        let tile = min(sizes[0].tile(width: width), max(sizes[sizes.count - 1].tile(width: width), tile))
        let size = sizes.first { $0.tile(width: width) <= tile + 0.01 } ?? sizes[sizes.count - 1]
        self.init(counted, width: width, heading: heading, columns: size.columns(width: width), tile: tile)
    }

    private init(_ counted: [PhotoMonth], width: CGFloat, heading: CGFloat, columns: Int, tile: CGFloat) {
        var top: CGFloat = 0
        months = counted.map { month in
            let rows = (Int(month.count) + columns - 1) / columns
            let bottom = top + heading + CGFloat(rows) * (tile + Self.gap) - Self.gap
            defer { top = bottom + Self.gap }
            return Month(year: Int(month.year), month: Int(month.month), first: Int(month.first), count: Int(month.count), top: top, bottom: bottom, rows: rows)
        }
        (self.columns, self.tile, self.heading, self.width) = (columns, tile, heading, width)
    }

    /* The last month `before` is true of: they stand in order, so it is halved to. */
    private func last(_ before: (Month) -> Bool) -> Int {
        var (low, high) = (0, months.count - 1)
        while low < high {
            let middle = (low + high + 1) / 2
            if before(months[middle]) { low = middle } else { high = middle - 1 }
        }
        return low
    }

    /* The month at a height: the first above the page, the last below it. There must be one. */
    public func month(at y: CGFloat) -> Int { last { $0.top <= y } }
    public func month(of photo: Int) -> Int { last { $0.first <= photo } }

    public func frame(of photo: Int) -> CGRect {
        let month = months[month(of: photo)]
        let (row, column) = (photo - month.first).quotientAndRemainder(dividingBy: columns)
        return CGRect(x: left + CGFloat(column) * step, y: month.top + heading + CGFloat(row) * step, width: tile, height: tile)
    }

    public func headingFrame(of month: Int) -> CGRect { CGRect(x: 0, y: months[month].top, width: width, height: heading) }

    /* The photos of `month` whose rows are between two heights. */
    public func photos(of month: Int, from top: CGFloat, to bottom: CGFloat) -> Range<Int> {
        let at = months[month]
        let tiles = at.top + heading
        let first = min(at.rows, max(0, Int(((top - tiles) / step).rounded(.down))))
        let end = max(first, min(at.rows, Int(((bottom - tiles) / step).rounded(.up))))
        return at.first + min(at.count, first * columns) ..< at.first + min(at.count, end * columns)
    }

    /* The months of which anything is between two heights. */
    public func months(from top: CGFloat, to bottom: CGFloat) -> Range<Int> {
        guard !months.isEmpty, top < height, bottom > 0 else { return 0 ..< 0 }
        var end = month(at: top)
        // Its last gap is nobody's.
        let first = months[end].bottom < top ? end + 1 : end
        while end < months.count, months[end].top < bottom { end += 1 }
        return first ..< max(first, end)
    }

    /* The photos between two heights, all months together. */
    public func photos(from top: CGFloat, to bottom: CGFloat) -> Range<Int> {
        let shown = months(from: top, to: bottom)
        guard let first = shown.first, let last = shown.last else { return 0 ..< 0 }
        return photos(of: first, from: top, to: bottom).lowerBound ..< photos(of: last, from: top, to: bottom).upperBound
    }

    /* The month beside the date's handle, with `top` of the photos above the page: the first and the last are both reached. */
    public func month(handleAt top: CGFloat, screen: CGFloat) -> Int {
        month(at: min(1, max(0, top / max(1, height - screen))) * height)
    }

    /*
     * Where the page's top is with the handle beside `month`. Not that month's own place: of those that stand together on the
     * last screen each would leave the page at its end, and nobody would come from one to the next.
     */
    public func top(handleIn month: Int, screen: CGFloat) -> CGFloat {
        month == 0 ? 0 : (months[month].top + heading / 2) * max(1, height - screen) / height
    }

    /*
     * The month a screen reader's step leads to, `by` years on (later ones, above 0) of those that have photos: the same month,
     * or the one that comes after it on the page, else that year's last. Nil where there is no such year.
     */
    public func month(yearsOn by: Int, from month: Int) -> Int? {
        let years = months.reduce(into: [Int]()) { if $0.last != $1.year { $0.append($1.year) } }
        guard by != 0, let to = years.firstIndex(of: months[month].year).map({ $0 - by }), years.indices.contains(to) else { return nil }
        return months.firstIndex { $0.year == years[to] && $0.month <= months[month].month } ?? months.lastIndex { $0.year == years[to] }
    }

    /*
     * What the page is held by when others come in, the best first, and how far each is below `top`: the photo that was
     * opened, else those on the screen. Nothing at the very top where none was: the page stays there, where the new ones appear.
     */
    public func looked(top: CGFloat, screen: CGFloat, opened: Int?) -> [(photo: Int, below: CGFloat)] {
        let seen = photos(from: top, to: top + screen)
        let opened = opened.flatMap { seen.contains($0) ? $0 : nil }
        guard top > 1 || opened != nil else { return [] }
        return ((opened.map { [$0] } ?? []) + seen.prefix(40).filter { $0 != opened }).map { ($0, frame(of: $0).minY - top) }
    }

    /* A photo and where in it, in parts of its side: what fingers hold. */
    public struct Grip: Equatable, Sendable {
        public let photo: Int
        let x: CGFloat, y: CGFloat
    }

    /* The photo at a point, or the nearest to it. There must be one. */
    public func grip(at point: CGPoint) -> Grip {
        let month = months[month(at: point.y)]
        let row = min(month.rows - 1, max(0, Int(((point.y - month.top - heading) / step).rounded(.down))))
        let column = min(columns - 1, max(0, Int(((point.x - left) / step).rounded(.down))))
        let photo = month.first + min(month.count - 1, row * columns + column)
        let frame = frame(of: photo)
        return Grip(photo: photo, x: min(1, max(0, (point.x - frame.minX) / tile)), y: min(1, max(0, (point.y - frame.minY) / tile)))
    }

    /*
     * Puts what is held under a point of the screen: how high the page's top is then. Sideways only as far as the rows
     * reach over the page's edges, so there is never a gap beside them.
     */
    public mutating func hold(_ grip: Grip, at point: CGPoint) -> CGFloat {
        left = 0
        let frame = frame(of: grip.photo)
        let over = CGFloat(columns) * step - Self.gap - width
        left = min(0, max(-max(0, over), point.x - frame.minX - grip.x * tile))
        return frame.minY + grip.y * tile - point.y
    }

    /*
     * The date's handle: there from two screens of photos until they are down to one and a half, so that it doesn't come and go
     * with one photo.
     */
    public func hasHandle(screen: CGFloat, had: Bool) -> Bool { screen > 0 && height >= (had ? 1.5 : 2) * screen }
}

/* What HushOS says of a photo in the timeline, as the web does. */
public enum PhotoWords {
    private static let months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]

    public static func month(year: Int, month: Int) -> String { "\(months[min(12, max(1, month)) - 1]) \(year)" }

    /* What a screen reader hears: what it is, and the day it was taken. `clock`: in milliseconds, as if that were UTC. */
    public static func name(video: Bool, clock: Int64) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .gmt
        let day = calendar.dateComponents([.year, .month, .day], from: Date(timeIntervalSince1970: Double(clock) / 1000))
        return "\(video ? "Video" : "Photo"), \(day.day ?? 1) \(month(year: day.year ?? 1970, month: day.month ?? 1))"
    }

    /* 0:12, 1:02:03; nil where nobody knows it. */
    public static func length(ms: UInt32?) -> String? {
        guard let ms, ms > 0 else { return nil }
        let seconds = max(1, Int((Double(ms) / 1000).rounded()))
        let (hours, minutes, rest) = (seconds / 3600, seconds / 60 % 60, seconds % 60)
        func two(_ number: Int) -> String { number < 10 ? "0\(number)" : "\(number)" }
        return hours > 0 ? "\(hours):\(two(minutes)):\(two(rest))" : "\(minutes):\(two(rest))"
    }
}

/* This phone's clock against UTC, by the moments it was changed: what `photoTimeline` places a photo by that only knows its moment. */
public enum PhotoZones {
    public static func of(_ zone: TimeZone, until end: Date = Date().addingTimeInterval(2 * 365 * 86_400)) -> [PhotoZone] {
        // Before the first camera nobody changed a clock for a photo.
        var at = Date(timeIntervalSince1970: -5_364_662_400)
        func part(_ from: Date?, _ moment: Date) -> PhotoZone {
            PhotoZone(from: from.map { Int64(($0.timeIntervalSince1970 * 1000).rounded()) }, offsetMinutes: Int32((Double(zone.secondsFromGMT(for: moment)) / 60).rounded()))
        }
        var parts = [part(nil, at)]
        while let next = zone.nextDaylightSavingTimeTransition(after: at), next < end, next > at {
            let after = part(next, next)
            if after.offsetMinutes != parts[parts.count - 1].offsetMinutes { parts.append(after) }
            at = next
        }
        return parts
    }
}
