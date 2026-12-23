import Foundation
import SQLite3
import Testing
@testable import HushOSKit

/*
 * An account's wipe in the app against a sign-in in the Files sheet, another process. Two opens of the lock file in one process
 * exclude each other as two processes' do, so the processes are tasks here, and they wait on each other, never on the clock.
 */
@Suite final class AccountWipeTests: Sendable {
    static let user = "0b7f1c2e-3d4a-4b5c-8d6e-7f8091a2b3c4"
    let ended = SharedKeychain.Session(origin: "https://hush.example", token: "old", userId: user)
    let again = SharedKeychain.Session(origin: "https://hush.example", token: "new", userId: user)
    let someoneElse = SharedKeychain.Session(origin: "https://hush.example", token: "other", userId: "9d0e1f2a-3b4c-4d5e-8f60-718293a4b5c6")

    /* The keychain every process reads, and the account's data in the group's container. */
    final class Phone: @unchecked Sendable {
        private let lock = NSLock()
        private var keychain: SharedKeychain.Lookup<SharedKeychain.Session>
        let folder: URL
        let store: AccountStore

        init(_ session: SharedKeychain.Session) {
            folder = FileManager.default.temporaryDirectory.appendingPathComponent("account-wipe-\(UUID().uuidString)", isDirectory: true)
            keychain = .read(session)
            let mirror = folder.appendingPathComponent("mirror.sqlite")
            store = AccountStore(root: folder.appendingPathComponent("group"), temporary: folder.appendingPathComponent("tmp"),
                                 emptyMirror: { Mirror(url: mirror)?.wipe() ?? false })
            _ = try? store.claim(AccountOwner(session))
            keep("old")
        }

        var kept: URL { folder.appendingPathComponent("group/offline/kept") }
        func keep(_ text: String) {
            try? FileManager.default.createDirectory(at: kept.deletingLastPathComponent(), withIntermediateDirectories: true)
            try? Data(text.utf8).write(to: kept)
        }
        var data: String? { try? String(contentsOf: kept, encoding: .utf8) }
        var stored: SharedKeychain.Lookup<SharedKeychain.Session> {
            get { lock.withLock { keychain } }
            set { lock.withLock { keychain = newValue } }
        }
        var session: SharedKeychain.Session? { if case .read(let session) = stored { session } else { nil } }

        func wipe() -> Bool {
            stored = .read(nil)
            return store.wipe()
        }
        func signIn(_ session: SharedKeychain.Session, waits: Bool = true, patience: Duration = .seconds(600)) async throws {
            try await Auth.land(AccountOwner(session), in: store, by: .person, waits: waits, patience: patience, deleteAccount: { self.stored = .read(nil); return true }) {
                self.keep("new")
                self.stored = .read(session)
            }
        }
    }

    final class Flag: @unchecked Sendable {
        private let lock = NSLock()
        private var set = false
        func raise() { lock.withLock { set = true } }
        func lower() { lock.withLock { set = false } }
        var isSet: Bool { lock.withLock { set } }
    }

    struct NeverHappened: Error {}
    static func until(_ condition: @Sendable () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(600)
        while !condition() {
            guard ContinuousClock.now < deadline else { throw NeverHappened() }
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    let phone: Phone
    let tried = Flag()
    var file: String { phone.folder.appendingPathComponent("session.lock").path }
    init() {
        phone = Phone(ended)
        phone.store.owe(OwedWipe(ended))
    }
    deinit { try? FileManager.default.removeItem(at: phone.folder) }

    func locked<T>(isolation: isolated (any Actor)? = #isolation, ask: @escaping @Sendable (Hold) -> Void = { $0.grant() }, _ body: () async throws -> T) async rethrows -> T {
        _ = isolation
        let tried = tried
        return try await SessionLock.$file.withValue(file) {
            try await SessionLock.$ask.withValue(ask) {
                try await SessionLock.$tried.withValue({ tried.raise() }) { try await body() }
            }
        }
    }

    @MainActor func wipe(patience: Duration = .seconds(600), locations: @escaping @Sendable (_ still: @escaping @Sendable () -> Bool) async -> Bool = { $0() }) async -> AccountWipe.Outcome {
        let phone = phone
        return await AccountWipe.run(OwedWipe(ended), store: phone.store, stored: { phone.stored }, patience: patience, locations: locations) { phone.wipe() }
    }

    /* The process holding the lock, as another one would. */
    func holder() throws -> Int32 {
        let descriptor = open(file, O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
        try #require(flock(descriptor, LOCK_EX | LOCK_NB) == 0)
        return descriptor
    }

    /* A folder of kept files that the disk lets nobody change (`permissions` put back by the test). */
    private func stuck(_ name: String) throws -> URL {
        let folder = phone.folder.appendingPathComponent("group/\(name)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data("old".utf8).write(to: folder.appendingPathComponent("theirs.txt"))
        try mode(0o500, folder)
        return folder
    }
    private func mode(_ permissions: Int, _ folder: URL) throws { try FileManager.default.setAttributes([.posixPermissions: permissions], ofItemAtPath: folder.path) }

    /*
     * The disk doesn't let a kept file go: that holds up nobody, in the app or the Files sheet, and what is left stays marked as
     * the last account's through the next sign-in. The one after that tries it again, whoever signs in, and takes nothing the
     * account now here kept since. Fails if a sign-in is refused for it, takes the mark away, or leaves files that can go by then.
     */
    @Test(arguments: ["offline", "kept"], [false, true]) func keptFilesThatCouldntGoStayOwedThroughASignIn(at name: String, whole: Bool) throws {
        let folder = try stuck(name), owed = KeptOwed(root: phone.folder.appendingPathComponent("group"))
        #expect(phone.wipe())
        try phone.store.claim(AccountOwner(someoneElse), whole: whole)
        #expect(try !phone.store.wouldWipe(AccountOwner(someoneElse)))
        #expect(owed.stands)
        try mode(0o700, folder)
        try phone.store.claim(AccountOwner(someoneElse), whole: whole)
        #expect(!owed.stands && !FileManager.default.fileExists(atPath: folder.path))
        phone.keep("new")
        try phone.store.claim(AccountOwner(someoneElse), whole: whole)
        #expect(phone.data == "new")
    }

    /* The next account is the first to sign in once they can go. Fails if its offline files are refused until the app is started again. */
    @Test(arguments: ["offline", "kept"], [false, true]) func aSignInTriesWhatWasLeftFirst(at name: String, whole: Bool) throws {
        let folder = try stuck(name), owed = KeptOwed(root: phone.folder.appendingPathComponent("group"))
        #expect(phone.wipe() && owed.stands)
        try mode(0o700, folder)
        try phone.store.claim(AccountOwner(someoneElse), whole: whole)
        #expect(!owed.stands && !FileManager.default.fileExists(atPath: folder.path))
    }

    /*
     * Nor does it take the mark that says so: then nothing kept is deleted, the wipe stays owed, and nobody signs in over it, in
     * the app either. Fails if the next account's sign-in clears the wipe that didn't happen.
     */
    @Test(arguments: [false, true]) func aWipeThatCouldntBeMarkedStaysOwedAndLetsNobodyIn(whole: Bool) throws {
        let folder = try stuck("kept"), local = phone.folder.appendingPathComponent("group/local", isDirectory: true)
        try mode(0o700, folder)
        try mode(0o500, local)
        #expect(!phone.wipe())
        #expect(throws: SessionBusy.self) { try phone.store.claim(AccountOwner(someoneElse), whole: whole) }
        // Nor by the stored session's way in, nor in another part of HushOS.
        #expect(throws: SessionBusy.self) { try phone.store.adopt(AccountOwner(someoneElse)) }
        #expect(SharedKeychain.inUse(someoneElse, store: phone.store) == nil)
        try mode(0o700, local)
        #expect(FileManager.default.fileExists(atPath: folder.appendingPathComponent("theirs.txt").path) && phone.data == "old")
        #expect(phone.store.owed() == OwedWipe(ended))
        try phone.store.claim(AccountOwner(someoneElse), whole: whole)
        #expect(!FileManager.default.fileExists(atPath: folder.path) && phone.data == nil && phone.store.owed() == nil)
    }

    /* Whether something is owed can't be told: nothing is taken for the last account's, and nothing is opened either. */
    @Test func aMarkThatCantBeToldDeletesNothing() throws {
        let group = phone.folder.appendingPathComponent("group"), local = group.appendingPathComponent("local"), owed = KeptOwed(root: group)
        try mode(0, local)
        #expect(owed.stands)
        owed.clear()
        try mode(0o700, local)
        #expect(!owed.stands && phone.data == "old")
    }

    /*
     * A rotation of the account that was here is about to write what this phone remembers of it when the Files sheet signs
     * someone else in, or the account is wiped. Fails if it writes without the lock, or without looking again under it: the
     * next account's remembered device would be the last one's, or the wiped one's back on the phone.
     */
    @Test func whatIsRememberedOfAnAccountIsWrittenOnlyWhileItIsTheOneSignedIn() async throws {
        let phone = phone
        phone.store.settle()
        for next in [someoneElse, nil] {
            phone.stored = .read(ended)
            phone.keep("old")
            let sheet = try holder(), over = Flag()
            tried.lower()
            let writing = Task {
                try await locked {
                    try await AccountWipe.ifHere(ended, store: phone.store, stored: { phone.stored }, patience: .seconds(600)) { phone.keep("rotated") }
                }
                over.raise()
            }
            try await Self.until { tried.isSet || over.isSet }
            #expect(phone.data == "old", "written while the sheet held the lock")
            if let next { phone.stored = .read(next) } else { _ = phone.wipe() }
            phone.keep("next")
            close(sheet)
            try await writing.value
            #expect(phone.data == "next")
        }
        // Its own session still there: written.
        phone.stored = .read(ended)
        try await locked { try await AccountWipe.ifHere(ended, store: phone.store, stored: { phone.stored }, patience: .seconds(600)) { phone.keep("rotated") } }
        #expect(phone.data == "rotated")
    }

    /*
     * The key of this phone's list of photos: made for the account that is signed in, kept, and never handed to another. Fails if
     * a finder that outlived the sign-out puts one back, or a keychain that doesn't answer counts as an empty one.
     */
    @Test func thePhotoListsKeyIsTheAccountsAlone() async throws {
        final class Item: @unchecked Sendable { var held: SharedKeychain.Lookup<SharedKeychain.PhotoListKey> = .read(nil) }
        let (phone, item) = (phone, Item())
        phone.store.settle()
        func key(_ session: SharedKeychain.Session) async throws -> Data {
            try await locked {
                try await SharedKeychain.photoListKey(for: session, store: phone.store, stored: { phone.stored }, held: { item.held }, keep: { item.held = .read($0) })
            }
        }
        let first = try await key(ended)
        #expect(try await key(ended) == first)
        item.held = .failed
        await #expect(throws: Mirror.PhotosUnkept.self) { try await key(ended) }
        // Someone else signs in, and the last account's is still there.
        item.held = .read(.init(owner: AccountOwner(ended), key: first))
        phone.stored = .read(someoneElse)
        #expect(try await key(someoneElse) != first)
        item.held = .read(nil)
        _ = phone.wipe()
        await #expect(throws: Mirror.PhotosUnkept.self) { try await key(ended) }
        guard case .read(nil) = item.held else { Issue.record("a key was put back after the wipe"); return }
    }

    /*
     * A start with a session in hand while the Files sheet signs someone else in: the sheet has claimed the phone, and its session
     * is about to be stored. Fails if the start looks and claims without the sheet's lock, or claims when it can't have it: what
     * the next account has here would go for a session that is no longer the stored one.
     */
    @Test @MainActor func aStartClaimsNothingFromUnderASignIn() async throws {
        let phone = phone, tried = tried
        phone.store.settle()
        func claim(_ session: SharedKeychain.Session, _ patience: Duration = .seconds(600)) async -> SessionLaunch.Claim {
            await SessionVerdicts.$home.withValue(phone.folder.appendingPathComponent("verdicts", isDirectory: true)) {
                await locked { await SessionLaunch.claim(session, stored: { phone.session }, store: phone.store, patience: patience) }
            }
        }
        let sheet = try holder(), over = Flag()
        try phone.store.claim(AccountOwner(someoneElse))
        phone.keep("next")
        // Not to be had: nothing is claimed, and nothing opens.
        #expect(await claim(ended, .milliseconds(50)) == .refused)
        #expect(phone.data == "next")
        tried.lower()
        let starting = Task { @MainActor in
            defer { over.raise() }
            return await claim(ended)
        }
        try await Self.until { tried.isSet || over.isSet }
        #expect(phone.data == "next", "claimed while the sheet held the lock")
        phone.stored = .read(someoneElse)
        close(sheet)
        #expect(await starting.value == .changed)
        #expect(phone.data == "next" && phone.store.owner() == AccountOwner(someoneElse))
        // The phone is that account's already: its own start asks for no lock.
        let held = try holder()
        #expect(await claim(someoneElse, .zero) == .mine)
        close(held)
    }

    /*
     * Signing out while the server hangs: the phone is empty, and the sign-out over, before the server answers anything; then
     * it is told of the session that left, from memory. Fails if what is on the phone waits for the server.
     */
    @Test @MainActor func aSignOutNeverWaitsForTheServer() async throws {
        let phone = phone
        let (told, answer) = (AsyncStream.makeStream(of: (SharedKeychain.Session, String?).self), AsyncStream.makeStream(of: Void.self))
        let over = Flag()
        let leaving = Task { @MainActor in
            let outcome = await locked {
                await AccountWipe.signOut(ended, wipe: { await wipe() }) { session in
                    told.continuation.yield((session, phone.data))
                    // Hangs until the test lets it answer.
                    for await _ in answer.stream { return }
                }
            }
            over.raise()
            return outcome
        }
        var telling = told.stream.makeAsyncIterator()
        let first = await telling.next()
        let asked = try #require(first)
        try #require(asked.0 == ended && asked.1 == nil, "the server was asked with the account still on the phone")
        try await Self.until { over.isSet }
        #expect(await leaving.value == .wiped)
        #expect(phone.session == nil && phone.store.owed() == nil)
        answer.continuation.yield()
    }

    /*
     * A password change or a key rotation is with the server when the person signs out. Its answer brings the account's key,
     * and a rotation's a session: neither is stored after the wipe, nor beside the next account's, and both are while the
     * account is still here. Fails if either comes back to a phone the person signed out of.
     */
    @Test @MainActor func whatArrivesAfterTheSignOutIsNotStored() async throws {
        let phone = phone
        phone.store.settle()
        func key() async throws -> Bool {
            let written = Flag()
            try await locked { try await AccountWipe.ifHere(ended, store: phone.store, stored: { phone.stored }) { @Sendable in written.raise() } }
            return written.isSet
        }
        func session() async throws -> Bool {
            let written = Flag()
            do {
                try await locked {
                    try await SignInBy.$here.withValue({ AccountWipe.stillHere($0, store: phone.store, stored: phone.stored) }) {
                        try await Auth.land(AccountOwner(ended), in: phone.store, by: .change(ended), waits: true, deleteAccount: { @Sendable in true }) { @Sendable in written.raise() }
                    }
                }
            } catch is SignedOutMeanwhile {}
            return written.isSet
        }
        #expect(try await key())
        // The change ends the session itself, and its end may be heard of first.
        phone.stored = .read(nil)
        #expect(try await key())
        #expect(try await session())

        phone.stored = .read(ended)
        phone.store.owe(OwedWipe(ended))
        #expect(try await key() == false, "stored beside a wipe still owed")
        #expect(await locked { await wipe() } == .wiped)
        #expect(try await key() == false)
        #expect(try await session() == false)
        #expect(phone.store.owner() == nil, "the account claimed the phone again")
        try await locked { try await phone.signIn(someoneElse) }
        #expect(try await key() == false)
        #expect(try await session() == false)
    }

    /*
     * The keychain keeps the session of a sign-out. The data goes, the wipe stays owed, nothing takes that session for one in
     * use meanwhile, and the next try finishes. Fails if the refusal passes for done, holds the data back, or lets the session
     * open a drive again.
     */
    @Test @MainActor func aSessionTheKeychainKeepsLeavesTheWipeOwed() async throws {
        let phone = phone
        func run(_ goes: Bool) async -> AccountWipe.Outcome {
            await locked {
                await AccountWipe.run(OwedWipe(ended), store: phone.store, stored: { phone.stored }, locations: { $0() }) {
                    AccountWipe.clear(phone.store) {
                        if goes { phone.stored = .read(nil) }
                        return goes
                    }
                }
            }
        }
        #expect(await run(false) == .wiped)
        #expect(phone.data == nil && phone.store.owed() == OwedWipe(ended))
        #expect(SharedKeychain.inUse(ended, store: phone.store) == nil && SharedKeychain.inUse(again, store: phone.store) == again)
        #expect(await run(true) == .wiped)
        #expect(phone.session == nil && phone.store.owed() == nil)
        #expect(SharedKeychain.inUse(ended, store: phone.store) == ended)
    }

    /*
     * The keychain keeps the last session at a sign-in too, and then refuses the new one. Fails if the sign-in takes away the
     * mark that the wipe is owed: the last account's session would open its drive again.
     */
    @Test(arguments: [false, true]) func nobodySignsInOverASessionTheKeychainKeeps(waits: Bool) async throws {
        let phone = phone
        func signIn(_ goes: Bool) async throws {
            try await locked {
                try await Auth.land(AccountOwner(someoneElse), in: phone.store, by: .person, waits: waits, deleteAccount: {
                    if goes { phone.stored = .read(nil) }
                    return goes
                }) { @Sendable in
                    if !goes { throw NeverHappened() }
                    phone.stored = .read(someoneElse)
                }
            }
        }
        await #expect(throws: SessionBusy.self) { try await signIn(false) }
        #expect(phone.store.owed() == OwedWipe(ended) && phone.store.owner() == AccountOwner(ended))
        #expect(SharedKeychain.inUse(ended, store: phone.store) == nil)
        try await signIn(true)
        #expect(phone.session == someoneElse && phone.store.owed() == nil && phone.store.owner() == AccountOwner(someoneElse))
    }

    /*
     * The server has this phone's new device key, and the lock is held elsewhere when it is to be stored; or the keychain
     * refuses once. It is stored when that is over, unless the account left meanwhile. Fails if it is given up, or comes back
     * after a sign-out.
     */
    @Test func aDeviceKeyIsStoredOnceTheLockIsFree() async throws {
        let phone = phone
        phone.store.settle()
        let (written, refused) = (Flag(), Flag())
        func keep(_ write: @escaping @Sendable () throws -> Void) async -> Task<Void, Never>? {
            await AccountWipe.keep(ended, store: phone.store, stored: { phone.stored }, patience: .zero, pause: { _ in .milliseconds(5) }, write: write)
        }
        try await locked {
            var held = try holder()
            var later = await keep { written.raise() }
            #expect(!written.isSet && later != nil)
            close(held)
            await later?.value
            #expect(written.isSet, "given up")

            later = await keep {
                guard refused.isSet else {
                    refused.raise()
                    throw NeverHappened()
                }
            }
            #expect(refused.isSet && later != nil, "a refused write passes for done")
            await later?.value

            held = try holder()
            let late = Flag()
            later = await keep { late.raise() }
            phone.stored = .read(someoneElse)
            close(held)
            await later?.value
            #expect(!late.isSet, "stored beside the next account's")

            // The keychain didn't answer who is signed in: that is not the account having left.
            phone.stored = .failed
            let unread = Flag()
            later = await keep { unread.raise() }
            #expect(!unread.isSet && later != nil, "given up for want of an answer")
            phone.stored = .read(ended)
            await later?.value
            #expect(unread.isSet)
        }
    }

    /* A session handed over and not stored. Fails if one on the stored session's own device is ended, which removes that device, or if any other is left signed in. */
    @Test func aSessionNotStoredIsEndedUnlessItIsOnAStoredOnesDevice() {
        #expect(Auth.mayEnd(attached: true, stored: .read(nil)))
        #expect(Auth.mayEnd(attached: false, stored: .read(again)))
        #expect(!Auth.mayEnd(attached: true, stored: .read(again)))
        #expect(!Auth.mayEnd(attached: true, stored: .failed))
    }

    /* Fails without the lock: the wipe looked before the sign-in stored its session, and erased what it had claimed. */
    @Test(arguments: [false, true]) @MainActor func aSignInUnderWayStopsTheWipe(another: Bool) async throws {
        try await locked {
            let (phone, tried) = (phone, tried)
            let next = another ? someoneElse : again
            let claimed = Flag()
            let signIn = Task {
                try await SessionLock.hold(patience: .seconds(600)) { _ in
                    try phone.store.claim(AccountOwner(next))
                    phone.keep("new")
                    claimed.raise()
                    try await Self.until { tried.isSet || phone.data == nil }
                    phone.stored = .read(next)
                }
            }
            try await Self.until { claimed.isSet }
            #expect(await wipe() == .replaced)
            _ = try await signIn.value
            #expect(phone.session == next && phone.data == "new" && phone.store.owner() == AccountOwner(next))
        }
    }

    /* Fails without the lock in a sign-in: it landed while the system removed the Files locations, in the middle of the wipe. */
    @Test @MainActor func aSignInDuringTheWipeLandsAfterIt() async throws {
        try await locked {
            let (phone, tried, again) = (phone, tried, again)
            let landed = Flag()
            let outcome = await wipe { _ in
                Task {
                    try await phone.signIn(again)
                    landed.raise()
                }
                return (try? await Self.until { tried.isSet || landed.isSet }) != nil && !landed.isSet
            }
            #expect(outcome == .wiped)
            try await Self.until { landed.isSet }
            #expect(phone.session == again && phone.data == "new" && phone.store.owner() == AccountOwner(again))
        }
    }

    /*
     * Put off (no time from the system, or the keychain not answering) while the session is already gone: nothing but the owed
     * wipe says there is anything left, and the next try finishes it. Fails if it isn't kept, or is dropped before the end.
     */
    @Test(arguments: [true, false]) @MainActor func aWipePutOffWithoutASessionIsFinishedLater(refused: Bool) async throws {
        phone.stored = refused ? .read(nil) : .failed
        #expect(await locked(ask: { refused ? $0.refuse() : { $0.grant() }($0) }) { await wipe() } == .deferred)
        #expect(phone.data == "old" && phone.store.owed() == OwedWipe(ended))
        phone.stored = .read(nil)
        #expect(await locked { await wipe() } == .wiped)
        #expect(phone.data == nil && phone.store.owner() == nil && phone.store.owed() == nil)
    }

    /* Fails if a location the system kept holds the data back, or is forgotten with it. */
    @Test @MainActor func aLocationThatStaysLeavesTheWipeOwedButNoData() async throws {
        #expect(await locked { await wipe { _ in false } } == .wiped)
        #expect(phone.data == nil && phone.session == nil && phone.store.owed() != nil)
        #expect(await locked { await wipe() } == .wiped)
        #expect(phone.store.owed() == nil)
    }

    /*
     * The Files extension writes in the mirror for longer than the wipe waits. The rows stay, all of them, and so does what says
     * so: the wipe is owed and the data still its owner's, for the extension and the app to finish; a sign-in in the Files sheet
     * claims nothing over them. Fails if a refused wipe passes for done, or is half done.
     */
    @Test @MainActor func aMirrorAnotherProcessHoldsLeavesTheWipeOwed() async throws {
        let phone = phone
        let file = phone.folder.appendingPathComponent("mirror.sqlite")
        let gate = TemporaryCopies.copyGate(familyWorkspace: nil, account: CopyEpoch())
        let files = try #require(Mirror(url: file))
        try files.putDocument("tags", Data([1]), gate: gate)
        var other: OpaquePointer?
        try #require(sqlite3_open(file.path, &other) == SQLITE_OK && sqlite3_exec(other, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_OK)
        defer { sqlite3_close(other) }
        #expect(await locked { await wipe() } == .wiped)
        #expect(phone.session == nil && phone.data == nil && files.document("tags") != nil)
        #expect(phone.store.owed() == OwedWipe(ended) && phone.store.owner() == AccountOwner(ended))
        await #expect(throws: SessionBusy.self) { try await locked { try await phone.signIn(someoneElse) } }
        #expect(phone.session == nil && phone.store.owner() == AccountOwner(ended))
        try #require(sqlite3_exec(other, "COMMIT", nil, nil, nil) == SQLITE_OK)
        await locked { await AccountWipe.finishOwed(store: phone.store, stored: { phone.stored }, deleteSession: {}) }
        #expect(files.document("tags") == nil && phone.store.owner() == nil)
        #expect(throws: CancellationError.self) { try files.putDocument("tags", Data([1]), gate: gate) }
        #expect(await locked { await wipe() } == .wiped)
        #expect(phone.store.owed() == nil)
    }

    /*
     * The system never answers for a location, and wants its time back: the lock goes at once (held on, the process is killed),
     * and what was asked for starts nothing more once it answers. Fails if the wait is sat out, or goes on after it.
     */
    @Test @MainActor func timeRunningOutInAWaitOnTheSystemLetsTheLockGo() async throws {
        let (answered, wentOn, over) = (Flag(), Flag(), Flag())
        let asked = AsyncStream.makeStream(of: Hold.self)
        try await locked(ask: { $0.grant(); asked.continuation.yield($0) }) {
            let outcome = await wipe { still in
                for await hold in asked.stream { hold.expire(); break }
                // Answered only once the wipe is over: a wipe that sits this out never is.
                if (try? await Self.until { answered.isSet }) == nil || still() { wentOn.raise() }
                over.raise()
                return true
            }
            #expect(outcome == .deferred && phone.data == "old")
            close(try holder())
            answered.raise()
            try await Self.until { over.isSet }
            #expect(!wentOn.isSet)
        }
    }

    /*
     * The lock held by another process until after the wait is over. The Files sheet stores nothing and says so; the app, whose
     * sign-in has spent its code, goes on. Fails if the sheet goes on regardless, or gets in overdue, or the app is turned away.
     */
    @Test func aSignInThatCantHaveTheLock() async throws {
        let held = try holder()
        try await SessionLock.$file.withValue(file) {
            await SessionLock.$tried.withValue({ close(held) }) {
                await #expect(throws: SessionBusy.self) { try await phone.signIn(someoneElse, patience: .zero) }
            }
            #expect(phone.session == ended && phone.data == "old" && phone.store.owner() == AccountOwner(ended))
            let still = try holder()
            defer { close(still) }
            try await phone.signIn(someoneElse, waits: false, patience: .zero)
            #expect(phone.session == someoneElse && phone.store.owner() == AccountOwner(someoneElse))
        }
    }

    /* Fails if signing in again over a sign-out that was cut short keeps what it was to remove, or leaves it owed (and the new session's data to it). */
    @Test func signingInAgainDoesTheWipeStillOwed() async throws {
        let left = phone.kept.deletingLastPathComponent().appendingPathComponent("left")
        try Data().write(to: left)
        try await locked { try await phone.signIn(again) }
        #expect(!FileManager.default.fileExists(atPath: left.path) && phone.data == "new" && phone.store.owed() == nil)
        // Nothing owed any more: the same account keeps what it kept.
        try Data().write(to: left)
        try await locked { try await phone.signIn(ended) }
        #expect(FileManager.default.fileExists(atPath: left.path))
    }

    /*
     * The Files extension finishes the data of an owed wipe with nobody signed in, and leaves it owed for the app (the
     * locations). Fails if it touches a session stored since, or waits for a lock the app holds.
     */
    @Test func theExtensionWipesWhatIsOwed() async throws {
        let phone = phone
        let finish = { await AccountWipe.finishOwed(store: phone.store, stored: { phone.stored }, deleteSession: { phone.stored = .read(nil) }) }
        try await locked {
            phone.stored = .read(again)
            await finish()
            #expect(phone.data == "old", "a session stored since lost its data")
            phone.stored = .read(nil)
            let held = try holder()
            await finish()
            #expect(phone.data == "old", "it went ahead beside the process holding the lock")
            close(held)
            await finish()
            #expect(phone.data == nil && phone.store.owner() == nil && phone.store.owed() == OwedWipe(ended))
        }
    }

    /*
     * Files signs the same account in again while the system removes a location: no other goes, and the drive's record, which
     * now names the new session's location, stays. Fails if the removal goes by a look from before its wait.
     */
    @Test(arguments: ["a family's", "the drive's"]) func aRemovalStopsAtASignIn(during: String) async throws {
        let (phone, again, ended) = (phone, again, ended)
        let manager = TestFamilyDomains()
        for _ in 0 ..< 2 { manager.put(FamilyFileIds.domain(UUID().uuidString.lowercased()), name: "Family") }
        let families = FamilyFilesDomains(records: FamilyDomainRecords(folder: phone.folder.appendingPathComponent("domains"), activity: .expired), manager: manager)
        let record = FilesDomainOwner(file: phone.folder.appendingPathComponent("files-domain-owner.json"))
        try record.write(AccountOwner(ended))
        if during == "a family's" { manager.duringRemove = { phone.stored = .read(again) } }
        let dropped = Flag()
        let all = await FilesDomain.remove(record: record, families: families, while: {
            AccountWipe.look(OwedWipe(ended), stored: phone.stored, owner: nil) == nil
        }) {
            dropped.raise()
            phone.stored = .read(again)
            return true
        }
        #expect(!all && record.read() == AccountOwner(again))
        #expect(manager.names.count == (during == "a family's" ? 1 : 0) && dropped.isSet == (during == "the drive's"))
    }
}
