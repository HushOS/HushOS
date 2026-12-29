import Foundation

/* How long HushOS may be off the screen before it asks. */
public enum LockAfter: Int, Codable, CaseIterable, Sendable {
    case atOnce = 0, one = 1, five = 5, fifteen = 15
}

/*
 * The app lock (docs/phone-lock-design.md 4): off as it comes, and by what is stored alone. While it is on, the pair that opens the
 * account (the keychain's `device` item) is sealed under a lock key only the phone's own check gives up (LockKeychain), so a locked
 * HushOS holds nothing that opens a file or a name. The session stands throughout: a lock is no sign-out, nothing waiting on the
 * disk goes, and what is sealed already is still sent. AppLock.kt is the same.
 *
 * The extensions read the same item and never hold the key: to them it is locked for as long as it is on.
 */
public final class AppLock: @unchecked Sendable {
    public enum State: Equatable, Sendable {
        case off, open
        /* The lock screen is up, and the keys are still held while an editor's work is put away, or because it couldn't be. */
        case covered
        case locked
        /* The keychain didn't answer: nothing is opened, and nobody is asked for anything by it. */
        case unknown
    }

    /* The item, its place, and what goes with the keys: the keychain's and this process's own, or a test's. */
    struct Place: Sendable {
        var read: @Sendable () -> SharedKeychain.Lookup<SharedKeychain.DeviceItem>
        var write: @Sendable (SharedKeychain.DeviceItem) throws -> Void
        var session: @Sendable () -> SharedKeychain.Session?
        /* Whether the lock may be turned on: the session is one in use, and no kept file is readable any more. */
        var ready: @Sendable () -> Bool
        /* `body` while no sign-in, sign-out or change of the account stores anything, in any process; nil when that couldn't be had. */
        var alone: @Sendable (_ body: () -> Bool) async -> Bool?
        var after: @Sendable () -> LockAfter
        /* The opened drive, once the keys are gone. */
        var letGo: @Sendable () -> Void
        /* What was readable outside HushOS while it was always open; at each start with the lock on, too. */
        var turnedOn: @Sendable () -> Void
    }

    public static let shared = AppLock(Place(
        read: { SharedKeychain.lookup(SharedKeychain.deviceAccount, as: SharedKeychain.DeviceItem.self) }, write: { try SharedKeychain.write(SharedKeychain.deviceAccount, $0) },
        session: { SharedKeychain.session }, ready: { SharedKeychain.sessionInUse != nil && Offline.readableKept()?.isEmpty == true },
        alone: { body in try? await SessionLock.hold(patience: .seconds(5)) { _ in body() } }, after: { LockAfterChoice.load() },
        letGo: {
            Vault.lockCurrent()
            SessionChange.closeLastSession(locked: true)
            KeptLists.letGo()
            ArchiveSessions.closeAll()
            TemporaryCopies.dropCached()
        },
        turnedOn: {
            SharedKeychain.delete(PushContactNames.account)
            #if canImport(FileProvider)
            Task { await FilesDomain.dropCopies() }
            #endif
        }
    ))

    private let place: Place
    private let turn = NSLock()
    /* Around a lock's end and an unlock, whole. Taken before `turn`; nobody told of either takes it. */
    private let ending = NSLock()
    private var held: (id: String, key: Data)?
    private var covering = false
    /* Which lock is under way: one that takes long to put work away never ends a later one. */
    private var attempt = 0
    /* Changes of the account on their way, whose new pair can only be sealed while the key is held. */
    private var changing = 0
    private var away: AwayClock
    private var keepers: [UUID: @Sendable () async -> Bool] = [:]
    /* Told of every change, on whichever thread it comes. */
    private var told: [@Sendable (State) -> Void] = []

    init(_ place: Place, clock: @escaping @Sendable () -> Duration = AwayClock.system) {
        self.place = place
        away = AwayClock(now: clock)
    }

    public func onChange(_ tell: @escaping @Sendable (State) -> Void) { turn.withLock { told.append(tell) } }

    /* What must be put away on disk, sealed, before the keys may go: an open editor's text. False when it couldn't be. */
    public func keepsWork(_ keep: @escaping @Sendable () async -> Bool) -> @Sendable () -> Void {
        let id = UUID()
        turn.withLock { keepers[id] = keep }
        return { [weak self] in self?.turn.withLock { _ = self?.keepers.removeValue(forKey: id) } }
    }

    /*
     * Pages scanned, or a picture taken and not accepted yet, are the system's camera's alone: until what this gives back is called, the
     * lock goes over them and closes nothing. One that waited for it goes on then.
     */
    public func holds() -> @Sendable () -> Void {
        let done = keepsWork { false }
        return { [weak self] in
            done()
            Task { await self?.settle() }
        }
    }

    /* On, or not to be told: for what has to stay shut while it is. */
    public var isOn: Bool { if case .read(let item) = place.read() { item?.locked != nil } else { true } }

    /* The lock key to ask the phone for. */
    public var lockId: String? { stored?.locked?.lock }

    /* How it stands, looked at now: also at the clock, since no timer runs while the phone sleeps. */
    public var state: State {
        guard case .read(let found) = place.read() else { return .unknown }
        guard let item = found?.locked else { return .off }
        return turn.withLock { now(item) }
    }

    private func now(_ item: LockedDevice) -> State {
        guard held?.id == item.lock else { return .locked }
        return covering || away.isOver(place.after()) ? .covered : .open
    }

    /* Before a drive is opened, by whoever opens one. */
    public func requireOpen() throws {
        guard [.off, .open].contains(state) else { throw SessionOver(locked: true) }
    }

    /* The app left the screen: from here its time runs. In how long it is to be looked at again; nil when it needn't be. */
    public func left() async -> Duration? {
        turn.withLock { away.left() }
        return await settle() == .open ? turn.withLock { away.remaining(place.after()) } : nil
    }

    /* Back on screen, before anything is shown. */
    @discardableResult
    public func entered() async -> State {
        let state = await settle()
        if state == .open || state == .off { turn.withLock { away.back() } }
        return state
    }

    /* It left the screen and isn't back. */
    public var isAway: Bool { turn.withLock { away.isAway } }

    /* HushOS opened a picker, the camera or the share sheet itself: the way there and back isn't leaving it, for a while. */
    public func goingOut() { turn.withLock { away.goingOut() } }

    /* Its time is over, or an editor's work couldn't be put away before: locked now, if it can be. */
    @discardableResult
    public func settle() async -> State {
        // Where the keychain no longer answers, by the key still held.
        let over = turn.withLock { held != nil && (covering || away.isOver(place.after())) }
        if state == .covered || state == .unknown && over { await lock() }
        return state
    }

    /*
     * Locks: the lock screen first, then what is unsaved, then the keys and all that was opened with them. An editor whose work
     * can't be put away (no room) keeps the drive open behind the lock screen, and it is tried again as the app next leaves or comes back.
     * `discarding`: the person said to let it go.
     */
    public func lock(discarding: Bool = false) async {
        guard [.open, .covered].contains(state) || turn.withLock({ held != nil }) else { return }
        let (mine, asked) = turn.withLock { covering = true; attempt += 1; return (attempt, Array(keepers.values)) }
        tell(.covered)
        var put = true
        for keep in asked { if await !keep() { put = false } }
        guard put || discarding else { return }
        ending.withLock {
            let went = turn.withLock { () -> Bool in
                // Opened again while the text was written: the check was passed since, and a later lock puts away for itself.
                guard covering, attempt == mine, changing == 0 else { return false }
                forgetKey()
                return true
            }
            guard went else { return }
            place.letGo()
            tell(.locked)
        }
    }

    /*
     * A change of the account that brings a new pair with the server's answer: from `beginChange` to `endChange` the lock screen comes
     * as ever, and the key goes once the pair is stored. Gone before, the phone would be left with a pair that no longer opens the account.
     */
    func beginChange() { turn.withLock { changing += 1 } }
    func endChange() {
        turn.withLock { changing -= 1 }
        Task { await settle() }
    }

    /*
     * The phone's check was passed and gave up the lock key `id`. False when the item doesn't open under it: then only a sign-in
     * goes on, and nothing of the account's is deleted for it.
     */
    @discardableResult
    public func unlock(id: String, key: Data) -> Bool {
        // After a lock that is just letting go: it closes what was opened before, never what this opens. Asked only then whose the
        // item is, and once more after: another sign-in may have come meanwhile, from Files' own process too.
        ending.withLock {
            guard opens(id: id, key: key) else { return false }
            turn.withLock {
                held = (id, key)
                covering = false
                away.back()
            }
            guard opens(id: id, key: key) else {
                turn.withLock { forgetKey() }
                tell(state)
                return false
            }
            tell(.open)
            return true
        }
    }

    private func opens(id: String, key: Data) -> Bool {
        guard let item = stored?.locked, item.lock == id, let userId = place.session()?.userId,
              let pair = try? deviceUnlock(userId: userId, locked: item, lockKey: key) else { return false }
        return Self.opens(pair)
    }

    /*
     * Turned on for the account asked with the lock key `id`, which was made for this and read back through the phone's check. The one step that counts is
     * the item replaced: refused there, everything is as it was, and false.
     */
    public func turnOn(for owner: AccountOwner, id: String, key: Data) async -> Bool {
        let on = await place.alone { [self] in
            // Another account may have signed in from Files while the phone asked.
            guard place.ready(), let device = stored?.open, let opened = try? device.open(),
                  place.session().map(AccountOwner.init) == owner, opened.bundle.userId.lowercased() == owner.userId.lowercased(),
                  let locked = try? Self.sealed(DeviceMemory(deviceKey: opened.key, bundle: opened.bundle), id: id, key: key),
                  (try? place.write(.locked(locked))) != nil else { return false }
            // An absence begun meanwhile goes on: it counts from when the app left (`isAway`).
            turn.withLock { held = (id, key) }
            return true
        }
        guard on == true else { return false }
        place.turnedOn()
        tell(.open)
        return true
    }

    /* Turned off, after the phone's check gave up the key. The lock key itself goes at a later start (`sweep`). */
    public func turnOff(id: String, key: Data) async -> Bool {
        let off = await place.alone { [self] in
            guard unlock(id: id, key: key), let pair = try? device(), (try? place.write(.open(SharedKeychain.Device(memory: pair)))) != nil else { return false }
            turn.withLock { forgetKey() }
            return true
        }
        guard off == true else { return false }
        tell(.off)
        return true
    }

    /*
     * The pair that opens the account; nil where there is none. Throws while the app is locked, or is to be: a pair is there, and
     * nobody is signed out. A vault that has its key goes on until the lock takes it.
     */
    func device() throws -> DeviceMemory? {
        guard let item = stored else { return nil }
        switch item {
        case .open(let device):
            let opened = try device.open()
            return DeviceMemory(deviceKey: opened.key, bundle: opened.bundle)
        case .locked(let locked):
            let key = turn.withLock { now(locked) == .open ? held?.key : nil }
            guard let key, let userId = place.session()?.userId else { throw SessionOver(locked: true) }
            return try deviceUnlock(userId: userId, locked: locked, lockKey: key)
        }
    }

    private var stored: SharedKeychain.DeviceItem? { if case .read(let item) = place.read() { item } else { nil } }

    /*
     * A new pair stored: in the open shape while the lock is off, sealed under the lock key while it is held. Locked, only a sign-in
     * the person made in the check's place (`signsIn`) turns the lock off; anything else is refused, as while it can't be told.
     */
    func write(_ memory: DeviceMemory, signsIn: Bool = false) throws {
        let item: LockedDevice?
        switch place.read() {
        case .read(let found): item = found?.locked
        case .failed: if signsIn { item = nil } else { throw SessionOver(locked: true) }
        }
        // Another account's lock isn't this one's: it goes with that account's pair. And a sign-in made in the check's place, over a
        // key still held for unsaved work, says the check can't be passed: the lock goes.
        if let item, let held = turn.withLock({ held?.id == item.lock && (!signsIn || now(item) == .open) ? held : nil }),
           !signsIn || (try? deviceUnlock(userId: memory.bundle.userId, locked: item, lockKey: held.key)) != nil {
            return try place.write(.locked(try Self.sealed(memory, id: held.id, key: held.key)))
        }
        guard item == nil || signsIn else { throw SessionOver(locked: true) }
        try place.write(.open(SharedKeychain.Device(memory: memory)))
        // The person signed in, in the check's place: whoever does is here, and the absence that led to it is over.
        if signsIn { turn.withLock { away.back() } }
        forget()
    }

    /*
     * What a sign-in stores: its session (`store`), and a new pair where the one here doesn't do. The person's, in the check's place,
     * brings the pair last: until it is there the lock stands, whatever stops this. Any other brings it first, as no session is to
     * be without its pair; an app's own, after a change, then leaves the session before in place, under which the pair is tried again.
     */
    func signIn(_ memory: DeviceMemory?, person: Bool, store: () throws -> Void) throws {
        let last = person && isOn
        if !last, let memory { try write(memory, signsIn: person) }
        try store()
        if last, let memory { try write(memory, signsIn: person) }
    }

    /* The account left the phone, or the lock is off. */
    func forget() {
        turn.withLock { forgetKey() }
        tell(.off)
    }

    private func forgetKey() {
        held?.key.wipe()
        held = nil
        covering = false
    }

    private func tell(_ state: State) { for hears in turn.withLock({ told }) { hears(state) } }

    private static func opens(_ pair: DeviceMemory) -> Bool { (try? deviceRestore(bundle: pair.bundle, deviceKey: pair.deviceKey)) != nil }

    private struct NotSealed: Error {}

    /* Sealed, and opened again before anything is replaced by it. */
    private static func sealed(_ pair: DeviceMemory, id: String, key: Data) throws -> LockedDevice {
        let locked = try deviceLock(deviceKey: pair.deviceKey, bundle: pair.bundle, lockId: id, salt: nil, lockKey: key)
        guard opens(try deviceUnlock(userId: pair.bundle.userId, locked: locked, lockKey: key)) else { throw NotSealed() }
        return locked
    }

    /*
     * Lock keys nothing names go, as the app starts. Only by an item that is there: a keychain that doesn't answer, or holds none,
     * takes no key with it. `keys`: of earlier runs; one made in this one may be on its way into the item that will name it.
     */
    func sweep(_ keys: Set<String>, delete: (String) -> Void) {
        guard let item = stored else { return }
        // Turned on by a run that ended before this was done, or the keychain refused it then.
        if item.locked != nil { place.turnedOn() }
        for id in keys where id != item.locked?.lock { delete(id) }
    }
}

/* The person's choice, beside the account's other lists on this phone; it leaves with them. A minute until they chose. */
public enum LockAfterChoice {
    static let file = "app-lock-after.json"
    /* One that is there and can't be read never gives more time than was chosen. */
    public static func load(in folder: URL? = nil) -> LockAfter {
        Unbacked.read(LockAfter.self, file, in: folder) ?? (FileManager.default.fileExists(atPath: (folder ?? Unbacked.state).appendingPathComponent(file).path) ? .atOnce : .one)
    }
    /* False when the disk didn't take it: what was chosen before stands. */
    public static func save(_ after: LockAfter, in folder: URL? = nil) -> Bool { Unbacked.write(after, file, in: folder) }
}

/*
 * How long the app has been off the screen, by the clock that runs while the phone sleeps and that setting the time doesn't move.
 * One that runs back all the same counts as over.
 */
struct AwayClock {
    let now: @Sendable () -> Duration
    private var since: Duration?
    /* When it was last told that the app itself was about to open something over it. */
    private var out: Duration?
    private var expected = false

    static let system: @Sendable () -> Duration = { started.duration(to: .now) }
    private static let started = ContinuousClock.now
    private static let starts = Duration.seconds(10), outAtMost = Duration.seconds(300)

    init(now: @escaping @Sendable () -> Duration) { self.now = now }

    /* Counts from the first time it left since it was last back. */
    mutating func left() {
        guard since == nil else { return }
        let at = now()
        since = at
        // What was to open and never did says nothing of a leaving long after.
        expected = out.map { (.zero ... Self.starts).contains(at - $0) } ?? false
        out = nil
    }

    var isAway: Bool { since != nil }

    mutating func back() { (since, expected) = (nil, false) }

    mutating func goingOut() { out = now() }

    func remaining(_ after: LockAfter) -> Duration? {
        guard let since else { return nil }
        let passed = now() - since
        guard passed >= .zero else { return .zero }
        let allowed = Duration.seconds(after.rawValue * 60)
        return max(.zero, (expected ? max(allowed, Self.outAtMost) : allowed) - passed)
    }

    func isOver(_ after: LockAfter) -> Bool { remaining(after) == .zero }
}
