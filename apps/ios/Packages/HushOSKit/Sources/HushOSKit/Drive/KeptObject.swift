import Foundation
import HushOSCore

/*
 * A kept version read for the Files app, which gets a copy of its own (`Vault.contentsForFiles`, `FamilyFilesSource.download`).
 * Its sealed object is held open once, and both readings of a piece come from that one file: `KeptStore.place` writes an
 * object beside and renames it, never into the one there, so what is held can't change under it. The tag is checked over the
 * second reading too, before the last of a chunk is given out. Nothing here is ever a chunk in memory: iOS ends a Files
 * extension at 20 MB.
 */
final class KeptObject: Sendable {
    /*
     * The copy ended here: removed meanwhile, damaged, or read again as something else than was proven. Not the person's to hear:
     * the rest comes from the server, or nothing is opened. The whole chunks written before are right.
     */
    struct Lost: Error {}

    let place: KeptPlace
    let card: CopyCard
    private let source: KeptFileSource
    private let hold: Offline.Hold?

    var content: Content { card.content }

    /*
     * The version kept at `place`, while this account is the one signed in and nothing of it is being removed: asked in one go
     * with opening it, under the copies' lock and then the lists'. Neither is held while it is read (`stands`).
     */
    static func open(_ place: KeptPlace, accountKey: Data, session: SharedKeychain.Session, gate: FamilyCopyGate) -> KeptObject? {
        guard KeptStore.isBegun() else { return nil }
        return try? gate.perform {
            try Offline.acting(for: session) {
                // The last account's files, still to go.
                guard !Offline.isOwed else { throw Lost() }
                let store = KeptStore(userId: session.userId)
                func held() throws -> (card: CopyCard, object: KeptFileSource) {
                    guard case .there(let key) = store.openKey(accountKey: accountKey), let held = store.held(place, key) else { throw Lost() }
                    return held
                }
                guard let family = place.groupId else {
                    let (card, object) = try held()
                    return KeptObject(place, card, object, nil)
                }
                let (found, hold) = try Offline.opening(family: family, workspace: place.workspaceId, held)
                return KeptObject(place, found.card, found.object, hold)
            }
        }
    }

    private init(_ place: KeptPlace, _ card: CopyCard, _ source: KeptFileSource, _ hold: Offline.Hold?) {
        (self.place, self.card, self.source, self.hold) = (place, card, source, hold)
    }

    /* Nobody removed it since, nor let go of its family. */
    var stands: Bool { source.isNamed && hold?.stands != false }

    /* Whether it is the contents the item's row names. One sealed on this phone is another object of the same bytes. */
    func isOf(_ version: VersionView?, size: UInt64?) -> Bool {
        guard let version, version.id.lowercased() == place.versionId, size == content.plaintextSize else { return false }
        return card.sealedHere || version.objectId.lowercased() == content.objectId.lowercased()
    }

    #if DEBUG
    /* Tests: runs between the two readings of a chunk. */
    @TaskLocal static var whenProven: (@Sendable (UInt64) -> Void)?
    #endif

    /* One chunk, read and proven whole before any of it is opened. */
    func chunk(_ index: UInt64) async throws -> KeptChunk {
        guard stands else { throw Lost() }
        do {
            let range = try chunkRange(suite: content.suite, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes, index: index)
            let chunk = KeptChunk(opener: try ChunkOpener(content: content, index: index), source: source, start: range.start)
            try chunk.each(to: range.end - range.start + 1) { try chunk.opener.take(piece: $0) }
            try chunk.opener.prove()
            #if DEBUG
            Self.whenProven?(index)
            #endif
            return chunk
        } catch { throw Lost() }
    }
}

struct KeptChunk: DownloadedChunk {
    fileprivate let opener: ChunkOpener
    fileprivate let source: KeptFileSource
    fileprivate let start: UInt64

    fileprivate func each(to length: UInt64, _ body: (Data) throws -> Void) throws {
        var at: UInt64 = 0
        while at < length {
            let piece = try source.readAt(offset: start + at, length: min(UInt64(SealedChunk.piece), length - at))
            at += UInt64(piece.count)
            try body(piece)
        }
    }

    func write(_ take: (Data) throws -> Void) throws {
        // What the writing itself says (a full disk, a session that ended) goes to whoever asked, as it is.
        var refused: Error?
        do {
            try each(to: opener.sealedLength()) { piece in
                let bytes = try opener.open(piece: piece)
                guard !bytes.isEmpty else { return }
                do { try take(bytes) } catch { refused = error; throw error }
            }
        } catch { throw refused ?? KeptObject.Lost() }
    }
}
