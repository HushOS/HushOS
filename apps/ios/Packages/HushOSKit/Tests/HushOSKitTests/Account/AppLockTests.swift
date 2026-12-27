import FileProvider
import Foundation
import HushOSCore
import Synchronization
import Testing
@testable import HushOSKit

/*
 * The app lock's state and rules. AppLockTest.kt says the same of Android: the stored item alone decides, a refused write changes
 * nothing, and the keys go only after what is unsaved.
 */
@Suite struct AppLockTests {
    private static let user = "11111111-2222-4333-8444-555555555555"
    private static let one = "aaaaaaaa-bbbb-4ccc-8ddd-000000000001", two = "aaaaaaaa-bbbb-4ccc-8ddd-000000000002"

    private static let session = SharedKeychain.Session(origin: "https://hush.example", token: "one", userId: user)

    /* A phone: its keychain item as the bytes that are kept, its clock, and what was let go of. */
    private final class Phone: Sendable {
        struct Full: Error {}
        let item = Mutex<Data?>(nil)
        let refuses = Mutex(false)
        /* The session is in use, and no kept file is readable. */
        let ready = Mutex(true)
        let session = Mutex(AppLockTests.session)
        /* The keychain gives no answer. */
        let silent = Mutex(false)
        let after = Mutex(LockAfter.one)
        let now = Mutex(Duration.zero)
        let letGo = Tally(), turnedOn = Tally()
        let whileLettingGo = Mutex<(@Sendable () -> Void)?>(nil)
        let accountKey: Data

        init(accountKey: Data) throws {
            self.accountKey = accountKey
            try store(.open(SharedKeychain.Device(memory: try AppLockTests.pair(accountKey))))
        }
        func store(_ device: SharedKeychain.DeviceItem) throws { let data = try JSONEncoder().encode(device); item.withLock { $0 = data } }
        var stored: SharedKeychain.DeviceItem? { item.withLock { $0 }.flatMap { try? JSONDecoder().decode(SharedKeychain.DeviceItem.self, from: $0) } }
        func pass(_ seconds: Int) { now.withLock { $0 += .seconds(seconds) } }

        /* The app, started. */
        func start() -> AppLock {
            AppLock(.init(
                read: { self.silent.withLock { $0 } || self.item.withLock { $0 } != nil && self.stored == nil ? .failed : .read(self.stored) },
                write: { new in if self.refuses.withLock({ $0 }) { throw Full() }; try self.store(new) },
                session: { self.session.withLock { $0 } }, ready: { self.ready.withLock { $0 } }, alone: { $0() }, after: { self.after.withLock { $0 } },
                letGo: { self.whileLettingGo.withLock { $0 }?(); self.letGo.add() }, turnedOn: { self.turnedOn.add() }
            ), clock: { self.now.withLock { $0 } })
        }
    }

    private static func pair(_ accountKey: Data, version: UInt64 = 1) throws -> DeviceMemory {
        try deviceRemember(userId: user, accountKey: accountKey, keyVersion: version, credentialVersion: version, deviceKeyId: UUID().uuidString.lowercased())
    }

    /* The account key `lock` gives out now; nil where there is no pair. */
    private func opens(_ lock: AppLock) throws -> Data? { try lock.device().map { try deviceRestore(bundle: $0.bundle, deviceKey: $0.deviceKey) } }

    private func on() async throws -> (phone: Phone, lock: AppLock, key: Data) {
        let phone = try Phone(accountKey: try randomBytes(length: 32)), key = try randomBytes(length: 32)
        let lock = phone.start()
        try #require(await lock.turnOn(for: AccountOwner(Self.session), id: Self.one, key: key))
        return (phone, lock, key)
    }

    /* Fails if an ordinary unlock forgets which of the waiting files were only opened: they would be told of as uploads that wait. */
    @Test func whatFilesOnlyOpenedIsForgottenWithTheLockAlone() async throws {
        let (_, lock, key) = try await on()
        let opened = FilesOpened(file: FileManager.default.temporaryDirectory.appendingPathComponent("opened-\(UUID().uuidString).json"))
        opened.note("a", changed: false)
        #expect(!opened.clear(after: lock) && opened.read() == ["a"])
        #expect(await lock.turnOff(id: Self.one, key: key))
        #expect(opened.clear(after: lock) && opened.read().isEmpty)
    }

    /* Files can't hand over its last changes in time. Fails if a file refused for the lock goes unsaid then, is counted twice, or is still told of once Files has them all. */
    @Test func aFileRefusedForTheLockIsToldOf() {
        #expect(FilesOpened.waiting([], whole: false, opened: [], unsent: ["new"]) == 1)
        #expect(FilesOpened.waiting(["new", "seen"], whole: false, opened: ["seen"], unsent: ["new"]) == 1)
        #expect(FilesOpened.waiting([], whole: true, opened: [], unsent: ["deleted since"]) == 0)
        // No list at all: at least these, and none is no answer.
        #expect(FilesOpened.untold(["a", "b"]) == 2 && FilesOpened.untold([]) == nil)
    }

    /* Fails if a full keychain leaves a lock nobody can open, or one taken for off that is on. */
    @Test func aRefusedWriteChangesNothing() async throws {
        let phone = try Phone(accountKey: try randomBytes(length: 32)), key = try randomBytes(length: 32)
        let lock = phone.start()
        let before = phone.item.withLock { $0 }
        phone.refuses.withLock { $0 = true }
        #expect(await !lock.turnOn(for: AccountOwner(Self.session), id: Self.one, key: key))
        #expect(lock.state == .off && phone.item.withLock { $0 } == before && phone.turnedOn.count == 0)
        #expect(try opens(lock) == phone.accountKey)

        phone.refuses.withLock { $0 = false }
        phone.ready.withLock { $0 = false }
        #expect(await !lock.turnOn(for: AccountOwner(Self.session), id: Self.one, key: key), "a kept file is still readable")
        #expect(phone.item.withLock { $0 } == before)
        phone.ready.withLock { $0 = true }
        #expect(await lock.turnOn(for: AccountOwner(Self.session), id: Self.one, key: key))
        #expect(phone.turnedOn.count == 1, "the readable list of names goes")
        phone.refuses.withLock { $0 = true }
        #expect(await !lock.turnOff(id: Self.one, key: key))
        #expect(lock.isOn && lock.state == .open)
        #expect(try opens(lock) == phone.accountKey)
        #expect(phone.start().state == .locked, "and after a start it asks")
    }

    /* Fails if a start opens without the check, or if anything but the lock key opens it. */
    @Test func onlyTheLockKeyOpensIt() async throws {
        let (phone, open, key) = try await on()
        #expect(try opens(open) == phone.accountKey)
        let text = try #require(phone.item.withLock { $0 }.flatMap { String(data: $0, encoding: .utf8) })
        #expect(!text.contains("bundle") && !text.contains("deviceKey"), "nothing of the pair is readable")

        let lock = phone.start()
        #expect(throws: SessionOver.self) { try lock.device() }
        #expect(throws: SessionOver.self) { try lock.requireOpen() }
        #expect(!lock.unlock(id: Self.one, key: try randomBytes(length: 32)))
        #expect(!lock.unlock(id: Self.two, key: key))
        #expect(await !lock.turnOff(id: Self.one, key: try randomBytes(length: 32)))
        #expect(lock.state == .locked && phone.stored?.locked != nil)
        #expect(lock.unlock(id: Self.one, key: key))
        #expect(try opens(lock) == phone.accountKey)
        #expect(await lock.turnOff(id: Self.one, key: key))
        #expect(lock.state == .off)
        #expect(try opens(phone.start()) == phone.accountKey, "off: a start opens as before")
    }

    /* Fails if a password change puts the pair back in the clear, or a sign-in in the check's place is locked out again. */
    @Test func aNewPairStaysSealedAndASignInTurnsTheLockOff() async throws {
        let (phone, lock, key) = try await on()
        let next = try randomBytes(length: 32)
        try lock.write(try Self.pair(next, version: 2))
        #expect(phone.stored?.locked?.lock == Self.one)
        let started = phone.start()
        #expect(started.unlock(id: Self.one, key: key))
        #expect(try opens(started) == next)

        let signedIn = try randomBytes(length: 32), locked = phone.start()
        #expect(throws: SessionOver.self, "an answer that comes after the lock turns nothing off") { try locked.write(try Self.pair(signedIn, version: 3)) }
        #expect(phone.stored?.locked != nil)
        // Until the sign-in is stored whole the lock stands, also for the other processes, and whatever stops it there.
        let pair = try Self.pair(signedIn, version: 3)
        #expect(throws: Phone.Full.self) { try locked.signIn(pair, person: true) { throw Phone.Full() } }
        #expect(phone.stored?.locked?.lock == Self.one && locked.state == .locked)
        #expect(throws: Phone.Full.self) { try locked.signIn(pair, person: true) { phone.refuses.withLock { $0 = true } } }
        #expect(phone.stored?.locked?.lock == Self.one && locked.state == .locked)
        phone.refuses.withLock { $0 = false }
        try locked.signIn(pair, person: true) { #expect(phone.stored?.locked != nil) }
        #expect(locked.state == .off)
        // Without the lock no session is there before its pair.
        try locked.signIn(try Self.pair(signedIn, version: 4), person: true) {
            let there = try phone.stored?.open?.open().bundle.credentialVersion
            #expect(there == 4)
        }
        #expect(try opens(phone.start()) == signedIn)

        // Made while the key is still held for what couldn't be put away: the lock is off, and nothing stays covered.
        #expect(await locked.turnOn(for: AccountOwner(Self.session), id: Self.two, key: key))
        let done = locked.keepsWork { false }
        await locked.lock()
        #expect(locked.state == .covered)
        try locked.signIn(try Self.pair(next, version: 5), person: true) {}
        done()
        #expect(locked.state == .off)
        #expect(try opens(locked) == next)
        // With HushOS open the lock stays on.
        #expect(await locked.turnOn(for: AccountOwner(Self.session), id: Self.one, key: key))
        try locked.signIn(try Self.pair(signedIn, version: 6), person: true) {}
        #expect(locked.state == .open)
        #expect(try opens(locked) == signedIn)
    }

    /*
     * The app signs in by itself after a change of the account key, and the keychain refuses the new pair. Fails if the new session is
     * stored beside the old pair, which never opens the account again.
     */
    @Test func aChangesOwnSignInBringsNoSessionWithoutItsPair() async throws {
        let (phone, lock, _) = try await on()
        let next = try randomBytes(length: 32), pair = try Self.pair(next, version: 2)
        let stored = Tally()
        phone.refuses.withLock { $0 = true }
        #expect(throws: Phone.Full.self) { try lock.signIn(pair, person: false) { stored.add() } }
        #expect(stored.count == 0)
        #expect(try opens(lock) == phone.accountKey)
        phone.refuses.withLock { $0 = false }
        try lock.signIn(pair, person: false) { stored.add() }
        #expect(stored.count == 1 && lock.isOn)
        #expect(try opens(lock) == next)
    }

    /* Another account came in from Files. Fails if its pair goes under the last one's lock, or if a check begun for one locks the other. */
    @Test func aLockIsItsAccountsAlone() async throws {
        let (phone, lock, key) = try await on()
        let other = "99999999-2222-4333-8444-555555555555", theirs = try randomBytes(length: 32)
        let pair = try deviceRemember(userId: other, accountKey: theirs, keyVersion: 1, credentialVersion: 1, deviceKeyId: UUID().uuidString.lowercased())
        try lock.write(pair, signsIn: true)
        let item = try #require(try phone.stored?.open?.open())
        #expect(try deviceRestore(bundle: item.bundle, deviceKey: item.key) == theirs)
        #expect(lock.state == .off)
        #expect(await !lock.turnOn(for: AccountOwner(Self.session), id: Self.two, key: key))
        #expect(phone.stored?.locked == nil)

        // The same id at another server is another account.
        let elsewhere = SharedKeychain.Session(origin: "https://other.example", token: "one", userId: Self.user)
        let (own, opened) = (try Phone(accountKey: theirs), try randomBytes(length: 32))
        #expect(await !own.start().turnOn(for: AccountOwner(elsewhere), id: Self.two, key: opened))
        #expect(own.stored?.locked == nil)
    }

    /* Fails if a start deletes the key in use, or any while it can't tell which that is: the lock would never open again. */
    @Test func onlyKeysNothingNamesAreSweptAway() async throws {
        let (phone, _, _) = try await on()
        func swept() -> Set<String> { var gone: Set<String> = []; phone.start().sweep([Self.one, Self.two]) { gone.insert($0) }; return gone }
        #expect(phone.turnedOn.count == 1)
        #expect(swept() == [Self.two])
        #expect(phone.turnedOn.count == 2, "what was readable goes at a start too: the run that turned it on may have ended before")
        let item = phone.item.withLock { $0 }
        phone.item.withLock { $0 = nil }
        #expect(swept() == [], "none there")
        phone.item.withLock { $0 = Data(#"{"later":1}"#.utf8) }
        #expect(swept() == [], "one it can't read")
        phone.item.withLock { $0 = item }
        phone.silent.withLock { $0 = true }
        #expect(swept() == [], "a keychain that doesn't answer")
        phone.silent.withLock { $0 = false }
        try phone.store(.open(SharedKeychain.Device(memory: try Self.pair(phone.accountKey))))
        #expect(swept() == [Self.one, Self.two], "off")
    }

    /* Fails if the keys go before an editor's text is kept: it couldn't be sealed any more, and would be lost. */
    @Test func unsavedWorkIsPutAwayBeforeTheKeysGo() async throws {
        let (phone, lock, key) = try await on()
        let room = Mutex(false), kept = Mutex<[Bool]>([])
        let done = lock.keepsWork {
            let opened = (try? lock.device()) == nil
            kept.withLock { $0.append(!opened) }
            return room.withLock { $0 }
        }
        await lock.lock()
        #expect(lock.state == .covered, "no room: behind the lock screen, and nothing is lost")
        #expect(phone.letGo.count == 0)
        #expect(throws: SessionOver.self) { try lock.requireOpen() }

        room.withLock { $0 = true }
        await lock.settle()
        #expect(lock.state == .locked && phone.letGo.count == 1)
        #expect(throws: SessionOver.self) { try lock.device() }
        done()
        #expect(lock.unlock(id: Self.one, key: key))
        await lock.lock()
        #expect(kept.withLock { $0.count } == 2, "an editor that closed is asked no more")
    }

    /*
     * The app locks with the scanner open, its pages nowhere else. Fails if the keys go and the drive closes over them, if they can be
     * reached without the check, or if the lock that waited stays open once the scanner is gone.
     */
    @Test func aLockWaitsBehindItsScreenForAnOpenScanner() async throws {
        let (phone, lock, key) = try await on()
        let done = lock.holds()
        await lock.lock()
        #expect(lock.state == .covered && phone.letGo.count == 0)
        #expect(throws: SessionOver.self) { try lock.requireOpen() }
        #expect(lock.unlock(id: Self.one, key: key) && lock.state == .open)
        await lock.lock()
        done()
        for _ in 0..<200 where lock.state != .locked { try await Task.sleep(for: .milliseconds(10)) }
        #expect(lock.state == .locked && phone.letGo.count == 1)
    }

    /* Fails if a lock still putting work away when the person unlocked ends the next one, and drops the keys over what isn't saved. */
    @Test func aSlowLockEndsNoLaterOne() async throws {
        let (phone, lock, key) = try await on()
        let asked = Mutex(0)
        let done = lock.keepsWork {
            guard asked.withLock({ $0 += 1; return $0 }) == 1 else { return false }
            lock.unlock(id: Self.one, key: key)
            await lock.lock()
            return true
        }
        await lock.lock()
        #expect(asked.withLock { $0 } == 2)
        #expect(lock.state == .covered && phone.letGo.count == 0)
        done()
    }

    /* Fails if a lock still letting go when the person unlocked closes what the unlock opened, or says locked after it. */
    @Test func anUnlockWaitsForALockUnderWay() async throws {
        let (phone, lock, key) = try await on()
        let said = Mutex<[AppLock.State]>([]), done = DispatchSemaphore(value: 0)
        lock.onChange { state in said.withLock { $0.append(state) } }
        phone.whileLettingGo.withLock {
            $0 = {
                Thread.detachNewThread { lock.unlock(id: Self.one, key: key); done.signal() }
                Thread.sleep(forTimeInterval: 0.3)
            }
        }
        await lock.lock()
        await withCheckedContinuation { next in Thread.detachNewThread { done.wait(); next.resume() } }
        #expect(said.withLock { $0 } == [.covered, .locked, .open])
        #expect(lock.state == .open)
    }

    /* Files signs another account in while an unlock waits for the lock to let go. Fails if the unlock then says HushOS is open. */
    @Test func anUnlockOpensOnlyWhatIsStoredThen() async throws {
        let (phone, lock, key) = try await on()
        let said = Mutex<[AppLock.State]>([]), opened = Mutex<Bool?>(nil), done = DispatchSemaphore(value: 0)
        lock.onChange { state in said.withLock { $0.append(state) } }
        phone.whileLettingGo.withLock {
            $0 = {
                Thread.detachNewThread { let went = lock.unlock(id: Self.one, key: key); opened.withLock { $0 = went }; done.signal() }
                Thread.sleep(forTimeInterval: 0.3)
                phone.session.withLock { $0 = SharedKeychain.Session(origin: "https://hush.example", token: "two", userId: "99999999-2222-4333-8444-555555555555") }
            }
        }
        await lock.lock()
        await withCheckedContinuation { next in Thread.detachNewThread { done.wait(); next.resume() } }
        #expect(opened.withLock { $0 } == false)
        #expect(!said.withLock { $0 }.contains(.open))
        #expect(lock.state == .locked)
    }

    /* Fails if a password changed as the app locks leaves the phone with a pair that no longer opens the account. */
    @Test func aChangeOnItsWayKeepsTheKeyUntilItsPairIsStored() async throws {
        let (phone, lock, key) = try await on()
        lock.beginChange()
        await lock.lock()
        #expect(lock.state == .covered)
        let next = try randomBytes(length: 32)
        try lock.write(try Self.pair(next, version: 2))
        lock.endChange()
        await lock.settle()
        #expect(lock.state == .locked && phone.letGo.count >= 1)
        #expect(lock.unlock(id: Self.one, key: key))
        #expect(try opens(lock) == next)
    }

    /* Fails if a keychain that gives no answer is taken for a lock that is off. */
    @Test func aSilentKeychainOpensNothing() async throws {
        let (phone, lock, _) = try await on()
        phone.silent.withLock { $0 = true }
        #expect(lock.isOn && lock.state == .unknown)
        #expect(throws: SessionOver.self) { try lock.requireOpen() }
        #expect(throws: NSFileProviderError.self) { try lock.requireFilesAllowed() }
        #expect(throws: SessionOver.self) { try lock.write(try Self.pair(phone.accountKey)) }

        await lock.lock()
        phone.silent.withLock { $0 = false }
        #expect(lock.state == .locked && phone.letGo.count == 1, "asked to lock meanwhile, it did")
    }

    /* Fails if it locks early, late, or never: also at the clock alone, since no timer runs in a sleeping phone. */
    @Test func itLocksOnceItsTimeIsOver() async throws {
        let (phone, lock, key) = try await on()
        #expect(await lock.left() == .seconds(60))
        phone.pass(59)
        #expect(await lock.entered() == .open)
        #expect(await lock.left() == .seconds(60), "each leaving counts by itself")
        phone.pass(60)
        #expect(throws: SessionOver.self, "before anything looked") { try lock.device() }
        #expect(await lock.entered() == .locked)
        #expect(phone.letGo.count == 1)

        #expect(lock.unlock(id: Self.one, key: key))
        phone.after.withLock { $0 = .atOnce }
        #expect(await lock.left() == nil)
        #expect(lock.state == .locked)
        #expect(lock.unlock(id: Self.one, key: key))
        phone.after.withLock { $0 = .fifteen }
        #expect(await lock.left() == .seconds(900))
        phone.pass(-5)
        #expect(await lock.entered() == .locked, "a clock that ran back extends nothing")

        try lock.write(try Self.pair(randomBytes(length: 32)), signsIn: true)
        #expect(await lock.turnOn(for: AccountOwner(Self.session), id: Self.two, key: try randomBytes(length: 32)))
        #expect(lock.state == .open, "turned on again after a sign-in in the check's place, the absence before it is over")
    }

    /*
     * The app leaves while the lock is being turned on, which waits for Files. Fails if that absence is forgotten, and whoever picks the
     * phone up is let in.
     */
    @Test func leavingWhileItIsTurnedOnCounts() async throws {
        let phone = try Phone(accountKey: randomBytes(length: 32)), lock = phone.start(), key = try randomBytes(length: 32)
        #expect(await lock.entered() == .off && !lock.isAway)
        #expect(await lock.left() == nil && lock.isAway)
        phone.pass(20)
        #expect(await lock.turnOn(for: AccountOwner(Self.session), id: Self.one, key: key))
        #expect(await lock.left() == .seconds(40), "from when it began")
        phone.pass(40)
        #expect(await lock.entered() == .locked)

        let other = try Phone(accountKey: randomBytes(length: 32)), atOnce = other.start()
        other.after.withLock { $0 = .atOnce }
        _ = await atOnce.left()
        #expect(await atOnce.turnOn(for: AccountOwner(Self.session), id: Self.one, key: key))
        #expect(throws: SessionOver.self) { try atOnce.requireOpen() }
        #expect(await atOnce.settle() == .locked)
    }

    /* Two ask for Files' copies to go at once. Fails if both take them, each counting what the other took as left, or if a later pass finds the old answer. */
    @Test func onePassOverFilesAtATime() async {
        let passes = FilesDomain.Joined<Int>(), runs = Mutex(0)
        let run: @Sendable () async -> Int = {
            let run = runs.withLock { $0 += 1; return $0 }
            try? await Task.sleep(for: .milliseconds(300))
            return run
        }
        async let first = passes.join(run)
        async let second = passes.join(run)
        #expect(await [first, second] == [1, 1])
        #expect(await passes.join(run) == 2)
    }

    /* Fails if files that can still be opened go unsaid, or a lock that left none says there are some. */
    @Test func whatFilesCanStillOpenIsSaid() {
        #expect(FilesDomain.stillOpens(0) == nil)
        #expect(FilesDomain.stillOpens(1) == "1 file can still be opened in the Files app.")
        #expect(FilesDomain.stillOpens(3) == "3 files can still be opened in the Files app.")
        #expect(FilesDomain.stillOpens(nil) == "Some files can still be opened in the Files app.")
    }

    /* Fails if "At once" asks after every photo taken for HushOS, or if a picker left open keeps the drive open for good. */
    @Test func aPickerOfItsOwnIsNoLeavingForAWhile() async throws {
        let (phone, lock, key) = try await on()
        phone.after.withLock { $0 = .atOnce }
        lock.goingOut()
        phone.pass(2)
        #expect(await lock.left() == .seconds(300))
        phone.pass(299)
        #expect(await lock.entered() == .open)
        lock.goingOut()
        #expect(await lock.left() == .seconds(300))
        phone.pass(300)
        #expect(await lock.entered() == .locked)
        #expect(lock.unlock(id: Self.one, key: key))
        lock.goingOut()
        phone.pass(11)
        #expect(await lock.left() == nil, "one that never opened excuses no later leaving")
    }

    /* What an earlier version stored still opens. Fails if the new reading of the item signs somebody out. */
    @Test func thePairOfAnEarlierVersionIsRead() throws {
        let accountKey = try randomBytes(length: 32), phone = try Phone(accountKey: accountKey)
        let old = try JSONEncoder().encode(SharedKeychain.Device(memory: try Self.pair(accountKey)))
        phone.item.withLock { $0 = old }
        #expect(try opens(phone.start()) == accountKey)
    }

    /* Fails if Files is told of a sign-out, or keeps an opened drive, while App lock is on. */
    @Test func filesGetsNothingWhileItIsOn() async throws {
        let (phone, lock, key) = try await on()
        let session = SharedKeychain.Session(origin: "https://hush.example", token: "files", userId: Self.user)
        let made = Tally(), closed = Tally(), changed = Tally()
        #expect(await lock.turnOff(id: Self.one, key: key))
        let extensionLock = phone.start()
        let gate = FilesGate<Int>(owner: { AccountOwner(session) }, session: { session }, account: CopyEpoch(), changed: { _ in changed.add() },
                                  over: { _ in closed.add() }, allowed: { try extensionLock.requireFilesAllowed() }) { _ in made.add(); return 1 }
        #expect(try gate.open() == 1)
        #expect(await lock.turnOn(for: AccountOwner(Self.session), id: Self.two, key: key))
        let before = changed.count
        #expect { try gate.open() } throws: { ($0 as? NSFileProviderError)?.code == .cannotSynchronize }
        #expect(made.count == 1 && closed.count == 1 && changed.count == before)

        // Two locations share what a session opened, and one let go of it.
        let over = Mutex(false)
        let sibling = FilesGate<Int>(owner: { AccountOwner(session) }, session: { session }, account: CopyEpoch(), ended: { _ in over.withLock { $0 } }) { _ in made.add(); return 2 }
        _ = try sibling.open()
        _ = try sibling.open()
        #expect(made.count == 2)
        over.withLock { $0 = true }
        _ = try sibling.open()
        #expect(made.count == 3, "what is over is made again")
    }

    /* Fails if a readable copy outlives the lock, or if what is still being added goes with it. */
    @Test func openedCopiesGoAndWhatIsBeingAddedStays() throws {
        let folder = try temporaryFolder()
        for name in ["opened/own/a/1/note.txt", "downloads/b/1/c.pdf", "links/d/1/e.pdf", "picked-1/photo.heic"] {
            let file = folder.appendingPathComponent(name)
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("x".utf8).write(to: file)
        }
        TemporaryCopies.dropCached(in: folder)
        #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path) == ["picked-1"])
    }

    /* Fails if a locked queue starts what needs a key, whose failure would end the upload. */
    @Test func aLockedQueueOnlySendsAndFinishesItsOwn() {
        func goes(_ step: LockedTransfers.Step, upload: Bool = true, family: Bool = false, replacing: Bool = false, expired: Bool = false) -> Bool {
            LockedTransfers.goesOn(step, upload: upload, family: family, replacing: replacing, expired: expired)
        }
        #expect(goes(.send) && goes(.send, family: true, expired: true) && goes(.finish) && goes(.send, upload: false))
        #expect(!goes(.seal) && !goes(.finish, family: true) && !goes(.finish, replacing: true) && !goes(.finish, upload: false) && !goes(.send, upload: false, expired: true))
    }

    /*
     * The server refuses an upload while HushOS is locked. Fails if one whose folder may be gone ends there, with no way into Files, or
     * if an answer that says nothing of a folder holds one back.
     */
    @Test func aFolderThatMayBeGoneIsAskedAboutAfterTheUnlock() {
        #expect(LockedTransfers.waits(after: DriveAPIError.notFound("Gone.")) && LockedTransfers.waits(after: DriveAPIError.trashed("In the Trash.")))
        #expect(!LockedTransfers.waits(after: URLError(.notConnectedToInternet)) && !LockedTransfers.waits(after: DriveAPIError.server(413, "Too large.")))
    }

    /* Fails if a choice the disk garbled, or one it never took, gives more time than was asked for. */
    @Test func aChoiceThatCantBeReadGivesNoTime() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        #expect(LockAfterChoice.load(in: folder) == .one)
        #expect(LockAfterChoice.save(.fifteen, in: folder) && LockAfterChoice.load(in: folder) == .fifteen)
        try Data("{".utf8).write(to: folder.appendingPathComponent("app-lock-after.json"))
        #expect(LockAfterChoice.load(in: folder) == .atOnce)
    }

    /* Fails if Files is told a change is refused for good: it would never send it again, even with the lock off. */
    @Test func whatFilesHeldOnToIsSentAgain() {
        func code(_ error: Error) -> NSFileProviderError.Code? { (error as? NSFileProviderError)?.code }
        #expect(code(AppLock.filesOff) == .cannotSynchronize)
        #expect(code(AppLock.changeRefused(AppLock.filesOff)) == .serverUnreachable)
        #expect(code(AppLock.changeRefused(NSFileProviderError(.cannotSynchronize))) == .cannotSynchronize, "one of its own stays as it is")
    }
}

extension OnFakeDrive {
@Suite struct LockedVaultTests {
    /*
     * The app locks while a file is being sealed. Fails if the upload is thrown away and begun again at the unlock, if the locked
     * vault answers anything else, or if the upload can't be finished by the session alone.
     */
    @Test func aFileBeingSealedIsFinishedOverTheLock() async throws {
        let server = try FakeDrive()
        let vault = try await RotationTests().readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        let locks = Tally()
        fewAddresses(server) { if locks.count == 0 { locks.add(); vault.close(locked: true) } }
        let sealed = try await vault.sealUpload(fileURL: try temporaryFile("late.txt", Data("marker-late".utf8)), name: "late.txt", mime: "text/plain", in: server.b,
                                                replacing: nil, thumbnail: nil, into: try temporaryFolder())
        #expect(locks.count == 1 && sealed.urls.count == sealed.partCount)
        await #expect { _ = try await vault.listChildren(of: server.root) } throws: { ($0 as? SessionOver)?.locked == true }

        let next = Vault(api: DriveAPI(session: server.session, configuration: FakeDrive.configuration), session: server.session)
        try await next.finishLocked(sealed, etags: Dictionary(uniqueKeysWithValues: (1 ... sealed.partCount).map { ($0, "\"part\"") }))
        #expect(server.nodes[sealed.nodeId] != nil)
    }

    /* A sign-out is no lock. Fails if a file goes on being uploaded for somebody who left, also when the app was locked before. */
    @Test func aSignOutEndsItAllTheSame() async throws {
        let server = try FakeDrive()
        let vault = try await RotationTests().readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        fewAddresses(server) { vault.close(locked: true); vault.close() }
        await #expect { try await vault.sealUpload(fileURL: try temporaryFile("late.txt", Data("marker-late".utf8)), name: "late.txt", mime: "text/plain", in: server.b,
                                                   replacing: nil, thumbnail: nil, into: try temporaryFolder()) } throws: { ($0 as? SessionOver)?.locked == false }
    }

    /* The server gives no address with the upload, so sealing asks for them; `asked` runs as it does. */
    private func fewAddresses(_ server: FakeDrive, asked: @escaping @Sendable () -> Void) {
        server.intercept = { method, path, sent in
            if method == "GET", path.contains("uploads"), path.last == "parts" { asked() }
            return nil
        }
        server.withholdsAddresses = true
    }
}
}
