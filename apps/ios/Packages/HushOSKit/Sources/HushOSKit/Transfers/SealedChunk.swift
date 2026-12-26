import Foundation
import HushOSCore

/* One chunk of a download, handed over in pieces to be written: `take` once for each, in order. */
public protocol DownloadedChunk {
    func write(_ take: (Data) throws -> Void) throws
}

extension Data: DownloadedChunk {
    public func write(_ take: (Data) throws -> Void) throws { try take(self) }
}

/*
 * A stored chunk on its way to a file, never whole in memory: iOS ends a Files extension at 20 MB, a chunk is 8 MB, and
 * opening one in memory took four of it. Its sealed bytes go to a file without a name as they come, which is gone with this
 * object, however the process ends. Nothing of it is opened before the whole chunk is proven (the core's `ChunkOpener`).
 */
final class SealedChunk: DownloadedChunk, @unchecked Sendable {
    static let piece = 256 << 10

    private let opener: ChunkOpener
    private let aside: FileHandle
    private let gate: FamilyCopyGate?
    /* As the server has it, instead of opened: what is kept on the phone. */
    private let sealed: Bool
    /* Written by the request's own queue, one piece after another, and read once the request ended. */
    private var waiting = Data()
    private var length = 0

    /* Fetches chunk `index` and proves it. Every write only while `gate` lets it. */
    static func fetch(_ api: DriveAPI, _ url: URL, _ opened: OpenedVersion, _ index: UInt64, sealed: Bool = false, gate: FamilyCopyGate?) async throws -> SealedChunk {
        let chunk = try SealedChunk(content: opened.content, index: index, sealed: sealed, gate: gate)
        try await api.range(url, try opened.range(index)) { try chunk.take($0) }
        try chunk.prove()
        return chunk
    }

    init(content: Content, index: UInt64, sealed: Bool = false, gate: FamilyCopyGate? = nil) throws {
        opener = try ChunkOpener(content: content, index: index)
        self.sealed = sealed
        self.gate = gate
        func made() throws -> FileHandle {
            let path = AppGroup.temporary.appendingPathComponent("chunk-\(UUID().uuidString)").path
            let file = open(path, O_RDWR | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
            guard file >= 0 else { throw CocoaError(errno == ENOSPC ? .fileWriteOutOfSpace : .fileWriteUnknown) }
            let handle = FileHandle(fileDescriptor: file, closeOnDealloc: true)
            // Never written under a name: it would outlive this object.
            guard unlink(path) == 0 else { throw CocoaError(.fileWriteUnknown) }
            return handle
        }
        aside = try gate.map { try $0.perform(made) } ?? made()
    }

    func take(_ bytes: Data) throws {
        var at = bytes.startIndex
        while at < bytes.endIndex {
            let end = min(bytes.endIndex, at + Self.piece - waiting.count)
            waiting.append(bytes[at ..< end])
            at = end
            if waiting.count == Self.piece { try setAside() }
        }
    }

    private func setAside() throws {
        guard !waiting.isEmpty else { return }
        if let gate { try gate.perform { try aside.write(contentsOf: waiting) } } else { try aside.write(contentsOf: waiting) }
        try opener.take(piece: waiting)
        length += waiting.count
        waiting.removeAll(keepingCapacity: true)
    }

    func prove() throws {
        try setAside()
        waiting = Data()
        try opener.prove()
    }

    func write(_ take: (Data) throws -> Void) throws {
        let end = sealed ? length : Int(opener.sealedLength())
        try aside.seek(toOffset: 0)
        var at = 0
        while at < end {
            guard let piece = try aside.read(upToCount: min(Self.piece, end - at)), !piece.isEmpty else { throw CocoaError(.fileReadUnknown) }
            at += piece.count
            let bytes = sealed ? piece : try opener.open(piece: piece)
            if !bytes.isEmpty { try take(bytes) }
        }
    }
}
