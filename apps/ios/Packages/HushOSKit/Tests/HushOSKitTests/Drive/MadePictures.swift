import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
import zlib
@testable import HushOSKit

#if os(macOS)
/* Pictures put together byte by byte, as no app here writes them: every kind the reader lets through, and what a stranger may put in one. */
enum MadePictures {
    /*
     * Of the kinds no Apple system writes: one colour each, 4096 x 3072, 4032 x 3024, 1600 x 1200 or 400 x 304 (`heif-enc`, `cwebp`).
     * `large-alpha` is in small tiles, but how see-through it is comes as one picture of 12 MP. `noisy-tiles`, 1024 x 1024, is one tile
     * of noise 144 times over: it is drawn three times until its small picture fits.
     */
    static let fixtures = ["untiled.heic", "tiny-tiles.heic", "noisy-tiles.heic", "large-tiles.heic", "little.heic", "alpha.heic", "large-alpha.heic", "grey.heic", "ten.heic", "lossless.webp", "lossy.webp", "alpha.webp"]
    static func fixture(_ name: String) throws -> Data { try Data(contentsOf: Checkout.file("apps/ios/Packages/HushOSKit/Tests/Fixtures/pictures/\(name)")) }

    static func four(_ value: Int) -> Data { withUnsafeBytes(of: UInt32(value).bigEndian) { Data($0) } }
    static func two(_ value: Int) -> Data { withUnsafeBytes(of: UInt16(value).bigEndian) { Data($0) } }

    private static let sums: [UInt32] = (0 ..< 256).map { (0 ..< 8).reduce(UInt32($0)) { sum, _ in sum & 1 == 1 ? 0xEDB8_8320 ^ (sum >> 1) : sum >> 1 } }

    static func chunk(_ name: String, _ data: Data) -> Data {
        let named = Data(name.utf8) + data
        return four(data.count) + named + four(Int(~named.reduce(~0) { sums[Int(($0 ^ UInt32($1)) & 0xFF)] ^ ($0 >> 8) }))
    }

    /* zlib's form of so many zeros. */
    static func packed(zeros count: Int) throws -> Data {
        let sum = (count % 65521) << 16 | 1
        return try Data([0x78, 0x01]) + (Data(count: count) as NSData).compressed(using: .zlib) + four(sum)
    }

    private static let start = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])

    /* A PNG of one colour. `colours`: its type, 0 greys, 2 colours, 3 a palette, 4 greys and 6 colours with see-through parts. */
    static func png(_ width: Int, _ height: Int, colours: Int = 2, bits: Int = 8, passes: Bool = false, before: Data = Data(), after: Data = Data()) throws -> Data {
        let each = [0: 1, 2: 3, 3: 1, 4: 2, 6: 4][colours]! * bits
        func rows(_ width: Int, _ height: Int) -> Int { width > 0 && height > 0 ? height * (1 + (width * each + 7) / 8) : 0 }
        let all = passes ? [(0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4), (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)].reduce(0) {
            $0 + rows((width - $1.0 + $1.2 - 1) / $1.2, (height - $1.1 + $1.3 - 1) / $1.3)
        } : rows(width, height)
        let palette = colours == 3 ? chunk("PLTE", Data((0 ..< 3 << bits).map { UInt8($0 & 0xFF) })) : Data()
        return try start + chunk("IHDR", four(width) + four(height) + Data([UInt8(bits), UInt8(colours), 0, 0, passes ? 1 : 0]))
            + before + palette + chunk("IDAT", packed(zeros: all)) + after + chunk("IEND", Data())
    }

    /* Every sum in a PNG is right, by zlib itself: what a decoder refuses halfway costs less than what it draws. */
    static func isWhole(_ png: Data) -> Bool {
        let bytes = [UInt8](png)
        var at = 8, pixels: [UInt8] = []
        func unpacks(_ data: ArraySlice<UInt8>) -> Bool {
            var into = z_stream(), out = [UInt8](repeating: 0, count: 1 << 16), state = inflateInit_(&into, ZLIB_VERSION, Int32(MemoryLayout<z_stream>.size))
            defer { inflateEnd(&into) }
            var data = Array(data)
            return data.withUnsafeMutableBufferPointer { data in
                (into.next_in, into.avail_in) = (data.baseAddress, UInt32(data.count))
                while state == Z_OK { state = out.withUnsafeMutableBufferPointer { (into.next_out, into.avail_out) = ($0.baseAddress, UInt32($0.count)); return inflate(&into, Z_NO_FLUSH) } }
                return state == Z_STREAM_END && into.avail_in == 0
            }
        }
        while at + 12 <= bytes.count {
            let length = bytes.number(at, 4), name = String(decoding: bytes[at + 4 ..< at + 8], as: UTF8.self), data = bytes[at + 8 ..< at + 8 + length]
            guard Array(bytes[at + 4 ..< at + 8 + length]).withUnsafeBufferPointer({ crc32(0, $0.baseAddress, UInt32($0.count)) }) == bytes.number(at + 8 + length, 4) else { return false }
            switch name {
            case "IDAT": pixels += data
            case "iCCP": if !unpacks(data.dropFirst(3)) { return false }
            case "zTXt": if !unpacks(data.dropFirst(9)) { return false }
            case "iTXt": if !unpacks(data.dropFirst(12)) { return false }
            default: break
            }
            at += 12 + length
        }
        return at == bytes.count && unpacks(pixels[...])
    }

    /* Words that unpack to a thousand times what they take. */
    static func words(_ name: String, unpackedTo count: Int) throws -> Data {
        let about = name == "iTXt" ? Data("Comment\0\u{1}\0\0\0".utf8) : Data((name == "iCCP" ? "x" : "Comment").utf8) + Data([0, 0])
        return try chunk(name, about + packed(zeros: count))
    }

    /* `parts` put into a JPEG, at its start. */
    static func jpeg(_ whole: Data, with parts: Data) -> Data { whole.prefix(2) + parts + whole.dropFirst(2) }
    static func part(_ mark: UInt8, _ says: String, _ count: Int) -> Data {
        var out = Data()
        for from in stride(from: 0, to: count, by: 65_000) {
            let data = Data(says.utf8) + Data(repeating: 0x20, count: min(65_000, count - from))
            out += Data([0xFF, mark]) + two(data.count + 2) + data
        }
        return out
    }

    /* A GIF of 64 x 48 pixels, its first picture followed by `more` like it, `words` before them and `behind` it. It says it is `size`, and breaks off. */
    static func gif(more: Int = 0, words: Int = 0, behind: Int = 0, size: (Int, Int) = (64, 48)) -> Data {
        func low(_ value: Int) -> Data { Data([UInt8(value & 0xFF), UInt8(value >> 8)]) }
        // Of one colour, a code for each pixel: 3 bits, forgotten after every second one so that they stay 3.
        var bits: [UInt8] = []
        for n in 0 ..< 64 * 48 { bits += (n % 2 == 0 ? [0, 0, 1] : []) + [0, 0, 0] }
        bits += [1, 0, 1]
        let codes = Data(stride(from: 0, to: bits.count, by: 8).map { at in bits[at ..< min(at + 8, bits.count)].enumerated().reduce(UInt8(0)) { $0 | $1.element << UInt8($1.offset) } })
        func runs(_ data: Data) -> Data { stride(from: 0, to: data.count, by: 255).reduce(into: Data()) { $0 += Data([UInt8(min(255, data.count - $1))]) + data[$1 ..< min($1 + 255, data.count)] } + Data([0]) }
        let picture = Data([0x21, 0xF9, 4, 0, 5, 0, 0, 0, 0x2C]) + low(0) + low(0) + low(size.0) + low(size.1) + Data([0, 2]) + runs(codes)
        var out = Data("GIF89a".utf8) + low(size.0) + low(size.1) + Data([0x91, 0, 0]) + Data([200, 40, 40, 0, 0, 0, 255, 255, 255, 9, 9, 9])
        if words > 0 { out += Data([0x21, 0xFE]) + runs(Data(repeating: 0x20, count: words)) }
        out += picture
        if behind > 0 { out += Data([0x21, 0xFE]) + runs(Data(repeating: 0x20, count: behind)) }
        for _ in 0 ..< more { out += picture }
        return out + Data([0x3B])
    }

    /* A WebP that says it is of `size` before the picture says its own. */
    static func webp(_ picture: Data, saying size: (Int, Int)) -> Data {
        func low(_ value: Int, _ bytes: Int) -> Data { Data((0 ..< bytes).map { UInt8(value >> ($0 * 8) & 0xFF) }) }
        let body = Data("WEBPVP8X".utf8) + low(10, 4) + Data(count: 4) + low(size.0 - 1, 3) + low(size.1 - 1, 3) + picture.dropFirst(12)
        return Data("RIFF".utf8) + low(body.count, 4) + body
    }

    /* A HEIC whose index says `size` of every picture that is `old`, whatever the picture says itself. */
    static func heic(_ whole: Data, saying size: (Int, Int), for old: (Int, Int)) -> Data {
        var out = whole, from = out.startIndex
        while let at = out.range(of: Data("ispe".utf8) + four(0) + four(old.0) + four(old.1), in: from ..< out.endIndex) {
            out.replaceSubrange(at, with: Data("ispe".utf8) + four(0) + four(size.0) + four(size.1))
            from = at.upperBound
        }
        return out
    }

    /* A HEIC whose index calls another of its pictures the first one, or hides that one. */
    static func heic(_ whole: Data, primary item: Int, hidden: Bool = false) throws -> Data {
        var out = whole
        let main = try #require(out.range(of: Data("pitm".utf8))).upperBound + 4
        out.replaceSubrange(main ..< main + 2, with: two(item))
        if hidden { out[try #require(out.range(of: Data("infe".utf8) + Data([2, 0, 0, 0]) + two(item))).lowerBound + 7] = 1 }
        return out
    }

    /* A HEIC that hides none of its parts, as some encoders write one. */
    static func shown(_ whole: Data) -> Data {
        var out = whole, from = out.startIndex
        while let at = out.range(of: Data("infe".utf8) + Data([2, 0, 0, 1]), in: from ..< out.endIndex) {
            out[at.upperBound - 1] = 0
            from = at.upperBound
        }
        return out
    }

    /* A HEIC whose picture `item` is of another kind than HEVC. */
    static func heic(_ whole: Data, other item: Int) throws -> Data {
        var out = whole
        let kind = try #require(out.range(of: Data("infe".utf8) + Data([2, 0, 0, 0]) + two(item))).upperBound + 2
        out.replaceSubrange(kind ..< kind + 4, with: Data("av01".utf8))
        return out
    }

    /* The same with `more` behind its one picture, as if it were part of it. */
    static func heic(_ whole: Data, with more: Int) throws -> Data {
        var out = whole
        // The last number in the list of places is how long it is, and it is the last thing in the file.
        let name = try #require(out.range(of: Data("iloc".utf8))).lowerBound, end = name - 4 + Array(out[name - 4 ..< name]).number(0, 4)
        out.replaceSubrange(end - 4 ..< end, with: four(Array(out[end - 4 ..< end]).number(0, 4) + more))
        return out + Data(repeating: 0x55, count: more)
    }
}
#endif
