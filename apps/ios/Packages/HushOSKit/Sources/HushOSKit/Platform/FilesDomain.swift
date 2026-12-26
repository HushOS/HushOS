import Foundation
#if canImport(FileProvider)
import FileProvider
import os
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
    }

    public static func plan(domainExists: Bool, recorded: AccountOwner?, signingIn: AccountOwner) -> Plan {
        guard domainExists else { return .add }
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
extension AppLock {
    /*
     * With App lock on, nothing of HushOS opens in the Files app, whether or not the app is open just now. Said as something that
     * passes: HushOS stays listed, nothing is taken for deleted, and what waits to be sent is sent once the lock is off.
     */
    public func requireFilesAllowed() throws { if isOn { throw Self.filesOff } }
    static let filesOff = NSFileProviderError(.cannotSynchronize, userInfo: [offKey: true, NSLocalizedDescriptionKey: "App lock is on. Open this in HushOS."])
    private static let offKey = "HushOSAppLock"

    /*
     * The refusal of a change made in Files. `cannotSynchronize` would be for good: the system sends that change again only once the
     * file is changed once more. This one it holds on to, and sends as soon as it hears that it is over (`FilesDomain.lockOff`).
     */
    public static func changeRefused(_ error: Error) -> Error { (error as NSError).userInfo[offKey] != nil ? NSFileProviderError(.serverUnreachable) : error }
}

/*
 * What Files only opened while the app lock was on (a last used date, a tag): the system holds on to it as to a change, and lists
 * both alike. The extension notes it, so that nobody is told of a file that waits when none does.
 */
public struct FilesOpened: Sendable {
    let file: URL
    private static let turn = NSLock()

    public static var shared: FilesOpened { FilesOpened(file: Unbacked.local.appendingPathComponent("files-opened.json")) }

    /* The other half: what was saved or changed in Files and refused for the lock, for when the system's own list can't be had whole. */
    public static var unsent: FilesOpened { FilesOpened(file: Unbacked.local.appendingPathComponent("files-unsent.json")) }

    /* The files that wait, of `listed`, the system's list, which is `whole` once it said it had handed over every change. */
    static func waiting(_ listed: Set<String>, whole: Bool, opened: Set<String>, unsent: Set<String>) -> Int {
        listed.subtracting(opened).union(whole ? [] : unsent).count
    }

    /* The system gave no list at all: what is known to have been refused, at least. */
    static func untold(_ unsent: Set<String>) -> Int? { unsent.isEmpty ? nil : unsent.count }

    func read() -> Set<String> { (try? JSONDecoder().decode(Set<String>.self, from: Data(contentsOf: file))) ?? [] }

    /* A change of `id` was refused for the lock. `changed`: its contents, name or place, which has to be sent. */
    public func note(_ id: String, changed: Bool) {
        Self.turn.withLock {
            var ids = read()
            guard changed ? ids.remove(id) != nil : ids.insert(id).inserted else { return }
            try? JSONEncoder().encode(ids).write(to: file, options: .atomic)
        }
    }

    /* Once the lock is off, and not before: what is told of the files that wait goes by it. */
    func clear(after lock: AppLock) -> Bool {
        guard !lock.isOn else { return false }
        try? FileManager.default.removeItem(at: file)
        return true
    }
}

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
    /* What was made for a session is let go of, the session being over: nothing it holds stays in memory (Vault.close). */
    private let over: (Value) -> Void
    /* Asked before anything else, and throws what Files is told: the app lock refuses here, so nothing is taken for a sign-out or gone. */
    private let allowed: () throws -> Void
    /* Whether what was made is over by itself: another location let go of what they share. */
    private let ended: (Value) -> Bool
    private let account: CopyEpoch
    private let lock = NSLock()
    /* The value made for a session, at the copy epoch it was made in: one whose epoch moved since is made again. */
    private var cached: (session: SharedKeychain.Session, copy: CopySession, value: Value)?

    public init(owner: @escaping () -> AccountOwner?, session: @escaping () -> SharedKeychain.Session?, account: CopyEpoch = .process,
                changed: @escaping (AccountOwner?) -> Void = { _ in }, refusedForeign: @escaping (AccountOwner) -> Void = { _ in },
                over: @escaping (Value) -> Void = { _ in }, allowed: @escaping () throws -> Void = {},
                ended: @escaping (Value) -> Bool = { _ in false },
                make: @escaping (SharedKeychain.Session) -> Value?) {
        self.owner = owner
        self.session = session
        self.account = account
        self.changed = changed
        self.refusedForeign = refusedForeign
        self.over = over
        self.allowed = allowed
        self.ended = ended
        self.make = make
    }

    public func open() throws -> Value {
        lock.lock()
        defer { lock.unlock() }
        // Refused, this process keeps nothing open either.
        do { try allowed() } catch { letGo(); throw error }
        // A read the keychain moved past before it was followed (another call, maybe another gate, followed a newer token)
        // is read again; a keychain that keeps changing under it is asked again by Files.
        for _ in 0 ..< 3 {
            let stored = session()
            guard let admitted = FilesDomainOwner.admit(recorded: owner(), session: stored) else {
                letGo()
                // Only nobody signed in clears what this process holds; a location of another account than the one signed in
                // (one that outlived a switch) is refused alone, and the account signed in now keeps its copies and sessions.
                if stored == nil { changed(nil) } else { refusedForeign(AccountOwner(stored!)) }
                throw NSFileProviderError(.notAuthenticated)
            }
            // A session that replaced the one served before (another token, the same account included) ends that one here first.
            guard TemporaryCopies.follow(admitted, account: account, current: session) else { continue }
            // Made for this session and still in the epoch it was made in: a token that came and went since moved the epoch.
            if let cached, cached.session == admitted, cached.copy.stands, !ended(cached.value) { return cached.value }
            letGo()
            changed(AccountOwner(admitted))
            // Once this process's copies are this account's: claiming them moves the epoch, and the next call would close what a
            // download is still going on with.
            let copy = TemporaryCopies.session(account)
            guard let value = make(admitted) else { throw NSFileProviderError(.notAuthenticated) }
            cached = (admitted, copy, value)
            return value
        }
        throw NSFileProviderError(.serverUnreachable)
    }

    private func letGo() {
        if let cached { over(cached.value) }
        cached = nil
    }

    /*
     * For a write whose picture is made first, which can take half a minute: whose the location is and who is signed in is asked
     * before it and again after. Another account by then gets nothing of a request that was made of this one's location.
     */
    public func open(making picture: () async -> Data?) async throws -> (value: Value, picture: Data?) {
        let asked = owner()
        _ = try open()
        let made = await picture()
        let value = try open()
        guard owner() == asked else { throw NSFileProviderError(.notAuthenticated) }
        return (value, made)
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
     * A new domain on iOS starts disabled until the person turns it on in Files (Browse, the
     * ... menu, Edit). Simulator debug builds skip that step through the testing mode, which
     * needs the testing-mode entitlement the app carries.
     */
    public static func register(for owner: AccountOwner, record: FilesDomainOwner = .shared, families: FamilyFilesDomains = .shared) async {
        // Unknown is not "none": adding over a domain that exists would keep it, whatever it holds.
        guard let existing = try? await NSFileProviderManager.domains() else { return }
        // Asked again after every wait before anything is removed or recorded: a sign-in to someone else meanwhile (the Files
        // sheet, a switch) is that sign-in's to register, never this one's to undo.
        func still() -> Bool { AccountOwner.signedIn == owner }
        guard still() else { return }
        let ours = existing.first { $0.identifier == identifier }
        switch FilesDomainOwner.plan(domainExists: ours != nil, recorded: record.read(), signingIn: owner) {
        case .keep:
            // Added under another name by an older version: adding it again by its identifier renames it, and keeps what it holds.
            if let ours, ours.displayName != name, still() {
                try? await NSFileProviderManager.add(NSFileProviderDomain(identifier: identifier, displayName: name))
            }
            // The same account: its families' locations stay, any other account's (or one a revocation left without a record) go.
            await families.reconcile(owner: owner).value
            await signedIn()
            return
        case .replace:
            guard let ours, await removeAll(ours), still() else { return }
        case .add:
            break
        }
        // Every family location goes with the drive's (each record once its location went): the next acceptance adds this account's.
        await families.removeAll()
        for stale in existing where stale.identifier != identifier && FamilyFileIds.group(ofDomain: stale.identifier.rawValue) == nil {
            guard still() else { return }
            _ = await removeAll(stale)
        }
        guard still(), (try? record.write(owner)) != nil else { return }
        let domain = NSFileProviderDomain(identifier: identifier, displayName: name)
        #if DEBUG && targetEnvironment(simulator)
        domain.testingModes = .alwaysEnabled
        #endif
        try? await NSFileProviderManager.add(domain)
        await signedIn()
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
        // A sign-in in the lock's place turned it off.
        await lockOff()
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
     * Removes a domain and everything Files kept in it; whether it went. (`.removeAll` preserves nothing, so its URL is always nil.)
     * On a Mac what never reached HushOS is kept: a file put in Finder's folder may be the only copy, and is the person's.
     */
    private static func removeAll(_ domain: NSFileProviderDomain) async -> Bool {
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

    /* What HushOS can't take and is still in the folder. One taken away before it was ever saved is nobody's trouble, and leaves the list here: the extension is never told of it. */
    public static func refused(_ refusals: DiskRefusals) async -> [DiskRefusals.Refusal] {
        await refused(refusals) { refusal in
            let location = refusal.family.map { NSFileProviderDomainIdentifier(FamilyFileIds.domain($0)) } ?? identifier
            return try? await NSFileProviderManager(for: NSFileProviderDomain(identifier: location, displayName: ""))?.getUserVisibleURL(for: NSFileProviderItemIdentifier(refusal.folder))
        }
    }

    /* `folder`: where the system has the folder a refused file is in. One that can't be looked into says nothing of the file: not shown, and still noted. */
    static func refused(_ refusals: DiskRefusals, in folder: (DiskRefusals.Refusal) async -> URL?) async -> [DiskRefusals.Refusal] {
        var found: [DiskRefusals.Refusal] = []
        var gone: [DiskRefusals.Refusal] = []
        for refusal in refusals.read() {
            guard let folder = await folder(refusal) else { continue }
            switch seen(folder.appendingPathComponent(refusal.name), from: folder) {
            case true?: found.append(refusal)
            case false? where seen(folder, from: folder) == true: gone.append(refusal)
            default: continue
            }
        }
        refusals.gone(gone)
        return found
    }

    /* Whether something is at `url`; nil when that can't be seen. `scope`: what the system gave leave for. */
    private static func seen(_ url: URL, from scope: URL) -> Bool? {
        let held = scope.startAccessingSecurityScopedResource()
        defer { if held { scope.stopAccessingSecurityScopedResource() } }
        var there = stat()
        if lstat(url.path, &there) == 0 { return true }
        return errno == ENOENT ? false : nil
    }
    #endif

    /*
     * The app lock is on: the copies Files has of what is uploaded go, since Files opens one it has without asking anybody. Nothing
     * still to be sent goes with them. One an app has open just now stays: tried again here, at each start and each time HushOS comes back.
     * How many are left after the last try; nil when that can't be told. One pass at a time: two would count what the other took as left.
     */
    @discardableResult
    public static func dropCopies(tries: [Duration] = [.zero, .seconds(3), .seconds(15)]) async -> Int? {
        var left: Int? = 0
        for wait in tries {
            try? await Task.sleep(for: wait)
            guard AppLock.shared.isOn else { return 0 }
            left = await passes.join { await dropNow() }
            if left == 0 { return 0 }
        }
        return left
    }

    private static let passes = Joined<Int?>()

    private static func dropNow() async -> Int? {
        let found = await managers()
        // What can't be listed now is looked at again too.
        var left: Int? = found == nil ? nil : 0
        for manager in found ?? [] {
            guard let copies = await items(manager.enumeratorForMaterializedItems()) else { left = nil; continue }
            for item in copies where item.contentType != .folder {
                do { try await manager.evictItem(identifier: item.itemIdentifier) } catch { left = left.map { $0 + 1 } }
            }
        }
        return left
    }

    /* Whoever asks while a pass runs waits for that one, and has its answer. */
    final class Joined<Answer: Sendable>: Sendable {
        private let running = OSAllocatedUnfairLock<Task<Answer, Never>?>(initialState: nil)

        func join(_ work: @escaping @Sendable () async -> Answer) async -> Answer {
            await running.withLock { current in
                if let current { return current }
                let task = Task {
                    let answer = await work()
                    self.running.withLock { $0 = nil }
                    return answer
                }
                current = task
                return task
            }.value
        }
    }

    /* What is said once the lock is on, of the copies `dropCopies` had to leave; nothing where there are none. */
    public static func stillOpens(_ left: Int?) -> String? {
        switch left {
        case 0?: nil
        case 1?: "1 file can still be opened in the Files app."
        case let left?: "\(left) files can still be opened in the Files app."
        case nil: "Some files can still be opened in the Files app."
        }
    }

    /*
     * Files saved into HushOS from Files that aren't uploaded yet; nil when that can't be told. What was changed a moment ago is
     * waited for first, a while: the list leaves it out. `sure`: nil too when Files couldn't say within that while. The drive's alone: a
     * family's location takes nothing.
     */
    public static func waiting(sure: Bool) async -> Int? {
        guard let domains = try? await NSFileProviderManager.domains() else { return nil }
        guard domains.contains(where: { $0.identifier == identifier }) else { return 0 }
        guard let manager = NSFileProviderManager(for: NSFileProviderDomain(identifier: identifier, displayName: name)) else { return nil }
        let heard = OSAllocatedUnfairLock(initialState: false)
        let said = await withCheckedContinuation { done in
            let end = { @Sendable (said: Bool) in if heard.withLock({ defer { $0 = true }; return !$0 }) { done.resume(returning: said) } }
            manager.waitForChanges(below: .rootContainer) { error in end(error == nil) }
            Task { try? await Task.sleep(for: .seconds(5)); end(false) }
        }
        if sure, !said { return nil }
        guard let found = await items(manager.enumeratorForPendingItems()) else { return sure ? nil : FilesOpened.untold(FilesOpened.unsent.read()) }
        // The list has what is coming down too.
        func comesDown(_ item: NSFileProviderItem) -> Bool {
            (item.isDownloading == true || item.downloadingError != nil) && item.isUploading != true && item.uploadingError == nil
        }
        return FilesOpened.waiting(Set(found.filter { !comesDown($0) }.map(\.itemIdentifier.rawValue)), whole: said, opened: FilesOpened.shared.read(), unsent: FilesOpened.unsent.read())
    }

    /* The drive's location and the families'; nil when the system doesn't say. */
    private static func managers() async -> [NSFileProviderManager]? {
        (try? await NSFileProviderManager.domains())?
            .filter { $0.identifier == identifier || FamilyFileIds.group(ofDomain: $0.identifier.rawValue) != nil }.compactMap(NSFileProviderManager.init(for:))
    }

    /* All the system lists of one of its own sets; nil when it doesn't. */
    private static func items(_ enumerator: NSFileProviderEnumerator) async -> [NSFileProviderItem]? {
        defer { enumerator.invalidate() }
        var all: [NSFileProviderItem] = []
        var page: NSFileProviderPage? = NSFileProviderPage(NSFileProviderPage.initialPageSortedByName as Data)
        while let at = page {
            guard let got = try? await withCheckedThrowingContinuation({ enumerator.enumerateItems(for: ItemsRead($0), startingAt: at) }) else { return nil }
            all += got.items
            page = got.next
        }
        return all
    }

    private struct ItemPage: @unchecked Sendable { let items: [NSFileProviderItem], next: NSFileProviderPage? }

    private final class ItemsRead: NSObject, NSFileProviderEnumerationObserver {
        private let done: CheckedContinuation<ItemPage, Error>
        private var items: [NSFileProviderItem] = []
        init(_ done: CheckedContinuation<ItemPage, Error>) { self.done = done }
        func didEnumerate(_ updatedItems: [NSFileProviderItemProtocol]) { items += updatedItems }
        func finishEnumerating(upTo nextPage: NSFileProviderPage?) { done.resume(returning: ItemPage(items: items, next: nextPage)) }
        func finishEnumeratingWithError(_ error: Error) { done.resume(throwing: error) }
    }

    /* The app lock was turned off: what Files held on to goes on. */
    public static func lockOff() async {
        // Asked at every sign-in and unlock too.
        guard FilesOpened.shared.clear(after: .shared), FilesOpened.unsent.clear(after: .shared) else { return }
        await resume(after: [.serverUnreachable, .cannotSynchronize])
    }

    /*
     * Finder and Files stop trying when the server can't be reached or there is no room, until told that is over; what was asked
     * of Files while the app lock was on waits the same way (`changeRefused`). Nothing is sent when nothing waited.
     */
    public static func resume(after codes: [NSFileProviderError.Code]) async {
        // Families' locations too: a file of theirs that met no answer waits as the drive's do.
        for domain in (try? await NSFileProviderManager.domains()) ?? []
            where domain.identifier == identifier || FamilyFileIds.group(ofDomain: domain.identifier.rawValue) != nil {
            guard let manager = NSFileProviderManager(for: domain) else { continue }
            for code in codes { try? await manager.signalErrorResolved(NSFileProviderError(code)) }
        }
    }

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
