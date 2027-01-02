import Foundation
import HushOSCore

/*
 * A readable copy whose name is gone from the disk (docs/photos-design.md 3.8): only who holds this can read it, and its bytes are
 * gone as it is let go of, also where iOS stops the app. Read by its place, so whoever reads it moves nothing for another.
 */
final class NamelessFile: LocalSource, @unchecked Sendable {
    private let handle: FileHandle
    private let length: UInt64
    let modified: Date

    /* Takes the file at `url` from there. Nobody writes to it any more. */
    init(taking url: URL) throws {
        handle = try FileHandle(forReadingFrom: url)
        length = try handle.seekToEnd()
        modified = try FileManager.default.attributesOfItem(atPath: url.path)[.modificationDate] as? Date ?? Date()
        try FileManager.default.removeItem(at: url)
    }

    deinit { try? handle.close() }

    func size() -> UInt64 { length }

    func readAt(offset: UInt64, length: UInt64) throws -> Data {
        guard offset < self.length else { return Data() }
        var bytes = Data(count: Int(min(length, self.length - offset))), read = 0
        while read < bytes.count {
            let count = bytes.withUnsafeMutableBytes { pread(handle.fileDescriptor, $0.baseAddress! + read, $0.count - read, off_t(offset) + off_t(read)) }
            if count < 0, errno == EINTR { continue }
            guard count >= 0 else { throw CocoaError(.fileReadUnknown) }
            if count == 0 { break }
            read += count
        }
        return bytes.prefix(read)
    }
}
