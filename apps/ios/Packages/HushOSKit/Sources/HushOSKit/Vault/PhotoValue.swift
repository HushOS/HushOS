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
     * `copied`: what this account's own value said of the original, for a copy of the same bytes in another drive.
     */
    func photoRead(of source: PlainSource, name: String, mime: String?, copied: PhotoSaid? = nil) async throws -> PhotoSaid {
        let read = try await photoRead(source, unread: photoUnread(name: name, mime: mime), name: name, mime: mime)
        return copied.map { photoCopied(read: read, original: $0) } ?? read
    }

    private func photoRead(_ source: PlainSource, unread: PhotoSaid, name: String, mime: String?) async throws -> PhotoSaid {
        if case .stream = source { return unread }
        let control = RunControl(watchdogMillis: toolWatchdogMillis(), clock: nil)
        defer { control.finish() }
        do {
            // Outside a write's turn, as the parts are sealed: a sync goes ahead meanwhile.
            return try await outsideWriteTurn {
                try await Self.reading(control) {
                    let whole = try PlainReader(source)
                    defer { whole.close() }
                    try whole.readThrough { try control.check() }
                    let bytes: LocalSource
                    switch source {
                    case .file(let url): bytes = try KeptCopy(url: url)
                    case .memory(let data, _): bytes = HeldBytes(data)
                    case .stream: return unread
                    }
                    // A picture that can't be read has its hash all the same.
                    var said = (try? HushOSCore.photoRead(name: name, mime: mime, source: bytes, control: control)) ?? unread
                    try control.check()
                    said.fingerprint = whole.fingerprint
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
}

extension [String: String] {
    /* With `photo` for the value there was, which was of other bytes or another object. */
    func with(photo: String) -> Self {
        var all = self
        all[photoAttribute()] = photo
        return all
    }
}
