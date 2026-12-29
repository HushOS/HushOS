import CoreImage
import Foundation
import HushOSCore
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import HushOSKit

#if os(macOS)
/* What small pictures take in the Files extension, as LargeDownloadTests measures a file: in a process of its own. */
@Suite(.serialized) struct PreviewMemoryTests {
    /*
     * Every kind let through, with what a stranger may have put in it. Each in a process of its own first, for what a heavy one leaves
     * behind hides what the next one takes: with all the room it wants none takes more than its plan says, give or take half a
     * megabyte. Then one after another in one process, as Files saves them: only those come out that fit. Fails when a system decodes
     * a kind another way, or a kind is counted too low: the plan then lets through what ends the extension.
     */
    @Test(.timeLimit(.minutes(10))) func everyPictureKeepsToItsPlan() async throws {
        let folder = try Self.folder()
        defer { try? FileManager.default.removeItem(at: folder) }
        for (name, bytes) in try SamplePicture.hostile() {
            #expect(!name.hasSuffix("png") || MadePictures.isWhole(bytes), "\(name)")
            try bytes.write(to: folder.appendingPathComponent(name))
        }
        var inFiles = SamplePicture.hostileInFiles
        for sample in SamplePicture.allCases {
            let file = try sample.write(in: folder)
            if sample.fitsInFiles { inFiles.append(file.lastPathComponent) }
        }
        LargeDownloadTests.plainMalloc()
        for name in try FileManager.default.contentsOfDirectory(atPath: folder.path).sorted() {
            await #expect(processExitsWith: .success, "\(name)") { [path = folder.appendingPathComponent(name).path as String] in
                let file = URL(fileURLWithPath: path), plan = try #require(PreviewPlan(file))
                let (picture, most) = await PreviewMemoryTests.take(file, room: .max)
                #expect(picture != nil && most <= plan.bytes + 1 << 19, "\(file.lastPathComponent): \(picture?.count ?? 0) bytes, \(most >> 10) KB at the most, planned \(plan.bytes >> 10) KB")
            }
        }
        await #expect(processExitsWith: .success) { [path = folder.path as String, inFiles = inFiles.sorted() as [String]] in
            var made: [String] = []
            for name in try FileManager.default.contentsOfDirectory(atPath: path).sorted() {
                let (picture, most) = await PreviewMemoryTests.take(URL(fileURLWithPath: path).appendingPathComponent(name), room: PreviewPlan.inFiles)
                #expect(most <= PreviewPlan.inFiles, "\(name) in Files: \(most >> 10) KB at the most")
                if picture != nil { made.append(name) }
            }
            #expect(made == inFiles)
        }
    }

    /* For as long as it takes: `noisy-tiles` has GitHub's Mac at work for ten seconds and more, and `make` waits for thirty. */
    static func take(_ file: URL, room: Int) async -> (Data?, Int) {
        let before = Footprint.now, peak = Footprint.Peak()
        let made = await Thumbnails.drawn(file, name: file.lastPathComponent, mime: nil, room: room)
        return (made, peak.stop() - before)
    }

    /*
     * Files made to take much before a pixel is drawn: words that unpack to 64 MB, or that are simply long, and kinds nobody
     * measured. ImageIO takes it all in only to say how large the picture is. Fails if one is given to it.
     */
    @Test func whatIsPutBesideAPictureIsNeverLoaded() async throws {
        let folder = try Self.folder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let small = try Data(contentsOf: try SamplePicture.write(try SamplePicture.photo(64, 48), folder, "small", .jpeg))
        let much = 4 << 20
        let files: [(String, Data)] = try [
            ("words.png", MadePictures.png(300, 300, before: MadePictures.words("zTXt", unpackedTo: 64 << 20))),
            ("spoken.png", MadePictures.png(300, 300, before: MadePictures.words("iTXt", unpackedTo: 64 << 20))),
            ("colours.png", MadePictures.png(300, 300, before: MadePictures.words("iCCP", unpackedTo: 64 << 20))),
            ("behind.png", MadePictures.png(300, 300, after: MadePictures.words("zTXt", unpackedTo: 64 << 20))),
            ("unknown.png", MadePictures.png(300, 300, before: MadePictures.chunk("juNk", Data(count: much)))),
            ("moving.png", MadePictures.png(300, 300, before: MadePictures.chunk("acTL", MadePictures.four(9) + MadePictures.four(0)))),
            ("words.jpg", MadePictures.jpeg(small, with: MadePictures.part(0xFE, "", much))),
            ("camera.jpg", MadePictures.jpeg(small, with: MadePictures.part(0xE1, "Exif\0\0", much))),
            ("colours.jpg", MadePictures.jpeg(small, with: MadePictures.part(0xE2, "ICC_PROFILE\0\u{1}\u{1}", much))),
            ("extras.jpg", MadePictures.jpeg(small, with: MadePictures.part(0xE7, "", 2 * much))),
            ("words.gif", MadePictures.gif(words: much)),
            // Read whole, and copied twice.
            ("long.heic", MadePictures.heic(MadePictures.fixture("little.heic"), with: 24 << 20)),
            ("saysMuch.heic", MadePictures.heic(MadePictures.fixture("little.heic"), saying: (4000, 3000), for: (400, 304))), ("plain.avif", MadePictures.fixture("plain.avif")),
            // 17 GB once drawn.
            ("huge.gif", MadePictures.gif(size: (65_535, 65_535))),
        ]
        for (name, bytes) in files {
            #expect(!name.hasSuffix("png") || MadePictures.isWhole(bytes), "\(name)")
            try bytes.write(to: folder.appendingPathComponent(name))
        }
        LargeDownloadTests.plainMalloc()
        await #expect(processExitsWith: .success) { [path = folder.path as String, names = files.map(\.0) as [String]] in
            // What the first picture leaves behind is not theirs.
            _ = await PreviewMemoryTests.take(URL(fileURLWithPath: path).appendingPathComponent("small.jpeg"), room: .max)
            for name in names {
                let (made, most) = await PreviewMemoryTests.take(URL(fileURLWithPath: path).appendingPathComponent(name), room: PreviewPlan.inShareSheet)
                #expect(made == nil && most < 2 << 20, "\(name): \(made?.count ?? 0) bytes, \(most >> 10) KB at the most")
            }
        }
    }

    static func folder() throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("samples-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder
    }

    /* Twenty photos saved into Files at once: 96 MB when all were made together. Fails if two are, or one loses its picture. */
    @Test func manyPhotosSavedAtOnceTakeNoMoreThanOne() async throws {
        let folder = try Self.folder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = try SamplePicture.phoneJPEG.write(in: folder)
        LargeDownloadTests.plainMalloc()
        await #expect(processExitsWith: .success) { [path = file.path as String] in
            let file = URL(fileURLWithPath: path)
            let maker = PreviewsAtSave(folder: file.deletingLastPathComponent().appendingPathComponent("begun")) { await Thumbnails.drawn($0, name: $1, mime: $2, room: PreviewPlan.inFiles) }
            let before = Footprint.now, peak = Footprint.Peak()
            let made = await withTaskGroup(of: Data?.self) { saves in
                for n in 0 ..< 20 { saves.addTask { await maker.make(for: file, name: file.lastPathComponent, mime: nil, item: "\(n)", writes: { $0(); return true }) } }
                return await saves.reduce(into: 0) { $0 += $1 == nil ? 0 : 1 }
            }
            let most = peak.stop() - before
            // One takes 6 to 7 MB, two at once 13; what twenty leave behind them is on top.
            #expect(made == 20 && most < 10 << 20, "\(made) made, \(most >> 10) KB at the most")
        }
    }

    /* A folder of 300 pictures, shown as Files does it: many calls at once, ten pictures each. Fails if they are all fetched together. */
    @Test func aFolderOfPicturesIsShownInLittleMemory() async {
        LargeDownloadTests.plainMalloc()
        await #expect(processExitsWith: .success) { try await PreviewMemoryTests.measureFolder() }
    }

    static func measureFolder() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("pictures-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let f = try await onLargeStack { try FamilyFixture() }
        let server = f.server(chain: [f.r1, f.r2], pin: try f.pin(through: [f.r1, f.r2]))
        let object = folder.appendingPathComponent("object")
        let pictures = try LargeFile.pictures(300, of: f, at: object)
        pictures.forEach { server.put($0) }
        let store = try await LoopbackStore(object)
        let url = store.url
        server.keptRoute = { _, rest, _, query in
            rest == ["thumbnails"] ? (200, ["urls": (query.first { $0.name == "versions" }?.value ?? "").split(separator: ",").map { ["versionId": String($0), "url": url] }]) : nil
        }
        let phone = try await f.phone(server)
        defer { phone.done() }
        try await phone.vault.open(f.personalRoot)
        for picture in pictures { try await phone.vault.open(picture) }
        let before = Footprint.now
        let peak = Footprint.Peak()
        let turns = Turns(2), got = LockedSteps()
        let vault = phone.vault
        try await withThrowingTaskGroup(of: Void.self) { calls in
            for start in stride(from: 0, to: pictures.count, by: 10) {
                calls.addTask {
                    try await FilesPictures.serve(Array(pictures[start ..< start + 10])) { try await vault.thumbnail($0.id, turns: turns) } answer: { _, picture in got.add((try? picture.get())?.count ?? -1) }
                }
            }
            try await calls.waitForAll()
        }
        let most = peak.stop()
        #expect(most - before < 8 << 20, "\((most - before) >> 10) KB more at the most, \((Footprint.now - before) >> 10) KB left, at first \(before >> 10) KB")
        #expect(got.all.count == 300 && got.all.allSatisfy { $0 == 65_536 })
    }
}

/* A made picture of a kind and size people save. */
enum SamplePicture: String, CaseIterable, Sendable {
    case jpeg, largeJPEG, smallProgressiveJPEG, progressiveJPEG, largeProgressiveJPEG, phoneJPEG, largePhoneJPEG, greyJPEG, printJPEG, wideJPEG, wideProgressiveJPEG, heic, largeHEIC, phoneHEIC, deepHEIC, png, screenshotPNG, gif

    /* True for those Files shows a picture of after a save from it. */
    var fitsInFiles: Bool {
        switch self {
        case .jpeg, .largeJPEG, .smallProgressiveJPEG, .phoneJPEG, .largePhoneJPEG, .greyJPEG, .phoneHEIC, .screenshotPNG: true
        case .progressiveJPEG, .largeProgressiveJPEG, .printJPEG, .wideJPEG, .wideProgressiveJPEG, .heic, .largeHEIC, .deepHEIC, .png, .gif: false
        }
    }

    /* Pictures as no app of ours writes them, their names saying what is odd about each. */
    static func hostile() throws -> [(String, Data)] {
        let folder = try PreviewMemoryTests.folder()
        defer { try? FileManager.default.removeItem(at: folder) }
        let small = try Data(contentsOf: try write(try photo(64, 48), folder, "small", .jpeg))
        let bit = 900_000
        var all: [(String, Data)] = try MadePictures.fixtures.map { ($0, try MadePictures.fixture($0)) }
        all += try [
            // Its index says 400 x 300, and it is 4032 x 3024.
            ("saysLittle.heic", MadePictures.heic(MadePictures.fixture("untiled.heic"), saying: (400, 300), for: (4032, 3024))), ("longer.heic", MadePictures.heic(MadePictures.fixture("little.heic"), with: 4 << 20)),
            // Two pictures, of 0.1 and 12 MP: the one it is of is second, or first.
            ("second.heic", MadePictures.heic(MadePictures.fixture("large-then-small.heic"), primary: 2)), ("first.heic", MadePictures.fixture("small-then-large.heic")),
            ("largeFirst.heic", MadePictures.fixture("large-then-small.heic")),
            ("one.png", MadePictures.png(1, 1)), ("wide.png", MadePictures.png(60_000, 400)), ("tall.png", MadePictures.png(400, 60_000)),
            ("narrowWide.png", MadePictures.png(2100, 400, colours: 6)), ("deepWide.png", MadePictures.png(800, 400, colours: 6, bits: 16)),
            ("grey1.png", MadePictures.png(4032, 3024, colours: 0, bits: 1)), ("grey2.png", MadePictures.png(4032, 3024, colours: 0, bits: 2)), ("grey4.png", MadePictures.png(4032, 3024, colours: 0, bits: 4)),
            ("grey8.png", MadePictures.png(4032, 3024, colours: 0)), ("grey16.png", MadePictures.png(4032, 3024, colours: 0, bits: 16)), ("greyThrough.png", MadePictures.png(4032, 3024, colours: 4)),
            ("greyThrough16.png", MadePictures.png(4032, 3024, colours: 4, bits: 16)), ("deep.png", MadePictures.png(4032, 3024, colours: 6, bits: 16)), ("through.png", MadePictures.png(4032, 3024, colours: 6)),
            ("oneThrough.png", MadePictures.png(1320, 2868, before: MadePictures.chunk("tRNS", Data(count: 6)))),
            ("palette1.png", MadePictures.png(4032, 3024, colours: 3, bits: 1)), ("palette8.png", MadePictures.png(4032, 3024, colours: 3)), ("smallPalette.png", MadePictures.png(500, 500, colours: 3)),
            ("passes.png", MadePictures.png(4032, 3024, colours: 6, passes: true)), ("deepPasses.png", MadePictures.png(2016, 1512, colours: 6, bits: 16, passes: true)), ("smallPasses.png", MadePictures.png(500, 500, passes: true)),
            ("words.png", MadePictures.png(300, 300, before: MadePictures.words("zTXt", unpackedTo: bit))), ("spoken.png", MadePictures.png(300, 300, before: MadePictures.words("iTXt", unpackedTo: bit))),
            ("profile.png", MadePictures.png(300, 300, before: MadePictures.words("iCCP", unpackedTo: bit))),
            ("camera.png", MadePictures.png(300, 300, before: MadePictures.chunk("eXIf", Data("MM\0*\0\0\0\u{8}\0\0".utf8) + Data(count: bit)))),
            ("words.jpg", MadePictures.jpeg(small, with: MadePictures.part(0xFE, "", bit))), ("camera.jpg", MadePictures.jpeg(small, with: MadePictures.part(0xE1, "Exif\0\0", bit))),
            ("colours.jpg", MadePictures.jpeg(small, with: MadePictures.part(0xE2, "ICC_PROFILE\0\u{1}\u{1}", bit))), ("extras.jpg", MadePictures.jpeg(small, with: MadePictures.part(0xE7, "", 4_000_000))),
            ("one.gif", MadePictures.gif()), ("words.gif", MadePictures.gif(words: bit)), ("thousands.gif", MadePictures.gif(more: 20_000, behind: 4 << 20)), ("cut.gif", MadePictures.gif(size: (1000, 1000))),
        ]
        return all
    }

    /* Of those, what Files shows a picture of. */
    static let hostileInFiles = [
        "one.png", "tall.png", "narrowWide.png", "deepWide.png", "oneThrough.png", "smallPalette.png", "smallPasses.png", "words.png", "spoken.png", "profile.png", "camera.png",
        "extras.jpg", "one.gif", "thousands.gif", "untiled.heic", "saysLittle.heic", "little.heic", "second.heic", "first.heic",
    ]

    private var size: (width: Int, height: Int) {
        switch self {
        case .largeJPEG, .largeProgressiveJPEG, .largePhoneJPEG, .largeHEIC: (8064, 6048)
        case .smallProgressiveJPEG: (1200, 900)
        case .wideJPEG, .wideProgressiveJPEG: (48000, 1000)
        case .screenshotPNG: (1320, 2868)
        case .gif: (2016, 1512)
        default: (4032, 3024)
        }
    }

    func write(in folder: URL) throws -> URL {
        let picture = try Self.photo(size.width, size.height, space: self == .greyJPEG ? CGColorSpace.linearGray : self == .printJPEG ? CGColorSpace.genericCMYK : CGColorSpace.sRGB)
        switch self {
        case .phoneJPEG, .largePhoneJPEG:
            // With a brightness map, as phones write one.
            let file = folder.appendingPathComponent("\(rawValue).jpg"), plain = CIImage(cgImage: picture)
            try CIContext().writeJPEGRepresentation(of: plain, to: file, colorSpace: try #require(CGColorSpace(name: CGColorSpace.displayP3)),
                                                    options: [.hdrImage: plain.applyingFilter("CIExposureAdjust", parameters: ["inputEV": 1.5])])
            return file
        case .deepHEIC:
            let file = folder.appendingPathComponent("\(rawValue).heic")
            try CIContext().writeHEIF10Representation(of: CIImage(cgImage: picture), to: file, colorSpace: try #require(CGColorSpace(name: CGColorSpace.displayP3)), options: [:])
            return file
        case .jpeg, .largeJPEG, .greyJPEG, .printJPEG, .wideJPEG: return try Self.write(picture, folder, rawValue, .jpeg)
        case .smallProgressiveJPEG, .progressiveJPEG, .largeProgressiveJPEG, .wideProgressiveJPEG: return try Self.write(picture, folder, rawValue, .jpeg, [kCGImagePropertyJFIFDictionary: [kCGImagePropertyJFIFIsProgressive: true]])
        case .heic, .largeHEIC: return try Self.write(picture, folder, rawValue, .heic)
        // With a small picture in it, as phones put one.
        case .phoneHEIC: return try Self.write(picture, folder, rawValue, .heic, [kCGImageDestinationEmbedThumbnail: true])
        case .png, .screenshotPNG: return try Self.write(picture, folder, rawValue, .png)
        case .gif: return try Self.write(picture, folder, rawValue, .gif)
        }
    }

    static func write(_ picture: CGImage, _ folder: URL, _ name: String, _ type: UTType, _ about: [CFString: Any] = [:]) throws -> URL {
        let file = folder.appendingPathComponent(name).appendingPathExtension(for: type)
        let out = try #require(CGImageDestinationCreateWithURL(file as CFURL, type.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(out, picture, about.merging([kCGImageDestinationLossyCompressionQuality: 0.85]) { given, _ in given } as CFDictionary)
        try #require(CGImageDestinationFinalize(out))
        return file
    }

    /* Colours that run into each other under a sensor's grain, red in the top left corner. */
    static func photo(_ width: Int, _ height: Int, alpha: Bool = false, space named: CFString = CGColorSpace.sRGB) throws -> CGImage {
        let picture = try photo(width, height, alpha)
        guard named != CGColorSpace.sRGB else { return picture }
        // In greys, or in the four colours of print.
        let space = try #require(named == CGColorSpace.genericCMYK ? CGColorSpaceCreateDeviceCMYK() : CGColorSpaceCreateDeviceGray())
        let context = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.none.rawValue))
        context.draw(picture, in: CGRect(x: 0, y: 0, width: width, height: height))
        return try #require(context.makeImage())
    }

    private static func photo(_ width: Int, _ height: Int, _ alpha: Bool) throws -> CGImage {
        let space = try #require(CGColorSpace(name: CGColorSpace.sRGB))
        let context = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: space,
                                             bitmapInfo: (alpha ? CGImageAlphaInfo.premultipliedLast : .noneSkipLast).rawValue))
        if !alpha {
            // A little noise, over and over: making 200 MB of it takes longer than the rest.
            let data = try #require(context.data), all = width * height * 4
            var made = min(all, 1_000_003)
            arc4random_buf(data, made)
            while made < all {
                let more = min(made, all - made)
                memcpy(data + made, data, more)
                made += more
            }
        }
        let colours = [CGColor(red: 0.1, green: 0.4, blue: 0.8, alpha: 0.9), CGColor(red: 0.9, green: 0.7, blue: 0.2, alpha: 0.9)]
        let gradient = try #require(CGGradient(colorsSpace: space, colors: colours as CFArray, locations: nil))
        context.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: width, y: height / 2), options: [.drawsAfterEndLocation])
        context.setFillColor(CGColor(red: 0.9, green: 0.05, blue: 0.05, alpha: 1))
        context.fill(CGRect(x: 0, y: height * 3 / 4, width: width / 4, height: height / 4))
        return try #require(context.makeImage())
    }
}
#endif
