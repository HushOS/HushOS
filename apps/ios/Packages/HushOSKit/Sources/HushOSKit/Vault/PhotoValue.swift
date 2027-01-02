import CryptoKit
import Foundation
import HushOSCore

/*
 * The sealed `photo` value of a file's record (docs/photos-design.md 5.2): what its bytes say of themselves, so that every
 * device can sort, place and compare files without fetching them. Every new file has one, a photo or not: if only photos
 * did, the server could tell which files they are.
 *
 * A file from an older app, or one a tool replaced, has none that opens. That is normal, and means that nothing is known of it.
 */

/* What a file's bytes say of themselves. By another name here, where PhotoDetails is the words of Info's screen. */
public typealias PhotoSaid = HushOSCore.PhotoDetails

extension PhotoSaid {
    /* The same, said of one half of a Live Photo. */
    func `as`(_ half: PhotoHalf?) -> PhotoSaid {
        guard let half else { return self }
        var said = self
        said.pair = half.said
        return said
    }
}

/* The bytes sent weren't those read for the value: the upload is begun again, and its value says "not known". */
struct SourceChanged: Error {}

/* Bytes held in memory, read by range as a file's are. */
private final class HeldBytes: LocalSource, @unchecked Sendable {
    private let bytes: Data
    init(_ bytes: Data) { self.bytes = bytes }
    func size() -> UInt64 { UInt64(bytes.count) }
    func readAt(offset: UInt64, length: UInt64) throws -> Data {
        Data(bytes.dropFirst(Int(clamping: offset)).prefix(Int(clamping: length)))
    }
}

extension Vault {
    /*
     * What `source`'s own bytes say, their hash included, read once before anything is sealed: the record goes out at begin,
     * before a byte is encrypted. As they are sent they are hashed again, and an upload whose hash differs is begun afresh
     * (SourceChanged). A stream comes once, so only its kind is known; so of a file that can't be read, whose upload says why.
     * `copied`: what this account's own value said of the original, for a copy of the same bytes in another drive. `hash`: of its
     * bytes where the caller has it, for a long video isn't read for that twice.
     */
    func photoRead(of source: PlainSource, name: String, mime: String?, copied: PhotoSaid? = nil, hash: String? = nil) async throws -> PhotoSaid {
        let read = try await photoRead(source, unread: photoUnread(name: name, mime: mime), name: name, mime: mime, hash)
        return copied.map { photoCopied(read: read, original: $0) } ?? read
    }

    private func photoRead(_ source: PlainSource, unread: PhotoSaid, name: String, mime: String?, _ known: String?) async throws -> PhotoSaid {
        if case .stream = source { return unread }
        let control = RunControl(watchdogMillis: toolWatchdogMillis(), clock: nil)
        defer { control.finish() }
        do {
            // Outside a write's turn, as the parts are sealed: a sync goes ahead meanwhile.
            return try await outsideWriteTurn {
                try await Self.reading(control) {
                    let whole = try PlainReader(source)
                    defer { whole.close() }
                    if known == nil { try whole.readThrough { try control.check() } }
                    let bytes: LocalSource
                    switch source {
                    case .file(let url): bytes = try KeptCopy(url: url)
                    case .nameless(let file): bytes = file
                    case .memory(let data, _): bytes = HeldBytes(data)
                    case .stream: return unread
                    }
                    // A picture or video that can’t be read has its hash all the same.
                    var said = (try? HushOSCore.photoRead(name: name, mime: mime, source: bytes, control: control)) ?? unread
                    try control.check()
                    said.fingerprint = known ?? whole.fingerprint
                    return said
                }
            }
        } catch {
            try Task.checkCancellation()
            return unread
        }
    }

    /*
     * The value for a new object, under its content key and marked as this account's own. Without the account's key (the device
     * locked again meanwhile) it is nobody's: it says the same, and never counts as a match. No upload fails for it.
     */
    func photoValue(_ details: PhotoSaid, contentKey: Data, workspaceId: String, objectId: String) throws -> String {
        try photoSeal(details: details, contentKey: contentKey, ctx: PhotoContext(workspaceId: workspaceId, objectId: objectId), owner: try? photoOwner())
    }

    private func photoOwner() throws -> PhotoOwner { PhotoOwner(userId: session.userId, accountKey: try unlockAccount()) }

    /* What the record of a photo on its way says of it, of this account's own (`waitingPhotoOpen`). */
    func ownPhoto(of photo: WaitingPhoto) -> PhotoSaid? {
        guard let value = photo.metadata.attributes[photoAttribute()], let owner = try? photoOwner(),
              case .open(let details, own: true) = try? photoOpen(value: value, contentKey: photo.content.key,
                                                                  ctx: PhotoContext(workspaceId: photo.content.workspaceId, objectId: photo.content.objectId), owner: owner)
        else { return nil }
        return details
    }

    /*
     * What `item`'s value says of its current version, when this account sealed exactly that itself; nil for anything else:
     * none (an older app's upload), a value of other bytes, or somebody else's. Whoever may write to a file could have
     * written anything into theirs.
     */
    func ownPhoto(of item: Opened) -> PhotoSaid? {
        guard let value = item.metadata.attributes[photoAttribute()], let content = try? openVersion(item).content, let owner = try? photoOwner(),
              case .open(let details, own: true) = try? photoOpen(value: value, contentKey: content.key,
                                                                  ctx: PhotoContext(workspaceId: item.node.workspaceId, objectId: content.objectId), owner: owner)
        else { return nil }
        return details
    }

    /*
     * Whether `item`'s record says when or where its photo was taken and `said`, of the bytes that are to replace it, doesn't:
     * "Remove details". The value of a version that went without its record doesn't open; the one owed to it says the same of the
     * photo. Where neither opens (an older app's save), it is for any photo or video that has neither.
     */
    func takesOut(_ said: PhotoSaid, of item: Opened) -> Bool {
        guard let kept = item.metadata.attributes[photoAttribute()] else { return false }
        let owed = owedPhotos(to: item.node.ref).first { $0.versionId == item.node.currentVersion?.id }?.value
        if let content = try? openVersion(item).content {
            for value in [kept, owed].compactMap({ $0 }) {
                guard case .open(let old, _) = try? photoOpen(value: value, contentKey: content.key,
                                                              ctx: PhotoContext(workspaceId: item.node.workspaceId, objectId: content.objectId), owner: nil)
                else { continue }
                return old.hasPlace && old.place != said.place || old.hasTime && old.taken != said.taken
            }
        }
        return (said.kind == .picture || said.kind == .video) && !said.hasPlace && !said.hasTime
    }

    // MARK: Owed

    private var owedPhotosKey: String { "photo-owed:\(session.userId)" }
    /*
     * Where the notes are, and how often each family folder was let go of by any process (`folderStanding`): the mirror. One
     * that didn't open as this vault was made is opened again for them alone, at each use until it does: the drive's tree and
     * the families' folders go on without it until the next launch.
     */
    func diskMirror() -> Mirror? {
        if let mirror { return mirror }
        if laterMirror == nil { laterMirror = mirrorOnDisk?() }
        return laterMirror
    }
    func owedPhotos() -> [OwedPhoto] { OwedPhoto.read(diskMirror()?.document(owedPhotosKey)) }
    func owedPhotos(to file: NodeRef) -> [OwedPhoto] { owedPhotos().filter { $0.ref == file } }
    /*
     * Read and written in one step: the app and its extensions each note here. Throws where the disk
     * didn't take it: without the note nobody would hear of what is owed.
     */
    func change(owedPhotos change: ([OwedPhoto]) -> [OwedPhoto]) throws {
        guard let mirror = diskMirror() else { throw Mirror.PhotosUnkept() }
        try mirror.changeDocument(owedPhotosKey, gate: copyGate(familyWorkspace: nil)) { kept in
            let old = OwedPhoto.read(kept)
            let new = change(old)
            return new == old ? kept : try? JSONEncoder().encode(new)
        }
    }
    /*
     * What is owed to the version before stays: this one may never land. Refused while as many other files as are noted wait for
     * theirs: each note may be the only word on its file's photo, so none makes room.
     */
    func owe(_ photo: OwedPhoto) throws {
        var full = false
        try change { owed in
            full = Set(owed.map(\.ref)).subtracting([photo.ref]).count >= OwedPhoto.files
            return full ? owed : owed.filter { $0.ref != photo.ref || $0.versionId != photo.versionId } + [photo]
        }
        if full { throw Mirror.PhotosUnkept() }
    }
    /* These notes are over: their save never landed, or another took its place. One that can't be dropped goes with a later sync. */
    func forget(_ versions: Set<String>, of file: NodeRef) {
        func over(_ one: OwedPhoto) -> Bool { one.ref == file && versions.contains(one.versionId) }
        if owedPhotos().contains(where: over) { try? change { $0.filter { !over($0) } } }
    }

    /* The upload was asked to go. Let go of, or not there after the server refused it, its version never lands; else that refusal is noted. */
    func aborted(_ upload: String, _ fate: DriveAPI.AbortFate, refused: Bool = false) {
        guard owedPhotos().contains(where: { $0.upload == upload }) else { return }
        try? change { owed in
            owed.compactMap { one in
                guard one.upload == upload else { return one }
                var one = one
                if refused { one.refused = true }
                return fate == .aborted || one.refused == true && (fate == .gone || fate == .denied) ? nil : one
            }
        }
    }

    /*
     * Whether this account's word on a file's photo goes into its record, as the server takes one that comes with a new version
     * (nameToPublish in packages/db/src/drive.ts) and as the web asks: it owns the drive, manages the family, or sealed the name
     * there now. Decided by who saves and who sealed the name, so it says nothing of what the file is. Nil while the family's member
     * list isn't known here. Which drive is one's own always is: a save and what is owed run inside a write, which has asked the
     * server for it first.
     */
    func saysPhoto(_ node: NodeView) async -> Bool? {
        if node.metadataSigner?.id.lowercased() == session.userId.lowercased() { return true }
        if isFamilyWorkspace(node.workspaceId) { return await familyJudge?.manages(in: node.workspaceId) }
        return node.workspaceId.lowercased() == shownWorkspace?.workspaceId.lowercased()
    }

    /* Whether the item is itself shared, as the shares were last listed: its folder's row here, if any, may be from a share that ended. */
    func sharedItself(_ ref: NodeRef) -> Bool { shareRoles[ref.workspaceId.lowercased()]?[ref.nodeId] != nil }

    /* Whether the share nearest `item` lets this person only look, as the shares were last listed. */
    private func looksOnly(_ item: Opened) -> Bool {
        let space = item.node.workspaceId
        guard let roots = shareRoles[space.lowercased()] else { return false }
        return EditRights.nearestRole(itemId: item.id, roots: roots) { trustedRow(NodeRef(workspaceId: space, nodeId: $0))?.node.parentId } == "viewer"
    }

    /*
     * The records owed, sealed now: after each sync, of the files this vault holds (a family's only while it is open here). One
     * that is settled, or isn't this person's to write any more, is forgotten. The rest wait, for as long as `OwedPhoto` says,
     * and so does one whose note couldn't be dropped.
     */
    public func payOwedPhotos() async {
        for owed in owedPhotos() {
            let ref = owed.ref
            var limit = OwedPhoto.givenUp
            if trustedRow(ref) != nil {
                limit = (try? await writing {
                    let item = try await exactRow(ref)
                    let old = item.metadata
                    // Without a mirror no feed told of what landed, so the row may be from before the version that is owed.
                    guard item.node.currentVersion?.id == owed.versionId else { return mirror == nil ? OwedPhoto.givenUp : OwedPhoto.landsWithin }
                    guard let says = await saysPhoto(item.node) else { return OwedPhoto.givenUp }
                    guard says, !looksOnly(item) else { return 0 }
                    if old.attributes[photoAttribute()] != owed.value {
                        _ = try await reseal(item, NodeMetadata(name: old.name, mime: old.mime, size: old.size, modified: old.modified, attributes: old.attributes.with(photo: owed.value)))
                    }
                    return 0
                }) ?? OwedPhoto.givenUp
            }
            if photoNow().timeIntervalSince(owed.at) >= limit { try? change { $0.filter { $0 != owed } } }
        }
    }
}

/*
 * What a tool's new version is owed where it may land without its record, since the phone couldn't tell right then whose
 * signatures count, or the server leaves it: the value, sealed for that version. Until then the record has that of the bytes before.
 */
struct OwedPhoto: Codable, Equatable {
    let workspaceId: String
    let nodeId: String
    let versionId: String
    let value: String
    let at: Date
    /* Whose version it is, and whether the server itself refused each completion of it, so that only the upload may still be there. */
    var upload: String? = nil
    var refused: Bool? = nil
    var ref: NodeRef { NodeRef(workspaceId: workspaceId, nodeId: nodeId) }

    /* The most files noted at once. */
    static let files = 100
    /* Noted before its version lands, so another version found this soon may only be the one before. */
    static let landsWithin: TimeInterval = 10 * 60
    /* What can't be sealed for this long, whatever the reason, isn't tried any more: its file is gone, say, or its family. */
    static let givenUp: TimeInterval = 30 * 24 * 60 * 60

    static func read(_ json: Data?) -> [Self] { json.flatMap { try? JSONDecoder().decode([Self].self, from: $0) } ?? [] }
}

extension PhotoSaid {
    var hasPlace: Bool { if case .at = place { true } else { false } }
    var hasTime: Bool { taken != .unknown && taken != .none }
}

extension [String: String] {
    /* With `photo` for the value there was, which was of other bytes or another object. */
    func with(photo: String) -> Self {
        var all = self
        all[photoAttribute()] = photo
        return all
    }
}
