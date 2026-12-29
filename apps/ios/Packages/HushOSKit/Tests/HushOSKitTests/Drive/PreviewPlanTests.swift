import AVFoundation
import CoreImage
import Foundation
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import HushOSKit

#if os(macOS)
/* The small pictures an extension makes, beside those of the app. */
@Suite struct PreviewPlanTests {
    private let folder: URL

    init() throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("plan-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    private func pixels(_ data: Data?) throws -> (width: Int, height: Int, bytes: [UInt8]) {
        let data = try #require(data)
        let source = try #require(CGImageSourceCreateWithData(data as CFData, nil)), image = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
        #expect(CGImageSourceGetType(source) as String? == UTType.jpeg.identifier)
        let about = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        #expect(about?[kCGImagePropertyGPSDictionary] == nil && (about?[kCGImagePropertyOrientation] as? Int ?? 1) == 1)
        var bytes = [UInt8](repeating: 0, count: image.width * image.height * 4)
        try #require(CGContext(data: &bytes, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4, space: CGColorSpaceCreateDeviceRGB(),
                               bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)).draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        return (image.width, image.height, bytes)
    }

    /*
     * A photo taken on its side with a brightness map and its place, one in wide colour, one with see-through parts, and a GIF
     * whose first picture alone is read. Fails if an
     * extension's picture lies another way, has other colours or another size than the app's, or says where it was taken.
     */
    @Test func anExtensionsPictureLooksAsTheApps() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let photo = CIImage(cgImage: try SamplePicture.photo(2016, 1512)).settingProperties([
            kCGImagePropertyOrientation as String: 6, kCGImagePropertyGPSDictionary as String: [kCGImagePropertyGPSLatitude as String: 48.2, kCGImagePropertyGPSLatitudeRef as String: "N"],
        ])
        let p3 = try #require(CGColorSpace(name: CGColorSpace.displayP3))
        let phone = folder.appendingPathComponent("phone.jpg"), deep = folder.appendingPathComponent("wide.heic")
        try CIContext().writeJPEGRepresentation(of: photo, to: phone, colorSpace: p3, options: [.hdrImage: photo.applyingFilter("CIExposureAdjust", parameters: ["inputEV": 1.5])])
        try CIContext().writeHEIFRepresentation(of: photo, to: deep, format: .RGBA8, colorSpace: p3, options: [:])
        let through = try SamplePicture.write(try SamplePicture.photo(1200, 900, alpha: true), folder, "through", .png)
        let moving = folder.appendingPathComponent("moving.gif")
        try MadePictures.gif(more: 3).write(to: moving)
        for file in [phone, deep, through, moving] {
            let app = try pixels(await Thumbnails.make(for: file, name: file.lastPathComponent, mime: nil))
            let ours = try pixels(await Thumbnails.make(for: file, name: file.lastPathComponent, mime: nil, room: PreviewPlan.inShareSheet))
            #expect((ours.width, ours.height) == (app.width, app.height) && (ours.width < ours.height) == (file == phone || file == deep))
            let off = zip(ours.bytes, app.bytes).reduce(0) { $0 + abs(Int($1.0) - Int($1.1)) }
            #expect(Double(off) / Double(ours.bytes.count) < 3, "\(file.lastPathComponent)")
        }
    }

    /*
     * Each kind cut off anywhere, with the largest length anywhere, and with a few of its bytes changed: 35,000 files. Fails if the
     * reader counts past its numbers or past the file's end, for the extension would end with it, or if one keeps it busy.
     */
    @Test(.timeLimit(.minutes(3))) func aDamagedFileIsNeverReadPastItsEnd() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let photo = try SamplePicture.photo(640, 480)
        try MadePictures.jpeg(Data(contentsOf: SamplePicture.write(photo, folder, "a", .jpeg)), with: MadePictures.part(0xE2, "MPF", 9)).write(to: folder.appendingPathComponent("a.jpeg"))
        _ = try SamplePicture.write(photo, folder, "b", .heic, [kCGImageDestinationEmbedThumbnail: true])
        try MadePictures.png(300, 300, before: MadePictures.words("iTXt", unpackedTo: 9000) + MadePictures.words("iCCP", unpackedTo: 9000)).write(to: folder.appendingPathComponent("c.png"))
        try MadePictures.gif(more: 1, words: 20).write(to: folder.appendingPathComponent("d.gif"))
        for name in ["untiled.heic", "alpha.heic", "lossless.webp", "alpha.webp"] { try MadePictures.fixture(name).write(to: folder.appendingPathComponent(name)) }
        await #expect(processExitsWith: .success) { [path = folder.path as String] in
            var seed: UInt64 = 7
            // The same ones each time (SplitMix64).
            func next(_ below: Int) -> Int {
                seed &+= 0x9E37_79B9_7F4A_7C15
                var z = seed
                z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
                z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
                return Int((z ^ (z >> 31)) % UInt64(below))
            }
            let names = try FileManager.default.contentsOfDirectory(atPath: path).sorted(), damaged = URL(fileURLWithPath: path).appendingPathComponent("damaged")
            var slowest = Duration.zero
            func read(_ bytes: Data) throws {
                try bytes.write(to: damaged)
                slowest = max(slowest, PreviewPlanTests.processorTime { _ = PreviewPlan(damaged) })
            }
            for name in names {
                let file = URL(fileURLWithPath: path).appendingPathComponent(name), whole = try Data(contentsOf: file), told = min(whole.count, 1000)
                let plan = try #require(PreviewPlan(file), "\(name)"), source = try #require(CGImageSourceCreateWithURL(file as CFURL, nil))
                let about = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
                #expect(plan.header.width == about?[kCGImagePropertyPixelWidth] as? Int && plan.header.height == about?[kCGImagePropertyPixelHeight] as? Int, "\(name)")
                for at in 0 ..< told {
                    try read(whole.prefix(at))
                    for value in [[0], [0xFF], [UInt8](repeating: 0xFF, count: 4), [UInt8](repeating: 0xFF, count: 8)] where at + value.count <= whole.count {
                        var changed = whole
                        changed.replaceSubrange(at ..< at + value.count, with: value)
                        try read(changed)
                    }
                }
                for _ in 0 ..< 500 {
                    var changed = whole
                    for _ in 0 ... next(6) { changed[next(told)] = UInt8(next(256)) }
                    try read(changed)
                }
            }
            #expect(slowest < .seconds(1), "\(slowest)")
        }
    }

    /* What it worked, however busy the machine is with other things. */
    static func processorTime(_ work: () -> Void) -> Duration {
        func now() -> Duration { .nanoseconds(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)) }
        let before = now()
        work()
        return now() - before
    }

    /*
     * Files made to keep the reader busy, or to make its numbers run over: a HEIC whose index says the same thing a hundred thousand
     * times, says it twice in two ways, or gives the largest numbers there are; others of three million empty parts. Fails if one is
     * let through, takes seconds (minutes, where each part is looked for among all the others), or ends the process.
     */
    @Test(.timeLimit(.minutes(1))) func aCrowdedFileIsLetGo() throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let two = MadePictures.two, four = MadePictures.four
        func box(_ name: String, _ data: Data) -> Data { four(data.count + 8) + Data(name.utf8) + data }
        func times(_ count: Int, _ data: Data) -> Data {
            guard count > 1000 else { return (0 ..< count).reduce(into: Data()) { out, _ in out += data } }
            return times(count / 1000, times(1000, data)) + times(count % 1000, data)
        }
        // The picture's own description, taken from a small one, and one that says it is 4 billion wide and high.
        let whole = try MadePictures.fixture("little.heic"), from = try #require(whole.range(of: Data("hvcC".utf8))).lowerBound - 4
        let own = Data(whole[from ..< from + Array(whole[from ..< from + 4]).number(0, 4)])
        let ones = String(repeating: "0", count: 31) + "1" + String(repeating: "1", count: 31)
        let bits = Array("00000000" + String(repeating: "1", count: 96) + "1" + "010" + ones + ones + "0" + "1111111")
        let set = Data([0x42, 0x01]) + Data(stride(from: 0, to: bits.count, by: 8).map { UInt8(String(bits[$0 ..< min($0 + 8, bits.count)]).padding(toLength: 8, withPad: "0", startingAt: 0), radix: 2)! })
        let huge = box("hvcC", Data(count: 22) + Data([1, 33]) + two(1) + two(set.count) + set)

        let main = box("pitm", four(0) + two(1)), size = box("ispe", four(0) + four(400) + four(304))
        // The first picture is number 1, and its tiles are all number 2.
        func kinds(_ first: String) -> Data { box("iinf", four(0) + two(2) + [first, "hvc1"].enumerated().reduce(into: Data()) { $0 += box("infe", Data([2, 0, 0, 0]) + two($1.offset + 1) + two(0) + Data($1.element.utf8)) }) }
        func facts(_ all: Data..., own: Data = Data([2, 1, 2]), more: Data = Data()) -> Data {
            box("iprp", all.reduce(into: Data()) { $0 += box("ipco", $1) } + box("ipma", four(0) + four(2 + more.count / 258) + two(1) + own + two(2) + own + more))
        }
        // Its places in the file, each eight bytes for where it begins and how long it is.
        func places(_ count: Int, _ length: Data) -> Data { box("iloc", four(0) + Data([0x88, 0]) + two(2) + [1, 2].reduce(into: Data()) { $0 += two($1) + two(0) + two(count) + times(count, Data(count: 8) + length) }) }
        let place = places(1, Data(count: 7) + Data([200])), most = Data([0]) + Data(repeating: 0xFF, count: 7)
        func links(_ count: Int) -> Data { box("iref", four(0) + box("dimg", two(1) + two(count) + times(count, two(2)))) }
        let good = main + kinds("hvc1") + facts(own + size) + place
        func heic(_ index: Data, _ more: Data = Data()) -> Data { box("ftyp", Data("heic\0\0\0\0heic".utf8)) + box("meta", four(0) + index) + more }
        func took(_ bytes: Data) throws -> (Bool, Duration) {
            let file = folder.appendingPathComponent("a")
            try bytes.write(to: file)
            var plan: PreviewPlan?
            let took = Self.processorTime { plan = PreviewPlan(file, room: PreviewPlan.inShareSheet) }
            return (plan != nil, took)
        }
        #expect(try took(heic(good)).0 && took(heic(main + kinds("grid") + links(4) + facts(own + size) + place)).0)
        let small = try MadePictures.png(300, 300), many = 3_000_000
        // Zlib's own words for "a zero, and 258 more of them" over and over: every 13 bytes are 2 KB once unpacked, 16 GB in all.
        let first = Array("110" + "00110000" + String(repeating: "1100010100000", count: 16)), packed = stride(from: 0, to: 120, by: 8).map { at in UInt8(String(first[at ..< at + 8].reversed()), radix: 2)! }
        let endless = Data("a\0\0".utf8) + Data([0x78, 0x9C]) + packed.prefix(2) + times(800, times(10_000, Data(packed.dropFirst(2))))
        let files: [(String, Data)] = try [
            ("a list cut short", heic(main + box("iinf", four(0)) + facts(own + size) + place)), ("another kind", heic(main + kinds("av01") + facts(own + size) + place)), ("two first pictures", heic(good + main)), ("two lists of kinds", heic(good + kinds("hvc1"))), ("two places", heic(good + place)), ("two lists of facts", heic(main + kinds("hvc1") + facts(huge + size, own + size) + place)),
            ("two descriptions", heic(main + kinds("hvc1") + facts(own + own + size, own: Data([3, 1, 2, 3])) + place)),
            ("huge", heic(main + kinds("hvc1") + facts(huge + size) + place)), ("long", heic(main + kinds("hvc1") + facts(own + size) + places(100, most))),
            ("many tiles", heic(main + kinds("grid") + links(60_000) + facts(own + size) + place)),
            ("many facts", heic(main + kinds("grid") + links(400) + facts(own + size, more: times(400, two(2) + Data([255]) + Data(repeating: 9, count: 255))) + place)),
            ("many places", heic(main + kinds("hvc1") + facts(own + size) + box("iloc", four(0) + Data([0, 0]) + two(40_000) + (0 ..< 40_000).reduce(into: Data()) { $0 += two($1) + two(0) + two(65_535) }))),
            ("many boxes", heic(good, times(many, box("free", Data())))),
            ("endless words", MadePictures.png(300, 300, before: MadePictures.chunk("zTXt", endless))), ("many chunks", small.prefix(33) + times(many, MadePictures.chunk("IDAT", Data())) + small.dropFirst(33)),
            ("many runs", MadePictures.gif().prefix(25) + Data([0x21, 0xFE]) + times(5 * many, Data([1, 0x20])) + Data([0]) + MadePictures.gif().dropFirst(25)),
            ("many parts", Data("RIFF\0\0\0\0WEBP".utf8) + times(many, Data("junk\0\0\0\0".utf8))),
        ]
        for (name, bytes) in files {
            let (through, took) = try took(bytes)
            #expect(!through && took < .seconds(1.5), "\(name): \(took)")
        }
    }

    /* A broken file, one whose header claims more than there can be, one that is no picture: no preview, and an answer. */
    @Test func aFileThatIsNoPictureHasNone() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        var claims = try Data(contentsOf: try SamplePicture.write(try SamplePicture.photo(64, 48), folder, "small", .png))
        claims.replaceSubrange(16 ..< 24, with: [0x7F, 0xFF, 0xFF, 0xFF, 0x7F, 0xFF, 0xFF, 0xFF])
        for (name, bytes) in [("claims.png", claims), ("noise.jpg", Data((0 ..< 50_000).map { _ in UInt8.random(in: 0 ... 255) })), ("empty.jpg", Data()), ("cut.jpg", Data([0xFF, 0xD8, 0xFF]))] {
            let file = folder.appendingPathComponent(name)
            try bytes.write(to: file)
            #expect(await Thumbnails.make(for: file, name: name, mime: nil, room: PreviewPlan.inFiles) == nil, "\(name)")
        }
    }

    /* Kinds nobody measured, a raw photo among them (600 MB for 24 MP): none where there is a limit. Fails if one gets through. */
    @Test func aKindThatIsNotNamedHasNone() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let photo = try SamplePicture.photo(64, 48)
        let raw = folder.appendingPathComponent("a.dng")
        try Self.raw(600, 400).write(to: raw)
        for file in try [raw, SamplePicture.write(photo, folder, "a", .tiff), SamplePicture.write(photo, folder, "a", .bmp)] {
            #expect(await Thumbnails.make(for: file, name: file.lastPathComponent, mime: nil) != nil, "\(file.lastPathComponent) in the app")
            for room in [PreviewPlan.inFiles, PreviewPlan.inShareSheet] { #expect(await Thumbnails.make(for: file, name: file.lastPathComponent, mime: nil, room: room) == nil, "\(file.lastPathComponent)") }
        }
    }

    /* A DNG without a preview: one uncompressed mosaic. */
    static func raw(_ width: Int, _ height: Int) -> Data {
        func two(_ value: Int) -> Data { withUnsafeBytes(of: UInt16(value).littleEndian) { Data($0) } }
        func four(_ value: Int) -> Data { withUnsafeBytes(of: UInt32(value).littleEndian) { Data($0) } }
        let entries: [(Int, Int, Int, Data)] = [
            (254, 4, 1, four(0)), (256, 4, 1, four(width)), (257, 4, 1, four(height)), (258, 3, 1, two(16)), (259, 3, 1, two(1)), (262, 3, 1, two(32803)),
            (271, 2, 4, Data("Cam\0".utf8)), (272, 2, 4, Data("One\0".utf8)), (273, 4, 1, four(4096)), (277, 3, 1, two(1)), (278, 4, 1, four(height)),
            (279, 4, 1, four(width * height * 2)), (33421, 3, 2, two(2) + two(2)), (33422, 1, 4, Data([0, 1, 1, 2])), (50706, 1, 4, Data([1, 4, 0, 0])), (50708, 2, 4, Data("One\0".utf8)),
        ]
        var out = Data([0x49, 0x49, 42, 0]) + four(8) + two(entries.count)
        for (tag, type, count, value) in entries { out += two(tag) + two(type) + four(count) + value + Data(count: 4 - value.count) }
        return out + Data(count: 4096 - out.count) + Data(repeating: 0x20, count: width * height * 2)
    }

    /* A video's frame is held to the room too. Fails if one is drawn where there is none for it, or none where there is. */
    @Test func aVideosFrameKeepsToTheRoom() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = try await video()
        #expect(await Thumbnails.make(for: file, name: "a.mov", mime: nil, room: PreviewPlan.inFiles) != nil)
        // Not even opened: its index alone can take what there is.
        LargeDownloadTests.plainMalloc()
        await #expect(processExitsWith: .success) { [path = file.path as String] in
            for room in [0, 4 << 20] {
                let (made, most) = await PreviewMemoryTests.take(URL(fileURLWithPath: path), room: room)
                #expect(made == nil && most < 1 << 20, "\(most >> 10) KB at the most")
            }
        }
    }

    /*
     * H.264 of 7680 x 4320, a size no decoder in an Apple device takes though each has one for H.264: it is decoded in the process
     * itself, whole. Fails if the kind alone is asked for, or if a session made without the hardware passes for one with it.
     */
    @Test func aVideoTooLargeForTheHardwareIsCountedWhole() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = Checkout.file("apps/ios/Packages/HushOSKit/Tests/Fixtures/pictures/8k.mov")
        #expect(await Thumbnails.make(for: file, name: "a.mov", mime: nil) != nil)
        for room in [PreviewPlan.inFiles, PreviewPlan.inShareSheet] { #expect(await Thumbnails.make(for: file, name: "a.mov", mime: nil, room: room) == nil) }
        var jpegs: CMFormatDescription?
        CMVideoFormatDescriptionCreate(allocator: nil, codecType: kCMVideoCodecType_JPEG, width: 1920, height: 1080, extensions: nil, formatDescriptionOut: &jpegs)
        #expect(PreviewPlan.video(try #require(jpegs)) > PreviewPlan.inFiles)
    }

    /*
     * A HEIC of two pictures, a red one of 400 x 304 and a blue one of 4032 x 3024, is of the one its index says. Fails if the first
     * is drawn whichever that is, in the app or in an extension, or if one ImageIO and the reader don't agree on is drawn there.
     */
    @Test func aHEICOfSeveralIsOfTheOneItSays() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let small = try MadePictures.fixture("small-then-large.heic"), large = try MadePictures.fixture("large-then-small.heic")
        for (name, bytes, red, room) in try [("first", small, true, true), ("second", MadePictures.heic(large, primary: 2), true, true), ("large", large, false, false),
                                             ("large second", MadePictures.heic(small, primary: 2), false, false), ("hidden", MadePictures.heic(large, primary: 2, hidden: true), false, false),
                                             ("hidden first", MadePictures.heic(small, primary: 1, hidden: true), false, false), ("beside another kind", MadePictures.heic(MadePictures.heic(large, primary: 2), other: 1), true, false)] {
            let file = folder.appendingPathComponent("\(name).heic")
            try bytes.write(to: file)
            let app = try #require(await Thumbnails.make(for: file, name: "a.heic", mime: nil)), files = await Thumbnails.make(for: file, name: "a.heic", mime: nil, room: PreviewPlan.inFiles)
            #expect(try Self.isRed(app) == red && (files != nil) == room, "\(name)")
            if let files { #expect(try Self.isRed(files) == red, "\(name) in Files") }
        }
    }

    /*
     * How encoders write one picture in many parts: with a brightness map, and with tiles that aren't hidden, which ImageIO counts as
     * pictures before it. Fails if an extension has none of it, or if it is of one tile.
     */
    @Test func aHEICsPartsAreNoPictures() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let photo = try SamplePicture.photo(1600, 1200), plain = CIImage(cgImage: photo), space = try #require(CGColorSpace(name: CGColorSpace.displayP3))
        let bright = folder.appendingPathComponent("bright.heic"), shown = folder.appendingPathComponent("shown.heic")
        try CIContext().writeHEIFRepresentation(of: plain, to: bright, format: .RGBA8, colorSpace: space, options: [.hdrImage: plain.applyingFilter("CIExposureAdjust", parameters: ["inputEV": 1.5])])
        try MadePictures.shown(Data(contentsOf: SamplePicture.write(photo, folder, "tiles", .heic))).write(to: shown)
        for file in [bright, shown] {
            for room in [nil, PreviewPlan.inShareSheet] {
                let made = await Thumbnails.make(for: file, name: "a.heic", mime: nil, room: room)
                let source = made.flatMap { CGImageSourceCreateWithData($0 as CFData, nil) }, picture = source.flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) }
                // A tile is as wide as it is high.
                #expect(picture?.width == 512 && picture?.height == 384, "\(file.lastPathComponent)")
            }
        }
    }

    private static func isRed(_ picture: Data) throws -> Bool {
        let source = try #require(CGImageSourceCreateWithData(picture as CFData, nil)), image = try #require(CGImageSourceCreateImageAtIndex(source, 0, nil))
        var one = [UInt8](repeating: 0, count: 4)
        let context = try #require(CGContext(data: &one, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.draw(image, in: CGRect(x: 0, y: 0, width: 1, height: 1))
        return one[0] > one[2]
    }

    /*
     * A picture that outlives its caller, and the next file. Fails if whoever has a room draws the next one beside it, as the share
     * sheet did, if a save waits behind it for what won't come, or if nobody gets a picture once it is through. In a process of its own: the turn is all of a process's.
     */
    @Test(.timeLimit(.minutes(1))) func whoeverHasARoomDrawsOneAtATime() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = try SamplePicture.write(try SamplePicture.photo(64, 48), folder, "a", .jpeg)
        await #expect(processExitsWith: .success) { [path = file.path as String] in
            let file = URL(fileURLWithPath: path), (end, ending) = AsyncStream.makeStream(of: Void.self)
            #expect(await PictureTurn.shared.make(until: .now + .milliseconds(50)) { await Task.detached { for await _ in end { break } }.value; return nil } == nil)
            let took = await ContinuousClock().measure { #expect(await Thumbnails.make(for: file, name: "a.jpeg", mime: nil, room: PreviewPlan.inShareSheet) == nil) }
            #expect(took < .seconds(10), "\(took)")
            // The app has no limit, and waits for nobody.
            #expect(await Thumbnails.make(for: file, name: "a.jpeg", mime: nil) != nil)
            ending.yield()
            var next: Data?
            while next == nil, !Task.isCancelled { next = await Thumbnails.make(for: file, name: "a.jpeg", mime: nil, room: PreviewPlan.inShareSheet) }
        }
    }

    /*
     * A video called off while its frame is decoded. Fails if the call ends before the decoder does: the next picture would be made
     * beside what it still holds.
     */
    @Test(.timeLimit(.minutes(1))) func aVideoCalledOffEndsWithItsDecoder() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = try await video(), frame = try SamplePicture.photo(64, 48), ended = LockedSteps()
        let (began, begin) = AsyncStream.makeStream(of: Void.self)
        let (end, ending) = AsyncStream.makeStream(of: Void.self)
        let drawing = Task {
            let made = await Thumbnails.frame(of: file, mime: nil, room: PreviewPlan.inFiles, from: { _, _ in
                begin.yield()
                await Task.detached { for await _ in end { break } }.value
                ended.add(1)
                return frame
            })
            return (made != nil, ended.all.count)
        }
        for await _ in began { break }
        drawing.cancel()
        try await Task.sleep(for: .milliseconds(100))
        ending.yield()
        #expect(await drawing.value.1 == 1)
    }

    /* Ten frames of 640 x 360. */
    private func video() async throws -> URL {
        let file = folder.appendingPathComponent("a.mov")
        let writer = try AVAssetWriter(outputURL: file, fileType: .mov)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 640, AVVideoHeightKey: 360])
        let frames = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: nil)
        writer.add(input)
        try #require(writer.startWriting())
        writer.startSession(atSourceTime: .zero)
        for n in 0 ..< 10 {
            var frame: CVPixelBuffer?
            CVPixelBufferCreate(nil, 640, 360, kCVPixelFormatType_32BGRA, nil, &frame)
            while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(5)) }
            #expect(frames.append(try #require(frame), withPresentationTime: CMTime(value: CMTimeValue(n), timescale: 10)))
        }
        input.markAsFinished()
        await writer.finishWriting()
        return file
    }
}
#endif
