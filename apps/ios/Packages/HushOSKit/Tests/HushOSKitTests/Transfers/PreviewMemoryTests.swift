import CoreImage
import Foundation
import HushOSCore
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import HushOSKit

#if os(macOS)
/* What small pictures take in the Files extension, as LargeDownloadTests measures a file: each in a process of its own. */
@Suite(.serialized) struct PreviewMemoryTests {
    /*
     * Each kind made with all the room it wants takes no more than its plan says. Fails when a system decodes a kind another way:
     * the plan then lets through what ends the extension.
     */
    @Test(arguments: SamplePicture.allCases) func aPictureTakesNoMoreThanItsPlan(_ sample: SamplePicture) async throws {
        let file = try sample.written()
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        LargeDownloadTests.plainMalloc()
        await #expect(processExitsWith: .success) { [path = file.path as String] in
            let file = URL(fileURLWithPath: path)
            let before = Footprint.now, peak = Footprint.Peak()
            let made = await Thumbnails.make(for: file, name: file.lastPathComponent, mime: nil, room: .max)
            let most = peak.stop() - before
            let source = try #require(CGImageSourceCreateWithURL(file as CFURL, nil))
            let plan = try #require(PreviewPlan(source, at: file))
            #expect(made != nil && most <= plan.bytes, "\(file.lastPathComponent): \(most >> 10) KB at the most, planned \(plan.bytes >> 10) KB")
        }
    }

    /* What the extension has room for, and what goes up without a picture. Fails if a photo as phones take them loses its own. */
    @Test(arguments: SamplePicture.allCases) func filesMakesWhatThereIsRoomFor(_ sample: SamplePicture) async throws {
        let file = try sample.written()
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
        LargeDownloadTests.plainMalloc()
        await #expect(processExitsWith: .success) { [path = file.path as String, fits = sample.fitsInFiles as Bool] in
            let file = URL(fileURLWithPath: path)
            let before = Footprint.now, peak = Footprint.Peak()
            let made = await Thumbnails.make(for: file, name: file.lastPathComponent, mime: nil, room: PreviewPlan.inFiles)
            let most = peak.stop() - before
            #expect((made != nil) == fits && most <= PreviewPlan.inFiles, "\(file.lastPathComponent): \(made?.count ?? 0) bytes, \(most >> 10) KB at the most")
        }
    }

    /* Twenty photos saved into Files at once: 96 MB when all were made together. Fails if two are, or one loses its picture. */
    @Test func manyPhotosSavedAtOnceTakeNoMoreThanOne() async throws {
        let file = try SamplePicture.phoneJPEG.written()
        defer { try? FileManager.default.removeItem(at: file.deletingLastPathComponent()) }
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
    case jpeg, largeJPEG, progressiveJPEG, phoneJPEG, largePhoneJPEG, heic, largeHEIC, largePhoneHEIC, deepHEIC, untiledHEIC, png, screenshotPNG, interlacedPNG, gif, tiff, wideTIFF, wideProgressiveJPEG, wideBMP

    /* True for those Files shows a picture of after a save from it. */
    var fitsInFiles: Bool {
        switch self {
        case .jpeg, .largeJPEG, .phoneJPEG, .largePhoneJPEG, .largePhoneHEIC, .screenshotPNG, .tiff: true
        case .progressiveJPEG, .heic, .largeHEIC, .png, .deepHEIC, .untiledHEIC, .interlacedPNG, .gif, .wideTIFF, .wideProgressiveJPEG, .wideBMP: false
        }
    }

    private var size: (width: Int, height: Int) {
        switch self {
        case .largeJPEG, .largePhoneJPEG, .largeHEIC, .largePhoneHEIC: (8064, 6048)
        case .wideTIFF, .wideProgressiveJPEG, .wideBMP: (48000, 1000)
        case .screenshotPNG: (1320, 2868)
        default: (4032, 3024)
        }
    }

    /* In a folder of its own. */
    func written() throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("sample-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        if self == .untiledHEIC {
            let file = folder.appendingPathComponent("\(rawValue).heic")
            try (try #require(Data(base64Encoded: Self.untiled)) as NSData).decompressed(using: .zlib).write(to: file)
            return file
        }
        let picture = try Self.photo(size.width, size.height)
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
        case .untiledHEIC: throw CocoaError(.featureUnsupported)
        case .jpeg, .largeJPEG: return try Self.write(picture, folder, rawValue, .jpeg)
        case .progressiveJPEG, .wideProgressiveJPEG: return try Self.write(picture, folder, rawValue, .jpeg, [kCGImagePropertyJFIFDictionary: [kCGImagePropertyJFIFIsProgressive: true]])
        case .heic, .largeHEIC: return try Self.write(picture, folder, rawValue, .heic)
        // With a small picture in it, as phones put one.
        case .largePhoneHEIC: return try Self.write(picture, folder, rawValue, .heic, [kCGImageDestinationEmbedThumbnail: true])
        case .png, .screenshotPNG: return try Self.write(picture, folder, rawValue, .png)
        case .interlacedPNG: return try Self.write(picture, folder, rawValue, .png, [kCGImagePropertyPNGDictionary: [kCGImagePropertyPNGInterlaceType: 1]])
        case .gif: return try Self.write(picture, folder, rawValue, .gif)
        case .wideBMP: return try Self.write(picture, folder, rawValue, .bmp)
        case .tiff, .wideTIFF: return try Self.write(picture, folder, rawValue, .tiff, [kCGImagePropertyTIFFDictionary: [kCGImagePropertyTIFFCompression: 5]])
        }
    }

    /* 4032 x 3024 of one colour in a single tile, as libheif writes them (`heif-enc`) and no Apple system does; deflated. */
    private static let untiled = "Y2BgkEkrqSzISM1MZgCC3Mw0QxA7NzMxjYGBMTw3tSSRAQIUM1JyiqBshoLM5BIGNKCUmZMPNsTFgYERCIGAsRpCMzBwg4xRzszMSwNzQaKiQE4qE5SXUZZsCGLyFWSW5MKVXM8sKCoA0jsyC5LzgXQlUJkzIzNIaAJY0ZYPDH/+/vjBwMDPnADUIeHAyMP4/z9IATNIBTMIbdnF5JAIlNRxYmREk1nA+EOB6Utk3pJJs549UFxwoIGBgacBJNOSBNTA7sJ4sGhDkgPQHuHk/JyivOScCqAwLwMbUA2DSGZxQSrEc/wHgB68AGQIFGRWZIJEmDk4OICUeGZBLiz8gEHC0sjEzAJUmpmbkggMPu5YDcb1kmzsy1l/fz8vZ1329vb2vLtWJS9PT9eL2Vn0FJM68L2m1XzL9+3q/z0X7L/kGKdtf1pa4/MKdo64Hgeol0hF1xqWbbdqqGrN+ESmAQw8NyazrnhArm5mBuZp7eRrBqKsAxRpL6FEu2AABZo3N1AQaEXk6+WsIF+vmAD5erUSyNcbSUEsdVMQzh/I18sYTLZWJj3ytb4jWyvzJXK1suwhVyfrHXJ1spuQq5NjB7k6uTrILiQtyNXJS7ad/B5kF2tk53IhA3J1CpNdlIpsIFen6ARydYoVkKtTfAB0SozqpJ3OD6M6B59OYLPQAQA="

    static func write(_ picture: CGImage, _ folder: URL, _ name: String, _ type: UTType, _ about: [CFString: Any] = [:]) throws -> URL {
        let file = folder.appendingPathComponent(name).appendingPathExtension(for: type)
        let out = try #require(CGImageDestinationCreateWithURL(file as CFURL, type.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(out, picture, about.merging([kCGImageDestinationLossyCompressionQuality: 0.85]) { given, _ in given } as CFDictionary)
        try #require(CGImageDestinationFinalize(out))
        return file
    }

    /* Colours that run into each other under a sensor's grain, red in the top left corner. */
    static func photo(_ width: Int, _ height: Int, alpha: Bool = false) throws -> CGImage {
        let space = try #require(CGColorSpace(name: CGColorSpace.sRGB))
        let context = try #require(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4, space: space,
                                             bitmapInfo: (alpha ? CGImageAlphaInfo.premultipliedLast : .noneSkipLast).rawValue))
        if !alpha { arc4random_buf(try #require(context.data), width * height * 4) }
        let colours = [CGColor(red: 0.1, green: 0.4, blue: 0.8, alpha: 0.9), CGColor(red: 0.9, green: 0.7, blue: 0.2, alpha: 0.9)]
        let gradient = try #require(CGGradient(colorsSpace: space, colors: colours as CFArray, locations: nil))
        context.drawLinearGradient(gradient, start: .zero, end: CGPoint(x: width, y: height / 2), options: [.drawsAfterEndLocation])
        context.setFillColor(CGColor(red: 0.9, green: 0.05, blue: 0.05, alpha: 1))
        context.fill(CGRect(x: 0, y: height * 3 / 4, width: width / 4, height: height / 4))
        return try #require(context.makeImage())
    }
}
#endif
