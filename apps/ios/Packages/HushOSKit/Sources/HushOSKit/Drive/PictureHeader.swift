import Compression
import Foundation

/*
 * What a picture is, told from its own structure a few bytes at a time, for a process that iOS ends when it takes too much. ImageIO
 * can't be asked: only to say a picture's size it loads every word written beside it, a compressed one at a thousand times its length.
 * Nil for a file that isn't put together as its kind is, and for every kind not named here.
 */
struct PictureHeader {
    /*
     * `pieces`: ImageIO reads it a few rows or a tile at a time. `shrunk`: a JPEG whose every row comes in several goes, of which it
     * keeps an eighth. `whole`: all of it at once, or nobody measured that it doesn't.
     */
    enum Reading { case pieces, shrunk, whole }
    enum Kind { case jpeg, png, heif, gif, webp }

    let kind: Kind
    var width = 0
    var height = 0
    private(set) var pixels = 0
    /* The most bytes a pixel of it takes while it is drawn. */
    var pixelBytes = 8
    var reading = Reading.whole
    /* What ImageIO loads beside the picture: its camera's notes, its colours, its words, each as long as it is once unpacked. */
    var beside = 0
    /* A picture in a HEIF decoded by itself, one after another: its pixels, and how long it is in the file, all of it read at once. */
    struct Part {
        var pixels = 0, length = 0
    }
    /* The most a tile has, or the whole picture where it has none. */
    var tile = Part()
    var tiles = 1
    /* The small picture beside it. */
    var small: Part?
    /* A JPEG's extras: where each says what it is (`PlainFile`). */
    var extras: [Int] = []
    /* A GIF's first picture ends here. */
    var end: Int?
    /* Which one it is of a HEIF's pictures, counted as ImageIO does. */
    var place = 0

    /* No picture has this much beside it, and nothing is read past it. */
    static let most = 1 << 20
    /* The most parts looked at: a file says how many it has, and none is believed. */
    private static let steps = 100_000

    init?(_ file: URL) {
        guard let bytes = FewBytes(file), let first = bytes.at(0, 12) else { return nil }
        if first.starts(with: [0xFF, 0xD8]) { self.init(jpeg: bytes) }
        else if first.starts(with: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) { self.init(png: bytes) }
        else if first[4 ..< 8].elementsEqual("ftyp".utf8) { self.init(heif: bytes) }
        else if first.starts(with: "GIF8".utf8) { self.init(gif: bytes) }
        else if first.starts(with: "RIFF".utf8), first[8 ..< 12].elementsEqual("WEBP".utf8) { self.init(webp: bytes) }
        else { return nil }
        // Larger than any picture there is: what follows can't run over.
        guard width > 0, height > 0, width <= 1 << 20, height <= 1 << 20, beside <= Self.most else { return nil }
        pixels = max(pixels, width * height)
    }

    private init?(jpeg file: FewBytes) {
        kind = .jpeg
        var at = 2, colours = 0, together = false
        while let mark = file.at(at, 4), mark[0] == 0xFF {
            // Counted too, so there can't be too many parts.
            let length = mark.number(2, 2)
            guard length >= 2 else { return nil }
            switch mark[1] {
            // Its rows in one go, or a part of each pixel at a time.
            case 0xC0, 0xC1, 0xC2:
                guard colours == 0, let frame = file.at(at + 4, 6), frame[0] == 8, [1, 3, 4].contains(frame[5]) else { return nil }
                (height, width, colours) = (frame.number(1, 2), frame.number(3, 2), Int(frame[5]))
                together = mark[1] != 0xC2
            case 0xC3, 0xC5 ... 0xC7, 0xC9 ... 0xCF, 0xD0 ... 0xD9: return nil
            case 0xDA:
                guard colours > 0, let scan = file.at(at + 4, 1) else { return nil }
                // Nobody's phone writes four colours.
                reading = colours == 4 ? .whole : together && Int(scan[0]) == colours ? .pieces : .shrunk
                return
            case 0xE1, 0xE2:
                let name = mark[1] == 0xE1 ? "Exif\0" : "ICC_PROFILE\0"
                if let says = file.at(at + 4, name.utf8.count), length >= 2 + says.count, says.elementsEqual(name.utf8) { beside += length } else { extras.append(at) }
            // 0xEE says how its colours are to be read. JFIF (0xE0) says what goes without saying, and is taken with the extras.
            case 0xE0, 0xE3 ... 0xED, 0xEF: extras.append(at)
            default: beside += length
            }
            // Hiding one copies a page.
            guard beside <= Self.most, extras.count <= 100 else { return nil }
            at += 2 + length
        }
        return nil
    }

    private init?(png file: FewBytes) {
        kind = .png
        guard let about = file.at(8, 21), about.number(0, 4) == 13, about[4 ..< 8].elementsEqual("IHDR".utf8) else { return nil }
        (width, height) = (about.number(8, 4), about.number(12, 4))
        let (bits, colours, rows) = (Int(about[16]), Int(about[17]), about[20])
        guard [0, 2, 3, 4, 6].contains(colours), [1, 2, 4, 8, 16].contains(bits), rows <= 1 else { return nil }
        pixelBytes = bits == 16 ? 16 : 8
        // Of palettes, few bits and a picture that comes in seven passes ImageIO makes a whole one first.
        reading = rows == 0 && colours != 3 && bits >= 8 ? .pieces : .whole
        var at = 33, seen = false
        for _ in 0 ..< Self.steps {
            guard let part = file.at(at, 8) else { return nil }
            let length = part.number(0, 4), name = String(decoding: part[4 ..< 8], as: UTF8.self)
            switch name {
            case "IDAT": seen = true
            case "IEND": if seen { return } else { return nil }
            case "iCCP", "zTXt", "iTXt":
                guard let unpacked = file.unpacked(name, at + 8, length) else { return nil }
                beside += unpacked
            // Many pictures.
            case "acTL": return nil
            default: beside += length
            }
            guard beside <= Self.most else { return nil }
            at += 12 + length
        }
        return nil
    }

    /* Its first picture alone: thousands can follow, with words among them, and none of it is read (`PlainFile`). */
    private init?(gif file: FewBytes) {
        kind = .gif
        // One that breaks off is drawn twice.
        pixelBytes = 16
        guard let about = file.at(0, 13) else { return nil }
        (width, height) = (about.lowFirst(6, 2), about.lowFirst(8, 2))
        var at = 13 + Self.palette(about[10]), steps = Self.steps
        // Runs of its bytes, each saying how long it is, until one of none.
        func pastRuns() -> Bool {
            while steps > 0, let length = file.at(at, 1)?[0] {
                (at, steps) = (at + 1 + Int(length), steps - 1)
                if length == 0 { return true }
            }
            return false
        }
        while steps > 0, let part = file.at(at, 1)?[0] {
            if part == 0x21 {
                let from = at
                at += 2
                guard pastRuns() else { return nil }
                beside += at - from
                guard beside <= Self.most else { return nil }
            } else {
                guard part == 0x2C, let frame = file.at(at, 10) else { return nil }
                (width, height) = (max(width, frame.lowFirst(1, 2) + frame.lowFirst(5, 2)), max(height, frame.lowFirst(3, 2) + frame.lowFirst(7, 2)))
                at += 11 + Self.palette(frame[9])
                guard pastRuns() else { return nil }
                end = at
                return
            }
        }
        return nil
    }

    /* How long the table of colours is that follows, by the flags before it. */
    private static func palette(_ flags: UInt8) -> Int { flags & 0x80 == 0 ? 0 : 3 << (Int(flags & 7) + 1) }

    private init?(webp file: FewBytes) {
        kind = .webp
        var at = 12
        for _ in 0 ..< 1000 {
            guard let part = file.at(at, 8) else { return nil }
            let length = part.lowFirst(4, 4), name = String(decoding: part[0 ..< 4], as: UTF8.self)
            // Its first part may say a size of its own: the larger counts.
            var size = (0, 0)
            if name == "VP8X" {
                guard let head = file.at(at + 8, 10), length == 10, head[0] & 2 == 0 else { return nil }
                size = (1 + head.lowFirst(4, 3), 1 + head.lowFirst(7, 3))
            } else if name == "VP8 " {
                guard let head = file.at(at + 8, 10) else { return nil }
                size = (head.lowFirst(6, 2) & 0x3FFF, head.lowFirst(8, 2) & 0x3FFF)
            } else if name == "VP8L" {
                guard let head = file.at(at + 9, 4) else { return nil }
                size = (1 + head.lowFirst(0, 4) & 0x3FFF, 1 + head.lowFirst(0, 4) >> 14 & 0x3FFF)
            } else if name != "ALPH" {
                beside += length
            }
            (width, height) = (max(width, size.0), max(height, size.1))
            guard beside <= Self.most else { return nil }
            at += 8 + length + length & 1
            if at >= file.count { return }
        }
        return nil
    }
}

extension PictureHeader {
    private init?(heif file: FewBytes) {
        var at = 0, index: [UInt8]?, steps = 1000
        while at < file.count {
            steps -= 1
            guard steps > 0, let head = file.at(at, 8) else { return nil }
            var length = head.number(0, 4), skip = 8
            if length == 0 { length = file.count - at }
            if length == 1 {
                guard let long = file.at(at + 8, 8), long[0] == 0 else { return nil }
                (length, skip) = (long.number(0, 8), 16)
            }
            guard length >= skip else { return nil }
            switch String(decoding: head[4 ..< 8], as: UTF8.self) {
            case "meta":
                guard index == nil, length <= 1 << 18 else { return nil }
                index = file.at(at + skip, length - skip)
            // Pictures that move.
            case "moov", "moof": return nil
            default: break
            }
            at += length
        }
        guard let index, let items = HEIFItems(index), let main = items.main else { return nil }
        self.init(items, main, index.count)
    }

    private init?(_ items: HEIFItems, _ main: Int, _ index: Int) {
        kind = .heif
        let inTiles = items.types[main] == "grid", tiles = inTiles ? items.points(from: main, "dimg") : [main]
        // By what each says itself: the index can say another size, and the whole picture is decoded all the same.
        let coded = tiles.count <= 500 ? tiles.compactMap(items.coded) : []
        guard !coded.isEmpty, coded.count == tiles.count, let size = inTiles ? items.size(main) : (coded[0].width, coded[0].height) else { return nil }
        (width, height) = size
        guard let tile = items.most(tiles, coded), let place = items.place(of: main) else { return nil }
        (self.tile, self.tiles, self.place) = (tile, tiles.count, place)
        pixels = max(width * height, tile.pixels * tiles.count)
        reading = inTiles && tile.pixels <= 1 << 20 && coded.allSatisfy(\.isPlain) && !items.pointing(to: Set(tiles + [main]), "auxl").contains(where: items.isAlpha) ? .pieces : .whole
        pixelBytes = coded.allSatisfy { !$0.deep && $0.colour > 0 } ? 12 : 16
        let shrunk = items.pointing(to: [main], "thmb"), described = shrunk.count <= 10 ? shrunk.compactMap(items.coded) : []
        if described.count == shrunk.count, described.allSatisfy(\.isPlain) { small = items.most(shrunk, described) }
        beside = index
        for (item, type) in items.types where !["hvc1", "grid", "iden", "tmap"].contains(type) {
            guard let length = items.lengths[item], length <= Self.most else { return nil }
            beside += length
        }
    }
}

/* What a HEIF's index says of the pictures in it. Nil when a number in it leads out of it. */
private struct HEIFItems {
    private(set) var main: Int?
    private(set) var types: [Int: String] = [:]
    private(set) var lengths: [Int: Int] = [:]
    private var hidden: Set<Int> = []
    private var links: [(type: String, from: Int, to: [Int])] = []
    private var facts: [(type: String, at: Range<Int>)] = []
    private var says: [Int: [Int]] = [:]
    private let bytes: [UInt8]

    init?(_ index: [UInt8]) {
        bytes = index
        guard read() else { return nil }
    }

    private func number(_ at: Int, _ length: Int) -> Int? { at >= 0 && length <= 7 && at + length <= bytes.count ? bytes[at ..< at + length].number(0, length) : nil }

    private func boxes(_ range: Range<Int>) -> [(type: String, at: Range<Int>)]? {
        var at = range.lowerBound, found: [(String, Range<Int>)] = []
        while at < range.upperBound {
            guard range.upperBound - at >= 8, let length = number(at, 4), length >= 8, length <= range.upperBound - at else { return nil }
            found.append((String(decoding: bytes[at + 4 ..< at + 8], as: UTF8.self), at + 8 ..< at + length))
            at += length
        }
        return found
    }

    private mutating func read() -> Bool {
        guard bytes.count >= 4, let parts = boxes(4 ..< bytes.count) else { return false }
        for (type, at) in parts {
            guard at.count >= 8 || type == "iprp" || !["iinf", "iref", "iloc"].contains(type) else { return false }
            let from = at.lowerBound, version = at.isEmpty ? 0 : bytes[from]
            let done: Bool = switch type {
            case "pitm": main == nil && readMain(number(from + 4, version == 0 ? 2 : 4))
            case "iinf": readTypes(from + (version == 0 ? 6 : 8) ..< at.upperBound)
            case "iref": readLinks(from + 4 ..< at.upperBound, version == 0 ? 2 : 4)
            case "iprp": readFacts(at)
            case "iloc": readLengths(at, Int(version))
            default: true
            }
            guard done else { return false }
        }
        return true
    }

    private mutating func readMain(_ item: Int?) -> Bool {
        main = item
        return item != nil
    }

    private mutating func readTypes(_ range: Range<Int>) -> Bool {
        guard let entries = boxes(range) else { return false }
        for (type, at) in entries where type == "infe" {
            guard at.count >= 12, [2, 3].contains(bytes[at.lowerBound]) else { return false }
            let wide = bytes[at.lowerBound] == 3 ? 4 : 2, name = at.lowerBound + 4 + wide + 2
            guard let item = number(at.lowerBound + 4, wide), name + 4 <= at.upperBound, types[item] == nil else { return false }
            types[item] = String(decoding: bytes[name ..< name + 4], as: UTF8.self)
            if bytes[at.lowerBound + 3] & 1 == 1 { hidden.insert(item) }
        }
        return true
    }

    private mutating func readLinks(_ range: Range<Int>, _ wide: Int) -> Bool {
        guard let entries = boxes(range) else { return false }
        for (type, at) in entries {
            guard let from = number(at.lowerBound, wide), let count = number(at.lowerBound + wide, 2), at.count >= wide + 2 + count * wide else { return false }
            links.append((type, from, (0 ..< count).compactMap { number(at.lowerBound + wide + 2 + $0 * wide, wide) }))
        }
        return true
    }

    private mutating func readFacts(_ range: Range<Int>) -> Bool {
        guard let parts = boxes(range) else { return false }
        for (type, at) in parts {
            if type == "ipco" {
                guard facts.isEmpty, let all = boxes(at) else { return false }
                facts = all
            } else if type == "ipma" {
                guard at.count >= 8, let count = number(at.lowerBound + 4, 4) else { return false }
                let wide = bytes[at.lowerBound] == 0 ? 2 : 4, each = bytes[at.lowerBound + 3] & 1 == 1 ? 2 : 1
                var next = at.lowerBound + 8
                for _ in 0 ..< count {
                    guard next + wide + 1 <= at.upperBound, let item = number(next, wide) else { return false }
                    let many = Int(bytes[next + wide])
                    next += wide + 1
                    guard next + many * each <= at.upperBound else { return false }
                    says[item, default: []] += (0 ..< many).compactMap { number(next + $0 * each, each) }.map { $0 & (each == 2 ? 0x7FFF : 0x7F) }
                    next += many * each
                    guard says[item, default: []].count <= 100 else { return false }
                }
            }
        }
        return true
    }

    private mutating func readLengths(_ range: Range<Int>, _ version: Int) -> Bool {
        var next = range.lowerBound + 4
        func take(_ length: Int) -> Int? {
            guard next + length <= range.upperBound else { return nil }
            defer { next += length }
            return length == 8 ? (number(next, 1) == 0 ? number(next + 1, 7) : nil) : number(next, length)
        }
        guard version <= 2, let sizes = take(2) else { return false }
        let (offset, length, base, order) = (sizes >> 12, sizes >> 8 & 15, sizes >> 4 & 15, version == 0 ? 0 : sizes & 15)
        guard [offset, length, base, order].allSatisfy({ [0, 4, 8].contains($0) }), let count = take(version == 2 ? 4 : 2) else { return false }
        for _ in 0 ..< count {
            guard let item = take(version == 2 ? 4 : 2), take(version == 0 ? 2 : 4) != nil, take(base) != nil, let extents = take(2), extents <= 100, lengths[item] == nil else { return false }
            var all = 0
            for _ in 0 ..< extents {
                guard take(order) != nil, take(offset) != nil, let one = take(length), one <= 1 << 40 else { return false }
                all += one
            }
            lengths[item] = all
        }
        return true
    }

    func points(from item: Int, _ type: String) -> [Int] { links.filter { $0.type == type && $0.from == item }.flatMap(\.to) }
    func pointing(to items: Set<Int>, _ type: String) -> [Int] { links.filter { $0.type == type && !items.isDisjoint(with: $0.to) }.map(\.from) }

    /*
     * Which picture of the file `item` is, as ImageIO counts them: by their numbers, without the hidden ones, as tiles mostly are, and
     * what only goes with another. Nil for one that isn't counted.
     */
    func place(of item: Int) -> Int? {
        let others = Set(links.filter { ["thmb", "auxl", "prem"].contains($0.type) }.map(\.from)).union(hidden)
        return types.filter { ["hvc1", "grid", "iden"].contains($0.value) && !others.contains($0.key) }.keys.sorted().firstIndex(of: item)
    }

    /* Nil also where it says two different things. */
    private func fact(_ item: Int, _ type: String) -> Range<Int>? {
        let found = says[item, default: []].filter { facts.indices.contains($0 - 1) && facts[$0 - 1].type == type }
        return found.count == 1 ? facts[found[0] - 1].at : nil
    }

    func size(_ item: Int) -> (Int, Int)? {
        guard let at = fact(item, "ispe"), at.count >= 12, let width = number(at.lowerBound + 4, 4), let height = number(at.lowerBound + 8, 4), width <= 1 << 20, height <= 1 << 20 else { return nil }
        return (width, height)
    }

    /* What an item says of itself. Nil for what isn't coded as a HEIC is (AV1 among others: over 80 MB at any size). */
    func coded(_ item: Int) -> HEVCPicture? {
        guard types[item] == "hvc1", let at = fact(item, "hvcC"), at.count >= 23 else { return nil }
        // Lists of what the decoder is told first. The picture's size is in one of them, once.
        var next = at.lowerBound + 23, found: HEVCPicture?
        for _ in 0 ..< bytes[at.lowerBound + 22] {
            guard next + 3 <= at.upperBound, let count = number(next + 1, 2) else { return nil }
            let isSize = bytes[next] & 0x3F == 33
            next += 3
            for _ in 0 ..< count {
                guard next + 2 <= at.upperBound, let length = number(next, 2), length <= at.upperBound - next - 2 else { return nil }
                if isSize {
                    guard found == nil, let picture = HEVCPicture(bytes[next + 2 ..< next + 2 + length]) else { return nil }
                    found = picture
                }
                next += 2 + length
            }
        }
        // Drawn on a sheet as large as the index says, which is never larger than what is coded.
        guard let found, let told = size(item), told.0 <= found.width, told.1 <= found.height else { return nil }
        return found
    }

    /* The largest there is among `items` and the longest. Nil of none, and where one has no place in the file. */
    func most(_ items: [Int], _ coded: [HEVCPicture]) -> PictureHeader.Part? {
        let lengths = items.compactMap { self.lengths[$0] }
        guard lengths.count == items.count, let length = lengths.max(), let pixels = coded.map(\.pixels).max() else { return nil }
        return PictureHeader.Part(pixels: pixels, length: length)
    }

    func isAlpha(_ item: Int) -> Bool {
        guard let at = fact(item, "auxC") else { return true }
        let name = String(decoding: bytes[at].dropFirst(4).prefix { $0 != 0 }, as: UTF8.self)
        return name.contains("alpha") || name.hasSuffix("auxid:1")
    }
}

/* What a HEVC picture says of itself, in its sequence parameter set (H.265, 7.3.2.2). */
private struct HEVCPicture {
    let width: Int, height: Int
    /* 0 greys, 1 with two of its three parts at half the size, as a phone codes a photo. */
    let colour: Int
    /* Of more than 8 bits. */
    let deep: Bool

    var pixels: Int { width * height }
    var isPlain: Bool { colour == 1 && !deep }

    init?(_ set: ArraySlice<UInt8>) {
        var bits: [Bool] = [], zeros = 0, at = 0
        // All of it lies in the first few bytes. A 3 after two zeros is not part of it.
        for byte in set.dropFirst(2).prefix(100) {
            if zeros == 2, byte == 3 { zeros = 0; continue }
            zeros = byte == 0 ? min(2, zeros + 1) : 0
            for bit in (0 ..< 8).reversed() { bits.append(byte >> bit & 1 == 1) }
        }
        func number(_ length: Int) -> Int? {
            guard length <= bits.count - at else { return nil }
            defer { at += length }
            return bits[at ..< at + length].reduce(0) { $0 << 1 | ($1 ? 1 : 0) }
        }
        // As many bits as there were zeros before the first one.
        func counted() -> Int? {
            var zeros = 0
            while number(1) == 0 { zeros += 1 }
            return zeros < 32 ? number(zeros).map { 1 << zeros - 1 + $0 } : nil
        }
        // One layer, as a still picture has, and its profile.
        guard number(4) != nil, number(3) == 0, number(1 + 96) != nil, counted() != nil, let colour = counted(), colour <= 3, colour < 3 || number(1) == 0,
              let width = counted(), let height = counted(), width <= 1 << 20, height <= 1 << 20, let cut = number(1) else { return nil }
        for _ in 0 ..< cut * 4 where counted() == nil { return nil }
        guard let luma = counted(), let chroma = counted() else { return nil }
        (self.width, self.height, self.colour, deep) = (width, height, colour, luma > 0 || chroma > 0)
    }
}

/* A file read a few bytes at a time. Past its end there is nothing. */
final class FewBytes {
    let count: Int
    private let handle: Int32

    init?(_ file: URL) {
        handle = open(file.path, O_RDONLY)
        var about = stat()
        guard handle >= 0, fstat(handle, &about) == 0, about.st_mode & S_IFMT == S_IFREG else {
            count = 0
            return nil
        }
        count = Int(about.st_size)
    }

    deinit { if handle >= 0 { close(handle) } }

    func at(_ offset: Int, _ length: Int) -> [UInt8]? {
        guard offset >= 0, length >= 0, length <= count, offset <= count - length else { return nil }
        let read = [UInt8](unsafeUninitializedCapacity: length) { bytes, got in got = max(0, pread(handle, bytes.baseAddress, length, off_t(offset))) }
        return read.count == length ? read : nil
    }

    /* No profile and no words are this long packed. */
    private static let packed = 1 << 20

    /* How long a PNG's profile or words are once unpacked. Nil for what isn't packed as it says. */
    func unpacked(_ name: String, _ offset: Int, _ length: Int) -> Int? {
        // Up to its name's end, then how it is packed. Of words, also whether they are, and two more names.
        let head = at(offset, min(length, 1024)) ?? []
        guard length <= Self.packed, let named = head.firstIndex(of: 0), named + 1 < head.count else { return nil }
        var from = named + 2
        if name == "iTXt" {
            guard named + 2 < head.count else { return nil }
            if head[named + 1] == 0 { return length }
            guard let spoken = head[(named + 3)...].firstIndex(of: 0), let said = head[(spoken + 1)...].firstIndex(of: 0) else { return nil }
            from = said + 1
        }
        // Past zlib's two bytes: what follows is the packed data itself.
        from += 2
        guard from <= length else { return nil }
        let into = UnsafeMutablePointer<UInt8>.allocate(capacity: 1 << 15)
        defer { into.deallocate() }
        let stream = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
        defer { stream.deallocate() }
        guard compression_stream_init(stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else { return nil }
        defer { compression_stream_destroy(stream) }
        var all = 0
        while from < length {
            guard let packed = at(offset + from, min(length - from, 1 << 14)) else { return nil }
            from += packed.count
            let state = packed.withUnsafeBufferPointer { bytes in
                (stream.pointee.src_ptr, stream.pointee.src_size) = (bytes.baseAddress!, bytes.count)
                while true {
                    let left = stream.pointee.src_size
                    (stream.pointee.dst_ptr, stream.pointee.dst_size) = (into, 1 << 15)
                    let state = compression_stream_process(stream, 0)
                    all += 1 << 15 - stream.pointee.dst_size
                    if state != COMPRESSION_STATUS_OK || (stream.pointee.src_size == 0 && stream.pointee.dst_size > 0) { return state }
                    // Neither read nor wrote.
                    if stream.pointee.src_size == left, stream.pointee.dst_size == 1 << 15 { return COMPRESSION_STATUS_ERROR }
                }
            }
            if state == COMPRESSION_STATUS_ERROR { return nil }
            if state == COMPRESSION_STATUS_END { break }
        }
        return all
    }
}

extension Collection<UInt8> {
    /* The number its bytes at `offset` are, the highest first. */
    func number(_ offset: Int, _ bytes: Int) -> Int { dropFirst(offset).prefix(bytes).reduce(0) { $0 << 8 | Int($1) } }
    /* The same with the lowest first. */
    func lowFirst(_ offset: Int, _ bytes: Int) -> Int { dropFirst(offset).prefix(bytes).reversed().reduce(0) { $0 << 8 | Int($1) } }
}
