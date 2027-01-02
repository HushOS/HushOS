import Foundation

/*
 * What stays on this phone and out of iCloud and computer backups: decrypted files (kept
 * copies, uploads waiting in the queue, Save to HushOS's staging) and the names and ids
 * that describe the drive (the kept and failed lists, the last folder, recent searches,
 * the queue's records, the parents index, the mirror). A backup takes the app group
 * container and the app's Library unless an item is marked, and a restore can drop the
 * mark, so each top folder is marked when it is made and `apply()` marks everything again
 * at every launch of the app and of each extension. Only folders are marked: an atomic
 * write replaces a file and its mark with it, and SQLite makes its side files when it
 * likes, so loose files (the parents index, the owner, the mirror) live in `local`.
 */
public enum Unbacked {
    static var group: URL {
        AppGroup.container ?? AppGroup.temporary
    }

    /* The app group's folders that hold any of it. */
    static let names = ["offline", "kept", "transfers", "share-staging", ShareWaiting.folderName, "state", "local", finderDownloads, finderFamilies]

    /*
     * On a Mac, where the Finder extension decrypts a file before the system takes it: in the shared folder, so the app's
     * sign-out reaches a download that was cut off, whether the extension is running or not. The iPhone's has a temporary
     * folder of its own that goes with it.
     */
    static let finderDownloads = "downloads"
    public static var downloads: URL {
        #if os(macOS)
        group.appendingPathComponent(finderDownloads, isDirectory: true)
        #else
        AppGroup.temporary.appendingPathComponent(finderDownloads, isDirectory: true)
        #endif
    }

    /*
     * The same for families' files, which have a folder for each workspace, so that letting a family go takes its own
     * (`TemporaryCopies.openedFolder`). Only the Finder extension's: the app's process has its temporary folder for what it
     * opens, and would sweep away what the extension is downloading.
     */
    static let finderFamilies = "family-downloads"
    public static let familyCopies: URL = {
        #if os(macOS)
        if AppGroup.container != nil, Bundle.main.bundleURL.pathExtension == "appex" { return folder(finderFamilyCopies) }
        #endif
        return AppGroup.temporary
    }()

    /* The extension's, for the app too: what it was downloading of a family the app finds left is the app's to take. */
    static var finderFamilyCopies: URL { group.appendingPathComponent(finderFamilies, isDirectory: true) }

    /* Loose files that once sat at the top of the group, unmarked after any atomic write; moved into `local` once. */
    static let looseFiles = ["files-parents.json", "account-owner", "mirror.sqlite", "mirror.sqlite-wal", "mirror.sqlite-shm"]

    /* The upload and keep queue's folder: its records, each upload's plaintext and sealed parts, each keep's chunks. */
    public static var transfers: URL { group.appendingPathComponent("transfers", isDirectory: true) }

    /* The lists the app and its extensions share, as JSON: the group's defaults are a plist that backups take. */
    static var state: URL { group.appendingPathComponent("state", isDirectory: true) }

    /*
     * Files that are not lists the account shares between processes: the parents index, the
     * owner record, the mirror and its side files, and the settings marks. Made marked, so
     * whatever is written in it later is covered by the folder's mark.
     */
    static var local: URL { folder(group.appendingPathComponent("local", isDirectory: true)) }

    /*
     * Makes a folder (with its parents) and keeps it, and everything that will be put in it, out
     * of backups, under an explicit file protection class (see `protection`).
     */
    @discardableResult
    public static func folder(_ url: URL) -> URL {
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true, attributes: [.protectionKey: protection])
        exclude(url)
        protect(url)
        return url
    }

    /*
     * The protection class for everything here, stated rather than left to the default. Not
     * `.complete`: the background URLSession reads sealed parts from `transfers` and finishes
     * keeps into `offline` while the phone is locked, the queue relaunches the app in the
     * background to complete them, and the Files extension and background refresh read the
     * mirror; all of that would fail once the keys are evicted at lock. So the files are
     * unreadable from boot until the first unlock, and readable after it.
     */
    public static let protection = FileProtectionType.completeUntilFirstUserAuthentication

    /*
     * A file moved into one of these folders keeps the class it was made with (a move carries its
     * attributes): the queue's plaintext, moved in from a picker's copy, is given the folder's class.
     */
    public static func protectFile(_ url: URL) { protect(url) }

    /* Sets the class on one item; files made in a folder later take the folder's class. */
    static func protect(_ url: URL) {
        let files = FileManager.default
        guard (try? files.attributesOfItem(atPath: url.path)[.protectionKey] as? FileProtectionType) != protection else { return }
        try? files.setAttributes([.protectionKey: protection], ofItemAtPath: url.path)
    }

    /* The class on a folder and everything already in it, for what an earlier version wrote without one. */
    static func protectAll(_ url: URL, protecting: (URL) -> Void = protect) {
        protecting(url)
        guard let walk = FileManager.default.enumerator(at: url, includingPropertiesForKeys: nil) else { return }
        for case let item as URL in walk {
            // The editor's drafts keep the complete protection they were written with: unreadable once the phone locks.
            // (The simulator records no class, so DraftsTests holds this walk to never reaching them.) What waits for the app lock too.
            let within = item.deletingLastPathComponent().lastPathComponent
            if item.lastPathComponent == DraftStore.folderName && within == "local" || within == ShareWaiting.folderName
                || within == ShareHandoff.stagingName && ShareWaiting.isShut(item) {
                walk.skipDescendants()
                continue
            }
            protecting(item)
        }
    }

    public static func exclude(_ url: URL) {
        var url = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? url.setResourceValues(values)
    }

    /* At launch: the mark on everything that exists, lists left in the defaults by an earlier version moved out, and what the last account left tried again. */
    public static func apply() {
        let files = FileManager.default
        for name in names {
            let url = group.appendingPathComponent(name)
            if files.fileExists(atPath: url.path) {
                exclude(url)
                protectAll(url)
            }
        }
        moveLooseFiles(in: group)
        migrate()
        if Offline.isOwed { Task.detached(priority: .utility) { Offline.dropOwed() } }
    }

    /*
     * The loose files an earlier version kept at the top of the group, moved into `local` once:
     * the mirror with its side files together, or not at all (a half-moved database is worse than
     * a rebuilt one, which is all a mirror lost here costs).
     */
    static func moveLooseFiles(in group: URL) {
        let files = FileManager.default
        let local = folder(group.appendingPathComponent("local", isDirectory: true))
        for name in looseFiles {
            let old = group.appendingPathComponent(name)
            guard files.fileExists(atPath: old.path) else { continue }
            let new = local.appendingPathComponent(name)
            if files.fileExists(atPath: new.path) || (try? files.moveItem(at: old, to: new)) == nil {
                try? files.removeItem(at: old)
            }
        }
    }

    static func read<T: Decodable>(_ type: T.Type, _ name: String, in folder: URL? = nil) -> T? {
        guard let data = try? Data(contentsOf: (folder ?? state).appendingPathComponent(name)) else { return nil }
        return try? JSONDecoder().decode(type, from: data)
    }

    /* nil removes the file. False when the disk didn't take it. */
    @discardableResult
    static func write<T: Encodable>(_ value: T?, _ name: String, in place: URL? = nil) -> Bool {
        let place = place ?? state
        let url = place.appendingPathComponent(name)
        guard let value, let data = try? JSONEncoder().encode(value) else {
            try? FileManager.default.removeItem(at: url)
            return !FileManager.default.fileExists(atPath: url.path)
        }
        folder(place)
        return (try? data.write(to: url, options: .atomic)) != nil
    }

    /* Kept-file lists and the last folder from the group's defaults, and recent searches from the app's. */
    private static func migrate() {
        let shared = Offline.defaults
        for (key, name) in [(Offline.key, Offline.entriesFile), (Offline.foldersKey, Offline.foldersFile), (Offline.failuresKey, Offline.failuresFile)] {
            guard let data = shared.data(forKey: key) else { continue }
            if !FileManager.default.fileExists(atPath: state.appendingPathComponent(name).path) {
                folder(state)
                // Tried again at the next launch.
                guard (try? data.write(to: state.appendingPathComponent(name), options: .atomic)) != nil else { continue }
            }
            shared.removeObject(forKey: key)
        }
        if let id = shared.string(forKey: "places.lastFolder") {
            if Places.last() == nil { Places.used(id, name: shared.string(forKey: "places.lastFolderName") ?? "Files") }
            shared.removeObject(forKey: "places.lastFolder")
            shared.removeObject(forKey: "places.lastFolderName")
        }
        if let email = UserDefaults.standard.string(forKey: "lastEmail") {
            if LastEmail.load() == nil { LastEmail.save(email) }
            UserDefaults.standard.removeObject(forKey: "lastEmail")
        }
        if let recent = UserDefaults.standard.string(forKey: "search.recent") {
            if RecentSearches.load().isEmpty { RecentSearches.save(recent.split(separator: "\n").map(String.init)) }
            UserDefaults.standard.removeObject(forKey: "search.recent")
        }
    }
}

/* The last few searches, newest first: the account's words, kept out of backups and gone with the account. */
public enum RecentSearches {
    static let file = "recent-searches.json"

    public static func load() -> [String] { Unbacked.read([String].self, file) ?? [] }

    public static func save(_ terms: [String]) { Unbacked.write(terms.isEmpty ? nil : terms, file) }
}

/* The address the sign-in screen offers again: the account's, so out of backups and gone with the account. */
public enum LastEmail {
    static let file = "last-email.json"

    public static func load() -> String? { Unbacked.read(String.self, file) }

    public static func save(_ email: String?) { Unbacked.write(email?.isEmpty == false ? email : nil, file) }

    /*
     * The email the server last confirmed, and whose: what `save` keeps fills sign-in, and may be any account's. In `state`, so
     * a sign-out or a removal's wipe takes it with the account (AccountStore.accountFiles).
     */
    static let confirmedFile = "last-email-confirmed.json"
    private struct Confirmed: Codable {
        let email: String
        let owner: AccountOwner
    }

    public static func confirm(_ email: String, for owner: AccountOwner, in folder: URL? = nil) {
        guard !email.isEmpty else { return }
        Unbacked.write(Confirmed(email: email, owner: owner), confirmedFile, in: folder)
    }

    /*
     * The email a drive opened before the server answers shows for `session`: the one the server last confirmed for that
     * account, while the session was last said to be good; else none. Never another account's (a sign-in from Files to
     * another account that is followed before its check answers).
     */
    public static func placeholder(for session: SharedKeychain.Session, verdict: SessionVerdict?, in folder: URL? = nil) -> String {
        guard verdict == .good, let kept = Unbacked.read(Confirmed.self, confirmedFile, in: folder), kept.owner == AccountOwner(session) else { return "" }
        return kept.email
    }
}

/*
 * Plaintext a temporary folder can be left holding, which iOS empties when it likes rather
 * than when the app would, and never puts in a backup. Run at launch of the app and of the Files extension, before
 * anything new is written there, so nothing found belongs to work in flight:
 * - always removed: a recovery kit a share sheet never finished with (the phrase in plain
 *   text), uploads staged from a picker or the camera (`<uuid>/<name>`, `picked-*`) that a
 *   name prompt or a quit left behind, and the working folders of a copy (`copy-*`) or a
 *   save from a link (`save-*`);
 * - removed at the app's launch (`launched`): files opened (`opened/`) or fetched through a link (`links/`), which go as they are closed
 *   (`CopyUse`). A kept file is sealed, and a copy of it is not;
 * - removed after a day: files opened by an extension, and the
 *   Files extension's decrypted downloads and their partials (`downloads/`), each
 *   `<node>/<version>/<file>`, which a reopen within the day reuses; a family folder's opened
 *   copies are `opened/family/<workspace>/<node>/<version>/<file>` (`openedFolder`). So does a sealed part (`part-`) whose
 *   upload was cut off: another location's extension in this process may be sending one now.
 */
public enum TemporaryCopies {
    static let maxAge: TimeInterval = 24 * 3600

    static let alwaysPrefixes = ["kit-", "picked-", "copy-", "save-"]
    /* A sealed part on its way to the store (Vault.uploadOnce), which deletes it. */
    static let partPrefix = "part-"
    static let cachedFolders = ["opened", "links", "downloads"]

    /* The Finder extension's downloads that were cut off, older than a day, in the shared folder where a Mac keeps them. */
    public static func sweepDownloads(now: Date = Date()) {
        let files = FileManager.default
        for node in (try? files.contentsOfDirectory(at: Unbacked.downloads, includingPropertiesForKeys: nil)) ?? [] {
            let versions = (try? files.contentsOfDirectory(at: node, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
            var kept = versions.count
            for version in versions {
                let touched = (try? version.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
                if now.timeIntervalSince(touched) > maxAge, (try? files.removeItem(at: version)) != nil { kept -= 1 }
            }
            if kept == 0 { try? files.removeItem(at: node) }
        }
    }

    /*
     * The app was locked: every readable copy a file was opened from goes, but one another app is being handed just now, which goes
     * as that ends, and nobody has or joins one from before. What a camera, a picker or a run of the tools has on its way
     * stays: that is theirs to end.
     */
    static func dropCached(in temporary: URL = AppGroup.temporary) {
        let stopped = forgetLock.withLock { cachedFolders.map { ReadableCopy.drop(temporary.appendingPathComponent($0, isDirectory: true)) } }
        for stop in stopped { stop() }
        let under = (try? FileManager.default.contentsOfDirectory(atPath: temporary.path)) ?? []
        for name in under where name.hasPrefix("copy-") { try? FileManager.default.removeItem(at: temporary.appendingPathComponent(name, isDirectory: true)) }
    }

    public static func sweep(in temporary: URL = AppGroup.temporary, launched: Bool = false, now: Date = Date()) {
        let files = FileManager.default
        func contents(_ url: URL) -> [URL] {
            (try? files.contentsOfDirectory(at: url, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        }
        func old(_ url: URL) -> Bool {
            let touched = (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
            return now.timeIntervalSince(touched) > maxAge
        }
        for entry in contents(temporary) {
            let name = entry.lastPathComponent
            if alwaysPrefixes.contains(where: name.hasPrefix) || UUID(uuidString: name) != nil {
                try? files.removeItem(at: entry)
                continue
            }
            if name.hasPrefix(partPrefix), old(entry) {
                try? files.removeItem(at: entry)
                continue
            }
            guard cachedFolders.contains(name) else { continue }
            if launched, ["opened", "links"].contains(name) {
                try? files.removeItem(at: entry)
                continue
            }
            // <folder>/<node>/<version>/<file>: a version's folder is as old as the copy in it.
            func sweepNodes(_ folder: URL) {
                for node in contents(folder) {
                    for version in contents(node) where old(version) { try? files.removeItem(at: version) }
                    if contents(node).isEmpty { try? files.removeItem(at: node) }
                }
            }
            for node in contents(entry) {
                // opened/family/<workspace>/<node>/<version>/<file> and opened/share/<workspace>/...: the same, a workspace at a
                // time; opened/own/<node>/<version>/<file>: as any folder of nodes.
                if name == "opened", [familyFolder, shareFolder].contains(node.lastPathComponent) {
                    for workspace in contents(node) {
                        sweepNodes(workspace)
                        if contents(workspace).isEmpty { try? files.removeItem(at: workspace) }
                    }
                    continue
                }
                if name == "opened", node.lastPathComponent == ownFolder {
                    sweepNodes(node)
                    continue
                }
                for version in contents(node) where old(version) { try? files.removeItem(at: version) }
                if contents(node).isEmpty { try? files.removeItem(at: node) }
            }
        }
    }

    /*
     * Where an opened copy of an item goes: `opened/<item>/<version>/`, and a family folder's item
     * under its workspace, `opened/family/<workspace>/<item>/<version>/`, so forgetting the family
     * removes every copy of it whatever this session listed. Nil for a family workspace id that
     * isn't a UUID: no copy is made where it couldn't be found again.
     */
    /*
     * `shareWorkspace`: a received share's item, under `opened/share/<workspace>/<item>/<version>/`, so
     * proving that workspace a family's removes every copy of it, after a relaunch too. This account's
     * own items go under `opened/own/<item>/<version>/`; anything left flat (`opened/<item>`) is an
     * earlier version's copy, and goes when a vault starts (dropFlatCopies).
     */
    public static func openedFolder(itemId: String, version: String, familyWorkspace: String?, shareWorkspace: String? = nil,
                                    in temporary: URL = AppGroup.temporary) -> URL? {
        let opened = temporary.appendingPathComponent("opened", isDirectory: true)
        if let workspaceId = familyWorkspace ?? shareWorkspace {
            guard let workspace = UUID(uuidString: workspaceId) else { return nil }
            return opened.appendingPathComponent(familyWorkspace != nil ? familyFolder : shareFolder, isDirectory: true)
                .appendingPathComponent(workspace.uuidString.lowercased(), isDirectory: true)
                .appendingPathComponent(itemId, isDirectory: true).appendingPathComponent(version, isDirectory: true)
        }
        return opened.appendingPathComponent(ownFolder, isDirectory: true).appendingPathComponent(itemId, isDirectory: true)
            .appendingPathComponent(version, isDirectory: true)
    }

    /* `opened/share/`: received shares' copies by workspace; `opened/own/`: this account's own items' copies. */
    static let shareFolder = "share"
    static let ownFolder = "own"

    /*
     * Every copy opened from these workspaces' items as a received share's (a workspace proven a
     * family's, or let go of): the whole `opened/share/<workspace>` folder, under the copies' lock.
     * Nothing once `session` ended: the copies there now may be the next session's.
     */
    public static func forgetShareWorkspaces(_ workspaces: Set<String>, in temporary: URL = AppGroup.temporary, session: CopySession? = nil) {
        let shares = temporary.appendingPathComponent("opened", isDirectory: true).appendingPathComponent(shareFolder, isDirectory: true)
        forgetLock.withLock {
            if let session, !session.open { return }
            for id in workspaces {
                guard let workspace = UUID(uuidString: id) else { continue }
                try? FileManager.default.removeItem(at: shares.appendingPathComponent(workspace.uuidString.lowercased(), isDirectory: true))
            }
        }
    }

    /* The received shares' items with an opened copy here: `opened/share/<workspace>/<item>`. */
    public static func shareCopies(in temporary: URL = AppGroup.temporary) -> Set<NodeRef> {
        Set(shareCopyFolders(in: temporary).keys)
    }

    /* Every opened copy of these items, gone (their share ended); of nothing else in their workspaces, and nothing once `session` ended. */
    public static func forgetShareCopies(_ items: Set<NodeRef>, in temporary: URL = AppGroup.temporary, session: CopySession? = nil) {
        guard !items.isEmpty else { return }
        forgetLock.withLock {
            if let session, !session.open { return }
            for (item, folder) in shareCopyFolders(in: temporary) where items.contains(item) { try? FileManager.default.removeItem(at: folder) }
        }
    }

    private static func shareCopyFolders(in temporary: URL) -> [NodeRef: URL] {
        func inside(_ folder: URL) -> [URL] { (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? [] }
        let shares = temporary.appendingPathComponent("opened", isDirectory: true).appendingPathComponent(shareFolder, isDirectory: true)
        var found: [NodeRef: URL] = [:]
        for workspace in inside(shares) {
            for item in inside(workspace) { found[NodeRef(workspaceId: workspace.lastPathComponent, nodeId: item.lastPathComponent)] = item }
        }
        return found
    }

    /*
     * Copies an earlier version left flat (`opened/<item>`): which workspace they came from isn't
     * known, so a share's can't be told from this account's own; all go when a vault starts, which
     * only costs a download again.
     */
    public static func dropFlatCopies(in temporary: URL = AppGroup.temporary) {
        let opened = temporary.appendingPathComponent("opened", isDirectory: true)
        forgetLock.withLock {
            for entry in (try? FileManager.default.contentsOfDirectory(at: opened, includingPropertiesForKeys: nil)) ?? []
                where UUID(uuidString: entry.lastPathComponent) != nil {
                try? FileManager.default.removeItem(at: entry)
            }
        }
    }

    /*
     * Every opened copy of these family folders, gone (a family forgotten on this phone): ids that
     * aren't UUIDs name none. Under the lock every family copy's writes take (`FamilyCopyGate`), and
     * each folder's forget generation moves: a download begun before never writes after.
     */
    /* True when it ran; false, and nothing deleted, when `session` ended. */
    @discardableResult
    public static func forgetFamily(_ workspaces: [String], in temporary: URL = AppGroup.temporary, session: CopySession? = nil) -> Bool {
        let family = temporary.appendingPathComponent("opened", isDirectory: true).appendingPathComponent(familyFolder, isDirectory: true)
        let forgot = forgetLock.withLock { () -> Bool in
            // An ended session's cleanup touches nothing: the copies there now may be the next session's.
            if let session, !session.open { return false }
            for id in workspaces {
                guard let workspace = UUID(uuidString: id) else { continue }
                let key = workspace.uuidString.lowercased()
                forgotten[key, default: 0] += 1
                try? FileManager.default.removeItem(at: family.appendingPathComponent(key, isDirectory: true))
            }
            return true
        }
        // A zip of those folders open in the viewer closes too, even one nothing is reading.
        if forgot { ArchiveSessions.closeFamily(workspaces, session: session) }
        return forgot
    }

    /*
     * The allowlist sweep: every family copy folder (`opened/family/<workspace>`) whose workspace
     * isn't in `keeping` goes, its forget generation moved first so no download of it writes after.
     * Under the copies' lock, and never from an ended session. Copies go whatever any record
     * remembers; an empty `keeping` (a cold start) deletes them all, which only costs a download.
     * Copies only, never an open zip: the allowlist is the families proven since this sync began
     * (empty as it starts), so a zip of a family not proven again yet would close for nothing.
     * Every revocation closes zips through `forgetFamily` before it sweeps: a refusal or a fork
     * (FamilySync.forgetOpened), a wipe, a folder the family stopped listing, an unreadable record.
     */
    @discardableResult
    public static func sweepFamily(keeping: Set<String>, in temporary: URL = AppGroup.temporary, session: CopySession? = nil) -> Bool {
        let family = temporary.appendingPathComponent("opened", isDirectory: true).appendingPathComponent(familyFolder, isDirectory: true)
        let kept = Set(keeping.map { $0.lowercased() })
        return forgetLock.withLock {
            if let session, !session.open { return false }
            for folder in (try? FileManager.default.contentsOfDirectory(at: family, includingPropertiesForKeys: nil)) ?? [] {
                let workspace = folder.lastPathComponent.lowercased()
                if kept.contains(workspace) { continue }
                forgotten[workspace, default: 0] += 1
                try? FileManager.default.removeItem(at: folder)
            }
            return true
        }
    }

    static let forgetLock = NSLock()
    nonisolated(unsafe) static var forgotten: [String: UInt64] = [:]

    /* These folders' forget generation moved, for a caller holding the copies' lock: nothing begun of them before is kept after. */
    static func letGo(_ workspaces: Set<String>) {
        for id in workspaces { forgotten[id.lowercased(), default: 0] += 1 }
    }

    /*
     * A copy about to be made of an item, kept to the account's session now and, for a family
     * folder's, the family's forget generation (FamilyCopyGate). Taken before anything is awaited
     * for it (the version, its address), so a session that ends meanwhile is seen.
     */
    public static func copyGate(familyWorkspace: String?, account: CopyEpoch = .process) -> FamilyCopyGate {
        copyGate(familyWorkspace: familyWorkspace, session: session(account))
    }

    /* The same, kept to `session` (a vault's own, Vault.copyGate): refused from the start once that session ended. */
    public static func copyGate(familyWorkspace: String?, session: CopySession) -> FamilyCopyGate {
        forgetLock.withLock {
            let account = session.account
            let epoch = session.epoch
            guard let familyWorkspace, let workspace = UUID(uuidString: familyWorkspace) else {
                return FamilyCopyGate(workspace: nil, generation: 0, account: account, epoch: epoch)
            }
            let key = workspace.uuidString.lowercased()
            return FamilyCopyGate(workspace: key, generation: forgotten[key, default: 0], account: account, epoch: epoch)
        }
    }

    /*
     * The account's session ended (sign-out, deletion, a removal, a lost session, another account in):
     * under the lock every copy's writes take, so a download begun before, family or personal, never
     * writes again, even one still waiting on its address. Before anything is wiped. `locked`: the app lock closed what was open, and
     * the account stays signed in.
     */
    public static func endAccount(_ account: CopyEpoch = .process, locked: Bool = false) {
        forgetLock.withLock {
            account.value &+= 1
            if !locked { account.signIn &+= 1 }
        }
    }

    /*
     * An extension about to answer for `session`: when it replaces the session this process served
     * before (a new token for the same account included: a sign-in again, a password change), that
     * session ends here, so nothing begun under it (a sync's late let-go, a download) acts for the new one.
     */
    /*
     * Follows `session` only while it is the one stored (`current`, read under the copies' lock): an
     * observation a call made before another followed a newer token is stale and moves nothing, so the
     * epoch only ever moves forward to the session stored now. False for a stale one.
     */
    @discardableResult
    public static func follow(_ session: SharedKeychain.Session, account: CopyEpoch = .process, current: () -> SharedKeychain.Session?) -> Bool {
        forgetLock.withLock {
            guard current() == session else { return false }
            if let followed = account.followed, followed != session {
                account.value &+= 1
                account.signIn &+= 1
            }
            account.followed = session
            return true
        }
    }

    /* The session open now, for cleanup and record writes that must do nothing once it ends (CopySession). */
    public static func session(_ account: CopyEpoch = .process) -> CopySession {
        forgetLock.withLock { CopySession(account: account, epoch: account.value, signIn: account.signIn) }
    }

    /* `opened/family/`: family folders' copies by workspace; never an item id (those are UUIDs). */
    static let familyFolder = "family"

    static let ownerMarker = "account-owner"

    /*
     * This process's temporary folder holds decrypted copies (opened files, Files' downloads not
     * moved into place yet) and records whose they are. Another account in, or nobody: all of it
     * goes before anything is answered, so one account's copies are never served to the next.
     * Each process runs it for its own folder: the app at sign-in, the Files extension whenever
     * the account it serves changes. A marker an older version wrote (a bare user id) is no owner.
     */
    public static func claim(_ owner: AccountOwner?, in temporary: URL = AppGroup.temporary, account: CopyEpoch = .process) {
        let files = FileManager.default
        let marker = temporary.appendingPathComponent(ownerMarker)
        let recorded = (try? Data(contentsOf: marker)).flatMap { try? JSONDecoder().decode(AccountOwner.self, from: $0) }
        if let owner, recorded == owner { return }
        // A download the last account began writes nothing into the folder emptied here.
        endAccount(account)
        for item in (try? files.contentsOfDirectory(at: temporary, includingPropertiesForKeys: nil)) ?? [] {
            try? files.removeItem(at: item)
        }
        guard let owner, let data = try? JSONEncoder().encode(owner) else { return }
        try? files.createDirectory(at: temporary, withIntermediateDirectories: true)
        try? data.write(to: marker, options: .atomic)
    }
}

/*
 * Which session of the account a copy belongs to: moved under the copies' lock whenever the
 * session ends (TemporaryCopies.endAccount). The process's own in the app, a test's own in a test.
 */
public final class CopyEpoch: @unchecked Sendable {
    public static let process = CopyEpoch()
    /* Read and moved only under TemporaryCopies.forgetLock. */
    var value: UInt64 = 0
    /* Moved with it, but not by the app lock, which signs nobody out. */
    var signIn: UInt64 = 0 { didSet { (endsLeft, listsEnded) = ([:], [:]) } }
    /* The families' ends that aren't finished and whose note the phone wouldn't write, by that note's file, for as long as the session lasts (`FamilyRecords.noteEnd`). Under the same lock. */
    var endsLeft: [String: FamilyRecords.EndLeft] = [:]
    /* The folders of families that ended, with their family, until it is accepted again: nothing is owed their lists (`FamilySharesPending.end`). Under the same lock. */
    var listsEnded: [String: String] = [:]
    /* The families that ended, for the screens: over a lock, which ends no session. */
    let familyEnds = FamilyEnds()
    /* The session this epoch serves now, as an extension last admitted it (`TemporaryCopies.follow`); under the same lock. */
    var followed: SharedKeychain.Session?
    public init() {}
}

/*
 * A session of the account, as cleanup and record writes are kept to it: a sync of an ended
 * session (its task can't be cancelled, and it may answer late) deletes no copy or record and
 * writes no record, since the ones there now may be the next session's. Checked under the
 * copies' lock, which a session's end takes.
 */
public struct CopySession: Sendable {
    let account: CopyEpoch
    let epoch: UInt64
    let signIn: UInt64

    /* Whether the session still stands; read under TemporaryCopies.forgetLock. */
    var open: Bool { account.value == epoch }

    /* Whether the session still stands, taking the copies' lock. */
    public var stands: Bool { TemporaryCopies.forgetLock.withLock { open } }

    /* `body` under the copies' lock while the session stands; nil, and nothing done, once it ended. */
    func whileOpen<T>(_ body: () throws -> T) rethrows -> T? {
        try TemporaryCopies.forgetLock.withLock { open ? try body() : nil }
    }

    /* `body` under the same lock while the account stays signed in, over the app lock too. */
    func whileSignedIn(_ body: () -> Void) {
        TemporaryCopies.forgetLock.withLock { if account.signIn == signIn { body() } }
    }
}

/*
 * An item's plaintext copy, kept to the session it was begun in and, for a family item, the
 * family it was begun under: making its folder, writing each chunk and moving it into place run
 * under the lock a sign-out and forgetting a family move under, and only while neither happened
 * since, so a wipe that lands mid-download leaves nothing behind and nothing is handed on.
 */
public struct FamilyCopyGate: Sendable {
    let workspace: String?
    let generation: UInt64
    let account: CopyEpoch
    let epoch: UInt64
    /* The session it is made under (Vault.copyGate): out, or suspended, nothing more of it is written, whoever heard so. */
    var session: SharedKeychain.Session? = nil
    /* The copy that is written: once it is over nothing more of it is, and its folder never made again. */
    var copy: ReadableCopy? = nil

    /* `body` under the copies' lock, while the session and the family stand; refused when either ended since. */
    public func perform<T>(_ body: () throws -> T) throws -> T {
        let out = isOut
        return try TemporaryCopies.forgetLock.withLock {
            try checkLocked(out: out)
            return try body()
        }
    }

    /* Read before the copies' lock is taken: it lists a folder, and every copy on the phone waits for that lock. */
    var isOut: Bool { session.map(SessionVerdicts.isOut) ?? false }

    /* `check()` for a caller holding the copies' lock already (ArchiveSessions' registry): NSLock doesn't nest. `out`: `isOut`, read before it was taken. */
    func checkLocked(out: Bool) throws {
        guard account.value == epoch else { throw CancellationError() }
        try copy?.checkLocked()
        if out, let session { throw DriveAPIError.notAuthenticated(session: session.tag) }
        if let workspace, TemporaryCopies.forgotten[workspace, default: 0] != generation { throw FamilyFailure(message: FamilyWords.openAgain) }
    }

    /* Whether the copy may still be handed on: throws when its family was forgotten since. */
    public func check() throws { try perform {} }
}
