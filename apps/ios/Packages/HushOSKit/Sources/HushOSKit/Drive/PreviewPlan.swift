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

    /*
     * What to read the picture from, and which of the file's pictures it is. Nil when ImageIO counts a HEIF's pictures another way
     * than `PictureHeader`: it would draw one nobody planned.
     */
    var source: (CGImageSource, at: Int)? {
        switch header.kind {
        case .jpeg, .gif: return PlainFile.source(file, hiding: header.extras, upTo: header.end).map { ($0, 0) }
        case .png, .webp: return CGImageSourceCreateWithURL(file as CFURL, nil).map { ($0, 0) }
        case .heif:
            guard let source = CGImageSourceCreateWithURL(file as CFURL, nil), CGImageSourceGetPrimaryImageIndex(source) == header.place else { return nil }
            return (source, header.place)
        }
    }

    private static func all(_ header: PictureHeader) -> Int {
        let width = header.width, pixels = header.pixels
        switch (header.kind, header.reading) {
        case (.jpeg, .pieces): return (pixels > 64_000_000 ? 9 * mb + pixels : pixels > 50_000_000 ? 8 * mb : 7 * mb) + width * 110
        case (.jpeg, .shrunk): return 7 * mb + pixels * 3 / 5 + width * 120
        case (.png, .pieces): return 5 * mb + width * (header.pixelBytes > 8 ? 3800 : 1480)
        // Whatever its size: the system's libraries, the small picture a few times over, and the whole one halved until its long side is
        // under 1024. The decoder's buffers, each of one tile. And 24 KB for a tile, each of the three times it may be drawn (`encoded` in
        // Thumbnails): where no chip scales them, as on GitHub's Macs, the graphics driver takes 1 MB for every 50 and keeps it.
        case (.heif, .pieces): return 10 * mb + header.tile.pixels * 6 + 3 * header.tiles * 24 << 10
        case (.heif, .whole) where header.pixelBytes > 12: return 96 * mb + pixels * header.pixelBytes
        default: return 6 * mb + pixels * header.pixelBytes
        }
    }

    /* The least a video takes. With less room it isn't opened. */
    static let leastForVideo = 8 * mb

    /* A video's frame. What the device's own decoder takes is decoded outside this process. */
    static func video(_ track: CMFormatDescription) -> Int {
        let size = CMVideoFormatDescriptionGetDimensions(track), pixels = min(1 << 40, abs(Int(size.width) * Int(size.height)))
        return inHardware(track) ? leastForVideo : max(leastForVideo, 4 * mb + pixels * 7 / 2)
    }

    /*
     * Asked for this very track, for a decoder that takes a kind doesn't take every size and form of it: a session that must have the
     * hardware is made and ended at once, in 10 to 80 ms and less than 2 MB.
     */
    private static func inHardware(_ track: CMFormatDescription) -> Bool {
        var session: VTDecompressionSession?
        let must = [kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder: true] as CFDictionary
        guard VTDecompressionSessionCreate(allocator: nil, formatDescription: track, decoderSpecification: must, imageBufferAttributes: nil,
                                           outputCallback: nil, decompressionSessionOut: &session) == noErr, let session else { return false }
        defer { VTDecompressionSessionInvalidate(session) }
        // One for a kind there is no hardware for is made all the same, and doesn't say so.
        var has: CFTypeRef?
        VTSessionCopyProperty(session, key: kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder, allocator: nil, valueOut: &has)
        return has as? Bool == true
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
