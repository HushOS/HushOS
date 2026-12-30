import Foundation
import HushOSCore
import Synchronization

/* What iOS says of the app's time. */
@MainActor public protocol BackupTime: AnyObject {
    /* The app is off the screen. */
    var away: Bool { get }
    /* How long iOS lets it run there yet. */
    var left: Duration { get }
    /* Asks iOS not to stop the app until what this answers is called. `over`: it does all the same, at once. Nil: it gives no time. */
    func hold(_ over: @escaping @MainActor () -> Void) -> (@MainActor () -> Void)?
}

/*
 * When photo backup looks for what there is to do (docs/photos-design.md 3.1): what happens on the phone comes in, and passes
 * come out, one at a time and for one drive. `PhotoBackup` in the app only hands on what iOS says.
 *
 * A pass that leaves something, or fails, is followed by another after a while, and then every ten minutes for as long as the app
 * runs. Nothing depends on that: whatever a pass had to stop for starts one as it is over.
 *
 * Who may work, and for how long, is asked in two words of the pass's `BackupTurn`:
 * - `mayWork`: it wasn't stopped, the app isn't locked, and the server still serves it. Asked before anything is read or sealed, and
 *   by `DriveAPI` and `Auth.request` before every request of a pass, whoever makes it.
 * - `goesOn`, after every wait: the app is on the screen, or iOS gave this very turn the time (`gives`). Off the screen iOS stops the
 *   app wherever it is, and ends one that holds a file of the group's then. So a pass works there only from one rest to the next,
 *   in time of its own: its rest ends that in the same step, and whatever goes on after that asks anew.
 *
 * A pass waits in one place alone, in the middle of a run as before its next try (`BackupTurn.rest`), and news ends it.
 */
@MainActor public final class BackupPasses<Drive: AnyObject & Sendable> {
    private let open: Bool
    private let stands: @Sendable (Drive) throws -> Void
    private let time: any BackupTime
    private let pass: @Sendable (Drive, BackupTurn) async throws -> Bool
    private let sleep: @Sendable (Duration) async throws -> Void

    private var drive: Drive?
    private var turn: BackupTurn?
    /* The last one that was stopped: it may still be winding up. */
    private var stopped: BackupTurn?
    private var task: Task<Void, Never>?
    /* Something changed since the pass that goes on began: another comes right after it. */
    private var again = false
    private var phone: (now: BackupNow, charging: Bool)?
    /* The last pass left something it does only while the phone charges. */
    private var powerless = false
    private var soon: Task<Void, Never>?
    /*
     * iOS woke the app, off the screen, until then: no more time is asked for past it, until iOS wakes it again or it was on the
     * screen. What a turn was given before is good until its own end: iOS holds off for that by itself.
     */
    private var woken: ContinuousClock.Instant?

    private static var waits: [Duration] { [.seconds(5), .seconds(30), .seconds(120), .seconds(600)] }
    /* Many photos come at once, from iCloud or a burst: this long after the first. */
    private static var moment: Duration { .seconds(10) }
    /*
     * Off the screen. `most`: iOS gives about half a minute, whatever it says as the app leaves. `least`: with less than that
     * nothing is begun, for one photo may take some seconds. `ending`: kept back for the pass to come to its end once it is told to.
     */
    var least = Duration.seconds(8)
    private static var ending: Duration { .seconds(3) }
    var most = Duration.seconds(25)

    /*
     * `open`: false, and nothing ever begins. `stands`: thrown while nothing may be done for this drive. `pass`: true where another
     * is to come soon (`BackupDesk.pass`).
     */
    public init(open: Bool, stands: @escaping @Sendable (Drive) throws -> Void, time: any BackupTime,
                sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }, pass: @escaping @Sendable (Drive, BackupTurn) async throws -> Bool) {
        (self.open, self.stands, self.time, self.sleep, self.pass) = (open, stands, time, sleep, pass)
    }

    // MARK: What happens

    /* The drive that is open now: a pass at once, and none any more for the one before. Nil: signed out, or locked. */
    public func use(_ next: Drive?) {
        guard open, drive !== next else { return }
        stop()
        (drive, powerless) = (next, false)
        begin()
    }
    /* The app is in front again, open again behind its lock, or served again. Where none of that is so, a pass that goes on ends. */
    public func look() { wake() }
    /* Another choice, folder or answer. */
    public func changed() { wake(again: true) }
    /* The person asked for it: also on a low battery, and in place of one that would wait for more. */
    public func ask() {
        stop()
        begin(asked: true)
    }
    /* Network, battery, Low Power Mode or charger, as they are now. Only what a pass may have waited for starts one. */
    public func phone(is now: BackupNow, charging: Bool) {
        defer { phone = (now, charging) }
        guard let (before, charged) = phone, now.online else { return }
        let powered = charging && !charged && (powerless || turn?.waitsForPower == true)
        if powered || !before.online || before.costly && !now.costly || before.low && !now.low { wake(again: true) }
    }
    /* The library changed. A run that goes on takes the new ones next (`BackupTurn.newer`). */
    public func photosChanged() {
        guard open, soon == nil else { return }
        soon = Task {
            try? await sleep(Self.moment)
            soon = nil
            turn?.comes()
            wake()
        }
    }
    /* Locked: what is sealed goes on without the app, and nothing more is. */
    public func stop() {
        turn?.stops()
        task?.cancel()
        stopped = turn ?? stopped
        turn = nil
    }

    /*
     * iOS sent what it had, and may have woken the app for just that. Back once the next photos are sealed and handed over, or
     * `within` that time, all in all. `other`: the drive to use where the app was started for this alone, and none is open.
     */
    public func sent(_ other: () -> Drive?, within limit: Duration) async {
        guard open else { return }
        if drive == nil { drive = other() }
        guard let drive, (try? stands(drive)) != nil else { return }
        let end = ContinuousClock.now + limit
        if time.away {
            woken = end
            // What iOS told the app took all of it: the next wake begins the next.
            guard left >= least else { return }
        }
        let rests = wake()
        guard time.away, let turn else { return }
        // At once, and not only once it is awake: by then there may be too little left to begin with.
        if !turn.hasTime, gives(turn) == nil { return }
        await turn.comesToRest(after: rests, by: end)
    }
    /* The app left the screen: a pass gets as far as iOS can go on by itself. */
    public func left() async {
        woken = nil
        // One that was stopped just now, as by the lock, still needs a moment to come to its end.
        guard let mine = [turn, stopped].compactMap(\.self).first(where: { !$0.isOver && !$0.resting }) else { return }
        // None is given: it stops here, before iOS does it.
        guard let given = gives(mine) else { return stop() }
        await given.value
    }
    /* Whether a pass is in the middle of something. */
    public var busy: Bool { turn?.resting == false }

    // MARK: Passes

    /* What happened is news to the pass that goes on, or begins one. Answers how often that rested until now. */
    @discardableResult private func wake(again: Bool = false) -> Int {
        guard let turn else {
            begin()
            return 0
        }
        if again { self.again = true }
        return turn.wakes()
    }

    private func begin(asked: Bool = false) {
        guard open, let drive else { return }
        let before = task, mine = BackupTurn(asked: asked, stands: { [stands] in try stands(drive) }) { [weak self] in await self?.hasTime($0) ?? true }
        turn = mine
        task = Task {
            await before?.value
            await passes(of: drive, mine)
            mine.ends()
            if turn === mine { turn = nil }
            if stopped === mine { stopped = nil }
        }
    }

    private func passes(of drive: Drive, _ mine: BackupTurn) async {
        var tries = 0
        while (try? await mine.goesOn()) != nil, (try? mine.mayWork()) != nil {
            again = false
            mine.begins()
            // What fails is what the next one tries again.
            let more = (try? await pass(drive, mine)) ?? true
            if Task.isCancelled { return }
            powerless = mine.waitsForPower
            if again || mine.newer() { tries = 0; continue }
            if !more { return }
            let wait = Self.waits[min(tries, Self.waits.count - 1)]
            tries += 1
            // By now it is no longer what the person asked for.
            if tries > Self.waits.count { mine.goesByItself() }
            guard (try? await mine.rest({ [sleep] in try await sleep(wait) })) != nil else { return }
        }
    }

    // MARK: Off the screen

    /* Whether this turn goes on now. Off the screen in time that iOS gives it here, unless it is still in the middle of some. */
    private func hasTime(_ mine: BackupTurn) -> Bool {
        if !time.away {
            // From here `left` finds it at work.
            mine.works()
            return true
        }
        if mine.hasTime { return true }
        guard mine === turn, left >= least else { return false }
        if gives(mine) != nil { return true }
        // None, as `left` finds it.
        stop()
        return false
    }

    /* How long the app may go on yet, off the screen: what iOS says, and never past the wake that it goes on in. */
    private var left: Duration { min(time.left, woken.map { ContinuousClock.now.duration(to: $0) } ?? most) }

    /*
     * Asks iOS for time in this turn's name, from here until it rests or is over (`BackupTurn.goes`). A turn that is still at it
     * then is told to come to its end, `ending` before that. Nil: iOS gives none.
     */
    private func gives(_ mine: BackupTurn) -> Task<Void, Never>? {
        guard let end = time.hold({ [weak self] in if self?.turn === mine { self?.stop() } }) else { return nil }
        let all = max(min(left, most), .zero), until = ContinuousClock.now + all
        let given = Task {
            // A short time has a short end.
            if (try? await Task.sleep(until: until - min(Self.ending, all / 2), clock: .continuous)) != nil, !Task.isCancelled {
                if time.away, turn === mine { stop() }
                try? await Task.sleep(until: until, clock: .continuous)
            }
            end()
        }
        mine.goes(on: given, until: until)
        return given
    }
}

/* One pass and those that follow it by themselves, as the run knows it. */
public final class BackupTurn: Sendable {
    private struct State {
        var asked: Bool, newer = false, resting = false, over = false, stopped = false, power = false
        /* Off the screen: until when iOS lets the app run for this stretch of work, and what gives that back once it is cancelled. */
        var time: (until: ContinuousClock.Instant, given: Task<Void, Never>)?
        /* What it sleeps in while it waits, and whether something happened that it hasn't looked at (`rest`). */
        var nap: Task<Void, any Error>?, news = false
        /* How often it came to rest, and who waits for the next time. */
        var rests = 0, waiting: [AsyncStream<Void>.Continuation] = []
        var hasTime: Bool { time.map { $0.until > .now } ?? false }
        mutating func endsTime() {
            time?.given.cancel()
            time = nil
        }
        /* The time iOS gave it ends with that, here and at once. */
        mutating func comesToRest() {
            resting = true
            rests += 1
            endsTime()
            tellsWaiting()
        }
        mutating func tellsWaiting() {
            for one in waiting { one.finish() }
            waiting = []
        }
    }
    private let state: Mutex<State>
    /* Thrown once the app is locked, or not served any more. */
    private let stands: @Sendable () throws -> Void
    /* Whether iOS lets the app work now. */
    private let time: @Sendable (BackupTurn) async -> Bool
    public init(asked: Bool = false, stands: @escaping @Sendable () throws -> Void = {}, time: @escaping @Sendable (BackupTurn) async -> Bool = { _ in true }) {
        state = Mutex(State(asked: asked))
        (self.stands, self.time) = (stands, time)
    }

    /*
     * Whose work goes on here: `DriveAPI` and `Auth.request` ask it before each request, so none that backup makes needs to be thought
     * of. A task that is begun here takes it along, and may outlive the pass: what others wait for too is begun `apart`.
     */
    @TaskLocal static var current: BackupTurn?
    /* For a task that is the whole app's, whoever comes to need it first: a pass that is stopped doesn't end it for the others. */
    static func apart<T>(_ begin: () throws -> T) rethrows -> T { try $current.withValue(nil, operation: begin) }

    /*
     * Whether this turn may work now: it wasn't stopped, the app isn't locked, and the server serves it. The one word for that.
     * Whoever is about to read or seal asks it; what it throws ends the pass, and what is left waits for the next. The turn itself
     * knows that it was stopped: a task that works for it may be none that was cancelled.
     */
    func mayWork() throws {
        try goesByNow()
        try stands()
    }
    private func goesByNow() throws {
        if state.withLock({ $0.stopped }) { throw CancellationError() }
        try Task.checkCancellation()
    }
    /* For good: what comes next is another's. */
    func stops() { state.withLock { $0.stopped = true } }

    /*
     * The one wait of a turn: a run's for what iOS sends, and a pass's for its next try. `sleep` is how long, where nothing happens.
     * 1. `wakes` ends it, and nobody else: whatever happens on the phone comes through there (`BackupPasses.wake`).
     * 2. What happens during work is kept, once however much it was: the next wait is none then. The turn never came to rest, so it
     *    keeps its time, and nobody hears that it is through before it has looked again.
     * 3. News is used up by the one wait that it ends, or that is none for it, and by a pass that begins, which looks at everything
     *    (`begins`). So one never makes for more than one more look.
     * 4. Stopped or cancelled while it waits, it ends here by an error, with news or without, and nothing is begun any more.
     * 5. While it rests nobody holds iOS off for it. Whoever wakes it may take the time at once (`BackupPasses.sent`); else the turn
     *    does so here, before it goes on (`goesOn`).
     */
    func rest(_ sleep: @escaping @Sendable () async throws -> Void) async throws {
        let nap: Task<Void, any Error>? = state.withLock {
            if $0.news {
                $0.news = false
                return nil
            }
            $0.comesToRest()
            let nap = Task { try await sleep() }
            $0.nap = nap
            return nap
        }
        guard let nap else { return try mayWork() }
        defer { works() }
        do { try await withTaskCancellationHandler { try await nap.value } onCancel: { nap.cancel() } } catch {
            // Woken, it goes on, whatever the sleep makes of that.
            if state.withLock({ $0.nap != nil }) { throw error }
        }
        state.withLock { $0.nap = nil }
        try await goesOn()
        // Hours may lie between: iOS stopped the app here, and woke it with its lock's time over.
        try mayWork()
    }
    /* Something happened that it is to look at. Answers how often it came to rest until now. */
    func wakes() -> Int {
        state.withLock {
            // At rest it looks at everything once it goes on.
            if !$0.resting { $0.news = true }
            $0.nap?.cancel()
            $0.nap = nil
            return $0.rests
        }
    }

    /* Before a pass, and after its wait: at rest until iOS gives the app time to work. */
    func goesOn() async throws {
        try goesByNow()
        while await !time(self) {
            // Unless it was given some since that was asked.
            state.withLock { if !$0.resting, !$0.hasTime { $0.comesToRest() } }
            try await Task.sleep(for: .milliseconds(100))
            try goesByNow()
        }
        works()
    }

    /* By the person: a low battery doesn't hold it up. */
    var asked: Bool { state.withLock { $0.asked } }
    func goesByItself() { state.withLock { $0.asked = false } }
    /* Whether the library changed since this was asked last. */
    func newer() -> Bool { state.withLock { now in defer { now.newer = false }; return now.newer } }
    func comes() { state.withLock { $0.newer = true } }
    /* A pass begins, and looks at everything: what happened before it is no news to it any more. */
    func begins() { state.withLock { ($0.news, $0.newer, $0.power) = (false, false, false) } }
    /* It rests no more. */
    fileprivate func works() { state.withLock { $0.resting = false } }
    /* It waits for nothing but what iOS sends, or for its next try. */
    var resting: Bool { state.withLock { $0.resting } }
    /* It works from here on in time that `given` gives back, at the latest `until` then. */
    func goes(on given: Task<Void, Never>, until: ContinuousClock.Instant) {
        state.withLock {
            $0.endsTime()
            if $0.over { return given.cancel() }
            ($0.resting, $0.time) = (false, (until, given))
        }
    }
    var hasTime: Bool { state.withLock { $0.hasTime } }
    /* Back once it came to rest again since it had so many times (`wakes`), or is over: at the latest `by` then. */
    func comesToRest(after times: Int, by end: ContinuousClock.Instant) async {
        let (rests, one) = AsyncStream<Void>.makeStream()
        guard state.withLock({
            if $0.over || $0.rests > times { return false }
            $0.waiting.append(one)
            return true
        }) else { return }
        let late = Task {
            try? await Task.sleep(until: end, clock: .continuous)
            one.finish()
        }
        defer { late.cancel() }
        for await _ in rests {}
    }
    /* It left something it does only while the phone charges: the charger starts another pass then. */
    func needsPower(_ now: Bool = true) { state.withLock { $0.power = now } }
    var waitsForPower: Bool { state.withLock { $0.power } }
    func ends() {
        state.withLock {
            $0.over = true
            $0.endsTime()
            $0.tellsWaiting()
        }
    }
    var isOver: Bool { state.withLock { $0.over } }
}
