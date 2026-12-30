import Foundation
import HushOSCore

/*
 * Kept files as they lie on this phone, sealed (docs/phone-lock-design.md, section 3): `kept/kept-key`, `kept/list`, `kept/going`
 * while something is being deleted, and for each file an `object` and a `card` in a folder of its drive, item and version. The core seals and opens; this reads, writes,
 * and decides what may be deleted. Android's twin is data/drive/KeptStore.kt: what one does, the other does.
 *
 * Every question has three answers: there, not there, can't tell. Only "not there" lets anything be begun anew, and nothing is
 * deleted on "can't tell".
 */
enum KeptPresence<T> {
    case there(T)
    case none
    case cannotTell(KeptDoubt)
}

enum KeptDoubt: Error, Equatable {
    /* A later HushOS wrote it. */
    case newer
    /* The core refused its bytes. */
    case damaged
    /* The account key was changed since: the settings key's envelope is to be asked of the server. */
    case needsSettingsKey
    /* No key or list, and yet there are cards. */
    case missing
    /* The disk didn't answer, or the lock wasn't had: asked again later, never taken for damage. */
    case unreadable
}

/* Said beside a file that couldn't be kept. */
extension KeptDoubt: LocalizedError {
    var errorDescription: String? { self == .newer ? "Update HushOS to keep files here." : "This phone couldn’t save the copy. Try again." }
}

/* One kept version: the family it is kept as (none for this account's own and a share's), its drive, item and version. Ids alone, lowercase. */
struct KeptPlace: Codable, Hashable, Sendable {
    let groupId: String?
    let workspaceId: String
    let nodeId: String
    let versionId: String

    /* Nil for an id that isn't one: a server picks them, and one that were a path would reach another copy. */
    init?(workspace: String, node: String, version: String, family: String? = nil) {
        guard ([workspace, node, version] + (family.map { [$0] } ?? [])).allSatisfy({ UUID(uuidString: $0) != nil }) else { return nil }
        (groupId, workspaceId, nodeId, versionId) = (family?.lowercased(), workspace.lowercased(), node.lowercased(), version.lowercased())
    }

    init?(_ entry: Offline.Entry) {
        guard let workspace = entry.workspaceId else { return nil }
        self.init(workspace: workspace, node: entry.id, version: entry.versionId, family: entry.groupId)
    }

    /* `going` is in clear: what is read from it is held to the same rule. */
    init(from decoder: any Decoder) throws {
        let all = try decoder.container(keyedBy: CodingKeys.self)
        guard let place = KeptPlace(workspace: try all.decode(String.self, forKey: .workspaceId), node: try all.decode(String.self, forKey: .nodeId),
                                    version: try all.decode(String.self, forKey: .versionId), family: try all.decodeIfPresent(String.self, forKey: .groupId))
        else { throw KeptDoubt.damaged }
        self = place
    }

    init?(_ item: Opened, family groupId: String?) {
        guard let version = item.node.currentVersion else { return nil }
        self.init(workspace: item.node.workspaceId, node: item.id, version: version.id, family: groupId)
    }

    /* The item, whichever version: what tells two entries or two folders apart. */
    struct Item: Hashable { let groupId: String?, workspaceId: String, nodeId: String }
    var item: Item { Item(groupId: groupId, workspaceId: workspaceId, nodeId: nodeId) }
    static func item(of entry: Offline.Entry) -> Item? {
        entry.workspaceId.map { Item(groupId: entry.groupId?.lowercased(), workspaceId: $0.lowercased(), nodeId: entry.id.lowercased()) }
    }

    /* Whether `entry` is this item's: one kept before its drive was recorded is, as everywhere (Offline.KeptID.isSame). */
    func names(_ entry: Offline.Entry) -> Bool {
        KeptPlace.item(of: entry).map { $0 == item } ?? (groupId == nil && entry.groupId == nil && nodeId == entry.id.lowercased())
    }

    var core: CopyPlace { CopyPlace(workspaceId: workspaceId, nodeId: nodeId, versionId: versionId) }
}

/* What the sealed list holds. */
struct KeptList: Codable, Equatable {
    /* To be raised with every field added: a build that doesn't know the field would write the list again without it. */
    static let version = 1
    struct Version: Decodable { let version: Int }

    var version = Self.version
    var entries: [Offline.Entry] = []
    var folders: [Offline.KeptFolder] = []
    var failures: [String: Offline.KeepFailure] = [:]
}

struct KeptStore {
    let userId: String
    /*
     * Runs what it is given while the account is still this phone's (`CopySession.whileOpen`), and says whether it did: a job or
     * a start that outlives a sign-out writes and deletes nothing, since what is there by then may be the next account's.
     */
    var within: (() throws -> Void) throws -> Bool = { try $0(); return true }
    /* Tests: called before each thing done to the disk, by name. One that throws leaves the disk as a stop there would. */
    var step: (String) throws -> Void = { _ in }
    /* What the phone has left; nil when it doesn't say. */
    var room: () -> Int64? = KeptStore.free

    static let key = "kept-key", list = "list", going = "going", object = "object", card = "card", part = ".part"
    /* A file being sealed here (`seal`): its key is nowhere but in memory, so nothing goes on from what a stop left of it. */
    static let sealing = "object-here.part"

    /*
     * How long an object that didn't come down whole is kept, from the last byte written to it, so that its keep goes on where it
     * was cut off, however late: a phone may be without Wi-Fi for weeks. It takes room nobody sees, so not for ever, and only a
     * day where the phone has little left: a keep that is still going on has written to it since.
     */
    static let partLife: TimeInterval = 30 * 86_400, partLifeFull: TimeInterval = 86_400
    static let littleRoom: Int64 = 1 << 30

    static func free() -> Int64? {
        let wanted = try? root().resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]).volumeAvailableCapacityForImportantUsage
        if let wanted, wanted > 0 { return wanted }
        return (try? FileManager.default.attributesOfFileSystem(forPath: root().path)[.systemFreeSize] as? NSNumber)?.int64Value
    }

    private static func isPart(_ name: String) -> Bool { name.hasPrefix(object) && name.hasSuffix(part) }

    /*
     * How many pieces of an object that is coming down are here to go on from. The last of them has to open: a stop may leave a
     * length on the disk without the bytes. The rest is read once it is whole (`place`). The object's last piece has the
     * thumbnail behind it, so it is here only when nothing is missing.
     */
    static func pieces(_ part: URL, _ content: Content) throws -> UInt64 {
        let layout = try contentLayout(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes)
        let source = try KeptFileSource(part)
        var pieces = source.size() == layout.ciphertextSize ? layout.chunkCount
            : min(source.size() / (layout.chunkBytes + layout.tagBytes), layout.chunkCount - 1)
        while pieces > 0 {
            let range = try chunkRange(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes, index: pieces - 1)
            do {
                _ = try chunkDecrypt(content: content, index: pieces - 1, ciphertext: try source.readAt(offset: range.start, length: range.end - range.start + 1))
                return pieces
            } catch CoreError.Sealed { pieces -= 1 }
        }
        return 0
    }

    static func root() -> URL {
        (Offline.home ?? AppGroup.container ?? AppGroup.temporary).appendingPathComponent("kept", isDirectory: true)
    }

    private var root: URL { Self.root() }

    /* Whether anything was ever sealed here: there is a kept key. */
    static func isBegun() -> Bool { FileManager.default.fileExists(atPath: root().appendingPathComponent(key).path) }

    /* Everything kept as a family's, or of one folder of it; nil for an id that isn't one. */
    static func folder(family groupId: String, workspace: String?) -> URL? {
        guard ([groupId] + (workspace.map { [$0] } ?? [])).allSatisfy({ UUID(uuidString: $0) != nil }) else { return nil }
        let family = root().appendingPathComponent("family", isDirectory: true).appendingPathComponent(groupId.lowercased(), isDirectory: true)
        return workspace.map { family.appendingPathComponent($0.lowercased(), isDirectory: true) } ?? family
    }

    func folder(_ place: KeptPlace) -> URL {
        let drive = place.groupId.map { root.appendingPathComponent("family", isDirectory: true).appendingPathComponent($0, isDirectory: true) }
            ?? root.appendingPathComponent("drives", isDirectory: true)
        return drive.appendingPathComponent(place.workspaceId, isDirectory: true).appendingPathComponent(place.nodeId, isDirectory: true)
            .appendingPathComponent(place.versionId, isDirectory: true)
    }

    // MARK: The kept key

    /* The kept key, without a connection. `none`: neither it nor a card is here, and one may be made (`makeKey`). */
    func openKey(accountKey: Data) -> KeptPresence<KeptFileKey> {
        switch read(root.appendingPathComponent(Self.key)) {
        case .cannotTell(let doubt): return .cannotTell(doubt)
        case .none: return hasCards() ? .cannotTell(.missing) : .none
        case .there(let file):
            do {
                switch try keptFileKeyOpen(userId: userId, accountKey: accountKey, file: file) {
                case .opened(let key): return .there(key)
                case .needsSettingsKey: return .cannotTell(.needsSettingsKey)
                case .doesNotOpen: return .cannotTell(.damaged)
                case .newer: return .cannotTell(.newer)
                }
            } catch { return .cannotTell(.damaged) }
        }
    }

    /*
     * The kept key, made where there is none: `served` is the settings key's envelope as the server has just given it, never the
     * one this process holds. The app and its extensions can both find none, so it looks again under the lock. One that doesn't
     * open is replaced only once the last card is gone.
     */
    func makeKey(accountKey: Data, served: SettingsKeyEnvelope) throws -> KeptFileKey {
        try locked {
            switch openKey(accountKey: accountKey) {
            case .there(let key): return key
            case .none: break
            case .cannotTell(.damaged) where !hasCards(): break
            case .cannotTell(let doubt): throw doubt
            }
            let made = try keptFileKeyCreate(userId: userId, accountKey: accountKey, settingsKey: served)
            return try store(made.file, accountKey: accountKey)
        }
    }

    /* The same key with the settings key's envelope as it is now, after `needsSettingsKey` and when this phone changes the account key. */
    func renewKey(accountKey: Data, served: SettingsKeyEnvelope) throws -> KeptFileKey {
        try locked {
            switch read(root.appendingPathComponent(Self.key)) {
            case .none: throw KeptDoubt.missing
            case .cannotTell(let doubt): throw doubt
            case .there(let file):
                switch try keptFileKeyRenew(userId: userId, accountKey: accountKey, settingsKey: served, file: file) {
                case .renewed(let sealed): return try store(sealed.file, accountKey: accountKey)
                // As one that doesn't open at all (`makeKey`): with the last card gone it opened nothing any more.
                case .doesNotOpen where !hasCards():
                    return try store(try keptFileKeyCreate(userId: userId, accountKey: accountKey, settingsKey: served).file, accountKey: accountKey)
                case .doesNotOpen: throw KeptDoubt.damaged
                case .newer: throw KeptDoubt.newer
                }
            }
        }
    }

    /* Nothing is sealed under a key that hasn't come back from the disk. */
    private func store(_ file: Data, accountKey: Data) throws -> KeptFileKey {
        try write(file, Self.key)
        guard case .there(let key) = openKey(accountKey: accountKey) else { throw KeptDoubt.unreadable }
        return key
    }

    // MARK: The list

    func openList(_ key: KeptFileKey) -> KeptPresence<KeptList> {
        switch read(root.appendingPathComponent(Self.list)) {
        case .cannotTell(let doubt): return .cannotTell(doubt)
        // An empty list is begun only where there is no card either; otherwise `recover` puts it together again.
        case .none: return hasCards() ? .cannotTell(.missing) : .none
        case .there(let sealed):
            do {
                switch try key.openList(sealed: sealed) {
                case .opened(let contents):
                    guard try JSONDecoder().decode(KeptList.Version.self, from: contents).version <= KeptList.version else { return .cannotTell(.newer) }
                    return .there(try JSONDecoder().decode(KeptList.self, from: contents))
                case .newer: return .cannotTell(.newer)
                }
            } catch { return .cannotTell(.damaged) }
        }
    }

    /* The list to go on from: refused wherever writing one would lose what is there. */
    private func current(_ key: KeptFileKey) throws -> KeptList {
        switch openList(key) {
        case .there(let list): return list
        case .none: return KeptList()
        // As the key: once the last card is gone there is nothing it could still say.
        case .cannotTell(.damaged) where !hasCards(): return KeptList()
        case .cannotTell(let doubt): throw doubt
        }
    }

    private func save(_ list: KeptList, _ key: KeptFileKey) throws { try write(try key.sealList(contents: try JSONEncoder().encode(list)), Self.list) }

    /* One change of the list, read and written under the lock. */
    func change<T>(_ key: KeptFileKey, _ body: (inout KeptList) throws -> T) throws -> T { try locked { try edit(key, body) } }

    private func edit<T>(_ key: KeptFileKey, _ body: (inout KeptList) throws -> T) throws -> T {
        let before = try current(key)
        var list = before
        let result = try body(&list)
        if list != before { try save(list, key) }
        return result
    }

    /*
     * The lists in clear (`old`, nil for none) go into the sealed one, and only then away (`drop`). There is no sealed list
     * before this, so one that is there holds them: what was removed from it since never comes back out of them. One that can't
     * be told is `recover`'s, and they stay until it is.
     */
    func begin(_ key: KeptFileKey, old: () throws -> KeptList?, drop: () -> Void) throws {
        try locked {
            if case .none = openList(key) { try save(old() ?? KeptList(), key) }
            guard case .there = openList(key) else { return }
            try step("drop the old lists")
            drop()
        }
    }

    // MARK: One file

    /*
     * Where the object's bytes are written as they come. Its name says which object it is and how long, so what an earlier try
     * left is gone on from only where it is this very one: its pieces are the server's own, and fit no other.
     */
    private func part(_ place: KeptPlace, _ content: Content, here: Bool = false) throws -> URL {
        if here { return folder(place).appendingPathComponent(Self.sealing) }
        // The server picks it, and here it is part of a path.
        guard UUID(uuidString: content.objectId) != nil else { throw KeptDoubt.damaged }
        let size = try contentLayout(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes).ciphertextSize
        return folder(place).appendingPathComponent("\(Self.object)-\(content.objectId.lowercased())-\(size)\(Self.part)")
    }

    /*
     * The same, ready to be written to. What a download that isn't under way left of another version goes: nobody will ask for
     * the rest. Sealing (`here`) touches no other part than its own.
     */
    func partial(_ place: KeptPlace, _ content: Content, here: Bool = false, coming: (KeptPlace) -> Bool = KeptLists.isComing) throws -> URL {
        try locked {
            let part = try part(place, content, here: here)
            if !here {
                for version in try versions(of: place) where version == place || !coming(version) {
                    try dropParts(version) { $0 != part.lastPathComponent && $0 != Self.sealing }
                }
            }
            try makeFolder(folder(place))
            return part
        }
    }

    /*
     * What is left of a file whose keep was given up (`mine`): what had come down of it, and a version put in its place that the list
     * doesn't name. Never what is on its way in now: another keep of the same file, or its sealing. Nor the last whole copy of a
     * file the list has: a change of the list that failed (`record`) may have sent the version it names, and then this one is
     * what brings the file back, at the next keep or start. `readable`: whether an entry still to be sealed has its file.
     */
    func dropUnfinished(_ mine: (KeptPlace) -> Bool, _ key: KeptFileKey, coming: (KeptPlace) -> Bool, readable: (Offline.Entry) -> Bool) throws {
        try locked {
            // One that can't be told says nothing of what is kept: it throws, and nothing goes.
            let entries = try current(key).entries
            let places = try places().filter { mine($0) && !coming($0) }
            for place in places { try dropParts(place) }
            try send(places.filter(hasCard).filter { place in
                guard let entry = entries.first(where: place.names) else { return true }
                return try KeptPlace(entry) != place && !isLast(entry, key, readable)
            })
            try finish(key)
        }
    }

    /* Whether nothing is here of the version this entry names, or it is meant to go: any other whole one is the file's last. */
    private func isLast(_ entry: Offline.Entry, _ key: KeptFileKey, _ readable: (Offline.Entry) -> Bool) throws -> Bool {
        guard entry.sealed == true else { return !readable(entry) }
        guard let named = KeptPlace(entry), try !going().contains(named) else { return true }
        switch open(named, key) {
        case .none, .cannotTell(.damaged): return true
        default: return false
        }
    }

    private func dropParts(_ place: KeptPlace, _ which: (String) -> Bool = { _ in true }) throws {
        let folder = folder(place)
        for name in try Self.names(in: folder) where Self.isPart(name) && which(name) { try delete(folder.appendingPathComponent(name)) }
        try prune(folder)
    }

    struct Copy {
        let object: URL
        let card: CopyCard

        /*
         * The readers of a kept file are wiped at sign-out and at lock, as an archive's are: one that outlives them still holds
         * the file's content key in memory.
         */
        func reader(_ control: RunControl? = nil) throws -> VersionReader {
            try VersionReader.overFile(source: try KeptFileSource(object), content: card.content, control: control)
        }

        /* A file with nothing in it is sealed too, and its reader, asked for nothing, would open nothing. */
        func checkEmpty() throws {
            let content = card.content
            guard content.plaintextSize == 0 else { return }
            let range = try chunkRange(suite: content.suite, plaintextSize: 0, thumbnailBytes: content.thumbnailBytes, index: 0)
            _ = try chunkDecrypt(content: content, index: 0, ciphertext: try KeptFileSource(object).readAt(offset: range.start, length: range.end - range.start + 1))
        }
    }

    /*
     * A kept file by its card: the object is there, whole by its length, and its first and last piece open. `none`: no card,
     * so nothing is kept there. Damage in the middle is found where it is read (`whole`, or the reader).
     */
    func open(_ place: KeptPlace, _ key: KeptFileKey) -> KeptPresence<Copy> {
        let folder = folder(place)
        switch read(folder.appendingPathComponent(Self.card)) {
        case .none: return .none
        case .cannotTell(let doubt): return .cannotTell(doubt)
        case .there(let sealed):
            let card: CopyCard
            do {
                switch try key.openCard(place: place.core, sealed: sealed) {
                case .newer: return .cannotTell(.newer)
                case .opened(let opened): card = opened
                }
            } catch { return .cannotTell(.damaged) }
            let copy = Copy(object: folder.appendingPathComponent(Self.object), card: card)
            switch exists(copy.object) {
            case .none: return .cannotTell(.damaged)
            case .cannotTell(let doubt): return .cannotTell(doubt)
            case .there: break
            }
            do {
                let reader = try copy.reader()
                _ = try reader.readAt(offset: 0, length: 1)
                if reader.size() > 1 { _ = try reader.readAt(offset: reader.size() - 1, length: 1) }
                try copy.checkEmpty()
                return .there(copy)
            } catch CoreError.Sealed {
                return .cannotTell(.damaged)
            } catch {
                // The core says "sealed" only of bytes that are wrong: this is a read that failed.
                return .cannotTell(.unreadable)
            }
        }
    }

    /*
     * A version held open for the Files app (`KeptObject`), by its card alone: the list may be long, and `open` reads whole pieces
     * of 8 MB, where an extension has 20 MB for everything. Nil on any doubt: no card or none that opens, one meant to go, an
     * object of another length than its card says. For a caller that holds the locks.
     */
    func held(_ place: KeptPlace, _ key: KeptFileKey) -> (card: CopyCard, object: KeptFileSource)? {
        let folder = folder(place)
        guard let going = try? going(), !going.contains(place), case .there(let sealed) = read(folder.appendingPathComponent(Self.card)),
              case .opened(let card)? = try? key.openCard(place: place.core, sealed: sealed),
              let object = try? KeptFileSource(folder.appendingPathComponent(Self.object)) else { return nil }
        let content = card.content
        let layout = try? contentLayout(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes)
        return object.size() == layout?.ciphertextSize ? (card, object) : nil
    }

    /*
     * The card of a version that is here, sealed again as `change` leaves it (its item's new name); false where that is nothing.
     * Its date stays, which a start and a keep tell the newer of two versions by (`made`). A stop leaves the old card or the new
     * one, whole. What the object opens with never changes here. Throws where the card is there and can't be read, now or at all.
     */
    func renew(_ place: KeptPlace, _ key: KeptFileKey, _ change: (inout CopyCard) -> Bool) throws {
        try locked {
            let card = folder(place).appendingPathComponent(Self.card)
            guard try !going().contains(place) else { return }
            let sealed: Data
            switch read(card) {
            case .there(let there): sealed = there
            case .none: return
            case .cannotTell(let doubt): throw doubt
            }
            guard case .opened(var now) = try key.openCard(place: place.core, sealed: sealed) else { throw KeptDoubt.newer }
            let (content, here) = (now.content, now.sealedHere)
            guard change(&now) else { return }
            (now.content, now.sealedHere) = (content, here)
            var info = stat()
            guard stat(card.path, &info) == 0 else { throw KeptDoubt.unreadable }
            let made = folder(place).appendingPathComponent(Self.card + Self.part)
            try step("write card")
            do { try key.sealCard(place: place.core, card: now).write(to: made) } catch is CocoaError { throw KeptDoubt.unreadable }
            guard utimensat(AT_FDCWD, made.path, [info.st_mtimespec, info.st_mtimespec], 0) == 0 else { throw KeptDoubt.unreadable }
            try Self.flush(made)
            try move(made, card)
            try Self.flush(folder(place))
        }
    }

    /* Every piece opened, from the disk; and the thumbnail, which nothing on the phone could make up for later. */
    static func whole(_ copy: Copy, _ control: RunControl) throws {
        let reader = try copy.reader(control)
        var at: UInt64 = 0
        repeat {
            let piece = try reader.readAt(offset: at, length: 1 << 20)
            at += UInt64(piece.count)
            guard piece.count > 0 || at == reader.size() else { throw KeptDoubt.unreadable }
        } while at < reader.size()
        try copy.checkEmpty()
        let content = copy.card.content
        guard content.thumbnailBytes > 0 else { return }
        let range = try thumbnailRange(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes)
        _ = try thumbnailDecrypt(content: content, fetched: try KeptFileSource(copy.object).readAt(offset: range.start, length: range.end - range.start + 1))
    }

    /*
     * The object that came down (`partial`) and its card, put in their place. Flushed and read back whole before anything here
     * is touched, then renamed, the object first, so there is never a card without it. Not kept yet: that is `record`.
     *
     * A version already here gives way where it is the same object, whose bytes fit either card, wherever this stops. One
     * sealed as another object stays if it reads whole, and only gives way if it doesn't: between its removal and the renames
     * there would be nothing. One a later HushOS made stays.
     *
     * `check` throws where it may not be kept any more (its family was let go of while it came down). `reading`: what reads the
     * object back, `whole` unless there is something to compare it with.
     */
    func place(_ card: CopyCard, at place: KeptPlace, _ key: KeptFileKey, _ control: RunControl, reading: (Copy) throws -> Void = { _ in }, check: () throws -> Void = {}) throws -> Copy {
        let folder = folder(place)
        let made = try part(place, card.content, here: card.sealedHere)
        let sealed = try key.sealCard(place: place.core, card: card)
        try Self.flush(made)
        let copy = Copy(object: made, card: card)
        if card.sealedHere { try reading(copy) } else { try Self.whole(copy, control) }
        return try locked {
            try check()
            // Of this very version too, if its removal was cut short: that isn't this copy's any more.
            try finish(key)
            switch open(place, key) {
            case .there(let copy) where copy.card.content.objectId != card.content.objectId:
                do {
                    try Self.whole(copy, control)
                    try delete(made)
                    return copy
                } catch CoreError.Sealed { try clear(place) }
            case .there: break
            case .none: break
            case .cannotTell(.damaged): try clear(place)
            case .cannotTell(let doubt): throw doubt
            }
            // The list is there before the first card: a card with no list beside it says that one was lost.
            if KeptLists.sealed == nil { if case .there = openList(key) {} else { try save(try current(key), key) } }
            let cardMade = folder.appendingPathComponent(Self.card + Self.part)
            try step("write card")
            try sealed.write(to: cardMade)
            try Self.flush(cardMade)
            try move(made, folder.appendingPathComponent(Self.object))
            try move(cardMade, folder.appendingPathComponent(Self.card))
            try Self.flushFolders(folder, upTo: root)
            guard case .there(let copy) = open(place, key) else { throw KeptDoubt.unreadable }
            return copy
        }
    }

    /*
     * The file is kept: named in the list, and an older version of it goes. `change`: what else is said of it in the same write
     * (its failure cleared). Stopped before the list names it, the next start deletes the older one and finds this one by its card.
     */
    func record(_ entry: Offline.Entry, _ key: KeptFileKey, _ change: (inout KeptList) -> Void = { _ in }) throws {
        guard let place = KeptPlace(entry) else { throw KeptDoubt.damaged }
        try locked {
            try finish(key)
            switch open(place, key) {
            case .there: break
            case .none: throw KeptDoubt.missing
            case .cannotTell(let doubt): throw doubt
            }
            // One a later HushOS sealed isn't this version's to delete, nor is a newer one, put in its place and about to be recorded.
            // One of the same moment may be newer: it stays until the item's next keep.
            let at = try made(place)
            try send(try versions(of: place).filter { other in
                if case .cannotTell(.newer) = open(other, key) { return false }
                return try other != place && made(other) < at
            })
            try edit(key) { list in
                list.entries.removeAll(where: place.names)
                var entry = entry
                entry.sealed = true
                list.entries.append(entry)
                change(&list)
            }
            try finish(key)
        }
    }

    /* When its card was put there. */
    private func made(_ place: KeptPlace) throws -> Date { try written(folder(place).appendingPathComponent(Self.card)) ?? .distantPast }

    /* When a file was last written to; nil for one that isn't there. */
    private func written(_ url: URL) throws -> Date? {
        do { return try FileManager.default.attributesOfItem(atPath: url.path)[.modificationDate] as? Date } catch CocoaError.fileReadNoSuchFile { return nil } catch { throw KeptDoubt.unreadable }
    }

    /*
     * The person's own Remove: this file goes, whichever versions of it are here, without any of them having to open, and
     * without a key or a list that can be read. The list is then put right once it can be.
     */
    func remove(_ item: KeptPlace, _ key: KeptFileKey?) throws { try remove([item], key) }

    func remove(_ items: [KeptPlace], _ key: KeptFileKey?) throws {
        try locked {
            let all = try items.flatMap { try versions(of: $0) + [$0] }
            try send(all)
            for place in all { try dropParts(place) }
            try settle(key)
        }
    }

    /* These very versions and no other of their files, on the same terms. */
    func remove(versions places: [KeptPlace], _ key: KeptFileKey?) throws {
        try locked {
            try send(places)
            try settle(key)
        }
    }

    private func settle(_ key: KeptFileKey?) throws {
        if let key {
            switch openList(key) {
            case .cannotTell: break
            default: return try finish(key)
            }
        }
        for place in try going() { try clear(place) }
    }

    /*
     * Every version here of an item, whatever the list says: a stop may have left one before the list named it, and the entry still
     * names a readable file. Without a drive, as for one kept before that was recorded, those of every drive.
     */
    func pairs(of item: Offline.KeptID) throws -> [KeptPlace] {
        let drives = try item.workspaceId.map { [$0] } ?? (item.groupId == nil ? Self.ids(in: root.appendingPathComponent("drives", isDirectory: true)) : [])
        return try drives.compactMap { KeptPlace(workspace: $0, node: item.id, version: item.id, family: item.groupId) }.flatMap(versions).filter(hasCard)
    }

    /* A pair that isn't what the file it was sealed from is (`seal`, which has that one in hand). */
    private func discard(_ place: KeptPlace, _ key: KeptFileKey) throws {
        try locked {
            try send([place])
            try finish(key)
        }
    }

    /*
     * What `going` names goes, without a key or a list: a removal that a stop cut short must not leave a card that then holds up
     * the key's replacement. It stays written down until the list is put right (`finish`).
     */
    func finishRemovals() throws { try locked { for place in try going() { try clear(place) } } }

    /* Whether this version is here, by its card. */
    func has(_ place: KeptPlace) -> Bool { hasCard(place) }

    // MARK: Files that were readable

    /*
     * A file an earlier HushOS kept readable, sealed here and put in its place beside it: written, read back from the disk and
     * compared with it, byte for byte. A pair that is there is this file's from a run that was stopped, and is compared too, or it
     * came from the server whole. False where there is no room, or a later HushOS has this version. Kept as sealed once `mark` says so.
     */
    func seal(_ entry: Offline.Entry, _ source: ReadableSource, _ key: KeptFileKey, _ control: RunControl) throws -> Bool {
        guard let place = KeptPlace(entry) else { return false }
        func compare(_ copy: Copy) throws -> Bool { try copyMatches(sealed: try copy.reader(control), original: source, control: control) }
        switch open(place, key) {
        case .there(let copy):
            if try !copy.card.sealedHere || compare(copy) { return true }
            try discard(place, key)
        case .none: break
        case .cannotTell(.damaged): try discard(place, key)
        case .cannotTell(.newer): return false
        case .cannotTell(let doubt): throw doubt
        }
        let size = source.size(), content = try contentNew(workspaceId: place.workspaceId, plaintextSize: size, thumbnailBytes: 0)
        let part = try partial(place, content, here: true)
        do {
            if let room = room(), room < Int64(size) + Offline.spareRoom {
                try locked { try dropParts(place) { $0 == Self.sealing } }
                return false
            }
            guard try within({ try Data().write(to: part) }) else { throw CancellationError() }
            let handle = try FileHandle(forWritingTo: part)
            defer { try? handle.close() }
            let layout = try contentLayout(suite: content.suite, plaintextSize: size, thumbnailBytes: 0)
            for index in 0 ..< layout.chunkCount {
                try Task.checkCancellation()
                let sealed = try chunkEncrypt(content: content, index: index, plaintext: try source.piece(at: index * layout.chunkBytes, chunkLength(plaintextSize: size, index: index)))
                guard try within({ try handle.write(contentsOf: sealed) }) else { throw CancellationError() }
            }
            try step("compare")
            let card = CopyCard(content: content, name: entry.name, mime: entry.mime, modified: nil, sealedHere: true)
            _ = try self.place(card, at: place, key, control, reading: { copy in
                guard try compare(copy) else { throw KeptDoubt.damaged }
            }, check: {
                // Removed, kept anew or replaced meanwhile: this copy is for nobody.
                guard let now = Offline.current(entry), now.sealed != true, KeptPlace(now) == place else { throw KeptDoubt.missing }
            })
            return true
        } catch {
            try? locked { try dropParts(place) { $0 == Self.sealing } }
            throw error
        }
    }

    /* Those that `seal` put in their place, kept as sealed from now on, in one write of the list. Only an entry of that very version that is still there. */
    func mark(_ entries: [Offline.Entry], _ key: KeptFileKey) throws {
        let sealed = Set(entries.compactMap(KeptPlace.init))
        try locked {
            try finish(key)
            try edit(key) { list in
                for index in list.entries.indices where list.entries[index].sealed != true {
                    guard let place = KeptPlace(list.entries[index]), sealed.contains(place), hasCard(place) else { continue }
                    (list.entries[index].sealed, list.entries[index].byDrive) = (true, nil)
                }
            }
        }
    }

    // MARK: A start

    struct Recovered: Equatable {
        /* Files the list had lost, or named in a version that isn't here: in it again. */
        var adopted: [KeptPlace] = []
        /* Here, and "Can't be opened here" (or `newer`): kept as they are until the person removes them. */
        var unopened: [KeptPlace: KeptDoubt] = [:]
    }

    /*
     * What a stop left is finished or thrown away, and the list put right by the cards. Every start's, before anything is kept.
     * `coming`: a file on its way in now, whose parts are its own. `leaving`: a family or folder being removed, whose files are that removal's to delete and never come
     * back. Nothing is touched while the list can't be told, but for one that is missing or damaged: that is put together again
     * from the cards that open. A damaged one only once a card has opened, which says that the key is the right one.
     *
     * The locks are held for one file at a time, so a keep, a Remove or a sign-out may land between two. What was seen of the
     * files is then only what to look at again: what the list takes back is decided at the end, by the list and the cards as
     * they are there. A lost list is begun without those in clear, should there be any: what was removed since is still on them.
     */
    func recover(_ key: KeptFileKey, now: Date = Date(), coming: (KeptPlace) -> Bool = KeptLists.isComing,
                 leaving: (_ groupId: String, _ workspaceId: String) -> Bool = { _, _ in false }) throws -> Recovered {
        func removing(_ place: KeptPlace) -> Bool { place.groupId.map { leaving($0, place.workspaceId) } == true }
        try locked {
            if case .cannotTell(let doubt) = openList(key) {
                for place in try going() { try clear(place) }
                if doubt != .damaged, doubt != .missing { throw doubt }
            } else { try finish(key) }
            for name in try Self.names(in: root) where [Self.key, Self.list, Self.going].contains(where: { name == $0 + Self.part }) { try delete(root.appendingPathComponent(name)) }
        }
        let life = room().map { $0 < Self.littleRoom } == true ? Self.partLifeFull : Self.partLife
        var unopened: [KeptPlace: KeptDoubt] = [:]
        var pairs: [Seen] = []
        for place in try places() {
            try step("next")
            try locked {
                if removing(place) { return }
                let folder = folder(place)
                let names = try Self.names(in: folder)
                let coming = coming(place)
                if !coming {
                    // Written under this same lock, whichever part of HushOS did: a stop left it.
                    if names.contains(Self.card + Self.part) { try delete(folder.appendingPathComponent(Self.card + Self.part)) }
                    if names.contains(Self.sealing) { try delete(folder.appendingPathComponent(Self.sealing)) }
                    // Its card, and the key in it, never came or is gone: nothing can open it.
                    if names.contains(Self.object), !names.contains(Self.card) { try delete(folder.appendingPathComponent(Self.object)) }
                }
                var here = false
                switch open(place, key) {
                case .none: break
                case .cannotTell(let doubt): unopened[place] = doubt
                case .there(let copy):
                    here = true
                    pairs.append(Seen(place: place, card: copy.card, at: try made(place)))
                }
                if coming { return }
                // An unfinished object is gone on from, but not for ever, and not where the file is here already.
                for name in names where Self.isPart(name) {
                    let part = folder.appendingPathComponent(name)
                    if try here || written(part).map({ now.timeIntervalSince($0) > life }) == true { try delete(part) }
                }
                try prune(folder)
            }
        }
        try step("next")
        return try locked { try takeBack(key, pairs.filter { !removing($0.place) }, unopened) }
    }

    /* A pair that opened as the start went by it. */
    private struct Seen {
        let place: KeptPlace
        let card: CopyCard
        let at: Date
    }

    /* The end of a start's check: `pairs` as they were seen, each asked again before the list takes it. */
    private func takeBack(_ key: KeptFileKey, _ pairs: [Seen], _ unopened: [KeptPlace: KeptDoubt]) throws -> Recovered {
        var doubt: KeptDoubt?
        if case .cannotTell(let answer) = openList(key) { doubt = answer }
        let lost = doubt == .damaged || doubt == .missing
        if let doubt, !lost { throw doubt }
        var list = try lost ? KeptList() : current(key)
        var found = Recovered()
        var known: [KeptPlace.Item: Int] = [:]
        // By their id alone: kept before their drive was recorded (KeptPlace.names).
        var loose: [String: Int] = [:]
        for (index, entry) in list.entries.enumerated() {
            if let item = KeptPlace.item(of: entry) { known[item] = index } else if entry.groupId == nil { loose[entry.id.lowercased()] = index }
        }
        // The newest first: of two versions the list knows nothing of, that one is taken. The other stays until the item's next keep.
        for seen in pairs.sorted(by: { $0.at > $1.at }) {
            let place = seen.place
            let index = known[place.item] ?? (place.groupId == nil ? loose.removeValue(forKey: place.nodeId) : nil)
            let earlier = index.map { list.entries[$0] }
            let named = earlier.flatMap(KeptPlace.init)
            // Removed since, or put there anew by a keep that says so itself.
            guard named != place, try made(place) == seen.at else { continue }
            // The version the list names is here, or can't be told: it stays the kept one.
            if let named {
                switch open(named, key) {
                case .there: continue
                case .cannotTell(let doubt) where doubt != .damaged: continue
                case .none, .cannotTell: break
                }
            }
            let entry = Offline.Entry(id: place.nodeId, name: seen.card.name, versionId: place.versionId, size: seen.card.content.plaintextSize,
                                      mime: seen.card.mime, keptAt: earlier?.keptAt ?? ISO8601DateFormatter().string(from: seen.at),
                                      workspaceId: place.workspaceId, folderId: earlier?.folderId, groupId: place.groupId, sealed: true)
            known[place.item] = index ?? list.entries.count
            if let index { list.entries[index] = entry } else { list.entries.append(entry) }
            found.adopted.append(place)
        }
        if doubt == .damaged, found.adopted.isEmpty, hasCards() { throw KeptDoubt.damaged }
        if lost || !found.adopted.isEmpty { try save(list, key) }
        if lost { try finish(key) }
        found.unopened = unopened.filter { hasCard($0.key) }
        return found
    }

    // MARK: Deleting

    /*
     * What is meant to go, in `going`: ids alone and in clear, as the folders' names are, so that it can be read without a key
     * and whatever becomes of the list. One that isn't whole names nothing, and one id that isn't an id makes it so. It has no
     * version: a shape this build can't read names nothing either, and whoever changes the shape has to keep it so.
     */
    private func going() throws -> [KeptPlace] {
        switch read(root.appendingPathComponent(Self.going)) {
        case .none: return []
        case .cannotTell(let doubt): throw doubt
        case .there(let bytes): return (try? JSONDecoder().decode([KeptPlace].self, from: bytes)) ?? []
        }
    }

    /* Written down as meant to go, before the first of it is deleted: a removal cut short would otherwise look like a file the list has lost, and come back. */
    private func send(_ places: [KeptPlace]) throws {
        if places.isEmpty { return }
        try write(try JSONEncoder().encode(Array(Set(try going() + places))), Self.going)
    }

    /*
     * What is meant to go does, before anything else is done here. It is written down until the list no longer names it either,
     * so a list that can't be told throws. Then it is emptied before it is deleted: a folder's names may not be on disk yet
     * when a delete returns, and were `going` to come back with its ids, it would take a file kept since.
     *
     * An entry whose file isn't sealed yet says nothing of a pair, and none here says anything of it: it stays.
     */
    private func finish(_ key: KeptFileKey) throws {
        let going = try going()
        if going.isEmpty {
            if case .none = exists(root.appendingPathComponent(Self.going)) { return }
            return try delete(root.appendingPathComponent(Self.going))
        }
        for place in going { try clear(place) }
        var list = try current(key)
        let gone = Set(try going.filter { try !versions(of: $0).contains(where: hasCard) }.map(\.item))
        let named = list.entries.count
        list.entries.removeAll { $0.sealed == true && KeptPlace.item(of: $0).map(gone.contains) == true }
        if list.entries.count < named { try save(list, key) }
        try write(Data("[]".utf8), Self.going)
        try delete(root.appendingPathComponent(Self.going))
        try Self.flush(root)
    }

    /* A pair gone, the card first: without it the object is nothing, and a start throws it away. Not what is unfinished: that isn't kept yet. */
    private func clear(_ place: KeptPlace) throws {
        let folder = folder(place)
        try delete(folder.appendingPathComponent(Self.card))
        try delete(folder.appendingPathComponent(Self.object))
        try prune(folder)
    }

    private func delete(_ url: URL) throws {
        try step("delete \(url.lastPathComponent)")
        guard unlink(url.path) == 0 || errno == ENOENT else { throw KeptDoubt.unreadable }
    }

    /* A folder with nothing in it, and those above it that this empties. */
    private func prune(_ folder: URL) throws {
        var folder = folder
        while folder.path.hasPrefix(root.path + "/"), rmdir(folder.path) == 0 || errno == ENOENT { folder = folder.deletingLastPathComponent() }
    }

    // MARK: The disk

    /*
     * One change at a time, the app's and its extensions', under the lock the lists of readable copies have too, and the copies'
     * lock before it (`within`). Every copy on the phone waits for that one, so it is held for one file at a time; it doesn't
     * nest, so nothing in here asks for it again. Nothing is put beside what the last account left (KeptOwed).
     */
    private func locked<T>(_ body: () throws -> T) throws -> T {
        var result: T?
        let stands = try within {
            result = try Offline.changing {
                if Offline.isOwed { throw KeptDoubt.unreadable }
                try makeFolder(root)
                return try body()
            }
        }
        guard stands else { throw CancellationError() }
        guard let result else { throw KeptDoubt.unreadable }
        return result
    }

    private func makeFolder(_ url: URL) throws {
        Unbacked.folder(root)
        do { try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true) } catch { throw KeptDoubt.unreadable }
    }

    /* Only a file that isn't there is `none`: every other failure is a disk that didn't answer. */
    private func read(_ url: URL) -> KeptPresence<Data> {
        do { return .there(try Data(contentsOf: url)) } catch CocoaError.fileReadNoSuchFile { return .none } catch { return .cannotTell(.unreadable) }
    }

    private func exists(_ url: URL) -> KeptPresence<Void> {
        var info = stat()
        if stat(url.path, &info) == 0 { return .there(()) }
        return errno == ENOENT ? .none : .cannotTell(.unreadable)
    }

    static func names(in folder: URL) throws -> [String] {
        do { return try FileManager.default.contentsOfDirectory(atPath: folder.path) } catch CocoaError.fileReadNoSuchFile { return [] } catch { throw KeptDoubt.unreadable }
    }

    static func ids(in folder: URL) throws -> [String] { try names(in: folder).filter { UUID(uuidString: $0) != nil } }

    /* Every version's folder here, whatever is in it. */
    private func places() throws -> [KeptPlace] {
        var found: [KeptPlace] = []
        func drive(_ folder: URL, _ groupId: String?) throws {
            for workspace in try Self.ids(in: folder) {
                let nodes = folder.appendingPathComponent(workspace, isDirectory: true)
                for node in try Self.ids(in: nodes) {
                    for version in try Self.ids(in: nodes.appendingPathComponent(node, isDirectory: true)) {
                        if let place = KeptPlace(workspace: workspace, node: node, version: version, family: groupId) { found.append(place) }
                    }
                }
            }
        }
        try drive(root.appendingPathComponent("drives", isDirectory: true), nil)
        let families = root.appendingPathComponent("family", isDirectory: true)
        for groupId in try Self.ids(in: families) { try drive(families.appendingPathComponent(groupId, isDirectory: true), groupId) }
        return found
    }

    private func versions(of item: KeptPlace) throws -> [KeptPlace] {
        try Self.ids(in: folder(item).deletingLastPathComponent())
            .compactMap { KeptPlace(workspace: item.workspaceId, node: item.nodeId, version: $0, family: item.groupId) }
    }

    private func hasCard(_ place: KeptPlace) -> Bool {
        if case .none = exists(folder(place).appendingPathComponent(Self.card)) { return false }
        return true
    }

    /* Whether any card is here, of whatever file. A folder that can't be listed may hold one. */
    private func hasCards() -> Bool { (try? places())?.contains(where: hasCard) ?? true }

    /* Every version that is here, by its card, without a key and whether or not it opens; none that is being deleted. */
    func here() throws -> [KeptPlace] {
        try locked {
            let going = Set(try going())
            return try places().filter { hasCard($0) && !going.contains($0) }
        }
    }

    /* Written beside, flushed and moved over, so the file is the old one or the new one, and on disk when this returns. */
    private func write(_ data: Data, _ name: String) throws {
        let made = root.appendingPathComponent(name + Self.part)
        try step("write \(name)")
        do { try data.write(to: made) } catch { throw KeptDoubt.unreadable }
        try Self.flush(made)
        try move(made, root.appendingPathComponent(name))
        try Self.flush(root)
    }

    private func move(_ from: URL, _ to: URL) throws {
        try step("move \(to.lastPathComponent)")
        guard rename(from.path, to.path) == 0 else { throw KeptDoubt.unreadable }
    }

    /* Through the drive's own cache where the disk can (F_FULLFSYNC); a file or a folder's names. */
    static func flush(_ url: URL) throws {
        let file = Darwin.open(url.path, O_RDONLY | O_CLOEXEC)
        guard file >= 0 else { throw KeptDoubt.unreadable }
        defer { close(file) }
        guard fcntl(file, F_FULLFSYNC) == 0 || fsync(file) == 0 else { throw KeptDoubt.unreadable }
    }

    private static func flushFolders(_ folder: URL, upTo root: URL) throws {
        var folder = folder
        while folder.path.hasPrefix(root.path) {
            try flush(folder)
            folder = folder.deletingLastPathComponent()
        }
    }
}

/* A kept object by range, for the core's reader. The system is asked not to answer from memory (F_NOCACHE); that it didn't can't be proven. */
final class KeptFileSource: LocalSource {
    private let handle: FileHandle
    private let length: UInt64

    /* A length that can't be had is no length: the core would call the file damaged for it. */
    init(_ url: URL) throws {
        let file = open(url.path, O_RDONLY | O_CLOEXEC)
        guard file >= 0 else { throw KeptDoubt.unreadable }
        handle = FileHandle(fileDescriptor: file, closeOnDealloc: true)
        var info = stat()
        guard fstat(file, &info) == 0 else { throw KeptDoubt.unreadable }
        length = UInt64(info.st_size)
        _ = fcntl(file, F_NOCACHE, 1)
    }

    func size() -> UInt64 { length }

    /* Whether the file still has its name: removed, or another put in its place, it is read on from this handle and nobody keeps it any more. */
    var isNamed: Bool {
        var info = stat()
        return fstat(handle.fileDescriptor, &info) == 0 && info.st_nlink > 0
    }

    /* From a place of its own, not the file's: two readers of it at once never move each other. */
    func readAt(offset: UInt64, length: UInt64) throws -> Data {
        var data = Data(count: Int(length)), read = 0
        while read < data.count {
            let more = data.withUnsafeMutableBytes { pread(handle.fileDescriptor, $0.baseAddress! + read, $0.count - read, off_t(offset) + off_t(read)) }
            if more < 0, errno == EINTR { continue }
            guard more > 0 else { throw FetchError.Failed(reason: ArchiveWords.keptUnreadable) }
            read += more
        }
        return data
    }
}
