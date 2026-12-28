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
     * A photo taken on its side with a brightness map and its place, one in wide colour, one with see-through parts. Fails if an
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
        for file in [phone, deep, through] {
            let app = try pixels(await Thumbnails.make(for: file, name: file.lastPathComponent, mime: nil))
            let ours = try pixels(await Thumbnails.make(for: file, name: file.lastPathComponent, mime: nil, room: PreviewPlan.inFiles))
            #expect((ours.width, ours.height) == (app.width, app.height) && (ours.width < ours.height) == (file != through))
            let off = zip(ours.bytes, app.bytes).reduce(0) { $0 + abs(Int($1.0) - Int($1.1)) }
            #expect(Double(off) / Double(ours.bytes.count) < 3, "\(file.lastPathComponent)")
        }
    }

    /* Headers that lie or break off, in every place. Fails if one is read past its end: the extension would go with it. */
    @Test func aBrokenHeaderIsNotReadPastItsEnd() async throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let whole = try Data(contentsOf: try SamplePicture.write(try SamplePicture.photo(64, 48), folder, "small", .jpeg))
        let scan = try #require(whole.range(of: Data([0xFF, 0xDA]))).lowerBound
        func hidden(_ bytes: Data) -> Bool {
            // Exactly as long as it says, and nothing it may touch behind it.
            let page = Int(getpagesize()), room = (bytes.count + page - 1) / page * page
            let base = mmap(nil, room + page, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0)!
            defer { munmap(base, room + page) }
            mprotect(base + room, page, PROT_NONE)
            let file = UnsafeMutableRawBufferPointer(start: base + room - bytes.count, count: bytes.count)
            file.copyBytes(from: bytes)
            return PlainJPEG.hideExtras(file)
        }
        #expect(hidden(whole))
        for end in 0 ..< scan { #expect(!hidden(whole.prefix(end))) }
        for at in 2 ..< scan {
            for value in [UInt8(0), 1, 0xFF] {
                var changed = whole
                changed[at] = value
                _ = hidden(changed)
            }
        }
        // A header that never ends isn't copied into memory page by page.
        #expect(!hidden(Data([0xFF, 0xD8]) + Data((0 ..< 100).flatMap { _ in [0xFF, 0xE5, 0xFF, 0xFF] + [UInt8](repeating: 0, count: 65_533) }) + whole[2...]))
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

    /* A raw photo is never developed in an extension (600 MB for 24 MP): only its camera's own picture will do. */
    @Test func aRawPhotoIsNotDeveloped() throws {
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appendingPathComponent("a.dng")
        try Self.raw(600, 400).write(to: file)
        let source = try #require(CGImageSourceCreateWithURL(file as CFURL, nil))
        #expect(CGImageSourceGetType(source) as String? == "com.adobe.raw-image")
        #expect(PreviewPlan(source, at: file, room: PreviewPlan.inFiles) == nil)
        #expect(PreviewPlan(source, at: file, room: PreviewPlan.inShareSheet)?.whole == false)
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
        #expect(await Thumbnails.make(for: file, name: "a.mov", mime: nil, room: PreviewPlan.inFiles) != nil)
        #expect(await Thumbnails.make(for: file, name: "a.mov", mime: nil, room: 4 << 20) == nil)
        // One this device has no decoder for is decoded in the process itself, whole.
        #expect(PreviewPlan.video(width: 3840, height: 2160, codec: kCMVideoCodecType_MPEG4Video) > PreviewPlan.inFiles)
    }
}
#endif
