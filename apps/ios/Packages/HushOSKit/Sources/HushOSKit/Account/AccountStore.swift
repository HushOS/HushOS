import Foundation

/*
 * Everything this phone holds for one account (Android's AccountStore, the same rule):
 * decrypted files kept on the phone, the transfer queue's copies, the parents index, files
 * opened or fetched (the app's temporary folder: opened files, link files, recovery kits,
 * staged uploads), the tree mirror with its sealed thumbnails and documents, the remembered
 * device that opens the account key, and recent searches. It belongs to the account that
 * signed in, recorded by user id and server (`AccountOwner`) in the app group, and goes on
 * sign-out, on account deletion, and before a different account signs in, so nothing of one
 * account shows to the next: Home, On this phone, Search, the Files app. The same user id on
 * another server is a different account.
 *
 * Plain directories and a closure for the rest, so a test can hold the rule to the files.
 */
public struct AccountStore: Sendable {
    /* The app group container: shared with the Files extensions. */
    let root: URL
    /* This process's temporary folder. */
    let temporary: URL
    /* What lives outside files: preferences, the keychain. */
    let forgetStores: @Sendable () -> Void
    /* The tree mirror, emptied: whether it was (another process may be writing in it). */
    let emptyMirror: @Sendable () -> Bool
    /* What this process raised of the rollback marks: the process's own in the app, a store's own in a test. */
    let marksFloor: MarkFloor
    /* Moved by every wipe: a guard write begun before it keeps nothing (the process's own in the app, a store's own in a test). */
    let guardGeneration: GuardGeneration
    /* Moved by every wipe before anything goes: a copy begun before writes nothing after (the process's own in the app). */
    let copies: CopyEpoch
    /* The file tools' runs, budget and padding drains, ended by every wipe (the process's own in the app, a store's own in a test). */
    let tools: ToolWork
    /* The key changes owed that the disk didn't take (`RotationsOwed`). */
    let owedChanges: RotationsOwed.Memory
    /* Whose open archives every wipe closes (`ArchiveSessions.account`: the app's "", a store's own in a test). */
    let archives: String

    /* Under the group container: the queue's copies, Save to HushOS's staged copies, the
     * node-to-parent index, the families' records, the contact guard, the editor's drafts (sealed), and the rollback marks (sealed, and the plaintext
     * files earlier versions kept across sign-outs): a phone signed back in trusts the server as a new
     * device does, the cost the web accepted too (docs/integrity-design.md, "Rollback marks"). What was kept (`KeptOwed`),
     * and `state` with the lists that name it, go apart (`wiped`). */
    static let accountFiles = [
        "transfers", "share-staging", ShareWaiting.folderName, Unbacked.finderDownloads, Unbacked.finderFamilies, "local/files-parents.json", "local/groups", "local/marks", "local/guard",
        "local/drafts", "local/photos-out", PreviewsAtSave.path, DiskJournal.path, DiskRefusals.path, SessionVerdicts.path, Offline.FamiliesFile.path, "local/settings-marks.json", "local/settings-marks.json.lock", "local/identity-marks.json", "local/identity-marks.json.lock",
    ]

    private static let ownerPath = "local/account-owner"
    private var ownerFile: URL { root.appendingPathComponent(Self.ownerPath) }
    /* Not among the account's files: it outlives the wipe it is for (`OwedWipe`). */
    private var owedFile: URL { root.appendingPathComponent("local/wipe-owed.json") }

    /* Written before anything goes, and gone once everything went, or the next sign-in claimed the phone. */
    @discardableResult
    public func owe(_ wipe: OwedWipe) -> Bool { put(wipe, in: owedFile) }
    public func owed() -> OwedWipe? { (try? Data(contentsOf: owedFile)).flatMap { try? JSONDecoder().decode(OwedWipe.self, from: $0) } }
    func settle() { try? FileManager.default.removeItem(at: owedFile) }

    /* The word a new installation leaves until it is settled what the keychain holds (`NewInstallation`). It counts for nothing once somebody signed in. */
    private var newFile: URL { root.appendingPathComponent(NewInstallation.word) }
    var isNew: Bool { FileManager.default.fileExists(atPath: newFile.path) && !FileManager.default.fileExists(atPath: ownerFile.path) }
    func isNoLongerNew() { try? FileManager.default.removeItem(at: newFile) }

    init(root: URL, temporary: URL, marksFloor: MarkFloor = MarkFloor(), guardGeneration: GuardGeneration = GuardGeneration(),
         copies: CopyEpoch = CopyEpoch(), tools: ToolWork = ToolWork(), owedChanges: RotationsOwed.Memory = .init(), archives: String = UUID().uuidString,
         forgetStores: @escaping @Sendable () -> Void = {}, emptyMirror: @escaping @Sendable () -> Bool = { true }) {
        self.root = root
        self.temporary = temporary
        self.marksFloor = marksFloor
        self.guardGeneration = guardGeneration
        self.copies = copies
        self.tools = tools
        self.owedChanges = owedChanges
        self.archives = archives
        self.emptyMirror = emptyMirror
        self.forgetStores = forgetStores
    }

    /* What the owner file says: nothing, a bare user id (an older version, no server), or the account. `unsure`: it couldn't be read. */
    private enum Recorded: Equatable {
        case none
        case legacy(String)
        case owner(AccountOwner)
        case unsure
    }

    private func recorded() -> Recorded { Self.recorded(in: ownerFile) }

    private static func recorded(in file: URL) -> Recorded {
        let data: Data
        do { data = try Data(contentsOf: file) } catch CocoaError.fileReadNoSuchFile { return .none } catch { return .unsure }
        if let owner = try? JSONDecoder().decode(AccountOwner.self, from: data) { return .owner(owner) }
        let text = String(decoding: data, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        return text.isEmpty ? .none : .legacy(text.lowercased())
    }

    /* The account whose data is on the phone, or nil when none is recorded (or only a user id, without its server). */
    public func owner() -> AccountOwner? { Self.owner(in: root) }

    static func owner(in root: URL) -> AccountOwner? {
        if case let .owner(owner) = recorded(in: root.appendingPathComponent(ownerPath)) { return owner }
        return nil
    }

    /*
     * Before `owner` signs in: another account's data (another user, or the same user id on
     * another server), or data nobody is recorded as owning (kept before this store existed,
     * or recorded without its server), is removed first. The same account signing in again
     * (after its session ended) keeps what it kept, unless a wipe of it is still owed, which
     * this is then. Returns whether anything was removed.
     *
     * Throws `SessionBusy`, and nothing may be opened for `owner`, when it couldn't be done: whose data is here can't be told
     * (nothing is deleted then), or the disk doesn't take the new name. `whole`: also while the last account's mirror wouldn't
     * go. Nor is the phone claimed, whatever that is, while what it kept is neither gone nor marked as owed: it would be on the next account's list, and the claim takes away what says a wipe is owed.
     */
    @discardableResult
    public func claim(_ owner: AccountOwner, whole: Bool = false) throws -> Bool {
        let other = try wouldWipe(owner)
        if other {
            let went = wiped()
            if !went.kept || whole && !went.mirror { throw SessionBusy() }
        } else if KeptOwed(root: root).stands {
            // This account's own stay, but for what an earlier one left under its mark, if it can go by now (`wiped` tries it too).
            _ = Offline.changing { KeptOwed(root: root).clear() }
        }
        guard !other || put(owner, in: ownerFile) else { throw SessionBusy() }
        isNoLongerNew()
        settle()
        return other
    }

    func wouldWipe(_ owner: AccountOwner) throws -> Bool {
        let recorded = recorded()
        if recorded == .unsure { throw SessionBusy() }
        return recorded != .owner(owner) || owed() != nil
    }

    /* Whether what is on the phone may be opened for `owner`: it is theirs, or was kept before anyone was recorded (`adopt`). */
    func admits(_ owner: AccountOwner) -> Bool {
        switch recorded() {
        case .none: true
        case .legacy(let userId): userId == owner.userId
        case .owner(let recorded): recorded == owner
        case .unsure: false
        }
    }

    /*
     * A session already signed in when this store first runs: its data is its own, and an
     * older version's bare user id is completed with the server. Anything recorded for
     * another account is claimed (removed) instead, and what `claim` throws means the same here: the drive stays closed.
     */
    public func adopt(_ owner: AccountOwner) throws {
        switch recorded() {
        case .none:
            guard put(owner, in: ownerFile) else { throw SessionBusy() }
        case let .legacy(userId) where userId == owner.userId:
            guard put(owner, in: ownerFile) else { throw SessionBusy() }
        case let .owner(existing) where existing == owner:
            break
        default:
            try claim(owner)
        }
    }

    /*
     * Sign-out, account deletion, a removal, and another account's sign-in: every account file,
     * decrypted or not, and the owner. The families' join checks (`local/groups/<user>_<group>.holds`)
     * go too, as the web's do (owner, 2026-10-28): kept, their names said which account and family
     * used the phone. The cost, recorded and accepted: a server that falsely answers "removed" resets
     * a join's escalation on this phone (docs/groups-mobile-plan.md). Whether it is over: when the mirror
     * didn't go, or what was kept is neither gone nor marked as owed (`KeptOwed`), the owner stays on record, so what is left
     * is still known for theirs and is wiped again.
     */
    @discardableResult
    public func wipe() -> Bool {
        let went = wiped()
        return went.kept && went.mirror
    }

    private func wiped() -> (kept: Bool, mirror: Bool) {
        // No file tool goes on reading the account's files, and none starts.
        tools.end()
        let files = FileManager.default
        // First: every download of the session, family or personal, stops writing before its folder goes.
        TemporaryCopies.endAccount(copies)
        // After it, so none is noted for this account any more.
        owedChanges.clear()
        // The save path's runs stop at once, writing and deleting nothing more; their rows (ids only, in this process's
        // own storage) go, and no run writes one again.
        SaveRuns.abandonAll()
        SaveRunJournal.endAccount()
        // Every zip open in a viewer closes, its password wiped, and its reads stop. After the session's end, so a late
        // let-go or proof of it (refused from here on) can't refill what the next session's zips are held to.
        ArchiveSessions.closeAll(archives)
        // Under the marks' lock, so a raise from before the sign-out can't write them back after.
        RollbackMarkStore(folder: root.appendingPathComponent("local/marks", isDirectory: true), floor: marksFloor).deleteAll()
        // The contact guard too, under its own lock, so an act's write that waited through the sign-out writes nothing back.
        ContactGuardStore(folder: root.appendingPathComponent("local/guard", isDirectory: true), owner: AccountOwner(userId: "", origin: ""),
                          generation: guardGeneration).deleteAll()
        // The editor's drafts, under their lock, so a write asked for before the sign-out keeps nothing after it.
        DraftStore.wipe(folder: root.appendingPathComponent("local/drafts", isDirectory: true))
        // Decrypted copies before the family records that tie them to their families: a stop in between never leaves
        // family copies with nothing that names them.
        for item in (try? files.contentsOfDirectory(at: temporary, includingPropertiesForKeys: nil)) ?? [] {
            try? files.removeItem(at: item)
        }
        var kept = leaveKept()
        for name in Self.accountFiles { try? files.removeItem(at: root.appendingPathComponent(name)) }
        forgetStores()
        // A full disk didn't take the mark: what else went made room for it.
        if !kept { kept = leaveKept() }
        // The lists in clear are among it, the last folder, recent searches and the last email.
        if kept { try? files.removeItem(at: root.appendingPathComponent("state")) }
        let mirror = emptyMirror()
        if kept, mirror { try? files.removeItem(at: ownerFile) }
        return (kept, mirror)
    }

    /* Under the lock where it is had: the account leaves either way (`Offline.forgetAll`). */
    private func leaveKept() -> Bool {
        let owed = KeptOwed(root: root)
        return Offline.changing { owed.leave() } ?? owed.leave(alone: false)
    }

    /* The server says this phone was removed from the account: the same as a sign-out. */
    public func wipeAfterRemoval() { wipe() }

    /* Whether it reached the disk. */
    @discardableResult
    private func put(_ value: some Encodable, in file: URL) -> Bool {
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        return (try? JSONEncoder().encode(value).write(to: file, options: .atomic)) != nil
    }

    /* This app's (or extension's) store: the group container, its temporary folder, and the stores behind them. */
    public static var shared: AccountStore {
        let group = AppGroup.container
            ?? AppGroup.temporary.appendingPathComponent("group", isDirectory: true)
        return AccountStore(root: group, temporary: AppGroup.temporary, marksFloor: .process, guardGeneration: .process,
                            copies: .process, tools: .process, owedChanges: .shared, archives: "", forgetStores: {
            Offline.forgetAll()
            Places.forget()
            // The remembered device opens this account's key; the next account makes its own.
            SharedKeychain.delete(SharedKeychain.deviceAccount)
            AppLock.shared.forget()
            // The device key belongs to this account's device row; another account makes its own.
            SharedKeychain.delete(SharedKeychain.deviceIdentityAccount)
            // What its list of photos was kept under (PhotoList): another account makes its own.
            SharedKeychain.delete(SharedKeychain.photoListAccount)
            // The push registration was this account's: forgotten here, and deleted at the relay with its secret.
            PushNotifications.forget()
            #if os(macOS)
            FolderPush.forget()
            #endif
            // The verified contacts' names notices could give.
            SharedKeychain.delete(PushContactNames.account)
            // What an earlier version kept in the defaults: recent searches and the address the sign-in screen offers.
            UserDefaults.standard.removeObject(forKey: "search.recent")
            UserDefaults.standard.removeObject(forKey: "lastEmail")
            AppGroup.defaults.removeObject(forKey: PhotoSize.key)
        }, emptyMirror: {
            // Emptied and vacuumed, so ids and sealed rows don't linger in free pages or the WAL.
            Mirror(url: Unbacked.local.appendingPathComponent("mirror.sqlite"))?.wipe() ?? false
        })
    }
}
