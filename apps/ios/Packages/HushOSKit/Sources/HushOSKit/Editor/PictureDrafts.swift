import Foundation
import HushOSCore

/*
 * A picture's unsaved changes, kept beside the texts' (DraftStore) as the app lock takes the keys: `<slot>.picture`, the core's record
 * (picture_drafts.rs) with what was done, and `<slot>.<object id>.object`, the picture it was done to, sealed under a key only that
 * record holds. The file's own version may be gone by the time the editor opens again, and there may be no connection.
 */
public struct PictureWork: Equatable, Sendable {
    /* The version a save goes over, and the one the picture came from, which a copy is signed from. */
    public let base: String
    public let source: String?
    /* The folder the file was opened in. */
    public let parent: String?
    public let saved: ImageEdit
    public let changes: ImageEdit
    /* What the versions this session knows show. */
    public let known: [String: ImageShown]
    public let photo: String
    public let apart: Bool
}

/* As DraftLookup: `unavailable` is no answer, never "none". */
public enum PictureLookup: Sendable {
    case absent
    case unavailable
    case found(PictureWork, Data)
}

extension DraftStore {
    static let picture = "picture"
    static let object = "object"

    private func record(_ base: URL) -> URL { base.appendingPathExtension(Self.picture) }
    private func object(_ base: URL, _ content: Content) -> URL { base.appendingPathExtension("\(content.objectId.lowercased()).\(Self.object)") }

    /* False when it couldn't be kept, as a text's; what was kept before stays then. */
    @discardableResult
    public func write(_ work: PictureWork, of bytes: Data, at place: DraftPlace, key: Data, asked: DraftGeneration) -> Bool {
        var kept = false
        FileLock.withLock(lockPath, activity: activity) { kept = writeLocked(work, of: bytes, at: place, key: key, asked: asked) }
        return kept
    }

    private func writeLocked(_ work: PictureWork, of bytes: Data, at place: DraftPlace, key: Data, asked: DraftGeneration) -> Bool {
        guard let spot = try? spot(place, key: key), stands(asked, spot.tag),
              let content = try? contentNew(workspaceId: place.workspaceId, plaintextSize: UInt64(bytes.count), thumbnailBytes: 0),
              let sealed = try? pictureDraftSeal(accountKey: key, userId: place.userId, workspaceId: place.workspaceId, nodeId: place.nodeId,
                                                 draft: PictureDraft(baseVersionId: work.base, sourceVersionId: work.source, parentId: work.parent, savedAt: now(), content: content,
                                                                     photo: work.photo, apart: work.apart, changes: .init(work.changes), saved: .init(work.saved),
                                                                     known: work.known.map { PictureVersion(versionId: $0, operations: $1.operations, location: $1.location) })) else { return false }
        meanwhile?()
        makeFolder(spot)
        let record = record(spot.now)
        let object = object(spot.now, content)
        var landed = false
        // Its picture first, whole and on the disk: the record never names one that isn't there.
        defer { if !landed { try? FileManager.default.removeItem(at: object) } }
        do {
            try Self.seal(bytes, content, to: object)
            try Data(sealed.utf8).write(to: record, options: [.atomic, .completeFileProtection])
        } catch {
            return false
        }
        // A wipe came while this wrote: what it published goes. An end can't have (`writeLocked` of a text).
        guard unwiped(asked) else {
            try? FileManager.default.removeItem(at: record)
            return false
        }
        landed = true
        dropObjects(of: spot.now, but: object)
        drop(spot.old)
        keepCaps(written: "\(spot.tag)/\(record.lastPathComponent)")
        return true
    }

    public func picture(at place: DraftPlace, key: Data) -> PictureLookup {
        var found = PictureLookup.unavailable
        FileLock.withLock(lockPath, activity: activity) { found = pictureLocked(at: place, key: key) }
        return found
    }

    /* Whether there is one, without a look at it: one too old or that doesn't open, or a phone that can't say, is found out as it is read. */
    public func holdsPicture(at place: DraftPlace, key: Data) -> Bool {
        (try? spot(place, key: key).holding(Self.picture)) != nil
    }

    private func pictureLocked(at place: DraftPlace, key: Data) -> PictureLookup {
        guard let spot = try? spot(place, key: key) else { return .unavailable }
        let holding: URL?
        do { holding = try spot.holding(Self.picture) } catch { return .unavailable }
        guard let base = holding else { return .absent }
        guard let sealed = try? String(contentsOf: record(base), encoding: .utf8) else { return .unavailable }
        // What doesn't open here, or is too old, is nobody's to show.
        func gone() -> PictureLookup {
            drop(base)
            return .absent
        }
        guard let draft = try? pictureDraftOpen(accountKey: key, userId: place.userId, workspaceId: place.workspaceId, nodeId: place.nodeId, record: sealed),
              now() <= draft.savedAt + draftLimits().maxAgeMs else { return gone() }
        let object = object(base, draft.content)
        if (try? Self.missing(object)) == true { return gone() }
        guard let ciphertext = try? Data(contentsOf: object, options: .mappedIfSafe) else { return .unavailable }
        guard let bytes = try? Self.open(ciphertext, draft.content) else { return gone() }
        return .found(PictureWork(base: draft.baseVersionId, source: draft.sourceVersionId, parent: draft.parentId, saved: ImageEdit(draft.saved), changes: ImageEdit(draft.changes),
                                  known: Dictionary(draft.known.map { ($0.versionId, ImageShown(operations: $0.operations, location: $0.location)) }) { $1 },
                                  photo: draft.photo, apart: draft.apart), bytes)
    }

    /* Whether nothing of it is left to come back. */
    @discardableResult
    public func removePicture(at place: DraftPlace, key: Data) -> Bool {
        guard let spot = try? spot(place, key: key) else { return false }
        var gone = false
        FileLock.withLock(lockPath, activity: activity) {
            drop(spot.now)
            drop(spot.old)
            gone = [spot.now, spot.old].allSatisfy { (try? Self.missing(record($0))) == true }
        }
        return gone
    }

    private func drop(_ base: URL) {
        try? FileManager.default.removeItem(at: record(base))
        dropObjects(of: base)
    }

    private func dropObjects(of base: URL, but kept: URL? = nil) {
        let place = base.deletingLastPathComponent()
        for name in (try? FileManager.default.contentsOfDirectory(atPath: place.path)) ?? []
        where name.hasPrefix("\(base.lastPathComponent).") && name.hasSuffix(".\(Self.object)") && name != kept?.lastPathComponent {
            try? FileManager.default.removeItem(at: place.appendingPathComponent(name))
        }
    }

    /* Those no record is there for: it went past the caps, or HushOS stopped before it was written. */
    func dropObjects() {
        // Base64url has no point in it: what is before the first one is where its record is.
        for name in names() where name.hasSuffix(".\(Self.object)")
            && (try? Self.missing(record(folder.appendingPathComponent(String(name.prefix { $0 != "." }))))) == true {
            try? FileManager.default.removeItem(at: folder.appendingPathComponent(name))
        }
    }

    private static func seal(_ bytes: Data, _ content: Content, to url: URL) throws {
        let layout = try contentLayout(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: 0)
        try Data().write(to: url, options: .completeFileProtection)
        let handle = try FileHandle(forWritingTo: url)
        defer { try? handle.close() }
        for index in 0 ..< layout.chunkCount {
            let from = min(bytes.count, Int(index * layout.chunkBytes)), to = min(bytes.count, from + Int(layout.chunkBytes))
            let piece = Data(bytes[bytes.startIndex + from ..< bytes.startIndex + to])
            try handle.write(contentsOf: chunkEncrypt(content: content, index: index, plaintext: piece))
        }
        try handle.synchronize()
    }

    private static func open(_ sealed: Data, _ content: Content) throws -> Data {
        let layout = try contentLayout(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: 0)
        guard sealed.count == Int(layout.ciphertextSize) else { throw CocoaError(.fileReadCorruptFile) }
        var out = Data(capacity: Int(content.plaintextSize)), at = sealed.startIndex
        for index in 0 ..< layout.chunkCount {
            let length = Int(min(layout.chunkBytes, layout.contentLength - index * layout.chunkBytes) + layout.tagBytes)
            out.append(try chunkDecrypt(content: content, index: index, ciphertext: Data(sealed[at ..< at + length])))
            at += length
        }
        return out
    }
}

/*
 * One editor's hold on its draft: only one it wrote or took back goes with its changes. Writes and removals take their turn
 * (`DraftLane`), and whose the draft is is looked at in that turn: changes given up while they are still being written go too.
 */
@MainActor public final class KeptPicture {
    private var owned: Bool
    /* The store's generation when this editor opened, as a text's (`DraftSession.generation`): it goes where the changes go. */
    public private(set) var generation: DraftGeneration?
    /* As `DraftSession.ends`. */
    public private(set) var ends: Int?
    /* `owned`: the editor opened with a draft. */
    public init(owned: Bool = false) { self.owned = owned }

    /* The editor is opening its file, nothing of it read yet. */
    public func opened(_ store: DraftStore = .shared, ends: FamilyEnds) {
        if generation == nil { generation = store.generation }
        if self.ends == nil { self.ends = ends.count }
    }

    /* As `DraftSession.resumed`. */
    public func resumed(_ from: KeptEditor) { ends = min(ends ?? from.ends, from.ends) }

    /* The same editor's, for a picture it read: whether a draft gave it. */
    public func reading(owned: Bool) -> KeptPicture {
        let next = KeptPicture(owned: owned)
        (next.generation, next.ends) = (generation, ends)
        return next
    }

    /* Whether it was written. */
    public func keep(_ write: @escaping @Sendable () async -> Bool) -> Task<Bool, Never> {
        DraftLane.turn {
            let kept = await write()
            if kept { await self.set(true) }
            return kept
        }
    }

    /* Whether nothing is left of it. One that couldn't be removed is still this editor's, and is removed when next asked for. */
    @discardableResult
    public func drop(_ remove: @escaping @Sendable () async -> Bool) -> Task<Bool, Never> {
        DraftLane.turn {
            guard await self.owned else { return true }
            guard await remove() else { return false }
            await self.set(false)
            return true
        }
    }

    private func set(_ owned: Bool) { self.owned = owned }
}

/* A picture kept here is what Edit opens first, whatever another device has put in the file since, and is looked for before the file comes down. */
public enum KeptFirst {
    /* Whether Edit opens the image editor rather than the text editor, which takes the file by now (`text`); nil until it is known whether one is kept. */
    public static func opensImage(text: Bool, kept: Bool?) -> Bool? { text ? kept : true }

    /*
     * Whether `file` opens at once, for a picture kept for it, which needs neither a connection nor room for the new file. Looked for
     * where this person may edit, and where the editor open as the app locked is to come back (`waiting`): its share may only be viewed
     * by now, and what was unsaved is still theirs.
     */
    @MainActor public static func opensAtOnce(_ file: NodeRef, editTools: Bool, waiting: KeptEditor?, look: @escaping @Sendable () async -> Bool) async -> Bool {
        let comesBack = waiting.map { $0.ref == file && $0.image && $0.unsaved } ?? false
        guard editTools || comesBack else { return false }
        return await DraftLane.read(look)
    }
}

private extension PictureChanges {
    init(_ edit: ImageEdit) { self.init(operations: edit.operations, removeDetails: edit.removeDetails) }
}

private extension ImageEdit {
    init(_ changes: PictureChanges) { self.init(changes.operations, removeDetails: changes.removeDetails) }
}

extension Vault {
    /* `file`'s picture and the changes to it, kept on this phone only; false when it couldn't be. */
    public func keepPicture(_ work: PictureWork, of bytes: Data, for file: Opened, asked: DraftGeneration?, store: DraftStore = .shared) -> Bool {
        guard let asked, let key = try? unlockAccount() else { return false }
        return store.write(work, of: bytes, at: draftPlace(of: file), key: key, asked: asked)
    }

    public func keptPicture(of file: Opened, store: DraftStore = .shared) -> PictureLookup {
        guard let key = try? unlockAccount() else { return .unavailable }
        return store.picture(at: draftPlace(of: file), key: key)
    }

    public func holdsPicture(of file: Opened, store: DraftStore = .shared) -> Bool { holdsDraft(at: file.ref, picture: true, store: store) }

    /* Whether unsaved changes of a file are kept, by its ids: to its picture, or its text. */
    public func holdsDraft(at file: NodeRef, picture: Bool, store: DraftStore = .shared) -> Bool {
        guard let key = try? unlockAccount() else { return false }
        let place = DraftPlace(userId: session.userId, workspaceId: file.workspaceId, nodeId: file.nodeId)
        return picture ? store.holdsPicture(at: place, key: key) : store.holds(at: place, key: key)
    }

    public func removePicture(of file: Opened, store: DraftStore = .shared) -> Bool {
        guard let key = try? unlockAccount() else { return false }
        return store.removePicture(at: draftPlace(of: file), key: key)
    }
}
