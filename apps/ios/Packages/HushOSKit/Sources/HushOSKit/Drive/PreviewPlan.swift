import Foundation
import ImageIO
import UniformTypeIdentifiers
import VideoToolbox
#if os(iOS)
import os
#endif

/*
 * What making a file's small picture takes, told from its header, for an extension that iOS ends when it takes too much. ImageIO
 * decodes some kinds piece by piece, in a few MB whatever their size, and others whole first. The figures are the kernel's, on a
 * Mac and in the simulator, and the higher of the two; PreviewMemoryTests holds them.
 */
public struct PreviewPlan {
    private static let mb = 1 << 20

    /* The most memory it takes at a time, over what the process has already. */
    let bytes: Int
    /* What to read the picture from. */
    let source: CGImageSource
    /* False: only the small picture its camera put in the file. */
    let whole: Bool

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

    /* Nil for a file that takes more than `room`, or whose header doesn't say how large it is. */
    init?(_ given: CGImageSource, at file: URL, room: Int = .max) {
        guard let type = CGImageSourceGetType(given) as String? else { return nil }
        // Before its header is read: that alone loads the whole raw decoder.
        if UTType(type)?.conforms(to: .rawImage) == true {
            guard 40 * Self.mb <= room else { return nil }
            (bytes, source, whole) = (40 * Self.mb, given, false)
            return
        }
        guard let about = CGImageSourceCopyPropertiesAtIndex(given, 0, [kCGImageSourceShouldCache: false] as CFDictionary) as? [CFString: Any],
              let width = about[kCGImagePropertyPixelWidth] as? Int, let height = about[kCGImagePropertyPixelHeight] as? Int, width > 0, height > 0 else { return nil }
        let (pixels, over) = width.multipliedReportingOverflow(by: height)
        guard !over, pixels < 1 << 40 else { return nil }
        let depth = max(1, ((about[kCGImagePropertyDepth] as? Int ?? 8) + 7) / 8)
        let tiff = about[kCGImagePropertyTIFFDictionary] as? [CFString: Any]
        let tile = (tiff?[kCGImagePropertyTIFFTileWidth] as? Int).flatMap { wide in (tiff?[kCGImagePropertyTIFFTileLength] as? Int).map { $0.multipliedReportingOverflow(by: wide) } }
        var (from, own) = (given, false)
        let bytes: Int
        switch UTType(type) {
        case .jpeg?:
            if (about[kCGImagePropertyJFIFDictionary] as? [CFString: Any])?[kCGImagePropertyJFIFIsProgressive] as? Bool == true {
                bytes = 6 * Self.mb + pixels * 2 / 5 + width * 120
            } else if pixels > 64_000_000 {
                bytes = 9 * Self.mb + pixels
            } else {
                let plain = PlainJPEG.source(file), inks = about[kCGImagePropertyColorModel] as? String == kCGImagePropertyColorModelCMYK as String
                from = plain ?? given
                bytes = plain == nil ? 20 * Self.mb : inks ? 9 * Self.mb : min(9 * Self.mb, 6 * Self.mb + width * 260)
            }
        case .png?:
            let read = (about[kCGImagePropertyPNGDictionary] as? [CFString: Any])?[kCGImagePropertyPNGInterlaceType] as? Int ?? 0
            let indexed = about[kCGImagePropertyIsIndexed] as? Bool == true
            bytes = read != 0 || indexed ? 4 * Self.mb + pixels * 4 * depth : 5 * Self.mb + width * 4 * depth * 370
        case .heic?, .heif?, UTType("public.avif")?:
            let inTiles = tile.map { !$0.overflow && $0.partialValue <= 4 << 20 } ?? false
            // More than 8 bits: 82 MB at 12 MP and 89 at 48, on a Mac.
            let all = !inTiles ? 6 * Self.mb + pixels * 6 : depth > 1 ? 83 * Self.mb + pixels / 4 : min(15 * Self.mb, 11 * Self.mb / 2 + pixels * 3 / 10)
            // Phones put a small picture of it in the file, which is decoded alone.
            own = all > room
            bytes = own ? 8 * Self.mb : all
        case .tiff?:
            bytes = tile == nil ? 6 * Self.mb + width * 4 * depth * (depth > 1 ? 180 : 100) : 3 * Self.mb + pixels * 9 / 2 * depth
        case .bmp?:
            bytes = 6 * Self.mb + width * 4 * 100
        case UTType("public.jpeg-2000")?:
            bytes = 10 * Self.mb
        case .webP? where Self.isLossy(file):
            bytes = 3 * Self.mb + pixels * 4
        default:
            bytes = 4 * Self.mb + pixels * 8 * depth
        }
        guard bytes <= room else { return nil }
        (self.bytes, source, whole) = (bytes, from, !own)
    }

    /* A video's frame. What the device has a decoder for is decoded outside this process. */
    static func video(width: CGFloat, height: CGFloat, codec: CMVideoCodecType) -> Int {
        let pixels = abs(width * height)
        guard pixels.isFinite, pixels < 1e12 else { return .max }
        return VTIsHardwareDecodeSupported(codec) ? 8 * mb : 4 * mb + Int(pixels) * 7 / 2
    }

    private static func isLossy(_ file: URL) -> Bool {
        guard let handle = try? FileHandle(forReadingFrom: file) else { return false }
        defer { try? handle.close() }
        return (try? handle.read(upToCount: 16))?.dropFirst(12) == Data("VP8 ".utf8)
    }
}

/*
 * A JPEG whose extras aren't seen: a phone writes a brightness map and how to use it beside its picture, and drawing with them
 * takes twice the memory for the same small picture. What says how it looks and which way up it is stays. The file is read where
 * it lies: a page is copied only where a mark is changed, and nothing reaches the disk.
 */
enum PlainJPEG {
    /* No header is this long. Every page of one that says so would be copied. */
    private static let most = 4 << 20

    /* Nil when it isn't put together as a JPEG is. */
    static func source(_ file: URL) -> CGImageSource? {
        let handle = open(file.path, O_RDONLY)
        guard handle >= 0 else { return nil }
        defer { close(handle) }
        var about = stat()
        guard fstat(handle, &about) == 0, about.st_size > 4, let bytes = mmap(nil, Int(about.st_size), PROT_READ | PROT_WRITE, MAP_PRIVATE, handle, 0), bytes != MAP_FAILED else { return nil }
        let mapped = UnsafeMutableRawBufferPointer(start: bytes, count: Int(about.st_size))
        guard hideExtras(mapped), let provider = CGDataProvider(dataInfo: nil, data: bytes, size: mapped.count, releaseData: { _, data, size in munmap(UnsafeMutableRawPointer(mutating: data), size) }) else {
            munmap(bytes, mapped.count)
            return nil
        }
        return CGImageSourceCreateWithDataProvider(provider, nil)
    }

    /* Each extra before the picture becomes a comment. */
    static func hideExtras(_ file: UnsafeMutableRawBufferPointer) -> Bool {
        guard file.count > 4, file[0] == 0xFF, file[1] == 0xD8 else { return false }
        var at = 2
        while at + 4 <= min(file.count, most), file[at] == 0xFF {
            let mark = file[at + 1], next = at + 2 + (Int(file[at + 2]) << 8 | Int(file[at + 3]))
            if mark == 0xDA { return true }
            guard next >= at + 4, next <= file.count else { return false }
            let says = { (name: String) in file[(at + 4) ..< next].starts(with: name.utf8) }
            let extra = switch mark {
            case 0xE1: !says("Exif\0")
            case 0xE2: !says("ICC_PROFILE\0")
            // 0xEE says how its colours are to be read. JFIF (0xE0) says what goes without saying, and is taken with the extras.
            case 0xE0, 0xE3 ... 0xED, 0xEF: true
            default: false
            }
            if extra { file[at + 1] = 0xFE }
            at = next
        }
        return false
    }
}
