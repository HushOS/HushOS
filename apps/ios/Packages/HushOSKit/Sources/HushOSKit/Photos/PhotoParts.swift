import Foundation

/*
 * Some parts of one photo, straight from the phone's library: at their place in its file where the library gives one that opens,
 * else read from the beginning, with what lies before them thrown away. Which of the two it was changes nothing else: whoever takes
 * a part compares it (`LargeBackup`). The last one is handed over only once nothing came behind it.
 */
enum PhotoParts {
    /* Of a part as the core seals it (`ContentLayout.chunkBytes`). */
    static let bytes: UInt64 = 8 << 20

    /*
     * `parts`: in their order, none past the end of its `size` bytes. `each` gets less than a part where the library has less of it
     * by now; with more of it, the photo is another (SourceChanged). What `each` throws is thrown on. `asking`: before each part is
     * read, and each piece the library hands over (`BackupMay`), and not only before one is sealed: what comes before it may take a
     * while.
     */
    static func read(_ photo: PhotoRef, of library: any PhotoLibrary, _ parts: some Collection<Int>, size: UInt64, asking: @escaping @Sendable () throws -> Void, _ each: @escaping @Sendable (Int, Data) throws -> Void) async throws {
        if parts.isEmpty { return }
        if let file = try await library.file(of: photo), let handle = try? FileHandle(forReadingFrom: file.url) {
            defer { try? handle.close() }
            try withExtendedLifetime(file) {
                for part in parts {
                    try Task.checkCancellation()
                    try asking()
                    // In its own pool: FileHandle hands back autoreleased data, which would pile up to the whole wave.
                    try autoreleasepool {
                        let from = UInt64(part) * bytes, count = min(bytes, size - from)
                        try handle.seek(toOffset: from)
                        // Of the last part one byte more than it has.
                        let read = try handle.read(upToCount: Int(count) + (from + count == size ? 1 : 0)) ?? Data()
                        if read.count > count { throw SourceChanged() }
                        try each(part, read)
                    }
                }
            }
            return
        }
        let cut = Cut(Array(parts), size, each)
        do { try await library.read(photo) {
            try asking()
            try cut.take($0)
        } } catch { if cut.ended == nil { throw error } }
        switch cut.ended {
        case nil: try cut.end()
        case is Cut.Through: return
        case let error?: throw error
        }
    }

    /* The library hands its pieces over on a thread of its own, one after another. */
    private final class Cut: @unchecked Sendable {
        /* Every part was handed over: what comes after them isn't read. */
        struct Through: Error {}
        private let lock = NSLock()
        private let parts: [Int]
        private let size: UInt64
        private let each: @Sendable (Int, Data) throws -> Void
        private var at: UInt64 = 0
        /* How many were handed over. */
        private var next = 0
        private var part = Data()
        /* What it stopped the library with. */
        private var over: (any Error)?
        var ended: (any Error)? { lock.withLock { over } }

        init(_ parts: [Int], _ size: UInt64, _ each: @escaping @Sendable (Int, Data) throws -> Void) {
            (self.parts, self.size, self.each) = (parts, size, each)
        }

        func take(_ piece: Data) throws {
            try Task.checkCancellation()
            try lock.withLock {
                if let over { throw over }
                do { try cut(piece) } catch {
                    over = error
                    throw error
                }
            }
        }

        private func cut(_ piece: Data) throws {
            var left = piece[...]
            while !left.isEmpty {
                if at == size { throw SourceChanged() }
                let from = UInt64(parts[next]) * bytes, to = min(from + bytes, size)
                let some = left.prefix(Int(min((at < from ? from : to) - at, UInt64(left.count))))
                if at >= from { part.append(some) }
                at += UInt64(some.count)
                left = left.dropFirst(some.count)
                // The last one waits for the library's end.
                if at < to || to == size { continue }
                try hand()
                if next == parts.count { throw Through() }
            }
        }

        /* The library has no more: of the last part, or of one that is shorter by now. */
        func end() throws { try lock.withLock { if next < parts.count { try hand() } } }

        private func hand() throws {
            try each(parts[next], part)
            (next, part) = (next + 1, Data())
        }
    }
}
