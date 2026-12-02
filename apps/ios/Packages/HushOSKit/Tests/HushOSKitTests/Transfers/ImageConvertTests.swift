import CoreGraphics
import Foundation
import HushOSCore
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import HushOSKit

/*
 * Image conversion on the phone over the shared fixtures (e2e/fixtures/images/convert, four
 * coloured quadrants, so which way up an output is shows in its corners), read back with ImageIO
 * as a viewer reads them: upright, the size asked, the colour profile kept, the GPS kept unless
 * removed, a decode bomb refused by its header.
 */
@Suite struct ImageConvertTests {
    static let fixtures = Checkout.file("e2e/fixtures/images/convert")

    static func fixture(_ name: String) throws -> Data { try Data(contentsOf: fixtures.appendingPathComponent(name)) }

    static func convert(_ name: String, _ format: ImageFormat, longest: UInt32? = nil, strip: Bool = false) throws -> ImageConvert.Converted {
        try ImageConvert.convert(fixture(name), format: format, longest: longest, strip: strip, maxPixels: 100_000_000)
    }

    struct Read {
        let type: String, width: Int, height: Int, properties: [CFString: Any], rgba: [UInt8], profile: String?

        init(_ data: Data) {
            let source = CGImageSourceCreateWithData(data as CFData, nil)!
            type = CGImageSourceGetType(source)! as String
            properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as! [CFString: Any]
            let image = CGImageSourceCreateImageAtIndex(source, 0, nil)!
            let w = image.width, h = image.height
            width = w
            height = h
            profile = image.colorSpace?.name as String?
            var pixels = [UInt8](repeating: 0, count: w * h * 4)
            pixels.withUnsafeMutableBytes { buffer in
                // Drawn as stored, in the image's own space: the file's own values, not converted.
                let context = CGContext(data: buffer.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                        space: image.colorSpace ?? CGColorSpaceCreateDeviceRGB(),
                                        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
                context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
            }
            rgba = pixels
        }

        func at(_ x: Int, _ y: Int) -> [Int] { (0..<4).map { Int(rgba[(y * width + x) * 4 + $0]) } }
        var orientation: Int { (properties[kCGImagePropertyOrientation] as? NSNumber)?.intValue ?? 1 }
        var latitude: Double? { (properties[kCGImagePropertyGPSDictionary] as? [CFString: Any])?[kCGImagePropertyGPSLatitude] as? Double }
    }

    static func near(_ actual: [Int], _ expected: [Int], _ tolerance: Int = 30) -> Bool {
        zip(actual, expected).allSatisfy { abs($0 - $1) <= tolerance }
    }

    static let blue = [20, 20, 230], red = [230, 20, 20], yellow = [240, 240, 20], green = [20, 200, 20]

    @Test func aSidewaysPhotoComesOutUprightWithItsProfileAndGpsKept() throws {
        let made = try Self.convert("quadrants.jpg", .jpeg)
        let out = Read(made.bytes)
        #expect(out.type == UTType.jpeg.identifier)
        #expect((out.width, out.height) == (48, 64))
        #expect(made.size == ConvertedSize(width: 48, height: 64, resized: false))
        // Stored 64 x 48 at orientation 6: the stored bottom-left (blue) is the top-left now.
        #expect(Self.near(out.at(4, 4), Self.blue))
        #expect(Self.near(out.at(43, 59), Self.green))
        #expect(out.orientation == 1)
        #expect(abs((out.latitude ?? 0) - 51.5073) < 0.001)
        #expect(made.bytes.range(of: Data("HushCanaryCam".utf8)) != nil)
        #expect(out.profile == CGColorSpace.displayP3 as String)
    }

    @Test(arguments: [ImageFormat.jpeg, .png, .webp])
    func removingLocationLeavesNoneButKeepsTheProfile(_ format: ImageFormat) throws {
        let made = try Self.convert("quadrants.jpg", format, strip: true)
        let out = Read(made.bytes)
        #expect(out.latitude == nil)
        #expect(made.bytes.range(of: Data("HushCanaryCam".utf8)) == nil)
        #expect(out.profile == CGColorSpace.displayP3 as String)
        #expect(Self.near(out.at(4, 4), Self.blue))
    }

    @Test func aHeicFromAnIPhoneConvertsUprightWithItsGps() throws {
        for format in [ImageFormat.jpeg, .webp] {
            let made = try Self.convert("quadrants.heic", format)
            let out = Read(made.bytes)
            #expect((out.width, out.height) == (48, 64))
            #expect(Self.near(out.at(4, 4), Self.blue, 40))
            #expect(abs((out.latitude ?? 0) - 51.5073) < 0.001)
            #expect(out.profile == CGColorSpace.displayP3 as String)
        }
    }

    @Test func webpResizedKeepsTheAspectAndEveryCorner() throws {
        let made = try Self.convert("wide.png", .webp, longest: 100)
        let out = Read(made.bytes)
        #expect(out.type == "org.webmproject.webp")
        #expect((out.width, out.height) == (100, 67))
        #expect(made.size.resized)
        #expect(imageConvertedName(source: "wide.png", format: .webp, resized: made.size.resized) == "wide (resized).webp")
        #expect(Self.near(out.at(2, 2), Self.red))
        #expect(Self.near(out.at(97, 64), Self.yellow))
        // Never enlarged: a longest side past the image's keeps its size.
        let kept = try Self.convert("wide.png", .webp, longest: 4096)
        #expect(!kept.size.resized)
        #expect((Read(kept.bytes).width, Read(kept.bytes).height) == (300, 200))
    }

    @Test func transparencyGoesOnWhiteForJpegAndStaysForWebpAndPng() throws {
        let jpeg = Read(try Self.convert("transparent.png", .jpeg).bytes)
        #expect(Self.near(jpeg.at(4, 16), [255, 255, 255], 4))
        for format in [ImageFormat.webp, .png] {
            let out = Read(try Self.convert("transparent.png", format).bytes)
            #expect(out.at(4, 16)[3] == 0)
            #expect(out.at(28, 16)[3] == 255)
        }
    }

    @Test(arguments: ["bomb.png", "bomb.jpg"])
    func aHeaderOf400MegapixelsIsRefusedBeforeDecoding(_ name: String) throws {
        let started = Date()
        // ImageIO won't even describe these (their data is a few bytes): refused either way, nothing decoded.
        var code: String?
        do { _ = try Self.convert(name, .jpeg) } catch let refused as ImageConvert.Refused { code = refused.code }
        #expect(code == "too-many-pixels" || code == "damaged")
        #expect(Date().timeIntervalSince(started) < 1)
        // The phone's own cap holds too: 3,072 pixels allowed at 3,072, refused at 3,071.
        _ = try ImageConvert.convert(Self.fixture("quadrants.jpg"), format: .png, longest: nil, strip: false, maxPixels: 3_072)
        #expect(throws: ImageConvert.Refused(code: "too-many-pixels")) {
            try ImageConvert.convert(Self.fixture("quadrants.jpg"), format: .png, longest: nil, strip: false, maxPixels: 3_071)
        }
    }

    @Test func aDamagedFileIsRefusedInWords() throws {
        #expect(throws: ImageConvert.Refused(code: "damaged")) { try Self.convert("damaged.jpg", .png) }
        #expect(ImageConvert.words(code: "damaged", name: "x.jpg") == "“x.jpg” is damaged, or isn’t an image HushOS can convert.")
    }

    @Test func aStoppedRunEndsBetweenSteps() throws {
        struct Stopped: Error {}
        var calls = 0
        #expect(throws: Stopped.self) {
            try ImageConvert.convert(Self.fixture("quadrants.jpg"), format: .jpeg, longest: nil, strip: false, maxPixels: 100_000_000) {
                calls += 1
                if calls == 2 { throw Stopped() }
            }
        }
    }

    /* A chunk of a WebP's RIFF container, by its four-character type. */
    static func webpChunk(_ data: Data, _ type: String) -> Data? {
        let bytes = [UInt8](data)
        var at = 12
        while at + 8 <= bytes.count {
            let size = Int(bytes[at + 4]) | Int(bytes[at + 5]) << 8 | Int(bytes[at + 6]) << 16 | Int(bytes[at + 7]) << 24
            guard at + 8 + size <= bytes.count else { return nil }
            if String(decoding: bytes[at..<(at + 4)], as: UTF8.self) == type { return Data(bytes[(at + 8)..<(at + 8 + size)]) }
            at += 8 + size + (size & 1)
        }
        return nil
    }

    @Test func aWebpSaysItsOwnSizeNotTheEightByEightItsExifWasWrittenWith() throws {
        let out = Read(try Self.convert("quadrants.jpg", .webp).bytes)
        let exif = out.properties[kCGImagePropertyExifDictionary] as? [CFString: Any]
        #expect(exif?[kCGImagePropertyExifPixelXDimension] as? Int == 48)
        #expect(exif?[kCGImagePropertyExifPixelYDimension] as? Int == 64)
        let resized = Read(try Self.convert("quadrants.jpg", .webp, longest: 32).bytes)
        let small = resized.properties[kCGImagePropertyExifDictionary] as? [CFString: Any]
        #expect(small?[kCGImagePropertyExifPixelXDimension] as? Int == 24)
        #expect(small?[kCGImagePropertyExifPixelYDimension] as? Int == 32)
    }

    @Test func aGreyImageInWebpIsTaggedWithTheRgbSpaceItWasDrawnIn() throws {
        let grey = CGColorSpace(name: CGColorSpace.genericGrayGamma2_2)!
        let context = CGContext(data: nil, width: 16, height: 16, bitsPerComponent: 8, bytesPerRow: 16, space: grey,
                                bitmapInfo: CGImageAlphaInfo.none.rawValue)!
        context.setFillColor(gray: 0.5, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: 16, height: 16))
        let png = try ImageConvert.write(context.makeImage()!, type: .png, metadata: nil, quality: nil)
        let made = try ImageConvert.convert(png, format: .webp, longest: nil, strip: false, maxPixels: 100_000_000)
        // RGB samples under a grey profile would be read as nonsense by a colour-managed viewer.
        let icc = try #require(Self.webpChunk(made.bytes, "ICCP"))
        #expect(CGColorSpace(iccData: icc as CFData)?.model == .rgb)
        #expect(Self.near(Read(made.bytes).at(8, 8), [128, 128, 128], 6))
    }

    /* What make_details.py puts after a profile's end, or after a profile that says it is longer than it is. */
    static let afterProfile = Data("HushMarker:51.507361".utf8)
    static func profile(of bytes: Data) throws -> Data {
        let image = try #require(CGImageSourceCreateWithData(bytes as CFData, nil).flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) })
        return try #require(image.colorSpace?.copyICCData() as Data?)
    }

    /* Nothing a file holds after its colour profile is in the converted one, its details kept or not. */
    @Test(arguments: ["jpg", "png", "webp"], ["after", "longer", "cut"])
    func nothingAfterAProfileIsConverted(_ kind: String, _ end: String) throws {
        let source = "../edit/details/profile-\(end).\(kind)"
        for format in [ImageFormat.jpeg, .png, .webp] {
            for (strip, longest) in [(true, nil), (false, nil), (true, 48)] as [(Bool, UInt32?)] {
                let made = try Self.convert(source, format, longest: longest, strip: strip).bytes
                let profile = try Self.profile(of: made)
                #expect(made.range(of: Self.afterProfile) == nil && profile.range(of: Self.afterProfile) == nil, "\(format) \(strip)")
                #expect(ImageConvert.isWhole([UInt8](profile)), "\(format) \(strip)")
            }
        }
    }

    /* Every pixel as Display P3 has it, which is how both are compared: the file's own values are another profile's. */
    private static func seen(_ bytes: Data) throws -> [UInt8] {
        let image = try #require(CGImageSourceCreateWithData(bytes as CFData, nil).flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) })
        var rgba = [UInt8](repeating: 0, count: image.width * image.height * 4)
        let context = CGContext(data: &rgba, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4,
                                space: CGColorSpace(name: CGColorSpace.displayP3)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        return rgba
    }

    /* A Display P3 photo keeps its values and its profile exactly; one whose profile had bytes after it is drawn in P3, its colours the same. */
    @Test func everyColourIsAsItWas() throws {
        let photo = "../edit/photo.jpg"
        let (before, after) = (Read(try Self.fixture(photo)), Read(try Self.convert(photo, .png, strip: true).bytes))
        #expect(before.profile == CGColorSpace.displayP3 as String && after.profile == before.profile)
        #expect(after.rgba == before.rgba)
        for kind in ["jpg", "png"] {
            let name = "../edit/details/profile-after.\(kind)"
            let (before, after) = (try Self.seen(Self.fixture(name)), try Self.seen(Self.convert(name, .png, strip: true).bytes))
            #expect(before.count == after.count && zip(before, after).allSatisfy { abs(Int($0) - Int($1)) <= 2 }, "\(kind)")
        }
    }

    @Test func aFailedRunSaysWhatMayStillBeThere() {
        let reason = ImageConvertRefused("“b.jpg” is damaged, or isn’t an image HushOS can convert.")
        let left = SaveRunStopped(reason: .failed, message: "Some of what was made may still be there.", cleanup: .left)
        #expect((ImageConvert.stopped(reason, left) as? ImageConvertRefused)?.message
            == "“b.jpg” is damaged, or isn’t an image HushOS can convert. Some of what was made may still be there.")
        // Cleaned up: the refusal alone.
        let clean = SaveRunStopped(reason: .failed, message: "Nothing was saved.", cleanup: .deleted)
        #expect(ImageConvert.stopped(reason, clean) as? ImageConvertRefused == reason)
        // A cancel says how the clean-up ended, whatever it was.
        #expect(ImageConvert.stopped(ToolCancelled(), left) as? SaveRunStopped == left)
        // A 401 under a later image stays a 401 when the clean-up was inconclusive, so the app signs out.
        let lost = ImageConvert.stopped(DriveAPIError.notAuthenticated(session: "s1"), left)
        #expect(endsSession(lost))
    }

    @Test func customSidesAreWholePixelsWithinBounds() {
        #expect(ImageConvert.parseLongest("1600") == 1600)
        for bad in ["15", "65501", "1e3", "12.5", "-20", "", "٣٠٠"] { #expect(ImageConvert.parseLongest(bad) == nil) }
    }
}
