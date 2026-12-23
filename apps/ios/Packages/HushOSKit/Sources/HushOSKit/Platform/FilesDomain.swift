import Foundation
#if canImport(FileProvider)
import FileProvider
import os
import UniformTypeIdentifiers
#endif

/*
 * Whose the Files location is: the account (user id and server) it was added for, in the
 * group's `local` folder so the app and both Files extensions read the same record. Every
 * account shares one domain identifier, and a domain keeps what Files cached and what it has
 * not synced yet (a folder made offline, a file saved into it), so a domain is only ever
 * answered for, or written from, by the account it was added for.
 */
public struct FilesDomainOwner: Sendable {
    let file: URL

    public init(file: URL) { self.file = file }

    public static var shared: FilesDomainOwner {
        FilesDomainOwner(file: Unbacked.local.appendingPathComponent("files-domain-owner.json"))
    }

    /* The account the location was added for; nil when none is recorded (added by an older version, or never). */
    public func read() -> AccountOwner? {
        guard let data = try? Data(contentsOf: file) else { return nil }
        return try? JSONDecoder().decode(AccountOwner.self, from: data)
    }

    func write(_ owner: AccountOwner) throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(owner).write(to: file, options: .atomic)
    }

    func clear() { try? FileManager.default.removeItem(at: file) }

    /* What signing in does with the location. */
    public enum Plan: Equatable, Sendable {
        /* The same account's location: kept, with what Files cached and what it has yet to sync. */
        case keep
        /* Another account's, or nobody's on record: removed with everything in it, then added anew. */
        case replace
        /* None yet. */
        case add
        /* The same account's, which went without a sign-out: the server refused the drive (`letGo`), or it was never added. */
        case restore
    }

    public static func plan(domainExists: Bool, recorded: AccountOwner?, signingIn: AccountOwner) -> Plan {
        guard domainExists else { return recorded == signingIn ? .restore : .add }
        return recorded == signingIn ? .keep : .replace
    }

    /*
     * The Files extension's check before it lists, reads or writes anything: the session in
     * the keychain must belong to the account the location was added for. Signed out, a
     * location nobody is recorded as owning, or one added for another account (a sign-in to
     * someone else, here or from the Files sheet, before the app has replaced it): refused,
     * so what Files holds for one account is never sent under another's session.
     */
    public static func admit(recorded: AccountOwner?, session: SharedKeychain.Session?) -> SharedKeychain.Session? {
        guard let session, let recorded, recorded == AccountOwner(session) else { return nil }
        return session
    }
}

#if canImport(FileProvider)
/*
 * The extension's way to its vault: admitted by `FilesDomainOwner.admit` on every call, so a
 * vault made for one account is never handed out once the location or the session belongs to
 * another. `changed` runs whenever the account served changes (nil: nobody is), before
 * anything is answered, so the extension can drop what it decrypted for the last one.
 */
public final class FilesGate<Value>: @unchecked Sendable {
    private let owner: () -> AccountOwner?
    private let session: () -> SharedKeychain.Session?
    private let make: (SharedKeychain.Session) -> Value?
    private let changed: (AccountOwner?) -> Void
    /* A session of `owner` met a location recorded for someone else: that location alone is let go of. */
    private let refusedForeign: (AccountOwner) -> Void
    private let account: CopyEpoch
    private let lock = NSLock()
    /* The value made for a session, at the copy epoch it was made in: one whose epoch moved since is made again. */
    private var cached: (session: SharedKeychain.Session, copy: CopySession, value: Value)?

    public init(owner: @escaping () -> AccountOwner?, session: @escaping () -> SharedKeychain.Session?, account: CopyEpoch = .process,
                changed: @escaping (AccountOwner?) -> Void = { _ in }, refusedForeign: @escaping (AccountOwner) -> Void = { _ in },
                make: @escaping (SharedKeychain.Session) -> Value?) {
        self.owner = owner
        self.session = session
        self.account = account
        self.changed = changed
        self.refusedForeign = refusedForeign
        self.make = make
    }

    public func open() throws -> Value {
        lock.lock()
        defer { lock.unlock() }
        // A read the keychain moved past before it was followed (another call, maybe another gate, followed a newer token)
        // is read again; a keychain that keeps changing under it is asked again by Files.
        for _ in 0 ..< 3 {
            let stored = session()
            guard let admitted = FilesDomainOwner.admit(recorded: owner(), session: stored) else {
                if cached != nil { cached = nil }
                // Only nobody signed in clears what this process holds; a location of another account than the one signed in
                // (one that outlived a switch) is refused alone, and the account signed in now keeps its copies and sessions.
                if stored == nil { changed(nil) } else { refusedForeign(AccountOwner(stored!)) }
                throw NSFileProviderError(.notAuthenticated)
            }
            // A session that replaced the one served before (another token, the same account included) ends that one here first.
            guard TemporaryCopies.follow(admitted, account: account, current: session) else { continue }
            let copy = TemporaryCopies.session(account)
            // Made for this session and still in the epoch it was made in: a token that came and went since moved the epoch.
            if let cached, cached.session == admitted, cached.copy.stands { return cached.value }
            cached = nil
            changed(AccountOwner(admitted))
            guard let value = make(admitted) else { throw NSFileProviderError(.notAuthenticated) }
            cached = (admitted, copy, value)
            return value
        }
        throw NSFileProviderError(.serverUnreachable)
    }
}

/* The HushOS location in the Files app: one replicated domain, added at sign-in for that account and removed at sign-out. */
public enum FilesDomain {
    public static let identifier = NSFileProviderDomainIdentifier("com.hushos.app.drive")

    /*
     * What the location is called. Finder shows "HushOS - " before each location's name once there is more than one (a
     * family's beside the drive's), so on the Mac it is "My files", as the apps call it. The iPhone's Files app keeps "HushOS".
     */
    #if os(macOS)
    public static let name = "My files"
    #else
    public static let name = "HushOS"
    #endif

    /*
     * The location for `owner`, who just signed in (or was found signed in at launch). The
     * same account's location is kept, so what Files cached stays. Anyone else's, or one
     * nobody is recorded as owning, is removed with `.removeAll` first: what Files holds in it
     * (cached files, folders made offline, edits not synced) belongs to that account, and a
     * reimport would hand it to this one's extension to create in this one's drive. The new
     * owner is recorded only once the old location is gone, so the extension refuses the old
     * one's pending work until then.
     *
     * `served`: whether the server serves the drive now (`Vault.served`), asked before this account's own location is added
     * back. One that went as the server refused the drive would only be refused and go again.
     *
     * A new domain on iOS starts disabled until the person turns it on in Files (Browse, the
     * ... menu, Edit). Simulator debug builds skip that step through the testing mode, which
     * needs the testing-mode entitlement the app carries.
     */
    public static func register(for owner: AccountOwner, record: FilesDomainOwner = .shared, families: FamilyFilesDomains = .shared,
                                system: System = System(), signedIn: @escaping @Sendable () -> AccountOwner? = { AccountOwner.signedIn },
                                served: @escaping @Sendable () async -> Bool?, downloads: URL = Unbacked.downloads) async {
        // Unknown is not "none": adding over a domain that exists would keep it, whatever it holds.
        guard let existing = try? await system.domains() else { return }
        // Asked again after every wait before anything is removed or recorded: a sign-in to someone else meanwhile (the Files
        // sheet, a switch) is that sign-in's to register, never this one's to undo.
        func still() -> Bool { signedIn() == owner }
        guard still() else { return }
        let ours = existing.first { $0.identifier == identifier }
        switch FilesDomainOwner.plan(domainExists: ours != nil, recorded: record.read(), signingIn: owner) {
        case .keep:
            // Added under another name by an older version: adding it again by its identifier renames it, and keeps what it holds.
            if let ours, ours.displayName != name, still() {
                try? await system.add(NSFileProviderDomain(identifier: identifier, displayName: name))
            }
            // The same account: its families' locations stay, any other account's (or one a revocation left without a record) go.
            await families.reconcile(owner: owner).value
            await Self.signedIn()
            return
        case .restore:
            // Downloads cut off as the location went (`letGo`): no extension runs for a location that isn't there, so nothing
            // uses them, and none is left to sweep them.
            try? FileManager.default.removeItem(at: downloads)
            guard await served() == true, still() else { return }
            // The account never left, so its families' locations stand.
            await families.reconcile(owner: owner).value
            guard still(), record.read() == owner else { return }
            try? await system.add(anew())
            await Self.signedIn()
            return
        case .replace:
            guard let ours, await system.remove(ours), still() else { return }
        case .add:
            break
        }
        // Every family location goes with the drive's (each record once its location went): the next acceptance adds this account's.
        await families.removeAll()
        for stale in existing where stale.identifier != identifier && FamilyFileIds.group(ofDomain: stale.identifier.rawValue) == nil {
            guard still() else { return }
            _ = await system.remove(stale)
        }
        guard still(), (try? record.write(owner)) != nil else { return }
        try? await system.add(anew())
        await Self.signedIn()
    }

    /* The location of whoever `session` signs in, as `register` has it. */
    public static func register(for session: SharedKeychain.Session) async {
        await register(for: AccountOwner(session), served: { await Vault.served(by: DriveAPI(session: session)) })
    }

    private static func anew() -> NSFileProviderDomain {
        let domain = NSFileProviderDomain(identifier: identifier, displayName: name)
        #if DEBUG && targetEnvironment(simulator)
        domain.testingModes = .alwaysEnabled
        #endif
        return domain
    }

    /* The system's locations; a test's own in a test. */
    public struct System: Sendable {
        var domains: @Sendable () async throws -> [NSFileProviderDomain] = { try await NSFileProviderManager.domains() }
        var add: @Sendable (NSFileProviderDomain) async throws -> Void = { try await NSFileProviderManager.add($0) }
        var remove: @Sendable (NSFileProviderDomain) async -> Bool = { await FilesDomain.removeAll($0) }
        var waits: @Sendable () async -> Bool = { await FilesDomain.waits() }
        /* Whether the extension's list is whole and names nothing (`DiskUnsent`). */
        var nothingNoted: @Sendable () -> Bool = { DiskUnsent().read()?.isEmpty == true }

        public init() {}
    }

    /*
     * Someone signed in: Files paused the location ("Syncing with HushOS Paused", read only) when
     * the extension refused with `.notAuthenticated`, and resumes it only when told the error is
     * resolved. Then everything is listed again, so Files shows the folders without a pull.
     */
    public static func signedIn() async {
        let domain = NSFileProviderDomain(identifier: identifier, displayName: name)
        if let manager = NSFileProviderManager(for: domain) {
            try? await manager.signalErrorResolved(NSFileProviderError(.notAuthenticated))
        }
        signal()
    }

    /*
     * Sign-out, account deletion and a removal: the location goes, and with it every copy Files kept of
     * the account's files. The record goes only with it: a location that failed to go stays
     * its account's, refused to anyone else. Whether every location went. `still`: an account's wipe
     * (`AccountWipe`), asked before each location goes and after each wait on the system: the same account
     * signed in again writes a record equal to the one leaving, and keeps it and its location.
     */
    @discardableResult
    public static func remove(record: FilesDomainOwner = .shared, families: FamilyFilesDomains = .shared, while still: @escaping @Sendable () -> Bool = { true }) async -> Bool {
        await remove(record: record, families: families, while: still) {
            if await removeAll(NSFileProviderDomain(identifier: identifier, displayName: name)) { return true }
            // Refused because there is none (an earlier try took it): gone all the same.
            return (try? await NSFileProviderManager.domains())?.contains { $0.identifier == identifier } == false
        }
    }

    /* `drop`: the drive's location removed, and whether it went. */
    static func remove(record: FilesDomainOwner, families: FamilyFilesDomains, while still: @escaping @Sendable () -> Bool, drop: @Sendable () async -> Bool) async -> Bool {
        // Whose location this removes: a sign-in that registered meanwhile (its record written) keeps its own.
        let leaving = record.read()
        // The families' locations first, each record only once its location went: one that stays is refused to anyone else.
        let families = await families.removeAll(while: still)
        guard still(), record.read() == leaving, await drop(), still(), record.read() == leaving else { return false }
        record.clear()
        return families
    }

    /*
     * What a vault of `session` does as the server refuses its drive (`Vault.init`), in the app and in the extension alike:
     * once the refusal has stood for a while (`DriveRefusal`), and every two minutes after that, the location goes if it may.
     */
    public static func onceRefused(_ session: SharedKeychain.Session) -> @Sendable () -> Void {
        let (owner, refusal) = (AccountOwner(session), DriveRefusal.shared)
        return {
            Task {
                await refusal.whileItStands(owner) {
                    await asked(of: owner) { session in
                        guard let began = refusal.began(owner) else { return .stays }
                        let said = await letGo(of: owner, still: { refusal.began(owner) == began }, comeBack: { await bringBack(for: session) },
                                               served: { await Vault.served(by: DriveAPI(session: session)) })
                        if said == .served { onceServed(session)() }
                        return said
                    }
                }
            }
        }
    }

    /*
     * `ask` by the session in use now: the one that heard the refusal may have ended since, and the same person be signed in
     * again, whom its answers would say nothing about. One in doubt asks nothing.
     */
    static func asked(of owner: AccountOwner, signedIn: () -> AccountOwner? = { AccountOwner.signedIn },
                      session: () -> SharedKeychain.Session? = { SharedKeychain.sessionInUse }, _ ask: (SharedKeychain.Session) async -> LetGo) async -> LetGo {
        guard signedIn() == owner else { return .notOurs }
        guard let session = session(), AccountOwner(session) == owner else { return .stays }
        return await ask(session)
    }

    /* The drive is served again: the location that went is back, and one that stayed is read again, so what waits in it is sent. */
    public static func onceServed(_ session: SharedKeychain.Session) -> @Sendable () -> Void {
        {
            signal()
            Task { await bringBack(for: session) }
        }
    }

    /* The location of the account signed in, where it went and the account didn't. A sign-in adds its own (`register`). */
    public static func bringBack(for session: SharedKeychain.Session) async {
        guard FilesDomainOwner.shared.read() == AccountOwner(session), let there = try? await NSFileProviderManager.domains(),
              !there.contains(where: { $0.identifier == identifier }) else { return }
        await register(for: session)
    }

    enum LetGo: Equatable { case gone, stays, served, notOurs }

    /*
     * The server refused `owner`'s drive (`Vault.letGoOfRefused`): its location goes, as the system would otherwise go on
     * showing every name it had. Only the drive's: the account is still signed in, so its families' locations stay, and so does
     * the record, which says whose location comes back once the server serves the drive again (`register`).
     *
     * With something in it that waits to be sent it stays whole, names and all, and is asked about again: a phone keeps nothing
     * of a location that goes, and on a Mac the person would have to put it back by hand. The names are this person's own.
     * `served` (`Vault.served`) is asked first, as the refusal may be older than an answer another process had since.
     *
     * The questions take a while, so what they were asked for is looked at once more in the same step that takes the location:
     * whose it is, whether the refusal is `still` the same, and whether the extension's list is whole and empty. Whatever isn't
     * known then keeps it. Served just as it went, it has to `comeBack`: whoever was served found it there.
     */
    @discardableResult
    static func letGo(of owner: AccountOwner, record: FilesDomainOwner = .shared, system: System = System(), limit: Duration = .seconds(30),
                      signedIn: @escaping @Sendable () -> AccountOwner? = { AccountOwner.signedIn }, still: @escaping @Sendable () -> Bool = { true },
                      comeBack: @escaping @Sendable () async -> Void = {}, served: @Sendable () async -> Bool?) async -> LetGo {
        // Another account's by now, or nobody's: that sign-in or sign-out replaces or removes it.
        @Sendable func ours() -> Bool { record.read() == owner && signedIn() == owner }
        guard ours() else { return .notOurs }
        guard let there = await within(limit, { (try? await system.domains())?.contains { $0.identifier == identifier } }) else { return .stays }
        guard there else { return .gone }
        guard let answer = await served() else { return .stays }
        guard !answer else { return .served }
        guard await within(limit * 3, { await system.waits() }) == false else { return .stays }
        guard ours() else { return .notOurs }
        let until = ContinuousClock.now + limit
        return await within(limit) {
            // A process that was stopped meanwhile starts here again, long after the limit perhaps.
            guard ours(), still(), system.nothingNoted(), ContinuousClock.now < until else { return false }
            guard await system.remove(NSFileProviderDomain(identifier: identifier, displayName: name)) else { return false }
            if !still() { await comeBack() }
            return true
        } == true ? .gone : .stays
    }

    /* `ask`'s answer, or nil once `limit` is over: the system may never give one, and nothing else waits for it then. */
    static func within<T: Sendable>(_ limit: Duration, _ ask: @escaping @Sendable () async -> T?) async -> T? {
        await withCheckedContinuation { done in
            let once = OSAllocatedUnfairLock<CheckedContinuation<T?, Never>?>(initialState: done)
            let say: @Sendable (T?) -> Void = { answer in
                once.withLock { waiting in
                    defer { waiting = nil }
                    return waiting
                }?.resume(returning: answer)
            }
            Task { say(await ask()) }
            Task {
                try? await Task.sleep(for: limit)
                say(nil)
            }
        }
    }

    /*
     * Whether something in the location waits to be sent. The system has it in two places, and neither has all: its list of what
     * is pending leaves out what HushOS never got, and its count of uploads has the bytes of that, but no new folder. Those
     * are in the extension's own list (`DiskUnsent`), which is read last. All follow a change after a moment, so they are asked twice.
     * No list, or not all of it, is a yes. What HushOS never sends (`staysOnDisk`) is in none of them.
     */
    static func waits() async -> Bool {
        guard let manager = NSFileProviderManager(for: NSFileProviderDomain(identifier: identifier, displayName: name)) else { return true }
        // Out of reach until now, the system may have stopped handing over what is new: it does so again, for the second look.
        manager.signalErrorResolved(NSFileProviderError(.serverUnreachable)) { _ in }
        let uploads = manager.globalProgress(for: .uploading)
        nonisolated(unsafe) let pending = manager.enumeratorForPendingItems()
        defer { pending.invalidate() }
        return await waits(apart: .seconds(max(1, min(20, pending.refreshInterval)) + 3), uploading: { !uploads.isFinished }, unsent: { await unsent(at: place) }) {
            await withCheckedContinuation { done in
                pending.enumerateItems(for: Nothing { done.resume(returning: $0) }, startingAt: NSFileProviderPage(NSFileProviderPage.initialPageSortedByName as Data))
            }
        }
    }

    /*
     * Whether something of `list` is still in the folder. What was taken away leaves the list here, as the extension is never
     * told of it. `url`: where the system has an item; one under another name or in another folder now is found by its own.
     */
    static func unsent(_ list: DiskUnsent = DiskUnsent(), at url: @escaping @Sendable (String) async throws -> URL) async -> Bool {
        guard let items = list.read() else { return true }
        var gone: [DiskUnsent.Item] = []
        for item in items where await isGone(item, url) { gone.append(item) }
        list.gone(gone)
        // As it is now: something may have been noted while the system was asked about the others.
        return list.read()?.isEmpty != true
    }

    /*
     * Only where the system has no such item, or none at the place it names, and the folder it was in was looked into and has no
     * such name, or is gone itself. Its folder alone says nothing: it may have another name by now.
     */
    private static func isGone(_ item: DiskUnsent.Item, _ url: (String) async throws -> URL) async -> Bool {
        do {
            let now = try await url(item.id)
            guard seen(now, from: now) == false else { return false }
        } catch { guard hasNone(error) else { return false } }
        do {
            let folder = try await url(item.folder)
            return seen(folder, from: folder) == true && seen(folder.appendingPathComponent(item.name), from: folder) == false
        } catch { return hasNone(error) }
    }

    /* The system's word that it has no such item. Any other error is no answer. */
    private static func hasNone(_ error: any Error) -> Bool {
        if let error = error as? NSFileProviderError { return error.code == .noSuchItem }
        return [CocoaError.fileNoSuchFile, .fileReadNoSuchFile].contains((error as? CocoaError)?.code)
    }

    /* Whether something is at `url`; nil when that can't be seen. `scope`: what the system gave leave for. */
    private static func seen(_ url: URL, from scope: URL) -> Bool? {
        let held = scope.startAccessingSecurityScopedResource()
        defer { if held { scope.stopAccessingSecurityScopedResource() } }
        var there = stat()
        if lstat(url.path, &there) == 0 { return true }
        return errno == ENOENT ? false : nil
    }

    private static func place(of id: String) async throws -> URL {
        guard let manager = NSFileProviderManager(for: NSFileProviderDomain(identifier: identifier, displayName: name)) else { throw NSFileProviderError(.providerNotFound) }
        return try await manager.getUserVisibleURL(for: NSFileProviderItemIdentifier(id))
    }

    /* `nothingPending`: whether the system's list is whole and empty. `unsent`: whether the extension's isn't. */
    static func waits(apart: Duration, limit: Duration = .seconds(30), uploading: () -> Bool, unsent: @escaping @Sendable () async -> Bool,
                      nothingPending: @escaping @Sendable () async -> Bool) async -> Bool {
        for look in 1 ... 2 {
            if look > 1 { try? await Task.sleep(for: apart) }
            guard await within(limit, nothingPending) == true, !uploading(), await within(limit, unsent) == false else { return true }
        }
        return false
    }

    /* Hears one of the system's lists, and says once whether nothing is in it. */
    final class Nothing: NSObject, NSFileProviderEnumerationObserver, @unchecked Sendable {
        private var found = false
        private let done: (Bool) -> Void

        init(_ done: @escaping (Bool) -> Void) { self.done = done }

        func didEnumerate(_ items: [any NSFileProviderItemProtocol]) { if !items.isEmpty { found = true } }
        func finishEnumerating(upTo nextPage: NSFileProviderPage?) { done(!found && nextPage == nil) }
        func finishEnumeratingWithError(_ error: any Error) { done(false) }
    }

    /*
     * Removes a domain and everything Files kept in it; whether it went. (`.removeAll` preserves nothing, so its URL is always nil.)
     * On a Mac what never reached HushOS is kept: a file put in Finder's folder may be the only copy, and is the person's.
     */
    fileprivate static func removeAll(_ domain: NSFileProviderDomain) async -> Bool {
        do {
            #if os(macOS)
            let kept = try await NSFileProviderManager.remove(domain, mode: .preserveDirtyUserData)
            if let kept { LeftBehind.shared.keep(kept) }
            #else
            _ = try await NSFileProviderManager.remove(domain, mode: .removeAll)
            #endif
            return true
        } catch {
            return false
        }
    }

    #if os(macOS)
    /*
     * Finder's uploads as the system counts them, a file's first included, which its list of pending items leaves out. Kept by
     * whoever reads it: the system moves it on while it is held.
     */
    public static func uploads() -> Progress? {
        NSFileProviderManager(for: NSFileProviderDomain(identifier: identifier, displayName: name))?.globalProgress(for: .uploading)
    }

    /* What HushOS can't take and is still in the folder. One taken away before it was ever saved is nobody's trouble, and the extension is never told of it. */
    public static func refused(_ refusals: DiskRefusals = .shared) async -> [DiskRefusals.Refusal] {
        var found: [DiskRefusals.Refusal] = []
        for refusal in refusals.read() {
            let location = refusal.family.map { NSFileProviderDomainIdentifier(FamilyFileIds.domain($0)) } ?? identifier
            guard let manager = NSFileProviderManager(for: NSFileProviderDomain(identifier: location, displayName: "")), let folder = try? await manager.getUserVisibleURL(for: NSFileProviderItemIdentifier(refusal.folder)) else { continue }
            let held = folder.startAccessingSecurityScopedResource()
            defer { if held { folder.stopAccessingSecurityScopedResource() } }
            if FileManager.default.fileExists(atPath: folder.appendingPathComponent(refusal.name).path) { found.append(refusal) }
        }
        return found
    }

    /*
     * Finder stops trying when the server can't be reached or there is no room, until it is told that is over. Nothing is
     * sent when nothing waited.
     */
    public static func resume(after codes: [NSFileProviderError.Code]) async {
        // Families' locations too: a file of theirs that met no answer waits as the drive's do.
        for domain in (try? await NSFileProviderManager.domains()) ?? []
            where domain.identifier == identifier || FamilyFileIds.group(ofDomain: domain.identifier.rawValue) != nil {
            guard let manager = NSFileProviderManager(for: domain) else { continue }
            for code in codes { try? await manager.signalErrorResolved(NSFileProviderError(code)) }
        }
    }
    #endif

    /* Tells Files something changed; it re-enumerates through the change feed. */
    /*
     * The one way to tell Files a folder changed (a write, a move, an upload that landed, maybe in a
     * background launch before any screen exists): a family folder's change goes to its family's
     * location, anything else to the drive's. Only the own drive's feed signals the drive alone (`signal()`).
     */
    public static func signalFor(folderId: String?, familyGroup: String?, families: FamilyFilesDomains = .shared) {
        if let familyGroup {
            families.signal(familyGroup)
        } else {
            signal(folderId: folderId)
        }
    }

    public static func signal(folderId: String? = nil) {
        let domain = NSFileProviderDomain(identifier: identifier, displayName: name)
        guard let manager = NSFileProviderManager(for: domain) else { return }
        manager.signalEnumerator(for: .workingSet) { _ in }
        manager.signalEnumerator(for: .rootContainer) { _ in }
        if let folderId { manager.signalEnumerator(for: NSFileProviderItemIdentifier(folderId)) { _ in } }
    }
}
#endif
