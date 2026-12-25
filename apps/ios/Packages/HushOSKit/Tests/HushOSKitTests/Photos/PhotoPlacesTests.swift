import CoreGraphics
import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/* Where photos stand (PhotoPlaces): a mistake draws a gap, two photos on one place, or goes to another year than the handle said. */
@Suite struct PhotoPlacesTests {
    /* `counts`: photos a month, newest first, from December 2026 back. */
    private func places(_ counts: [Int], width: CGFloat = 390, heading: CGFloat = 48) -> PhotoPlaces {
        var first = 0
        return PhotoPlaces(counts.enumerated().map { at, count in
            defer { first += count }
            return PhotoMonth(year: Int32(2026 - at / 12), month: UInt8(12 - at % 12), first: UInt32(first), count: UInt32(count))
        }, width: width, heading: heading)
    }

    @Test func threeColumnsOnAPhoneAndMoreWhereThereIsRoom() {
        #expect(places([1], width: 320).columns == 3)
        #expect(places([1], width: 440).columns == 3)
        #expect(places([1], width: 852).columns == 7)
        // The tiles and what is between them fill the width.
        let wide = places([7], width: 852)
        #expect(abs(wide.frame(of: 6).maxX - 852) < 0.001)
    }

    @Test func everyPhotoHasAPlaceOfItsOwnBelowItsMonthsHeading() {
        let all = places([1, 3, 4, 7, 2])
        var last = CGRect.zero
        for photo in 0 ..< all.count {
            let frame = all.frame(of: photo)
            let month = all.months[all.month(of: photo)]
            #expect(frame.minY >= month.top + all.heading && frame.maxY <= month.bottom + 0.001)
            #expect(frame.minY > last.minY || frame.minX >= last.maxX + PhotoPlaces.gap - 0.001)
            last = frame
        }
        #expect(all.count == 17)
        #expect(abs(all.height - last.maxY) < 0.001)
    }

    @Test func whatIsDrawnIsWhatTheScreenShowsAndNoMore() {
        let all = places([1, 3, 4, 700, 2])
        for top in stride(from: CGFloat(-300), to: all.height + 300, by: 61) {
            let screen = top ..< top + 800
            let shown = Set(all.months(from: screen.lowerBound, to: screen.upperBound).flatMap { Array(all.photos(of: $0, from: screen.lowerBound, to: screen.upperBound)) })
            let seen = Set((0 ..< all.count).filter { all.frame(of: $0).minY < screen.upperBound && all.frame(of: $0).maxY > screen.lowerBound })
            #expect(seen.isSubset(of: shown), "something is missing at \(top)")
            // The rows with nothing on the screen but the gap beside it, at the most.
            #expect(shown.count <= seen.count + 2 * all.columns, "too much is drawn at \(top)")
            let together = all.photos(from: screen.lowerBound, to: screen.upperBound)
            #expect(Set(together) == shown)
        }
        #expect(all.months(from: all.height + 1, to: all.height + 500).isEmpty)
        #expect(places([]).months(from: 0, to: 800).isEmpty)
        #expect(places([]).photos(from: 0, to: 800).isEmpty)
    }

    @Test func aHeightIsInTheMonthItsHeadingBegins() {
        let all = places([1, 3, 4])
        #expect(all.month(at: -50) == 0)
        #expect(all.month(at: all.months[1].top - 0.5) == 0)
        #expect(all.month(at: all.months[1].top) == 1)
        #expect(all.month(at: all.height + 1000) == 2)
    }

    @Test func theHandleStaysUntilThereIsLittleLeft() {
        let all = places([60])
        #expect(!all.hasHandle(screen: all.height / 1.8, had: false))
        #expect(all.hasHandle(screen: all.height / 1.8, had: true))
        #expect(all.hasHandle(screen: all.height / 2, had: false))
        #expect(!all.hasHandle(screen: all.height / 1.4, had: true))
        #expect(!all.hasHandle(screen: 0, had: true))
    }

    /*
     * VoiceOver's step of a year. Fails if the page, asked for a month, stands where the handle says another: several years on the
     * last screen each left it at its end, so nobody got past them.
     */
    @Test(arguments: [[3, 1, 2, 1, 1, 4], [400, 1, 1, 1, 1], [1, 1, 900, 1, 1], [60, 60, 60]]) func theHandleComesToEachMonthItIsSentTo(_ counts: [Int]) {
        let all = places(counts)
        for part in [1.5, 1.8, 2.0, 3.0, 9.0] {
            let screen = all.height / part
            for month in all.months.indices {
                let top = all.top(handleIn: month, screen: screen)
                #expect(top >= 0 && top <= all.height - screen)
                // As a page that stands on whole pixels has it.
                #expect(all.month(handleAt: (top * 3).rounded() / 3, screen: screen) == month, "\(month) of \(counts), \(part) screens")
            }
        }
    }

    /* Fails if VoiceOver skips a year that has photos, or stops at one that has none. */
    @Test func aStepGoesToTheNextYearThereIs() {
        let all = PhotoPlaces([(2026, 12), (2026, 3), (2024, 6), (2024, 1), (2019, 8)].enumerated().map { at, month in
            PhotoMonth(year: month.0, month: month.1, first: UInt32(at), count: 1)
        }, width: 390, heading: 48)
        #expect(all.months.indices.map { all.month(yearsOn: -1, from: $0) } == [2, 3, 4, 4, nil])
        #expect(all.months.indices.map { all.month(yearsOn: 1, from: $0) } == [nil, nil, 1, 1, 2])
        #expect(all.month(yearsOn: 2, from: 4) == 1)
        #expect(all.month(yearsOn: 0, from: 1) == nil)
    }

    /* Photos come in above. Fails if the one that was opened moves away at the very top, or the page leaves its top without one. */
    @Test func thePageIsHeldByThePhotoThatWasOpened() {
        let all = places([2, 30])
        #expect(all.looked(top: 0, screen: 600, opened: nil).isEmpty)
        let held = all.looked(top: 0, screen: 600, opened: 1).prefix(3)
        #expect(held.map(\.photo) == [1, 0, 2])
        #expect(held.map(\.below) == [48, 48, all.frame(of: 2).minY])
        let first = all.looked(top: 60, screen: 600, opened: nil).first
        #expect(first?.photo == 0 && first?.below == -12)
        // One that isn't on the screen any more holds nothing.
        #expect(all.looked(top: 60, screen: 600, opened: 31).first?.photo == 0)
        #expect(all.looked(top: 0, screen: 600, opened: 31).isEmpty)
        #expect(places([]).looked(top: 0, screen: 600, opened: nil).isEmpty)
    }

    @Test func wordsAreTheWebs() {
        #expect(PhotoWords.name(video: false, clock: 1_798_070_400_000) == "Photo, 24 December 2026")
        #expect(PhotoWords.name(video: true, clock: -1) == "Video, 31 December 1969")
        #expect(PhotoWords.length(ms: nil) == nil)
        #expect(PhotoWords.length(ms: 0) == nil)
        #expect(PhotoWords.length(ms: 400) == "0:01")
        #expect(PhotoWords.length(ms: 12_400) == "0:12")
        #expect(PhotoWords.length(ms: 59_600) == "1:00")
        #expect(PhotoWords.length(ms: 3_723_000) == "1:02:03")
    }

    @Test(arguments: ["Europe/London", "Asia/Kolkata", "Asia/Pyongyang", "Europe/Istanbul", "Australia/Lord_Howe", "UTC"])
    func aPhotoStandsAtWhatThisPhonesClockSaidThen(_ name: String) throws {
        let zone = try #require(TimeZone(identifier: name))
        let parts = PhotoZones.of(zone)
        #expect(parts.first?.from == nil)
        #expect(zip(parts.dropFirst(), parts.dropFirst(2)).allSatisfy { $0.from! < $1.from! })
        // Every week since 1843: each change of the clock is somewhere in it. A town's own time had seconds, which nobody's camera did.
        for moment in stride(from: -4_000_000_000.0, to: 1_790_000_000.0, by: 43_200 * 7 + 1800) {
            let milliseconds = Int64(moment * 1000)
            let part = parts.last { $0.from.map { $0 <= milliseconds } ?? true }
            #expect(part.map { abs(Int($0.offsetMinutes) * 60 - zone.secondsFromGMT(for: Date(timeIntervalSince1970: moment))) <= 30 } == true, "\(name) at \(moment)")
        }
    }
}

/* Which picture is asked for (PhotoAsks): a mistake is a grey square for ever, or a server asked without end. */
@Suite struct PhotoAsksTests {
    private let start = ContinuousClock.now

    @Test func whatIsOnTheScreenComesFirstAndOnlySoManyAtOnce() {
        var asks = PhotoAsks<Int>(atOnce: 3)
        asks.want([1, 2, 3, 4, 5])
        #expect(asks.begin(now: start) { $0 == 2 } == [1, 3, 4])
        #expect(asks.begin(now: start) { _ in false } == [])
        // Scrolled on: what waited is forgotten, and what is on its way holds its place until it ends.
        asks.want([4, 9, 8, 7])
        #expect(asks.begin(now: start) { _ in false } == [])
        asks.came(1)
        asks.came(3)
        #expect(asks.begin(now: start) { _ in false } == [9, 8])
    }

    @Test func oneThatFailedIsAskedForAgainLaterEachTime() {
        var asks = PhotoAsks<Int>(atOnce: 3)
        asks.want([1])
        var now = start
        for wait in [10, 20, 40, 80, 120, 120] {
            #expect(asks.begin(now: now) { _ in false } == [1])
            asks.failed(1, now: now)
            #expect(asks.due == now + .seconds(wait))
            #expect(asks.begin(now: now + .seconds(wait - 1)) { _ in false } == [])
            now += .seconds(wait)
        }
        // The network is back: at once.
        asks.again()
        #expect(asks.begin(now: now) { _ in false } == [1])
    }

    @Test func aRowThatIsStillOpeningIsNoFailure() {
        var asks = PhotoAsks<Int>(atOnce: 3)
        asks.want([1])
        var now = start
        for _ in 0 ..< 20 {
            #expect(asks.begin(now: now) { _ in false } == [1])
            asks.notYet(1, now: now)
            now += .seconds(1)
        }
        #expect(asks.begin(now: now) { _ in false } == [1])
        asks.failed(1, now: now)
        #expect(asks.due == now + .seconds(10))
    }

    @Test func oneScrolledAwayIsNotWaitedForAndBeginsAnew() {
        var asks = PhotoAsks<Int>(atOnce: 3)
        asks.want([1])
        _ = asks.begin(now: start) { _ in false }
        asks.failed(1, now: start)
        asks.want([2])
        #expect(asks.due == nil)
        asks.want([1])
        #expect(asks.begin(now: start) { _ in false } == [1])
        // One that fails once nobody wants it is due nowhere.
        asks.want([2])
        asks.failed(1, now: start)
        #expect(asks.due == nil)
    }

    /* Fails if the page looks again and again for a place while all are taken: the next that ends begins what waits. */
    @Test func nothingIsDueWhileNoMoreMayBegin() {
        var asks = PhotoAsks<Int>(atOnce: 2)
        asks.want([1, 2, 3])
        _ = asks.begin(now: start) { _ in false }
        asks.failed(1, now: start)
        #expect(asks.begin(now: start) { _ in false } == [3])
        #expect(asks.due == nil)
        asks.came(2)
        #expect(asks.due == start + .seconds(10))
    }

    /*
     * A thin month beside a full one: more is just beside the screen than three screens of what is on it. Fails if any of it goes
     * for another that is wanted too, which would be fetched again without end, or if what is far away stays.
     */
    @Test func whatIsWantedStaysHoweverMuchItIs() {
        var held = PhotosHeld<Int>(limit: 10)
        held.show([0, 1], beside: Array(2 ..< 50))
        var here: Set<Int> = []
        for key in 0 ..< 50 { here.insert(key); here.subtract(held.came(key)) }
        #expect(here == Set(0 ..< 50))
        // Scrolled on: what is neither there nor beside it any more goes.
        held.show([100, 101], beside: [102])
        for key in 100 ..< 103 { here.insert(key); here.subtract(held.came(key)) }
        #expect(here.isSuperset(of: [100, 101, 102]) && here.count <= 10)
        here.subtract(held.onlyShown())
        #expect(here == [100, 101])
    }

    @Test func anotherSessionsAnswerCountsForNothing() {
        var asks = PhotoAsks<Int>(atOnce: 1)
        asks.want([1])
        _ = asks.begin(now: start) { _ in false }
        asks.forget()
        asks.want([1])
        asks.failed(1, now: start)
        #expect(asks.begin(now: start) { _ in false } == [1])
    }
}
