import Foundation
import HushOSCore
import Synchronization
import Testing
@testable import HushOSKit

/*
 * When a pass begins by itself (BackupPasses.swift). Going wrong, photos wait until somebody opens the Backup page, a choice is
 * dropped, or something is sealed while the app is locked. What a pass does is in BackupRunTests, which also runs some from here.
 */
@MainActor @Suite struct BackupPassesTests {
    private final class Drive: Sendable {}

    /* A phone on which passes take as long as the test wants. */
    @MainActor private final class Phone: BackupTime {
        nonisolated(unsafe) var locked = false
        /* A drive the server doesn't serve this version for. */
        nonisolated(unsafe) var refused: Drive?
        /* Off the screen, and how long iOS lets the app run there. */
        var away = false
        var left = Duration.seconds(30)
        var givesNone = false
        /* How many hold iOS off now, and what iOS says as it takes that back. */
        private(set) var holding = 0
        private(set) var holds = 0
        private(set) var over: () -> Void = {}
        func hold(_ over: @escaping @MainActor () -> Void) -> (@MainActor () -> Void)? {
            if givesNone { return nil }
            holding += 1
            holds += 1
            self.over = over
            return { [self] in holding -= 1 }
        }
        /* What the passes were given, and how many go on now. */
        var ran: [(drive: Drive, asked: Bool)] = []
        var now = 0
        var most = 0
        /* What a pass says: true where there is more to come. */
        var says: () throws -> Bool = { false }
        /* A pass goes on for as long as this is true. */
        var held = false
        var during: (BackupTurn) async throws -> Void = { _ in }
        var slept: [Duration] = []
        /* How long time passes at once. */
        var quick: (Duration) -> Bool = { _ in false }

        func passes(open: Bool = true) -> BackupPasses<Drive> {
            BackupPasses(open: open, stands: { [self] in if locked || $0 === refused { throw SessionOver(locked: true) } }, time: self, sleep: { [self] in try await sleep($0) }) { [self] in try await pass($0, $1) }
        }
        private func sleep(_ time: Duration) async throws {
            slept.append(time)
            while !quick(time) { try await Task.sleep(for: .milliseconds(5)) }
            await Task.yield()
        }
        private func pass(_ drive: Drive, _ turn: BackupTurn) async throws -> Bool {
            ran.append((drive, turn.asked))
            now += 1
            most = max(most, now)
            defer { now -= 1 }
            try await during(turn)
            while held { try await Task.sleep(for: .milliseconds(5)) }
            return try says()
        }
    }

    private func until(_ what: String, _ holds: () -> Bool) async throws {
        for _ in 0 ..< 1000 {
            if holds() { return }
            try await Task.sleep(for: .milliseconds(5))
        }
        Issue.record("it never came to: \(what)")
    }
    /* Long enough for what must not happen. */
    private func aMoment() async throws { try await Task.sleep(for: .milliseconds(80)) }
    private static func now(online: Bool = true, costly: Bool = false, low: Bool = false) -> BackupNow { BackupNow(online: online, costly: costly, low: low, asked: false) }

    /* The drive opens as the app comes to the front. Fails if nothing begins, or if the two make two passes. */
    @Test func anOpenDriveIsLookedAtOnce() async throws {
        let phone = Phone(), passes = phone.passes(), drive = Drive()
        passes.use(drive)
        passes.look()
        try await until("a pass") { phone.ran.count == 1 }
        try await aMoment()
        #expect(phone.ran.count == 1 && phone.slept.isEmpty)
        passes.use(drive)
        try await aMoment()
        #expect(phone.ran.count == 1)
        passes.look()
        try await until("in front again") { phone.ran.count == 2 }
    }

    /* Another folder is chosen, twice, while a pass still goes to the last one. Fails if nobody goes to the new one, or if a second pass runs beside the first. */
    @Test func whatChangesDuringAPassHasOneOfItsOwn() async throws {
        let phone = Phone(), passes = phone.passes()
        phone.held = true
        passes.use(Drive())
        try await until("a pass") { phone.ran.count == 1 }
        passes.changed()
        passes.changed()
        phone.held = false
        try await until("another") { phone.ran.count == 2 }
        try await aMoment()
        #expect(phone.ran.count == 2 && phone.most == 1)
        #expect(phone.slept.isEmpty, "it doesn't wait for its turn")
    }

    /* The same, and the pass that follows fails. Fails if that one change makes for a third at once: it is to wait as after any other. */
    @Test func oneChangeIsOnePass() async throws {
        let phone = Phone(), passes = phone.passes()
        phone.held = true
        passes.use(Drive())
        try await until("a pass") { phone.ran.count == 1 }
        passes.changed()
        (phone.held, phone.says) = (false, { throw URLError(.notConnectedToInternet) })
        try await until("the wait") { !phone.slept.isEmpty }
        #expect(phone.ran.count == 2 && phone.slept == [.seconds(5)])
    }

    /*
     * The server can't be reached for an hour, or the phone has no network. Fails if the passes give up, if they come ever faster,
     * or if the network's return waits for the next one's time.
     */
    @Test func whatIsLeftNeverWaitsForACounter() async throws {
        let phone = Phone(), passes = phone.passes()
        phone.says = { throw URLError(.notConnectedToInternet) }
        phone.quick = { _ in phone.slept.count < 8 }
        passes.phone(is: Self.now(), charging: false)
        passes.use(Drive())
        try await until("the eighth wait") { phone.slept.count == 8 }
        #expect(phone.slept == [5, 30, 120, 600, 600, 600, 600, 600].map { .seconds($0) })
        passes.phone(is: Self.now(online: false), charging: false)
        try await aMoment()
        #expect(phone.ran.count == 8)
        phone.says = { false }
        passes.phone(is: Self.now(), charging: false)
        try await until("back") { phone.ran.count == 9 }
        try await aMoment()
        #expect(phone.ran.count == 9 && phone.slept.count == 8)
    }

    /* A pass ended for want of Wi-Fi, a network or power, and nothing waits any more. Fails if it doesn't go on as that is there, or if every word on the battery starts one. */
    @Test func whatItStoppedForStartsIt() async throws {
        let phone = Phone(), passes = phone.passes()
        passes.phone(is: Self.now(online: false), charging: false)
        passes.use(Drive())
        try await until("the first") { phone.ran.count == 1 && phone.now == 0 }
        try await aMoment()
        for (now, runs) in [(Self.now(costly: true), 2), (Self.now(costly: true), 2), (Self.now(), 3), (Self.now(low: true), 3), (Self.now(), 4), (Self.now(costly: true), 4), (Self.now(online: false), 4)] {
            passes.phone(is: now, charging: false)
            try await aMoment()
            #expect(phone.ran.count == runs, "\(now)")
        }
        // Gone and back while a pass goes on, which may have ended for it.
        phone.held = true
        passes.phone(is: Self.now(), charging: false)
        try await until("a fifth") { phone.ran.count == 5 }
        passes.phone(is: Self.now(online: false), charging: false)
        passes.phone(is: Self.now(), charging: false)
        phone.held = false
        try await until("a sixth") { phone.ran.count == 6 }
    }

    /*
     * A pass left something it does only while the phone charges, as the month's reading. Fails if the charger doesn't start one, also
     * where the pass still goes on, or if it starts one each time though nothing waits for it, for the whole library is looked at.
     */
    @Test func theChargerStartsWhatWaitedForIt() async throws {
        let phone = Phone(), passes = phone.passes()
        nonisolated(unsafe) var waits = true
        phone.during = { if waits { $0.needsPower() } }
        func plug(_ charging: Bool) { passes.phone(is: Self.now(), charging: charging) }
        plug(false)
        passes.use(Drive())
        try await until("the first") { phone.ran.count == 1 && phone.now == 0 }
        try await aMoment()
        waits = false
        for (charging, runs) in [(false, 1), (true, 2), (true, 2), (false, 2), (true, 2), (false, 2)] {
            plug(charging)
            try await aMoment()
            #expect(phone.ran.count == runs, "\(charging)")
        }
        (waits, phone.held) = (true, true)
        passes.look()
        try await until("a third") { phone.ran.count == 3 }
        waits = false
        plug(true)
        phone.held = false
        try await until("a fourth") { phone.ran.count == 4 }
        plug(false)
        plug(true)
        try await aMoment()
        #expect(phone.ran.count == 4)
    }

    /* Nothing begins while backup isn't open to anybody, while the app is locked, or with nobody signed in. Fails if anything does, or if the unlock starts none. */
    @Test func nothingBeginsWhereNoneMay() async throws {
        let closed = Phone(), none = closed.passes(open: false), phone = Phone(), passes = phone.passes()
        phone.locked = true
        closed.quick = { _ in true }
        phone.quick = { _ in true }
        for its in [none, passes] {
            its.use(Drive())
            its.look()
            its.changed()
            its.ask()
            its.phone(is: Self.now(online: false), charging: false)
            its.phone(is: Self.now(), charging: false)
            its.photosChanged()
            await its.sent({ Drive() }, within: .milliseconds(50))
        }
        try await aMoment()
        #expect(closed.ran.isEmpty && phone.ran.isEmpty)
        phone.locked = false
        passes.look()
        try await until("the unlock") { phone.ran.count == 1 }
        passes.use(nil)
        passes.look()
        try await aMoment()
        #expect(phone.ran.count == 1)
    }

    /* The app is locked, and opened again while a pass still winds up. Fails if a retry goes on behind the lock, or if the unlock is lost on the pass that ends. */
    @Test func aLockStopsAndAnUnlockGoesOn() async throws {
        let phone = Phone(), passes = phone.passes()
        phone.says = { true }
        passes.use(Drive())
        try await until("the wait") { phone.slept.count == 1 }
        phone.locked = true
        passes.stop()
        phone.quick = { _ in true }
        try await aMoment()
        #expect(phone.ran.count == 1)
        (phone.locked, phone.quick, phone.says) = (false, { _ in false }, { false })
        // It doesn't hear at once that it was stopped.
        nonisolated(unsafe) var windsUp = true
        phone.during = { _ in while windsUp { await Task.yield() } }
        passes.look()
        try await until("on again") { phone.ran.count == 2 }
        passes.stop()
        passes.look()
        try await aMoment()
        #expect(phone.ran.count == 2)
        windsUp = false
        try await until("once more") { phone.ran.count == 3 }
        #expect(phone.most == 1)
    }

    /* Somebody else signs in while a pass goes on. Fails if theirs waits, or if two go on at once. */
    @Test func anotherDriveTakesItsPlace() async throws {
        let phone = Phone(), passes = phone.passes(), next = Drive()
        phone.held = true
        passes.use(Drive())
        try await until("a pass") { phone.ran.count == 1 }
        passes.use(next)
        try await until("hers") { phone.ran.last?.drive === next }
        #expect(phone.most == 1)
    }

    /*
     * Back up now, on a low battery. Fails if it waits for the pass that goes on, or if a day later it still counts as asked for:
     * the battery would be used up for a server that is down.
     */
    @Test func whatIsAskedForGoesAtOnce() async throws {
        let phone = Phone(), passes = phone.passes()
        phone.held = true
        passes.use(Drive())
        try await until("a pass") { phone.ran.count == 1 }
        (phone.held, phone.says) = (true, { true })
        passes.ask()
        try await until("the asked one") { phone.ran.count == 2 }
        #expect(phone.ran.map(\.asked) == [false, true] && phone.most == 1)
        phone.quick = { _ in phone.slept.count < 6 }
        phone.held = false
        try await until("the sixth wait") { phone.slept.count == 6 }
        #expect(phone.ran.map(\.asked) == [false, true, true, true, true, true, false])
    }

    /*
     * A hundred photos come from iCloud. Fails if each has a pass, if none does, or if one that goes on doesn't hear of them: a
     * first backup takes hours. One that ended without having looked again is followed by another.
     */
    @Test func newPhotosAreOneEvent() async throws {
        let phone = Phone(), passes = phone.passes()
        passes.use(Drive())
        try await until("the first") { phone.ran.count == 1 && phone.now == 0 }
        for _ in 1 ... 100 { passes.photosChanged() }
        try await until("a moment's wait") { phone.slept == [.seconds(10)] }
        #expect(phone.ran.count == 1)
        phone.quick = { _ in true }
        try await until("one for all") { phone.ran.count == 2 }
        try await aMoment()
        #expect(phone.ran.count == 2)
        var heard = 0
        phone.during = { turn in while heard == 0 { heard += turn.newer() ? 1 : 0; try await Task.sleep(for: .milliseconds(5)) } }
        passes.look()
        try await until("a third") { phone.ran.count == 3 }
        passes.photosChanged()
        try await until("it heard") { heard == 1 && phone.now == 0 }
        try await aMoment()
        #expect(phone.ran.count == 3)
        (phone.during, phone.held) = ({ _ in }, true)
        passes.look()
        try await until("a fourth") { phone.ran.count == 4 }
        passes.photosChanged()
        try await aMoment()
        phone.held = false
        try await until("a fifth") { phone.ran.count == 5 }
    }

    /* A pass that looks, as often as `may` lets it, and rests after each look until something wakes it. */
    private final class Looks: Sendable {
        private let now = Mutex((may: 0, begun: 0, unheld: 0, asleep: false))
        var may: Int { get { now.withLock { $0.may } } set { now.withLock { $0.may = newValue } } }
        /* Looks begun, and how many of them ended with nobody holding iOS off. */
        var begun: Int { now.withLock { $0.begun } }
        var unheld: Int { now.withLock { $0.unheld } }
        /* Nothing that wakes it is heard until this is over. */
        var asleep: Bool { get { now.withLock { $0.asleep } } set { now.withLock { $0.asleep = newValue } } }
        @MainActor func go(_ phone: Phone, _ turn: BackupTurn) async throws {
            while true {
                let at = now.withLock { $0.begun += 1; return $0.begun }
                while may < at { try await Task.sleep(for: .milliseconds(5)) }
                if phone.away, phone.holding == 0 { now.withLock { $0.unheld += 1 } }
                try await turn.rest { [self] in
                    do { try await Task.sleep(for: .seconds(60)) } catch {
                        while asleep { await Task.detached { try? await Task.sleep(for: .milliseconds(5)) }.value }
                        throw error
                    }
                }
            }
        }
    }

    /*
     * iOS sent what it had, and woke the app. Fails if it is told that the app is through before the next photos are with it: also
     * where a pass is in the middle of its work, which may have looked before that; or if it waits for a pass that is over. And if
     * what came during that work makes for more than one more look, or costs the pass the time it has: it would never rest.
     */
    @Test func iOSWaitsForTheNextWave() async throws {
        let phone = Phone(), passes = phone.passes(), drive = Drive(), looks = Looks()
        phone.away = true
        phone.during = { try await looks.go(phone, $0) }
        var through = 0
        func sent() { Task { await passes.sent({ drive }, within: .seconds(20)); through += 1 } }
        // Started for this alone: the drive is opened, and the pass is new.
        sent()
        try await until("a pass") { phone.ran.count == 1 }
        #expect(phone.ran[0].drive === drive)
        try await aMoment()
        #expect(through == 0)
        looks.may = 1
        try await until("sealed") { through == 1 }
        // It waited for iOS: its next look sees all of it.
        sent()
        try await until("the next look") { looks.begun == 2 }
        try await aMoment()
        #expect(through == 1)
        // Twice more, in the middle of that look.
        sent()
        sent()
        try await aMoment()
        let held = phone.holds
        looks.may = 2
        try await until("the look after") { looks.begun == 3 }
        try await aMoment()
        #expect(through == 1, "it may have looked before")
        #expect(phone.holds == held)
        looks.may = 10
        try await until("the next wave") { through == 4 }
        try await aMoment()
        #expect(looks.begun == 3 && looks.unheld == 0 && phone.holding == 0 && phone.ran.count == 1)
        passes.stop()
        phone.during = { _ in }
        sent()
        try await until("over") { through == 5 }
    }

    /*
     * iOS sent the last it had with nine seconds to go, just as the run lay down until its next look. Fails if it sleeps on: hardly
     * any time is left by then, nothing is with iOS that would wake the app again, and the next photos wait until it is opened.
     */
    @Test func aWakeEndsTheWaitItself() async throws {
        let phone = Phone(), passes = phone.passes(), looks = Looks()
        (phone.away, looks.may) = (true, 10)
        phone.during = { try await looks.go(phone, $0) }
        passes.use(Drive())
        try await until("at rest") { !passes.busy && looks.begun == 1 && phone.holding == 0 }
        phone.left = .seconds(9)
        let start = ContinuousClock.now
        await passes.sent({ nil }, within: .seconds(9))
        #expect(ContinuousClock.now - start < .seconds(5))
        #expect(looks.begun == 2 && looks.unheld == 0)
        try await until("given back") { phone.holding == 0 }
        passes.stop()
    }

    /*
     * The app is locked while a run waits: by itself, or in the very moment that something wakes it. Fails if it looks once more, if
     * iOS goes on being held off for it, or if whoever waits for it to rest is left waiting.
     */
    @Test(arguments: [false, true]) func aStopEndsTheWaitForGood(_ woken: Bool) async throws {
        let phone = Phone(), passes = phone.passes(), looks = Looks()
        (phone.away, looks.may) = (true, 10)
        phone.during = { try await looks.go(phone, $0) }
        passes.use(Drive())
        try await until("at rest") { !passes.busy && looks.begun == 1 && phone.now == 1 }
        var through = !woken
        if woken {
            looks.asleep = true
            Task { await passes.sent({ nil }, within: .seconds(60)); through = true }
            // It took the time, and the run isn't awake yet.
            try await until("its time") { phone.holds == 2 }
        }
        passes.stop()
        looks.asleep = false
        try await until("over") { phone.now == 0 && phone.holding == 0 && through }
        try await aMoment()
        #expect(looks.begun == 1 && phone.ran.count == 1)
    }

    /*
     * The app left the screen, and an upload of the person's own keeps it running. Fails if a pass works there without holding
     * iOS off, or goes on or begins with hardly any time left: iOS stops the app wherever it is. And if a wake or the screen
     * doesn't let it go on, or if iOS is held off for nothing.
     */
    @Test func offTheScreenItWorksInItsOwnTime() async throws {
        let phone = Phone(), passes = phone.passes()
        nonisolated(unsafe) var worked = 0, unheld = 0
        // Seals, waits for iOS for a moment, and seals again.
        phone.during = { turn in
            while true {
                worked += 1
                try await Task.sleep(for: .milliseconds(20))
                if await phone.away, await phone.holding == 0 { unheld += 1 }
                try await turn.rest { try await Task.sleep(for: .milliseconds(60)) }
            }
        }
        passes.use(Drive())
        try await until("it works") { worked > 2 }
        #expect(phone.holding == 0)
        phone.away = true
        await passes.left()
        var before = worked
        try await until("on by itself") { worked > before + 2 }
        phone.left = .seconds(5)
        try await until("no time") { !passes.busy && phone.holding == 0 }
        try await aMoment()
        before = worked
        try await aMoment()
        #expect(worked == before && phone.holding == 0)
        await passes.sent({ nil }, within: .seconds(20))
        await passes.sent({ nil }, within: .seconds(2))
        #expect(worked == before)
        phone.left = .seconds(30)
        await passes.sent({ nil }, within: .seconds(20))
        #expect(worked > before)
        phone.left = .seconds(5)
        try await until("no time again") { !passes.busy && phone.holding == 0 }
        try await aMoment()
        #expect(unheld == 0)
        before = worked
        phone.away = false
        try await until("on the screen") { worked > before + 2 }

        // One that waits for its next try, and one that would begin.
        passes.stop()
        (phone.during, phone.says) = ({ _ in }, { true })
        passes.look()
        try await until("a try") { phone.slept.count == 1 && phone.now == 0 }
        let runs = phone.ran.count
        phone.away = true
        phone.quick = { _ in true }
        passes.changed()
        passes.photosChanged()
        try await aMoment()
        #expect(phone.ran.count == runs && !passes.busy)
        phone.says = { false }
        phone.away = false
        try await until("back") { phone.ran.count > runs }
    }

    /*
     * Another drive is opened while a pass works off the screen. Fails if the new one works on in the time of the one before, which
     * is given back in its middle, or if it begins with hardly any: iOS stops the app wherever it is.
     */
    @Test(arguments: [30, 5]) func theNextHasATimeOfItsOwn(left: Int) async throws {
        let phone = Phone(), passes = phone.passes(), next = Drive()
        (phone.held, phone.away) = (true, true)
        passes.use(Drive())
        try await until("a pass") { phone.now == 1 && phone.holding == 1 }
        phone.left = .seconds(left)
        passes.use(next)
        if left < 10 {
            try await aMoment()
            #expect(phone.ran.count == 1 && phone.holding == 0)
            phone.left = .seconds(30)
        }
        try await until("the next") { phone.ran.last?.drive === next }
        // By now the time of the one before is given back.
        try await aMoment()
        #expect(phone.now == 1 && phone.holding == 1)
        passes.stop()
        try await until("given back") { phone.holding == 0 }
    }

    /*
     * Off the screen the network gets better just as a pass has come to rest until its next try. Fails if the next one works on in
     * the time of the one before, which ends at that very moment: nobody holds iOS off then.
     */
    @Test func whatComesAfterARestHasTimeOfItsOwn() async throws {
        let phone = Phone(), passes = phone.passes()
        passes.phone(is: Self.now(online: false), charging: false)
        (phone.away, phone.says) = (true, { true })
        phone.quick = { _ in
            // In the middle of the nap, before anybody else has had a turn.
            (phone.held, phone.says) = (true, { false })
            passes.phone(is: Self.now(), charging: false)
            return true
        }
        passes.use(Drive())
        try await until("the next try") { phone.ran.count == 2 && phone.now == 1 }
        #expect(phone.holds == 2)
        try await aMoment()
        #expect(phone.now == 1 && phone.holding == 1)
        phone.held = false
        try await until("given back") { phone.holding == 0 && !passes.busy }
    }

    /*
     * iOS woke the app, and what it had to say left hardly any of the time it gives for that, or a pass takes all of it, though iOS
     * names a longer one. Fails if a pass begins then or goes on past it, or if one of a moment later takes that for time of its own:
     * iOS is told that the app is through. And if the next wake, or the screen, gives no time again.
     */
    @Test func aWakeGivesNoMoreThanItsOwnTime() async throws {
        let phone = Phone(), passes = phone.passes(), drive = Drive()
        (phone.away, phone.held) = (true, true)
        await passes.sent({ drive }, within: .seconds(5))
        try await aMoment()
        #expect(phone.ran.isEmpty && phone.holds == 0 && !passes.busy)
        passes.changed()
        try await aMoment()
        #expect(phone.ran.isEmpty && phone.holds == 0 && !passes.busy)
        // From here a short time is enough to begin with.
        passes.least = .milliseconds(100)
        let start = ContinuousClock.now
        await passes.sent({ nil }, within: .seconds(1))
        #expect(phone.ran.count == 1 && ContinuousClock.now - start < .seconds(4))
        try await until("ended") { phone.now == 0 && phone.holding == 0 }
        #expect(ContinuousClock.now - start < .seconds(4))
        try await Task.sleep(until: start + .milliseconds(1100), clock: .continuous)
        passes.changed()
        try await aMoment()
        #expect(phone.ran.count == 1 && phone.holding == 0)
        // Looked at and left again, it has its half minute as ever.
        phone.away = false
        try await until("on the screen") { phone.ran.count == 2 && phone.now == 1 }
        phone.away = true
        let left = Task { await passes.left() }
        try await aMoment()
        #expect(phone.now == 1 && phone.holding == 1)
        phone.held = false
        await left.value
        try await until("through") { phone.holding == 0 && !passes.busy }
        phone.held = true
        let next = Task { await passes.sent({ nil }, within: .seconds(20)) }
        try await until("the next wake") { phone.ran.count == 3 && phone.holding == 1 }
        phone.held = false
        await next.value
        try await until("given back") { phone.holding == 0 }
        // iOS gives one that waits for its time none at all: it isn't kept waiting for that.
        phone.left = .milliseconds(10)
        passes.changed()
        try await aMoment()
        (phone.left, phone.givesNone) = (.seconds(30), true)
        let asked = ContinuousClock.now
        await passes.sent({ nil }, within: .seconds(20))
        #expect(phone.ran.count == 3 && ContinuousClock.now - asked < .seconds(4))
    }

    /* A pass is stopped, and a task it began, which nobody cancels, works on for it. Fails if that one may, or if the pass that comes next may not. */
    @Test func whatWorksForAStoppedPassStopsToo() async throws {
        let phone = Phone(), passes = phone.passes()
        nonisolated(unsafe) var turns: [BackupTurn] = [], stopped: [Bool] = [], go = false
        phone.held = true
        phone.during = { turn in
            turns.append(turn)
            try await Task {
                while !go { try await Task.sleep(for: .milliseconds(5)) }
                stopped.append((try? turn.mayWork()) == nil)
            }.value
        }
        passes.use(Drive())
        try await until("a pass") { turns.count == 1 }
        #expect((try? turns[0].mayWork()) != nil)
        passes.stop()
        go = true
        passes.look()
        try await until("the next") { turns.count == 2 && stopped.count == 2 }
        #expect(stopped == [true, false])
        passes.stop()
    }

    /* The app is locked as it leaves the screen, and the pass still comes to its end. Fails if nobody holds iOS off for that. */
    @Test func oneThatWasStoppedHasTimeToEnd() async throws {
        let phone = Phone(), passes = phone.passes()
        nonisolated(unsafe) var windsUp = true
        phone.during = { _ in while windsUp { await Task.yield() } }
        passes.use(Drive())
        try await until("a pass") { phone.now == 1 }
        phone.locked = true
        passes.stop()
        phone.away = true
        async let left: Void = passes.left()
        try await until("held off") { phone.holding == 1 }
        try await aMoment()
        #expect(phone.holding == 1)
        windsUp = false
        await left
        #expect(phone.now == 0 && phone.holding == 0)
    }

    /*
     * The next wave isn't sealed as its time is up: iOS gives less than it might, none, or not what it said, or takes it back at
     * once. Fails if iOS stops the app in the middle of it, or if a pass on the screen is ended for it.
     */
    @Test func nothingIsLeftHalfDone() async throws {
        let phone = Phone(), passes = phone.passes()
        phone.held = true
        passes.use(Drive())
        try await until("a pass") { phone.ran.count == 1 }
        #expect(passes.busy)
        phone.left = .milliseconds(100)
        await passes.sent({ nil }, within: .milliseconds(50))
        await passes.left()
        #expect(phone.now == 1, "somebody looks at it")
        for how in ["over", "none", "taken back", "a wake", "no word"] {
            phone.left = ["over": .milliseconds(100), "no word": .seconds(3600)][how, default: .seconds(30)]
            passes.most = ["a wake", "no word"].contains(how) ? .milliseconds(100) : .seconds(25)
            (phone.away, phone.givesNone) = (true, how == "none")
            let start = ContinuousClock.now
            if how == "taken back" {
                async let left: Void = passes.left()
                try await until("held") { phone.holding == 1 }
                phone.over()
                await left
            } else if how == "a wake" { await passes.sent({ nil }, within: .seconds(20)) } else { await passes.left() }
            #expect(ContinuousClock.now - start < .seconds(2), "\(how)")
            try await until("ended") { phone.now == 0 && !passes.busy && phone.holding == 0 }
            (phone.away, phone.givesNone) = (false, false)
            let runs = phone.ran.count
            passes.look()
            try await until("on again") { phone.ran.count == runs + 1 && phone.now == 1 }
        }
    }

    /* The server serves this version no more, for one of two accounts. Fails if passes go on asking it, if theirs is taken for the other's, or if they don't go on once it serves it again. */
    @Test func whatIsNotServedWaits() async throws {
        let phone = Phone(), passes = phone.passes(), drive = Drive()
        phone.says = { true }
        passes.use(drive)
        try await until("the wait") { phone.slept.count == 1 }
        phone.refused = drive
        passes.look()
        phone.quick = { _ in true }
        try await aMoment()
        #expect(phone.ran.count == 1)
        passes.phone(is: Self.now(online: false), charging: false)
        passes.phone(is: Self.now(), charging: false)
        await passes.sent({ nil }, within: .milliseconds(50))
        #expect(phone.ran.count == 1)
        (phone.quick, phone.says) = ({ _ in false }, { false })
        phone.refused = nil
        passes.look()
        try await until("served again") { phone.ran.count == 2 }
        phone.refused = drive
        passes.use(Drive())
        try await until("the other's") { phone.ran.count == 3 }
    }
}
