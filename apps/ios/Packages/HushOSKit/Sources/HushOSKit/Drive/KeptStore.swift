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

    /* The item, whichever version: what tells two entries or two folders apart. */
    struct Item: Hashable { let groupId: String?, workspaceId: String, nodeId: String }
    var item: Item { Item(groupId: groupId, workspaceId: workspaceId, nodeId: nodeId) }
    static func item(of entry: Offline.Entry) -> Item? {
        entry.workspaceId.map { Item(groupId: entry.groupId?.lowercased(), workspaceId: $0.lowercased(), nodeId: entry.id.lowercased()) }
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
    /* Tests: called before each thing done to the disk, by name. One that throws leaves the disk as a stop there would. */
    var step: (String) throws -> Void = { _ in }

    static let key = "kept-key", list = "list", going = "going", object = "object", card = "card", part = ".part"

    static func root() -> URL {
        (Offline.home ?? AppGroup.container ?? AppGroup.temporary).appendingPathComponent("kept", isDirectory: true)
    }

    private var root: URL { Self.root() }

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
    func change<T>(_ key: KeptFileKey, _ body: (inout KeptList) throws -> T) throws -> T {
        try locked {
            let before = try current(key)
            var list = before
            let result = try body(&list)
            if list != before { try save(list, key) }
            return result
        }
    }

    // MARK: One file

    /* Where the object's bytes are written as they come. */
    func partial(_ place: KeptPlace) throws -> URL {
        let folder = folder(place)
        try makeFolder(folder)
        return folder.appendingPathComponent(Self.object + Self.part)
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
     */
    func place(_ card: CopyCard, at place: KeptPlace, _ key: KeptFileKey, _ control: RunControl) throws -> Copy {
        let folder = folder(place)
        let made = folder.appendingPathComponent(Self.object + Self.part)
        let sealed = try key.sealCard(place: place.core, card: card)
        try Self.flush(made)
        try Self.whole(Copy(object: made, card: card), control)
        return try locked {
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
            if case .there = openList(key) {} else { try save(try current(key), key) }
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
            try self.change(key) { list in
                list.entries.removeAll { KeptPlace.item(of: $0) == place.item }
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
    func remove(_ item: KeptPlace, _ key: KeptFileKey?) throws {
        try locked {
            try send(try versions(of: item) + [item])
            if let key {
                switch openList(key) {
                case .cannotTell: break
                default: return try finish(key)
                }
            }
            for place in try going() { try clear(place) }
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
     * `coming`: a file on its way in now, whose parts are its own. An extension's isn't known here, so a part written to within
     * a day of `now` is taken for one too. `leaving`: a family or folder being removed, whose files are
     * that removal's to delete and never come back. Nothing is touched while the list can't be told, but for one that is
     * missing or damaged: that is put together again from the cards that open. A damaged one only once a card has opened, which
     * says that the key is the right one.
     */
    func recover(_ key: KeptFileKey, now: Date = Date(), coming: (KeptPlace) -> Bool = { _ in false },
                 leaving: (_ groupId: String, _ workspaceId: String) -> Bool = { _, _ in false }) throws -> Recovered {
        try locked {
            var doubt: KeptDoubt?
            if case .cannotTell(let answer) = openList(key) {
                doubt = answer
                for place in try going() { try clear(place) }
            } else { try finish(key) }
            let damaged = doubt == .damaged
            let lost = damaged || doubt == .missing
            if let doubt, !lost { throw doubt }
            var list = lost ? KeptList() : try current(key)
            for name in try Self.names(in: root) where [Self.key, Self.list, Self.going].contains(where: { name == $0 + Self.part }) { try delete(root.appendingPathComponent(name)) }
            var found = Recovered()
            var pairs: [(place: KeptPlace, copy: Copy, at: Date)] = []
            for place in try places() where place.groupId.map({ leaving($0, place.workspaceId) }) != true {
                let folder = folder(place)
                let names = try Self.names(in: folder)
                let coming = try coming(place) || written(folder.appendingPathComponent(Self.object + Self.part)).map { now.timeIntervalSince($0) < 86_400 } == true
                if !coming {
                    for name in [Self.object + Self.part, Self.card + Self.part] where names.contains(name) { try delete(folder.appendingPathComponent(name)) }
                    // Its card, and the key in it, never came or is gone: nothing can open it.
                    if names.contains(Self.object), !names.contains(Self.card) { try delete(folder.appendingPathComponent(Self.object)) }
                }
                switch open(place, key) {
                case .none: if !coming { try prune(folder) }
                case .cannotTell(let doubt): found.unopened[place] = doubt
                case .there(let copy): pairs.append((place, copy, try made(place)))
                }
            }
            if damaged, pairs.isEmpty, !found.unopened.isEmpty { throw KeptDoubt.damaged }
            let here = Set(pairs.map(\.place))
            var known: [KeptPlace.Item: Int] = [:]
            for (index, entry) in list.entries.enumerated() { if let item = KeptPlace.item(of: entry) { known[item] = index } }
            // The newest first: of two versions the list knows nothing of, that one is taken. The other stays until the item's next keep.
            for (place, copy, at) in pairs.sorted(by: { $0.at > $1.at }) {
                let index = known[place.item]
                let earlier = index.map { list.entries[$0] }
                // The version the list names is here, or can't be told: it stays the kept one.
                if let named = earlier.flatMap(KeptPlace.init), here.contains(named) || found.unopened[named].map({ $0 != .damaged }) == true { continue }
                let entry = Offline.Entry(id: place.nodeId, name: copy.card.name, versionId: place.versionId, size: copy.card.content.plaintextSize,
                                          mime: copy.card.mime, keptAt: earlier?.keptAt ?? ISO8601DateFormatter().string(from: at),
                                          workspaceId: place.workspaceId, folderId: earlier?.folderId, groupId: place.groupId, sealed: true)
                if let index { list.entries[index] = entry } else {
                    known[place.item] = list.entries.count
                    list.entries.append(entry)
                }
                found.adopted.append(place)
            }
            if lost || !found.adopted.isEmpty { try save(list, key) }
            if lost { try finish(key) }
            return found
        }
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

    /* A pair gone, the card first: without it the object is nothing, and a start throws it away. Never a part on its way in. */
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

    /* One change at a time, the app's and its extensions', under the lock the lists of readable copies have too. */
    private func locked<T>(_ body: () throws -> T) throws -> T {
        try makeFolder(root)
        guard let result = try Offline.changing(body) else { throw KeptDoubt.unreadable }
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

    private static func names(in folder: URL) throws -> [String] {
        do { return try FileManager.default.contentsOfDirectory(atPath: folder.path) } catch CocoaError.fileReadNoSuchFile { return [] } catch { throw KeptDoubt.unreadable }
    }

    private static func ids(in folder: URL) throws -> [String] { try names(in: folder).filter { UUID(uuidString: $0) != nil } }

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
    private static func flush(_ url: URL) throws {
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
private final class KeptFileSource: LocalSource {
    private let url: URL
    private let length: UInt64

    /* A length that can't be had is no length: the core would call the file damaged for it. */
    init(_ url: URL) throws {
        var info = stat()
        guard stat(url.path, &info) == 0 else { throw KeptDoubt.unreadable }
        (self.url, length) = (url, UInt64(info.st_size))
    }

    func size() -> UInt64 { length }

    func readAt(offset: UInt64, length: UInt64) throws -> Data {
        let failed = FetchError.Failed(reason: "This kept file couldn’t be read.")
        let file = open(url.path, O_RDONLY | O_CLOEXEC)
        guard file >= 0 else { throw failed }
        defer { close(file) }
        _ = fcntl(file, F_NOCACHE, 1)
        let handle = FileHandle(fileDescriptor: file, closeOnDealloc: false)
        do {
            try handle.seek(toOffset: offset)
            guard let data = try handle.read(upToCount: Int(length)), data.count == Int(length) else { throw failed }
            return data
        } catch { throw failed }
    }
}
