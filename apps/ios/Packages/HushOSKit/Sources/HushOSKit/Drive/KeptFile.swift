import Foundation
import HushOSCore

/*
 * A file kept on this phone, held open for whoever reads it: sealed (KeptStore), and opened piece by piece into memory, or
 * readable, as an earlier HushOS kept it. Open already, it is read to its end whatever takes its place or removes it; what may
 * no longer be shown is stopped by its reader (ArchiveSessions, PhotoHold), never by the file being gone.
 */
enum KeptFile: Sendable {
    case readable(any LocalSource)
    case sealed(KeptFileSource, Content)

    func archive(tar: Bool, _ control: RunControl) throws -> ZipArchiveSession {
        switch self {
        case .readable(let copy): try tar ? .openLocalTar(source: copy, control: control) : .openLocal(source: copy, control: control)
        case .sealed(let file, let content):
            try tar ? .openSealedTar(source: file, content: content, control: control) : .openSealed(source: file, content: content, control: control)
        }
    }

    func photoInfo(_ control: RunControl) throws -> PhotoInfo {
        switch self {
        case .readable(let copy): try photoInfoLocal(source: copy, control: control)
        case .sealed(let file, let content):
            try HushOSCore.photoInfo(reader: try VersionReader.overFile(source: file, content: content, control: control))
        }
    }
}

extension Offline {
    /*
     * This version's file, from what is sealed or else the readable copy at `url`; nil when neither is here or opens. A
     * family's together with what it is held to, opened in the one hold of the lock that asks whether it is being removed.
     * It reads the file's first and last piece: never on the main thread.
     */
    static func keptFile(_ place: KeptPlace?, readable url: URL?, family groupId: String?, workspace: String?) throws -> (KeptFile, Hold?)? {
        // Readable or not, nothing here is this account's while the last one's isn't gone (KeptOwed).
        if isOwed { return nil }
        var sealed: KeptStore.Copy?
        if let place, let kept = KeptLists.sealed, case .there(let copy) = kept.store.open(place, kept.key) { sealed = copy }
        guard sealed != nil || url != nil else { return nil }
        let open = { () throws -> KeptFile in
            if let sealed { return .sealed(try KeptFileSource(sealed.object), sealed.card.content) }
            return .readable(try KeptCopy(url: url!))
        }
        guard let groupId else { return (try open(), nil) }
        let (file, hold) = try opening(family: groupId, workspace: workspace ?? "", open)
        return (file, hold)
    }

    static func keptFile(of item: Opened, family groupId: String?) throws -> (KeptFile, Hold?)? {
        try keptFile(KeptPlace(item, family: groupId), readable: localCopy(of: item, family: groupId), family: groupId, workspace: item.node.workspaceId)
    }

    static func keptFile(_ entry: Entry) throws -> (KeptFile, Hold?)? {
        guard let entry = current(entry) else { return nil }
        return try keptFile(entry.sealed == true ? KeptPlace(entry) : nil, readable: readable(entry), family: entry.groupId, workspace: entry.workspaceId)
    }

    /*
     * A copy of a kept file at `destination`, for what takes only a file (Quick Look, the share sheet), written under `gate` and there
     * only once it is whole. False when it isn't kept, is being removed, or a piece of it doesn't open: it is fetched then.
     * Throws PhoneFull where there is no room for it.
     */
    public static func copyKept(_ item: Opened, family groupId: String?, to destination: URL, gate: FamilyCopyGate) async throws -> Bool {
        if let file = localCopy(of: item, family: groupId), try clone(file, to: destination, gate) { return true }
        return try await copySealed(KeptPlace(item, family: groupId), to: destination, gate: gate)
    }

    /*
     * One still to be sealed: a copy of it all the same, which the disk makes at once out of the same blocks, since the file itself
     * goes as soon as it is sealed. False when it went before it could be copied: it is sealed by then.
     */
    private static func clone(_ file: URL, to destination: URL, _ gate: FamilyCopyGate) throws -> Bool {
        let files = FileManager.default, partial = destination.deletingLastPathComponent().appendingPathComponent("\(UUID().uuidString).part")
        return try gate.perform {
            try files.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
            guard (try? files.copyItem(at: file, to: partial)) != nil, Darwin.rename(partial.path, destination.path) == 0 else {
                try? files.removeItem(at: partial)
                return false
            }
            return true
        }
    }

    /*
     * What a kept file is shown and handed on from where only a file will do: a whole copy of it
     * where the copies made to open a file lie, so it goes when they do (TemporaryCopies). Nil when neither is here or opens;
     * PhoneFull where there is no room for it. `own`: this account's
     * drive; what is kept from any other is a share's, and nothing is copied out before it is known.
     */
    public static func openedCopy(_ entry: Entry, own: String?, gate: FamilyCopyGate, in temporary: URL = AppGroup.temporary,
                                  room: @escaping @Sendable () -> Int64? = { nil }) async throws -> CopyUse? {
        guard let entry = current(entry), !isGoing(entry.keptID), isHere(entry) else { return nil }
        guard let workspace = entry.workspaceId, entry.groupId != nil || own != nil, let folder = TemporaryCopies.openedFolder(
            itemId: entry.id, version: entry.versionId, familyWorkspace: entry.groupId == nil ? nil : workspace,
            shareWorkspace: entry.groupId == nil && workspace.lowercased() != own?.lowercased() ? workspace : nil, in: temporary) else { return readable(entry).map(CopyUse.init(kept:)) }
        let copy = TemporaryCopies.use(folder, entry.name, gate: gate)
        do {
            try await copy.whole { copy in
                if let file = readable(entry), try clone(file, to: copy.file, copy.gate) { return }
                guard try await copySealed(KeptPlace(entry), to: copy.file, gate: copy.gate, room: room) else { throw NotKept() }
            }
        } catch is NotKept { return nil }
        try gate.check()
        return copy
    }

    /* What was asked for isn't kept, or doesn't open: whoever can fetch it does. */
    public struct NotKept: Error {}

    /* `written` (after each piece) and `room`: for a test. */
    static func copySealed(_ place: KeptPlace?, to destination: URL, gate: FamilyCopyGate, written: @escaping @Sendable (UInt64) -> Void = { _ in },
                           room: @escaping @Sendable () -> Int64? = { nil }) async throws -> Bool {
        guard let place, hasSealed(place) else { return false }
        let control = RunControl(watchdogMillis: toolWatchdogMillis(), clock: nil)
        defer { control.finish() }
        return try await withTaskCancellationHandler {
            // Not detached: a test's own folders go with it.
            try await Task(priority: .userInitiated) {
                let kept: KeptFile?
                do { kept = try keptFile(place, readable: nil, family: place.groupId, workspace: place.workspaceId)?.0 } catch is KeepEnded { return false } catch is KeepLater { return false }
                guard case .sealed(let file, let content)? = kept else { return false }
                let reader = try VersionReader.overFile(source: file, content: content, control: control)
                if let free = room() ?? KeptStore.free(), free < Int64(clamping: reader.size()) { throw PhoneFull() }
                let files = FileManager.default
                // A name of this run's own: another to the same place writes nothing into it, and deletes nothing of it.
                let partial = destination.deletingLastPathComponent().appendingPathComponent("\(UUID().uuidString).part")
                do {
                    try gate.perform {
                        try files.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
                        try Data().write(to: partial)
                    }
                    let handle = try FileHandle(forWritingTo: partial)
                    defer { try? handle.close() }
                    var at: UInt64 = 0, handedOn = true
                    while at < reader.size() {
                        // Damaged, or not to be read now: nothing of it is handed on, and it is fetched.
                        guard let piece = try? reader.readAt(offset: at, length: 1 << 22), !piece.isEmpty else {
                            handedOn = false
                            break
                        }
                        try gate.perform { try handle.write(contentsOf: piece) }
                        at += UInt64(piece.count)
                        written(at)
                    }
                    guard handedOn else {
                        try? files.removeItem(at: partial)
                        try Task.checkCancellation()
                        return false
                    }
                    try gate.perform {
                        if files.fileExists(atPath: destination.path) { try files.removeItem(at: destination) }
                        try files.moveItem(at: partial, to: destination)
                    }
                    return true
                } catch {
                    try? files.removeItem(at: partial)
                    throw PhoneFull.is(error) ? PhoneFull() : error
                }
            }.value
        } onCancel: { control.cancel() }
    }
}

/* No room on this phone for a whole copy of a kept file. Said after what couldn't be done ("Couldn’t open …"). */
public struct PhoneFull: WordedError {
    public var errorDescription: String? { "Not enough room on this phone." }

    static func `is`(_ error: Error) -> Bool {
        let error = error as NSError
        return error.domain == NSCocoaErrorDomain && error.code == NSFileWriteOutOfSpaceError || error.domain == NSPOSIXErrorDomain && error.code == Int(ENOSPC)
            || (error.userInfo[NSUnderlyingErrorKey] as? Error).map(Self.is) == true
    }
}
