import Foundation

/*
 * Some parts of one photo, straight from the phone's library: at their place in its file where the library gives one that opens,
 * else read from the beginning, with what lies before them thrown away. Which of the two it was changes nothing else: whoever takes
 * a part compares it (`LargeBackup`).
 */
enum PhotoParts {
    /* Of a part as the core seals it (`ContentLayout.chunkBytes`). */
    static let bytes: UInt64 = 8 << 20

    /* `parts`: none past the end of its `size` bytes. `each` gets less than a part where the library has less of it by now. */
    static func read(_ photo: PhotoRef, of library: any PhotoLibrary, _ parts: Range<Int>, size: UInt64, _ each: @escaping @Sendable (Int, Data) throws -> Void) async throws {
        if parts.isEmpty { return }
        if let file = try await library.file(of: photo), let handle = try? FileHandle(forReadingFrom: file.url) {
            defer { try? handle.close() }
            try withExtendedLifetime(file) {
                for part in parts {
                    try Task.checkCancellation()
                    // In its own pool: FileHandle hands back autoreleased data, which would pile up to the whole wave.
                    try autoreleasepool {
                        try handle.seek(toOffset: UInt64(part) * bytes)
                        try each(part, try handle.read(upToCount: Int(min(bytes, size - UInt64(part) * bytes))) ?? Data())
                    }
                }
            }
            return
        }
        let cut = Cut(parts, size, each)
        do { try await library.read(photo) { try cut.take($0) } } catch where cut.through { return }
        try cut.end()
    }

    /* The library hands its pieces over on a thread of its own, one after another. */
    private final class Cut: @unchecked Sendable {
        private struct Through: Error {}
        private let lock = NSLock()
        private let parts: Range<Int>
        private let size: UInt64
        private let each: @Sendable (Int, Data) throws -> Void
        private var at: UInt64 = 0
        private var next: Int
        private var part = Data()

        init(_ parts: Range<Int>, _ size: UInt64, _ each: @escaping @Sendable (Int, Data) throws -> Void) {
            (self.parts, self.size, self.each, next) = (parts, size, each, parts.lowerBound)
        }

        /* Every part was handed over: what comes after them isn't read. */
        var through: Bool { lock.withLock { next == parts.upperBound } }

        func take(_ piece: Data) throws {
            try Task.checkCancellation()
            try lock.withLock {
                if next == parts.upperBound { throw Through() }
                var left = piece[...]
                while !left.isEmpty {
                    let from = UInt64(next) * bytes, to = min(from + bytes, size)
                    let some = left.prefix(Int(min((at < from ? from : to) - at, UInt64(left.count))))
                    if at >= from { part.append(some) }
                    at += UInt64(some.count)
                    left = left.dropFirst(some.count)
                    if at < to { continue }
                    try hand()
                    if next == parts.upperBound { throw Through() }
                }
            }
        }

        /* The library had less than that. */
        func end() throws { try lock.withLock { if next < parts.upperBound { try hand() } } }

        private func hand() throws {
            defer { (next, part) = (next + 1, Data()) }
            try each(next, part)
        }
    }
}
