import CoreMedia
import Foundation
import ImageIO
import VideoToolbox
#if os(iOS)
import os
#endif

/*
 * What making a file's small picture takes, for a process that iOS ends when it takes too much. ImageIO decodes some kinds piece by
 * piece, in a few MB whatever their size, and others whole first. Only what was measured to go piece by piece is counted as that
 * (`PictureHeader.Reading`); everything else is counted whole. The figures are the kernel's, on a Mac and in the simulator, and
 * the higher of the two; PreviewMemoryTests holds them.
 */
public struct PreviewPlan {
    private static let mb = 1 << 20

    /* The most memory it takes at a time, over what the process has already. */
    let bytes: Int
    /* False: only the small picture its camera put in the file. */
    let whole: Bool
    let header: PictureHeader
    private let file: URL

    /*
     * What this process may take now for one: what iOS says is left, less what a save beside it needs. Zero left is none, not no
     * limit. `otherwise` where there is no limit to ask about (the simulator).
     */
    static func room(otherwise: Int) -> Int {
        #if os(iOS) && !targetEnvironment(simulator)
        return os_proc_available_memory() - 3 * mb
        #else
        return otherwise
        #endif
    }

    /* The Files extension has 20 MB in all: less the 8 to 10 it has at rest in the simulator, and a save. */
    static var inFiles: Int { room(otherwise: 8 * mb) }
    /* The share sheet has about 120 MB in all. */
    public static var inShareSheet: Int { room(otherwise: 60 * mb) }

    /* Nil for a file that takes more than `room`, and for one `PictureHeader` doesn't know. With no room it isn't opened. */
    init?(_ file: URL, room: Int = .max) {
        guard room >= 4 * Self.mb, let header = PictureHeader(file) else { return nil }
        let beside = 3 * header.beside
        var (bytes, whole) = (Self.all(header) + 3 * header.tile.length + beside, true)
        if bytes > room, let small = header.small { (bytes, whole) = (6 * Self.mb + small.pixels * 10 + 3 * small.length + beside, false) }
        guard bytes <= room else { return nil }
        (self.bytes, self.whole, self.header, self.file) = (bytes, whole, header, file)
    }

    /* What to read the picture from. */
    var source: CGImageSource? {
        guard header.kind == .jpeg || header.kind == .gif else { return CGImageSourceCreateWithURL(file as CFURL, nil) }
        return PlainFile.source(file, hiding: header.extras, upTo: header.end)
    }

    private static func all(_ header: PictureHeader) -> Int {
        let width = header.width, pixels = header.pixels
        switch (header.kind, header.reading) {
        case (.jpeg, .pieces): return (pixels > 64_000_000 ? 9 * mb + pixels : pixels > 50_000_000 ? 8 * mb : 7 * mb) + width * 110
        case (.jpeg, .shrunk): return 7 * mb + pixels * 3 / 5 + width * 120
        case (.png, .pieces): return 5 * mb + width * (header.pixelBytes > 8 ? 3800 : 1480)
        case (.heif, .pieces): return 7 * mb + header.tile.pixels * 6 + pixels * 3 / 20
        case (.heif, .whole) where header.pixelBytes > 12: return 83 * mb + pixels * header.pixelBytes
        default: return 6 * mb + pixels * header.pixelBytes
        }
    }

    /* The least a video takes. With less room it isn't opened. */
    static let leastForVideo = 8 * mb

    /* A video's frame. What the device has a decoder for is decoded outside this process. */
    static func video(width: CGFloat, height: CGFloat, codec: CMVideoCodecType) -> Int {
        let pixels = abs(width * height)
        guard pixels.isFinite, pixels < 1e12 else { return .max }
        return VTIsHardwareDecodeSupported(codec) ? leastForVideo : max(leastForVideo, 4 * mb + Int(pixels) * 7 / 2)
    }
}

/*
 * A file without what its picture can do without. A phone writes a brightness map and how to use it beside a JPEG, and drawing with
 * them takes twice the memory for the same small picture: each extra becomes a comment, and what says how it looks and which way up
 * it is stays. Of a GIF only the first picture is left. The file is read where it lies: a page is copied only where a mark is
 * changed, and nothing reaches the disk.
 */
enum PlainFile {
    /* As `PictureHeader` found them: where each extra begins, and where the first picture ends. */
    static func source(_ file: URL, hiding extras: [Int], upTo end: Int?) -> CGImageSource? {
        let handle = open(file.path, O_RDONLY)
        guard handle >= 0 else { return nil }
        defer { close(handle) }
        var about = stat()
        guard fstat(handle, &about) == 0, about.st_size > 4 else { return nil }
        let count = min(Int(about.st_size), end.map { $0 + 1 } ?? .max)
        guard let bytes = mmap(nil, count, PROT_READ | PROT_WRITE, MAP_PRIVATE, handle, 0), bytes != MAP_FAILED else { return nil }
        let mapped = UnsafeMutableRawBufferPointer(start: bytes, count: count)
        // The file is the one that was looked at, unless somebody wrote to it since.
        for at in extras where at + 1 < count { mapped[at + 1] = 0xFE }
        // How a GIF says it is over.
        if let end, end < count { mapped[end] = 0x3B }
        guard let provider = CGDataProvider(dataInfo: nil, data: bytes, size: count, releaseData: { _, data, size in munmap(UnsafeMutableRawPointer(mutating: data), size) }) else {
            munmap(bytes, count)
            return nil
        }
        return CGImageSourceCreateWithDataProvider(provider, nil)
    }
}
