import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/* What the screens say after a run (BackupSeen.swift). Going wrong they call photos backed up that aren't; Android's twin is BackupSeenTest.kt. */
@Suite struct BackupSeenTests {
    private func seen(_ end: BackupHalt?, _ change: (inout BackupSeen) -> Void = { _ in }) -> BackupSeen {
        var seen = BackupSeen()
        (seen.inHushOS, seen.last, seen.end) = (3, Date(timeIntervalSince1970: 5), end)
        change(&seen)
        return seen
    }

    /* Fails if anything but every photo there, with none lost since, is called backed up. */
    @Test func onlyAllOfThemAreBackedUp() {
        #expect(seen(.through).says() == .done(photos: 3, last: Date(timeIntervalSince1970: 5)))
        #expect(seen(.through).says(allLost: 1) == .partly(done: 3, photos: 3), "one the phone has no more")
        #expect(seen(.through) { ($0.lostThere, $0.unsound) = (1, 1) }.says(allLost: 1) == .partly(done: 2, photos: 3), "one it has")
        let others: [WritableKeyPath<BackupSeen, Int>] = [\.waits, \.compares, \.hidden, \.mayBeThere, \.tooLarge, \.noRoom, \.placeInVideo, \.placeUnread, \.older]
        for other in others { for end in BackupHalt.allCases + [nil] {
            if case .done = seen(end, { $0[keyPath: other] = 1 }).says() { Issue.record("\(other) \(String(describing: end))") }
        } }
    }

    /* Fails if a run that didn't look at every photo calls them all backed up, or if one that only has to compare some calls them missing. */
    @Test func onlyAWholeLookSaysSo() {
        for end in [nil, .later, .offline, .costly, .battery] as [BackupHalt?] {
            if case .done = seen(end, { $0.whole = false }).says() { Issue.record("\(String(describing: end))") }
        }
        #expect(seen(.through) { $0.compares = 1 }.says() == .checking(done: 3, photos: 4))
        #expect(seen(nil) { ($0.waits, $0.unreadable) = (1, 1) }.says(allLost: 1) == .going(done: 3, photos: 4), "the one that is missing goes up again")
    }

    /* Fails if a phone that waits for Wi-Fi says it is sending, or names the photos that wait for something else. */
    @Test func whatItWaitsForIsSaid() {
        #expect(seen(.costly) { ($0.waits, $0.compares, $0.noRoom, $0.size) = (2, 1, 4, 70) }.says() == .held(.costly, photos: 3, size: 70))
        #expect(seen(.costly) { $0.noRoom = 4 }.says() == .partly(done: 3, photos: 7), "nothing waits for it")
        #expect(seen(.full) { ($0.waits, $0.compares) = (2, 3) }.says() == .full(photos: 2), "those only compared may be there")
        #expect(seen(nil) { ($0.waits, $0.compares) = (1, 1) }.says() == .going(done: 3, photos: 5))
        #expect(seen(.later) { $0.compares = 1 }.says() == .checking(done: 3, photos: 4))
        #expect(seen(nil) { ($0.older, $0.compares) = (2, 1) }.says() == .checking(done: 5, photos: 6), "compared as well")
        #expect(seen(.through) { $0.older = 2 }.says() == .older(photos: 2))
        #expect(seen(.gone).says() == .stuck(.gone), "the answer it needs comes first")
    }

    /* Fails if an ending that needs the person, or time, passes for a run that got to every photo. */
    @Test func onlyThroughIsThrough() {
        let stops: [BackupStop] = [.audience, .trash, .folderGone, .paused, .setAside, .keys, .newKeys, .full, .tooLarge, .app, .server, .again, .later]
        let holds: [BackupHold] = [.offline, .costly, .battery]
        for ends in stops.map(BackupEnds.stopped) + holds.map(BackupEnds.held) + [.asks(nil), .unchecked, .photosClosed] {
            let end = BackupHalt(ends)
            #expect(end != nil && end != .through, "\(ends)")
        }
        #expect(BackupHalt(.notChosen) == nil, "nothing is said of a folder nobody backs up to")
    }
}
