import CoreGraphics
import Foundation
import HushOSCore
import ImageIO
import Testing
import UniformTypeIdentifiers
@testable import HushOSKit

/*
 * The image editor on the phone (editing milestone 3) held to the table every client is held to,
 * e2e/fixtures/images/edit/edit.json, which make.py works out with Pillow: each pixel case drawn by
 * ImageEditing's own renderer and encoder at full resolution and read back with ImageIO as a viewer
 * reads it. Then what a save keeps of the source (its colour profile, and the details of
 * details/details.json unless asked to remove them), and how it saves
 * (a HEIC's new JPEG, a redaction's new file, replace and delete) against the text editor's stand-in
 * server (TextBench), which keeps versions as the server does.
 */
enum EditFixture {
    static let folder = Checkout.file("e2e/fixtures/images/edit")

    static func data(_ name: String) throws -> Data { try Data(contentsOf: folder.appendingPathComponent(name)) }

    nonisolated(unsafe) static let table: [String: Any] = {
        let data = try! Data(contentsOf: folder.appendingPathComponent("edit.json"))
        return try! JSONSerialization.jsonObject(with: data) as! [String: Any]
    }()

    /* marks.json: marks as objects, the core's own table too. */
    nonisolated(unsafe) static let marks: [String: [[String: Any]]] = {
        let data = try! Data(contentsOf: folder.appendingPathComponent("marks.json"))
        return try! JSONSerialization.jsonObject(with: data) as! [String: [[String: Any]]]
    }()

    static var pixels: [[String: Any]] { table["pixels"] as! [[String: Any]] }
    static var caseNames: [String] { pixels.map { $0["name"] as! String } }
    static func pixelCase(_ name: String) -> [String: Any] { pixels.first { $0["name"] as! String == name }! }

    /* One of the table's operations as the core's ImageEditOp. */
    static func op(_ o: [String: Any]) -> ImageEditOp {
        func u(_ key: String) -> UInt32 { UInt32(o[key] as! Int) }
        func i(_ key: String) -> Int32 { Int32(o[key] as! Int) }
        switch o["op"] as! String {
        case "crop": return .crop(left: u("left"), top: u("top"), width: u("width"), height: u("height"))
        case "rotate": return .rotate(turns: u("turns"))
        case "flip": return .flip(horizontal: o["direction"] as! String == "horizontal")
        case "resize": return .resize(width: u("width"), height: u("height"))
        case "redact": return .redact(left: u("left"), top: u("top"), width: u("width"), height: u("height"), colour: u("colour"))
        case "arrow": return .arrow(x1: i("x1"), y1: i("y1"), x2: i("x2"), y2: i("y2"), colour: u("colour"), stroke: u("stroke"))
        case "box":
            return .box(left: i("left"), top: i("top"), width: u("width"), height: u("height"), colour: u("colour"), stroke: u("stroke"),
                        angle: u("angle"))
        case "highlight":
            let points = (o["points"] as! [[Int]]).map { EditPoint(x: Int32($0[0]), y: Int32($0[1])) }
            return .highlight(points: points, colour: u("colour"), stroke: u("stroke"), angle: u("angle"))
        default:
            return .text(x: i("x"), y: i("y"), text: o["text"] as! String, colour: u("colour"), size: u("size"),
                         angle: u("angle"), mirrored: o["mirrored"] as! Bool)
        }
    }
}

/* An image as a viewer reads it: its type, size, properties and pixels in its own colour space (never converted). */
private struct Decoded {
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
            let context = CGContext(data: buffer.baseAddress, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                    space: image.colorSpace ?? CGColorSpaceCreateDeviceRGB(),
                                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            context.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        }
        rgba = pixels
    }

    func at(_ x: Int, _ y: Int) -> [Int] { (0..<4).map { Int(rgba[(y * width + x) * 4 + $0]) } }
    var orientation: Int? { (properties[kCGImagePropertyOrientation] as? NSNumber)?.intValue }
}

@Suite struct ImageEditingTests {
    /*
     * Every pixel case of the shared table through the phone's renderer and encoder: the output's size, each
     * point within 16 per channel of Pillow's (28 from a JPEG source), alpha exact where given, every pixel of
     * a `solid` box exactly its colour (a PNG source), and the saved file's thumbnail solid there too. Fails
     * on a turn the wrong way, a crop off by its origin, a resize that isn't proportionate, a redaction that
     * blends or leaves alpha, a box stroked inside its edges, an arrow off its line, a highlight at the
     * wrong strength or doubled, an orientation not baked, or a thumbnail made from the source.
     */
    @Test(arguments: EditFixture.caseNames)
    func everyPixelCaseDrawsWhatPillowDraws(_ name: String) throws {
        let c = EditFixture.pixelCase(name)
        let sourceName = c["source"] as! String
        let source = try EditFixture.data(sourceName)
        let operations = (c["ops"] as! [[String: Any]]).map(EditFixture.op)
        let edited = try ImageEditing.edit(source, operations: operations)
        let out = Decoded(edited.bytes)
        let size = c["out"] as! [String: Int]
        #expect((out.width, out.height) == (size["width"]!, size["height"]!), "\(name): size")
        #expect((Int(edited.width), Int(edited.height)) == (size["width"]!, size["height"]!))
        guard (out.width, out.height) == (size["width"]!, size["height"]!) else { return }
        let jpeg = sourceName.hasSuffix(".jpg")
        let tolerance = jpeg ? 28 : 16
        for point in c["points"] as! [[String: Any]] {
            let x = point["x"] as! Int, y = point["y"] as! Int
            let rgb = point["rgb"] as! [Int]
            let got = out.at(x, y)
            let near = zip(got.prefix(3), rgb).allSatisfy { abs($0 - $1) <= tolerance }
            #expect(near, "\(name): (\(x), \(y)) is \(got), expected \(rgb)")
            if let alpha = point["alpha"] as? Int { #expect(got[3] == alpha, "\(name): alpha at (\(x), \(y)) is \(got[3])") }
        }
        let solid = c["solid"] as! [[String: Any]]
        guard !solid.isEmpty else { return }
        let thumbnail = Decoded(try #require(edited.thumbnail))
        let sx = Double(thumbnail.width) / Double(out.width), sy = Double(thumbnail.height) / Double(out.height)
        for box in solid {
            let left = box["left"] as! Int, top = box["top"] as! Int, width = box["width"] as! Int, height = box["height"] as! Int
            let rgb = box["rgb"] as! [Int] + [255]
            var off = 0
            for y in top..<(top + height) {
                // A JPEG's: as near as its encoding leaves it.
                let near = box["near"] as? Int ?? 0
                for x in left..<(left + width) where !zip(out.at(x, y), rgb).allSatisfy({ abs($0 - $1) <= near }) { off += 1 }
            }
            #expect(off == 0, "\(name): \(off) pixels of the box at (\(left), \(top)) aren't \(rgb)")
            // The thumbnail (a small JPEG at 70, so within its ringing: 24), inside the box by two of its pixels.
            var thumbOff = 0
            var worst = 0
            let tx0 = Int((Double(left) * sx).rounded(.up)) + 2, tx1 = Int((Double(left + width) * sx).rounded(.down)) - 2
            let ty0 = Int((Double(top) * sy).rounded(.up)) + 2, ty1 = Int((Double(top + height) * sy).rounded(.down)) - 2
            #expect(tx0 < tx1 && ty0 < ty1)
            for y in ty0..<ty1 {
                for x in tx0..<tx1 {
                    let off = zip(thumbnail.at(x, y).prefix(3), rgb).map { abs($0 - $1) }.max()!
                    worst = max(worst, off)
                    if off > max(24, box["near"] as? Int ?? 0) { thumbOff += 1 }
                }
            }
            #expect(thumbOff == 0, "\(name): \(thumbOff) thumbnail pixels in the box aren't \(rgb), \(worst) off at worst, thumbnail \(thumbnail.width) x \(thumbnail.height)")
        }
    }

    /*
     * The camera's photo (a JPEG and the same as HEIC, both with GPS, a camera make and model, and a Display P3
     * profile) edited with Remove location and camera details on: nothing of its EXIF, GPS, TIFF, IPTC or XMP left, read back by ImageIO or found in the
     * bytes; the profile kept. Fails if a save copies the source's properties, lets ImageIO write an EXIF
     * block of its own, or draws into sRGB.
     */
    @Test(arguments: ["photo.jpg", "photo.heic"])
    func aPhotoSavedWithoutItsDetailsKeepsItsProfileAndNothingElse(_ name: String) throws {
        let source = try EditFixture.data(name)
        // The fixture does carry them: otherwise this proves nothing.
        #expect(source.range(of: Data("HushCanaryCam".utf8)) != nil || name.hasSuffix(".heic"))
        #expect(imageHasLocation(bytes: source))
        let edited = try ImageEditing.edit(source, operations: [
            .crop(left: 8, top: 8, width: 200, height: 160),
            .box(left: 20, top: 20, width: 60, height: 40, colour: 0xE53935, stroke: 4, angle: 0),
        ], removeDetails: true)
        #expect(edited.kind == .jpeg)
        let out = Decoded(edited.bytes)
        #expect(out.type == UTType.jpeg.identifier)
        #expect((out.width, out.height) == (200, 160))
        for key in [kCGImagePropertyExifDictionary, kCGImagePropertyGPSDictionary, kCGImagePropertyTIFFDictionary,
                    kCGImagePropertyIPTCDictionary, kCGImagePropertyExifAuxDictionary, kCGImagePropertyMakerAppleDictionary] {
            #expect(out.properties[key] == nil, "\(name): \(key) left")
        }
        #expect(out.orientation == nil || out.orientation == 1)
        let reread = CGImageSourceCreateWithData(edited.bytes as CFData, nil)!
        let xmp = CGImageSourceCopyMetadataAtIndex(reread, 0, nil).flatMap { CGImageMetadataCopyTags($0) as? [CGImageMetadataTag] } ?? []
        #expect(xmp.isEmpty, "\(name): \(xmp.count) metadata tags left")
        for canary in ["HushCanaryCam", "HushCanaryModel", "Exif\0\0", "http://ns.adobe.com/xap/1.0/", "Photoshop 3.0"] {
            #expect(edited.bytes.range(of: Data(canary.utf8)) == nil, "\(name): \(canary) in the bytes")
        }
        #expect(!imageHasLocation(bytes: edited.bytes))
        #expect(out.profile == CGColorSpace.displayP3 as String)
    }

    /* An image's edit with the details kept, and the EXIF the table says it has. */
    struct Detailed: Sendable, CustomTestStringConvertible {
        let file: String
        let operations: [ImageEditOp]
        var testDescription: String { file }
    }

    private static let crop = ImageEditOp.crop(left: 32, top: 16, width: 64, height: 48)
    static let detailed = [
        Detailed(file: "details/camera.jpg", operations: [crop, .redact(left: 8, top: 8, width: 40, height: 30, colour: 0x000000)]),
        Detailed(file: "details/camera-turned.jpg", operations: []),
        Detailed(file: "details/camera.png", operations: [.flip(horizontal: true)]),
        Detailed(file: "details/camera.webp", operations: [.rotate(turns: 1)]),
        Detailed(file: "photo.heic", operations: [.crop(left: 0, top: 0, width: 30, height: 40)]),
    ]

    /*
     * The bound is the finished file's, its details included: at exactly its size it is made, a byte under it is refused
     * though the picture alone fits. Fails if only the encoder's bytes are counted.
     */
    @Test(arguments: ["details/camera.jpg", "details/camera.png", "details/camera.webp"])
    func theLimitCountsTheDetails(_ name: String) throws {
        let source = try EditFixture.data(name)
        let operations: [ImageEditOp] = [.flip(horizontal: true)]
        let size = try ImageEditing.edit(source, operations: operations).bytes.count
        #expect(try ImageEditing.edit(source, operations: operations, maxBytes: size).bytes.count == size)
        #expect(try ImageEditing.edit(source, operations: operations, removeDetails: true).bytes.count < size - 1)
        #expect(throws: ImageEditing.Refused(ImageEditing.resultTooLarge)) {
            try ImageEditing.edit(source, operations: operations, maxBytes: size - 1)
        }
    }

    /*
     * A motion photo, whichever phone took it (an mpvd HEIF too), is never written over, and what a save of it makes is its
     * picture alone, its details gone where the person asked: a file of its own, which takes versions as any other. A still
     * is written over. Fails if a motion photo's edit could be a version of it, or its details couldn't be removed.
     */
    @Test(arguments: MotionPhoto.names) func aMotionPhotoIsNeverWrittenOver(_ name: String) throws {
        let motion = try MotionPhoto.data(name)
        let opened = try ImageEditing.open(motion)
        #expect(opened.motion && opened.savedApart)
        let crop = ImageEditOp.crop(left: 0, top: 0, width: 16, height: 16)
        for (operations, removeDetails) in [([crop], false), ([crop], true), ([], true)] as [([ImageEditOp], Bool)] {
            let made = try ImageEditing.edit(motion, operations: operations, removeDetails: removeDetails)
            let picture = try ImageEditing.open(made.bytes)
            #expect(picture.kind == .jpeg && !picture.motion && !picture.savedApart)
            if removeDetails { #expect(imageExif(bytes: made.bytes) == nil) }
        }
        #expect(try !ImageEditing.open(EditFixture.data("../convert/motion-off.jpg")).savedApart)
        #expect(try ImageEditing.open(EditFixture.data("photo.heic")).savedApart)
    }

    private static func hex(_ data: Data) -> String { data.map { String(format: "%02x", $0) }.joined() }

    /*
     * The photo's details kept: each result's EXIF is details.json's, byte for byte (worked out by make_details.py from the
     * tags it wrote), read back by ImageIO as the date and place it was taken, upright and at the result's size, with the
     * same pixels and profile as without them; and not one of the pictures of the photo as it was taken that the source
     * hides (IFD1, the maker note, XMP, Photoshop, MPF, JFXX, after the end), the box in the result and its thumbnail.
     * Fails if ImageIO's copy of the metadata were used, a tag were lost, or the details put into the thumbnail.
     */
    @Test(arguments: detailed)
    func aSavedPhotoKeepsItsDetailsAndNoEarlierPicture(_ each: Detailed) throws {
        let table = try JSONSerialization.jsonObject(with: EditFixture.data("details/details.json")) as! [String: Any]
        let markers = (table["markers"] as! [String: String]).values
        let row = try #require((table["files"] as! [[String: Any]]).first { $0["file"] as! String == each.file })
        let source = try EditFixture.data(each.file)
        let hidden = markers.filter { source.range(of: Data($0.utf8)) != nil }
        #expect(hidden.count > 7 || each.file == "photo.heic")

        let kept = try ImageEditing.edit(source, operations: each.operations)
        #expect((Int(kept.width), Int(kept.height)) == (row["width"] as! Int, row["height"] as! Int))
        // The core's own reading of the result (image_exif: the orientation it sets is already 1).
        #expect(Self.hex(try #require(imageExif(bytes: kept.bytes))) == row["exif"] as! String)
        let out = Decoded(kept.bytes)
        let exif = out.properties[kCGImagePropertyExifDictionary] as? [CFString: Any]
        let gps = out.properties[kCGImagePropertyGPSDictionary] as? [CFString: Any]
        let tiff = out.properties[kCGImagePropertyTIFFDictionary] as? [CFString: Any]
        #expect(tiff?[kCGImagePropertyTIFFMake] as? String == "HushCanaryCam")
        #expect(abs((gps?[kCGImagePropertyGPSLatitude] as? Double ?? 0) - 51.507) < 0.001)
        if each.file != "photo.heic" {
            #expect(exif?[kCGImagePropertyExifDateTimeOriginal] as? String == "2026:11:30 16:20:05")
        }
        #expect(out.orientation == nil || out.orientation == 1)

        let removed = try ImageEditing.edit(source, operations: each.operations, removeDetails: true)
        #expect(imageExif(bytes: removed.bytes) == nil)
        let bare = Decoded(removed.bytes)
        #expect(out.profile == bare.profile)
        for x in stride(from: 0, to: out.width, by: 7) { #expect(out.at(x, out.height / 2) == bare.at(x, out.height / 2)) }
        for data in [kept.bytes, removed.bytes, try #require(kept.thumbnail), try #require(removed.thumbnail)] {
            for marker in markers { #expect(data.range(of: Data(marker.utf8)) == nil, "\(each.file): \(marker) left") }
        }
        #expect(kept.thumbnail == removed.thumbnail)
        // ImageIO writes a thumbnail's own size into a block of its own; nothing the photo says of itself.
        #expect(imageEditExif(source: kept.thumbnail!, width: 1, height: 1) == nil)
    }

    /*
     * The sideways phone photo (orientation 6) comes out upright with no orientation but 1 or none, and the
     * size the core works out from its upright size. Fails if the pixels are left as stored with the tag dropped.
     */
    @Test func aSidewaysPhotoIsSavedUprightWithNoOrientation() throws {
        let source = try Data(contentsOf: Checkout.file("e2e/fixtures/images/convert/quadrants.jpg"))
        let opened = try ImageEditing.open(source)
        #expect((opened.width, opened.height) == (48, 64))
        #expect(ImageEditing.size(opened, operations: [.crop(left: 0, top: 0, width: 48, height: 64)]).map { [$0.width, $0.height] } == [48, 64])
        // Its details kept or removed: the orientation is applied once, and never left to apply again.
        for removeDetails in [false, true] {
            let out = Decoded(try ImageEditing.edit(source, operations: [], removeDetails: removeDetails).bytes)
            #expect(out.orientation == nil || out.orientation == 1)
            #expect((out.width, out.height) == (48, 64))
            // Stored bottom-left (blue) is the top-left upright.
            #expect(zip(out.at(4, 4).prefix(3), [20, 20, 230]).allSatisfy { abs($0 - $1) <= 28 })
        }
    }

    /* The other formats come back as themselves, a lossless WebP as lossless. Fails if a save changes a file's format. */
    @Test func aWebpOrPngIsSavedInItsOwnFormat() throws {
        let webp = try ImageEditing.edit(try EditFixture.data("photo.webp"), operations: [.rotate(turns: 1)])
        #expect(Decoded(webp.bytes).type == "org.webmproject.webp")
        #expect((webp.width, webp.height) == (64, 96))
        #expect(!ImageEditing.isLosslessWebp(webp.bytes))
        let png = try ImageEditing.edit(try EditFixture.data("grid.png"), operations: [.rotate(turns: 1)])
        #expect(Decoded(png.bytes).type == UTType.png.identifier)
        let lossless = try ImageEditing.edit(png.bytes, operations: []).bytes
        let fromLossless = try imageWebpEncode(rgba: Data(count: 4 * 4 * 4), width: 4, height: 4, lossless: true, quality: 92, icc: nil, exif: nil)
        #expect(ImageEditing.isLosslessWebp(fromLossless))
        #expect(ImageEditing.isLosslessWebp(try ImageEditing.edit(fromLossless, operations: [.rotate(turns: 2)]).bytes))
        #expect(ImageEditing.kind(lossless) == .png)
    }

    /* What the editor opens, by bytes alone: never AVIF, GIF or something named like a photo. */
    @Test func onlyJpegPngWebpAndHeicOpenByTheirBytes() throws {
        #expect(ImageEditing.kind(try EditFixture.data("photo.heic")) == .heic)
        #expect(ImageEditing.kind(try EditFixture.data("photo.jpg")) == .jpeg)
        #expect(ImageEditing.kind(try EditFixture.data("photo.webp")) == .webp)
        #expect(ImageEditing.kind(Data("GIF89a......".utf8)) == nil)
        var avif = [UInt8](repeating: 0, count: 32)
        avif[3] = 28
        avif.replaceSubrange(4..<12, with: Array("ftypavif".utf8))
        avif.replaceSubrange(16..<20, with: Array("mif1".utf8))
        #expect(ImageEditing.kind(Data(avif)) == nil)
        #expect(throws: ImageEditing.Refused(ImageEditing.notOpened)) { try ImageEditing.open(Data("GIF89a......".utf8)) }
        // Past the phone's cap by the header alone: 3,072 pixels open at 3,072 and are refused at 3,071.
        let quadrants = try Data(contentsOf: Checkout.file("e2e/fixtures/images/convert/quadrants.jpg"))
        _ = try ImageEditing.open(quadrants, maxPixels: 3_072)
        #expect(throws: ImageEditing.Refused(ImageEditing.tooLarge)) { try ImageEditing.open(quadrants, maxPixels: 3_071) }
    }

    /*
     * A profile says how long it is, and what a file holds after it is no part of it (make_details.py: a marker after the
     * profile's end, or after one that says it is longer, or cuts its last tag). Fails if Core Graphics' own copy of it is written.
     */
    @Test(arguments: ["jpg", "png", "webp"], ["after", "longer", "cut"]) func theProfileIsWrittenAlone(_ kind: String, _ end: String) throws {
        let marker = Data("HushMarker:51.507361".utf8)
        let source = try EditFixture.data("details/profile-\(end).\(kind)")
        for removeDetails in [true, false] {
            for operations in [[], [ImageEditOp.rotate(turns: 2)]] {
                let made = try ImageEditing.edit(source, operations: operations, removeDetails: removeDetails)
                let image = try #require(CGImageSourceCreateWithData(made.bytes as CFData, nil).flatMap { CGImageSourceCreateImageAtIndex($0, 0, nil) })
                let profile = try #require(image.colorSpace?.copyICCData() as Data?)
                #expect(made.bytes.range(of: marker) == nil && profile.range(of: marker) == nil)
                #expect(ImageConvert.isWhole([UInt8](profile)))
            }
        }
    }

    /* A list the core refuses saves nothing. */
    @Test func aRefusedListSavesNothing() throws {
        #expect(throws: ImageEditing.Refused(ImageEditing.notSaved)) {
            try ImageEditing.edit(try EditFixture.data("grid.png"), operations: [.crop(left: 1, top: 0, width: 96, height: 64)])
        }
    }

    /* A resize's other side keeps the proportions, never past the image. */
    @Test func aResizeKeepsItsProportions() {
        #expect(ImageEditing.keptHeight(width: 2000, of: (4000, 3000)) == 1500)
        #expect(ImageEditing.keptHeight(width: 9000, of: (4000, 3000)) == 3000)
    }
}

// MARK: How an edit saves

extension TextBench {
    /* The file's versions as the server lists them, current last here and flagged. */
    func listing(_ id: String) -> [VersionListView] {
        let list = versions[id] ?? []
        return list.enumerated().map { index, version in
            VersionListView(id: version.id, objectId: "o", contentKeyEnvelope: "", status: "ready", contentSuite: 3, contentNonce: "",
                            plaintextSize: nil, ciphertextSize: nil, current: index == list.count - 1, supersededAt: nil, createdAt: "")
        }
    }

    /*
     * DELETE /drive/versions/:id as the server takes it: an earlier version only, and with `whileCurrent` only while
     * that version is the current one (409 `stale` in the same step otherwise). Each one asked for is recorded.
     */
    func discard(_ versionId: String, of id: String, whileCurrent: String? = nil) throws {
        discards.append((versionId, whileCurrent))
        guard let list = versions[id], let at = list.firstIndex(where: { $0.id == versionId }), at != list.count - 1 else {
            throw DriveAPIError.server(409, "The current version cannot be discarded.")
        }
        if let whileCurrent, list.last?.id != whileCurrent { throw DriveAPIError.stale("This item changed since you last saw it.") }
        versions[id]!.remove(at: at)
    }

    /* The file's history as Replace and delete reaches it here. */
    nonisolated func history(_ id: String) -> ImageSave.History {
        ImageSave.History(versions: { await self.listing(id) }, discard: { version, current in try await self.discard(version.id, of: id, whileCurrent: current) })
    }

    func allNames() -> [String] { Array(names.values).sorted() }
    func discarded() -> [(id: String, whileCurrent: String?)] { discards }
}

/* The motion photos a person could have: Google's and the older MicroVideo, Samsung's trailer, and a HEIF with its video in an mpvd box. */
enum MotionPhoto {
    static let names = ["motion-google.jpg", "motion-microvideo.jpg", "motion-samsung.jpg", "motion.heic"]

    static func data(_ name: String) throws -> Data {
        if name != "motion.heic" { return try EditFixture.data("../convert/\(name)") }
        return try EditFixture.data("photo.heic") + Data([0, 0, 0, 12]) + Data("mpvd".utf8) + Data([1, 2, 3, 4])
    }

    struct Edit: Sendable, CustomTestStringConvertible {
        let name: String
        let edit: ImageEdit
        var testDescription: String { name }
    }

    static let edits = [
        Edit(name: "a crop", edit: ImageEdit([.crop(left: 0, top: 0, width: 16, height: 16)])),
        Edit(name: "a mark", edit: ImageEdit([.box(left: 2, top: 2, width: 12, height: 10, colour: 0xE53935, stroke: 2, angle: 0)])),
        Edit(name: "a redaction", edit: ImageEdit([.redact(left: 2, top: 2, width: 12, height: 10, colour: 0x000000)])),
        Edit(name: "only its details removed", edit: ImageEdit(removeDetails: true)),
    ]
}

extension ImageSaveState {
    /* A session on a photo opened at version "opened". */
    static func on(apart: Bool = false, hasLocation: Bool = true) -> ImageSaveState {
        ImageSaveState(apart: apart, width: 256, height: 192, hasLocation: hasLocation, versionId: "opened")
    }

    /* How the next save goes over the newest of `versions`, the file's list as the server has it. */
    func plan(_ edit: ImageEdit, shared: Bool, over versions: [String]? = ["opened"]) -> ImageEditing.Plan {
        plan(edit, shared: shared, behind: behind(versions, over: versions?.first))
    }
}

@Suite(.serialized) struct ImageSaveTests {
    private func start(_ bench: TextBench) -> TextSave.Start {
        let rows = journal()
        return { targets, results in try await SaveRun.start(writer: bench, targets: targets, results: results, journal: rows) }
    }

    private static func photo() throws -> Data { try EditFixture.data("photo.jpg") }

    /*
     * A HEIC's copies are JPEGs, whichever of them this is, and an unmarked copy of the redacted one says so still. Fails if a
     * later one were named ".heic", or lost its "(redacted)".
     */
    @Test func everyCopyOfAHeicIsNamedAsTheJpegItIs() {
        func name(_ target: String, _ mark: EditedMark, first: Bool = false) -> String {
            ImageEditing.copyName(photo: "IMG_1.heic", target: target, kind: .heic, mark: mark, first: first)
        }
        #expect(name("IMG_1.heic", .none, first: true) == "IMG_1.jpg")
        #expect(name("IMG_1.jpg", .redacted) == "IMG_1 (redacted).jpg")
        #expect(name("IMG_1 (redacted).jpg", .redacted) == "IMG_1 (redacted).jpg")
        #expect(name("IMG_1 (redacted).jpg", .none) == "IMG_1 (redacted).jpg")
    }

    /*
     * A HEIC is never a new version: always a new JPEG beside it, named by the core, the original left as it
     * was, never asked about (Replace and delete is never offered for one). Fails if a HEIC's edit would be
     * saved as a version, or as a HEIC.
     */
    @Test func aHeicSavesANewJpegBesideItAndLeavesTheOriginal() async throws {
        let heic = try EditFixture.data("photo.heic")
        let heicSession = ImageSaveState.on(apart: try ImageEditing.open(heic).savedApart)
        #expect(heicSession.plan(ImageEdit([.rotate(turns: 1)]), shared: true) == .newFile(.none))
        #expect(heicSession.plan(ImageEdit([.rotate(turns: 1)], removeDetails: true), shared: false) == .newFile(.none))
        #expect(heicSession.plan(ImageEdit([.rotate(turns: 1)], removeDetails: true), shared: true) == .newFile(.noLocation))
        #expect(heicSession.plan(ImageEdit([.redact(left: 0, top: 0, width: 4, height: 4, colour: 0x000000)]), shared: false)
            == .newFile(.redacted))
        let bench = TextBench()
        let original = await bench.add("IMG_0001.HEIC", "heic")
        let edited = try ImageEditing.edit(heic, operations: [.rotate(turns: 1)])
        let name = try #require(imageEditedName(source: original.name, heic: true, mark: .none))
        let made = try await ImageSave.file(edited, named: name, in: opened("f"), sources: .ownWriting, start: start(bench))
        #expect(made.file.name == "IMG_0001.jpg")
        #expect(await bench.versions[made.file.id]?.last?.bytes.starts(with: [0xFF, 0xD8, 0xFF]) == true)
        #expect(await bench.versions[original.id]?.count == 1)
        #expect(await bench.text(original.id) == "heic")
    }

    /*
     * A motion photo, over the real save path: whatever the edit (a crop, a mark, a redaction, only its details removed),
     * nothing is asked, the photo keeps the version and the bytes it had, and a new file stands beside it, which the next save
     * goes over. The photo has an earlier version, which a question about its history would go by. Fails if its first save is
     * a version of it, if a redaction of it offers Replace and delete, or if each save makes another file.
     */
    @MainActor @Test(arguments: MotionPhoto.names, MotionPhoto.edits)
    func anEditedMotionPhotoIsANewPictureBesideIt(_ name: String, _ made: MotionPhoto.Edit) async throws {
        let photo = try MotionPhoto.data(name)
        let source = try ImageEditing.open(photo)
        let bench = TextBench()
        let older = await bench.add(name, "older")
        await bench.put(photo, over: older.id)
        let file = await bench.file(older.id)
        let before = await bench.versions[file.id]!
        let decisions = ImageDecisions()
        decisions.marking = ImageMarking(width: source.width, height: source.height)
        decisions.state = ImageSaveState(apart: source.savedApart, width: source.width, height: source.height,
                                         hasLocation: source.hasLocation, versionId: file.node.currentVersion?.id)
        func step(over id: String) async -> ImageDecisions.Step {
            let versions = await bench.listing(id).map(\.id)
            return await withCheckedContinuation { next in
                decisions.save(over: versions.first, ask: { _ in .init(audience: .init(shared: true, who: "Sam"), versions: versions, mayReplace: true) },
                               go: { next.resume(returning: $0) })
            }
        }
        for operation in made.edit.operations { decisions.marking.add(operation) }
        decisions.marking.remove(made.edit.removeDetails)
        guard case .newFile(let mark) = await step(over: file.id) else { Issue.record("not a new file"); return }
        #expect(mark == (made.edit.operations.contains { if case .redact = $0 { true } else { false } } ? .redacted
            : made.edit.removeDetails && source.hasLocation ? .noLocation : .none))
        let edited = try ImageEditing.edit(photo, operations: made.edit.operations, removeDetails: made.edit.removeDetails)
        let saved = try await ImageSave.file(edited, named: imageEditedName(source: name, heic: source.kind == .heic, mark: mark) ?? name,
                                             in: opened("f"), sources: .ownWriting, start: start(bench))
        #expect(saved.file.id != file.id && saved.file.name != name && saved.file.name.hasSuffix(".jpg"))
        decisions.state.landed(decisions.marking.edit, as: saved.versionId, .newFile)
        decisions.marking.answered()
        decisions.marking.add(.flip(horizontal: true))
        #expect(await step(over: saved.file.id) == .version(onTopOf: nil))
        let after = await bench.versions[file.id]!
        #expect(after.map(\.id) == before.map(\.id) && after.last?.bytes == photo)
    }

    /*
     * A redaction asks first; its default saves a new file "<name> (redacted)" under the next free name and
     * leaves the original's bytes and versions alone. A shared photo whose location is being removed asks the same
     * way with no redaction; an unshared one, or one that keeps it, saves a version. Fails if a redacted edit would go out as a new version by default.
     */
    @Test func aRedactedEditSavesANewFileAndLeavesTheOriginalAlone() async throws {
        let redact = ImageEditOp.redact(left: 10, top: 10, width: 40, height: 30, colour: 0x000000)
        let session = ImageSaveState.on()
        #expect(session.plan(ImageEdit([redact]), shared: false) == .ask(.redaction))
        #expect(session.plan(ImageEdit([.rotate(turns: 1)], removeDetails: true), shared: true) == .ask(.location))
        #expect(session.plan(ImageEdit([.rotate(turns: 1)], removeDetails: true), shared: false) == .version)
        #expect(session.plan(ImageEdit([.rotate(turns: 1)]), shared: true) == .version)
        #expect(ImageSaveState.on(hasLocation: false).plan(ImageEdit(removeDetails: true), shared: true) == .version)
        let bench = TextBench()
        let original = await bench.add("photo.jpg", "original")
        _ = await bench.add("photo (redacted).jpg", "taken")
        let edited = try ImageEditing.edit(try Self.photo(), operations: [redact])
        let name = try #require(imageEditedName(source: original.name, heic: false, mark: ImageEditing.mark(.redaction)))
        let made = try await ImageSave.file(edited, named: name, in: opened("f"), sources: .ownWriting, start: start(bench))
        // The next free name: one was taken.
        #expect(made.file.name != "photo (redacted).jpg" && made.file.name.hasPrefix("photo (redacted)"))
        #expect(await bench.versions[original.id]?.count == 1)
        #expect(await bench.text(original.id) == "original")
        let saved = Decoded(try #require(await bench.versions[made.file.id]?.last?.bytes))
        #expect(saved.at(30, 25).prefix(3).allSatisfy { $0 <= 8 })
    }

    /*
     * Replace and delete: nothing drawn, saved or deleted unless the confirmation answers yes; once it does, the new
     * version is saved and every earlier version deleted, leaving only the redacted one. Fails if a purge runs
     * without the confirmation, before the save, or leaves an earlier version.
     */
    @Test func replaceAndDeleteDeletesEveryEarlierVersionOnlyAfterConfirmation() async throws {
        let bench = TextBench()
        let file = await bench.add("photo.jpg", "first")
        _ = await bench.theirs(file.id, "second")
        let current = await bench.file(file.id)
        let edited = try ImageEditing.edit(try Self.photo(), operations: [.redact(left: 0, top: 0, width: 16, height: 16, colour: 0xFFFFFF)])
        let drawn = SessionFlag()
        drawn.off()
        await #expect(throws: CancellationError.self) {
            _ = try await ImageSave.replace({ drawn.on(); return RenderedEdit(edited: edited, lease: ImagesPdf.Lease()) }, of: current, in: opened("f"), startedFrom: current.node.currentVersion?.id, start: start(bench),
                                            confirm: { false }, history: bench.history(file.id))
        }
        #expect(await bench.versions[file.id]?.count == 2)
        #expect(await bench.text(file.id) == "second")
        #expect(!drawn.isOn)
        let (saved, purge) = try await ImageSave.replace({ RenderedEdit(edited: edited, lease: ImagesPdf.Lease()) }, of: current, in: opened("f"), startedFrom: current.node.currentVersion?.id,
                                                         start: start(bench), confirm: { true }, history: bench.history(file.id))
        guard case .saved(_, let versionId) = saved else { Issue.record("not saved"); return }
        #expect(purge == .deleted)
        let left = await bench.versions[file.id] ?? []
        #expect(left.map(\.id) == [versionId])
        #expect(left.first?.bytes == edited.bytes)
    }

    /*
     * Someone else saved right after this save landed: the listing's current version isn't the save's, so nothing
     * is deleted, theirs and the earlier versions included, and the person is told. Fails if the purge deletes by
     * "not current" without checking the current one is this save's.
     */
    @Test func replaceAndDeleteDeletesNothingWhenTheCurrentVersionIsntTheSaves() async throws {
        let bench = TextBench()
        let file = await bench.add("photo.jpg", "first")
        await bench.set(theirsAfterLanding: "theirs")
        let edited = try ImageEditing.edit(try Self.photo(), operations: [.redact(left: 0, top: 0, width: 16, height: 16, colour: 0x000000)])
        let (saved, purge) = try await ImageSave.replace({ RenderedEdit(edited: edited, lease: ImagesPdf.Lease()) }, of: file, in: opened("f"), startedFrom: file.node.currentVersion?.id,
                                                         start: start(bench), confirm: { true }, history: bench.history(file.id))
        guard case .saved(_, let versionId) = saved else { Issue.record("not saved"); return }
        #expect(purge == .notAll)
        let left = await bench.versions[file.id] ?? []
        #expect(left.count == 2)
        #expect(left.first?.id == versionId)
        #expect(await bench.text(file.id) == "theirs")
    }

    /* A version that won't be deleted says so (the status's "couldn’t be deleted"), never "Earlier versions deleted". */
    @Test func aVersionThatWontGoIsSaid() async throws {
        let bench = TextBench()
        let file = await bench.add("photo.jpg", "first")
        let edited = try ImageEditing.edit(try Self.photo(), operations: [.redact(left: 0, top: 0, width: 16, height: 16, colour: 0x000000)])
        let (_, purge) = try await ImageSave.replace({ RenderedEdit(edited: edited, lease: ImagesPdf.Lease()) }, of: file, in: opened("f"), startedFrom: file.node.currentVersion?.id,
                                                     start: start(bench), confirm: { true },
                                                     history: ImageSave.History(versions: { await bench.listing(file.id) },
                                                                                discard: { _, _ in throw DriveAPIError.transport("offline") }))
        #expect(purge == .notAll)
        #expect(await bench.versions[file.id]?.count == 2)
    }

    /*
     * Cancelled while it renders, the tool run ends and its charge goes back: nothing produced is left held;
     * a save whose session ended once its run started uploads nothing. Fails if a cancel leaves budget held or
     * a file made.
     */
    @Test func cancellationLeavesNothing() async throws {
        let before = ToolRuns.budget.waiting()
        let big = try Self.bigJpeg()
        let task = Task { try await ImageSave.rendered(big, ImageEdit([.rotate(turns: 1), .resize(width: 1500, height: 2000)]), name: "big.jpg") }
        try await Task.sleep(for: .milliseconds(20))
        task.cancel()
        do {
            let rendered = try await task.value
            rendered.release()
            Issue.record("rendered after the cancel")
        } catch {
            #expect(error is ToolCancelled || error is CancellationError)
        }
        // Once its thread has returned (it stops at its next step, or finishes what it was doing): nothing it made is held.
        for _ in 0..<500 where await ToolRuns.shared.running != nil { try await Task.sleep(for: .milliseconds(10)) }
        try await Task.sleep(for: .milliseconds(50))
        #expect(ToolRuns.budget.waiting() == before)

        let bench = TextBench()
        let file = await bench.add("photo.jpg", "first")
        let edited = try ImageEditing.edit(try Self.photo(), operations: [.rotate(turns: 1)])
        let flag = SessionFlag()
        flag.on()
        let ending: TextSave.Start = { [start = start(bench)] targets, results in
            let run = try await start(targets, results)
            flag.off()
            return run
        }
        await #expect(throws: TextEditing.SessionEnded.self) {
            _ = try await ImageSave.file(edited, named: "photo (redacted).jpg", in: opened("f"), sources: .ownWriting, start: ending,
                                         stillOn: { flag.isOn })
        }
        flag.on()
        await #expect(throws: TextEditing.SessionEnded.self) {
            _ = try await ImageSave.version(edited, of: file, in: opened("f"), startedFrom: file.node.currentVersion?.id, start: ending,
                                            stillOn: { flag.isOn })
        }
        #expect(await bench.allNames() == ["photo.jpg"])
        #expect(await bench.versions[file.id]?.count == 1)
    }

    /* As a text's save: a version, a new file, and Replace and delete, whose deletions stop too (the last ask is the first deletion's). */
    @Test(arguments: 0 ... 4) func anImageSaveWhoseAccessGoesOnTheWayMakesAndDeletesNothing(_ yes: Int) async throws {
        let edited = try ImageEditing.edit(try Self.photo(), operations: [.rotate(turns: 1)])
        for how in 0 ... 2 {
            let bench = TextBench()
            let file = await bench.add("photo.jpg", "first")
            let (asks, from) = (Asks(yes), file.node.currentVersion?.id)
            switch how {
            case 0: _ = try? await ImageSave.version(edited, of: file, in: opened("f"), startedFrom: from, start: start(bench), stillOn: { await asks.next() })
            case 1: _ = try? await ImageSave.file(edited, named: "b.jpg", in: opened("f"), sources: .ownWriting, start: start(bench), stillOn: { await asks.next() })
            default:
                let done = try? await ImageSave.replace({ RenderedEdit(edited: edited, lease: ImagesPdf.Lease()) }, of: file, in: opened("f"),
                                                        startedFrom: from, start: start(bench), confirm: { true }, history: bench.history(file.id), stillOn: { await asks.next() })
                #expect(done?.purge == (yes == 4 ? .notAll : nil))
            }
            #expect(await bench.signed.count == (yes < 3 ? 0 : 1), "bytes sent")
            #expect(await bench.versions[file.id]?.count == (yes == 4 && how != 1 ? 2 : 1))
            #expect(await bench.names.count == (yes == 4 && how == 1 ? 2 : 1))
            #expect(await bench.discards.isEmpty)
        }
    }

    /* A 4,000 x 3,000 JPEG made here: rendering it takes long enough for a cancel to land inside the run. */
    static func bigJpeg() throws -> Data {
        let context = CGContext(data: nil, width: 4000, height: 3000, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        context.setFillColor(CGColor(srgbRed: 0.2, green: 0.5, blue: 0.8, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: 4000, height: 3000))
        return try ImageConvert.write(context.makeImage()!, type: .jpeg, metadata: nil, quality: 0.9)
    }

    private static let redactA = ImageEditOp.redact(left: 0, top: 0, width: 10, height: 10, colour: 0x000000)
    private static let redactB = ImageEditOp.redact(left: 20, top: 20, width: 10, height: 10, colour: 0xFFFFFF)
    private static let box = ImageEditOp.box(left: 5, top: 5, width: 30, height: 20, colour: 0xE53935, stroke: 2, angle: 0)

    /* A step of a walk. The last four are Save, answered one way or another. */
    private enum Step: Equatable {
        case details, redact, undo, share, theirs, theirsRestored, olderRestored
        /* Marks: a label added (the first where the redaction goes), moved under it or out, recoloured, deleted, or covered where it is in sight. */
        case label, move, recolour, delete, cover
        case newFile, replace, replacePartly, cancel
        static let saves: [Step] = [.newFile, .replace, .replacePartly, .cancel]
        static let photo: [Step] = [.details, .redact, .undo, .share, .theirs, .theirsRestored, .olderRestored] + saves
        static let marks: [Step] = [.label, .move, .recolour, .delete, .redact, .cover, .undo, .theirsRestored] + saves
    }

    /* A label where the redaction goes (x 12) or out of its reach (x 60), and the redaction over each. */
    private static func label(_ x: Int32, _ colour: UInt32 = 1) -> ImageEditOp {
        .text(x: x, y: x == 12 ? 14 : 46, text: "Hi", colour: colour, size: 10, angle: 0, mirrored: false)
    }
    private static func over(_ x: Int32) -> ImageEditOp {
        x == 12 ? .redact(left: 4, top: 4, width: 36, height: 30, colour: 0) : .redact(left: 52, top: 38, width: 36, height: 30, colour: 0)
    }

    /* A change to the marks; the same list where there is nothing to change. */
    private static func changed(_ operations: [ImageEditOp], _ step: Step) -> [ImageEditOp] {
        var out = operations
        switch step {
        case .redact: return out + [over(12)]
        case .cover: return out + [over(60)]
        default: break
        }
        let at = out.lastIndex { if case .text = $0 { true } else { false } }
        if step == .label { return [label(at == nil ? 12 : 60)] + out }
        guard let at, case .text(let x, _, _, let colour, _, _, _) = out[at] else { return out }
        switch step {
        case .move: out[at] = label(x == 12 ? 60 : 12, colour)
        case .recolour: out[at] = label(x, colour == 1 ? 2 : 1)
        case .delete: out.remove(at: at)
        default: break
        }
        return out
    }

    /* Whether `old` shows what `now` hides, by hand: each redaction is over the whole of a label's place or clear of it. */
    private static func shows(_ old: [ImageEditOp], _ now: [ImageEditOp]) -> Bool {
        func picture(_ operations: [ImageEditOp]) -> (boxes: Set<UInt32>, seen: Set<String>, hidden: Set<String>) {
            var out = (boxes: Set<UInt32>(), seen: Set<String>(), hidden: Set<String>())
            for (index, operation) in operations.enumerated() {
                if case .redact(let left, _, _, _, _) = operation { out.boxes.insert(left) }
                guard case .text(let x, _, _, let colour, _, _, _) = operation else { continue }
                if operations[(index + 1)...].contains(over(x)) { out.hidden.insert("\(x) \(colour)") } else { out.seen.insert("\(x) \(colour)") }
            }
            return out
        }
        let was = picture(old), now = picture(now)
        return !now.boxes.isSubset(of: was.boxes) || (!now.hidden.isEmpty && !was.seen.isSubset(of: now.seen))
    }

    private struct Walk {
        struct Old { let id: String; let location: Bool; let operations: [ImageEditOp] }
        /* Newest first, as the server lists them. */
        var history: [Old]
        var current = "opened", startedFrom = "opened"
        var state: ImageSaveState
        var edit = ImageEdit()
        var past: [[ImageEditOp]] = []
        var shared = false
        var ids = 0
        let hasLocation: Bool

        private mutating func id() -> String { ids += 1; return "v\(ids)" }

        /* One step: what it left behind with nobody asked, or whether anything happened. */
        mutating func take(_ step: Step) -> (left: String?, moved: Bool) {
            switch step {
            case .details: edit.removeDetails.toggle()
            case .undo:
                guard let last = past.popLast() else { return (nil, false) }
                edit.operations = last
            case .share:
                guard !shared else { return (nil, false) }
                shared = true
            case .olderRestored: current = history.last!.id
            case .theirs, .theirsRestored:
                history.insert(Old(id: id(), location: true, operations: []), at: 0)
                if step == .theirs { current = history[0].id }
            case .newFile, .replace, .replacePartly, .cancel: return save(step)
            default:
                let next = ImageSaveTests.changed(edit.operations, step)
                guard next != edit.operations else { return (nil, false) }
                past.append(edit.operations)
                edit.operations = next
            }
            return (nil, true)
        }

        private mutating func save(_ step: Step) -> (left: String?, moved: Bool) {
            let listed = history.map(\.id)
            func plan(over version: String) -> ImageEditing.Plan { state.plan(edit, shared: shared, behind: state.behind(listed, over: version)) }
            var asked = plan(over: startedFrom) != .version
            if asked, step == .cancel { return (nil, false) }
            // Refused as stale where it would be a version of this file, then Save on top: a replacement confirmed again,
            // a plain version judged over their version.
            if current != startedFrom, !(asked && step == .newFile) {
                asked = asked || plan(over: current) != .version
                if asked, step == .cancel { return (nil, false) }
            }
            let how: ImageSaveState.Landed = !asked ? .version : step == .newFile ? .newFile : .replaced(step == .replace ? .deleted : .notAll)
            if how == .newFile || (asked && step == .replace) {
                history = []
            } else if !asked {
                if history.contains(where: { ImageSaveTests.shows($0.operations, edit.operations) }) { return ("what it hides", true) }
                if edit.removeDetails, shared, history.contains(where: \.location) { return ("location", true) }
            }
            history.insert(Old(id: id(), location: hasLocation && !edit.removeDetails, operations: edit.operations), at: 0)
            current = history[0].id
            startedFrom = current
            state.landed(edit, as: current, how)
            return (nil, true)
        }
    }

    /* Every order of up to five of `steps`: the first few that left something behind. */
    private static func walks(_ steps: [Step], hasLocation: Bool, older: Bool, from start: [ImageEditOp] = []) -> [String] {
        var left: [String] = []
        func go(_ now: Walk, _ path: [Step]) {
            // Only a save leaves anything behind.
            for step in steps where left.count < 5 && (path.count < 4 || Step.saves.contains(step)) {
                var next = now
                let (what, moved) = next.take(step)
                if let what { left.append("\(what): \(path + [step])") } else if moved, path.count < 4 { go(next, path + [step]) }
            }
        }
        // `older` from before the opening, with a location.
        let history = [Walk.Old(id: "opened", location: hasLocation, operations: [])] + (older ? [Walk.Old(id: "older", location: true, operations: [])] : [])
        go(Walk(history: history, state: .on(hasLocation: hasLocation), edit: ImageEdit(start), hasLocation: hasLocation), [])
        return left
    }

    /*
     * Every way a save starts or is repeated (the table in docs/editing-design.md, "As built: the photo's details"), in every
     * order of five steps, against a history that knows what each version really shows: the web's walk (edit-save.test.ts).
     * Fails if a save nobody was asked about leaves an earlier version with what the edit removes: the location where others
     * can open the file, what is under a redaction at all.
     */
    @Test(arguments: [(true, false), (false, false), (false, true)]) func noSaveLeavesBehindWhatItsEditRemovesWithNobodyAsked(hasLocation: Bool, older: Bool) {
        #expect(Self.walks(Step.photo, hasLocation: hasLocation, older: older) == [])
    }

    /*
     * The same with marks already there moved, recoloured, deleted and covered: from a bare photo, and from one with a label
     * hidden and the same words plain (five steps are few to get there). Fails if the question goes by what follows the part
     * two lists share, by the last version alone, or lets a plain label go while another is hidden.
     */
    @Test(arguments: [false, true]) func noMarkChangedInPlaceIsLeftBehindWithNobodyAsked(labelled: Bool) {
        let start = labelled ? [Self.label(12), Self.over(12), Self.label(60)] : []
        #expect(Self.walks(Step.marks, hasLocation: false, older: false, from: start) == [])
    }

    /* Any version behind the save counts, not the newest alone. */
    @Test func everyVersionBehindASaveIsLookedAt() {
        let edit = ImageEdit([Self.redactA, .rotate(turns: 1)])
        func asks(_ lists: [[ImageEditOp]]) -> Bool {
            ImageSaveState.on().plan(edit, shared: false, behind: lists.map { ImageShown(operations: $0, location: false) }) == .ask(.redaction)
        }
        #expect(!asks([[Self.redactA]]) && !asks([[Self.redactA], [Self.redactA]]))
        #expect(asks([[Self.redactA], [.rotate(turns: 1)]]) && asks([[Self.redactB], [Self.redactA]]))
    }

    /* Settled, the next save of the same edit doesn't ask again; a save that kept the details starts it over. */
    @Test func whatWasSettledIsNotAskedAgain() {
        let edit = ImageEdit([Self.redactA], removeDetails: true)
        for how in [ImageSaveState.Landed.newFile, .replaced(.deleted)] {
            var state = ImageSaveState.on()
            #expect(state.plan(edit, shared: true) == .ask(.redaction))
            state.landed(edit, as: "mine", how)
            #expect(state.plan(ImageEdit([Self.redactA, Self.box], removeDetails: true), shared: true, over: ["mine"]) == .version)
            #expect(state.plan(ImageEdit([Self.redactA, Self.redactB]), shared: false, over: ["mine"]) == .ask(.redaction))
            // Undo the box saved since, redact instead: the list past the save holds a redaction.
            state.landed(ImageEdit([Self.redactA, Self.box], removeDetails: true), as: "boxed", .version)
            #expect(state.plan(ImageEdit([Self.redactA, Self.redactB]), shared: false, over: ["boxed", "mine"]) == .ask(.redaction))
            state.landed(ImageEdit([Self.redactA]), as: "kept", .version)
            #expect(state.plan(ImageEdit([Self.redactA], removeDetails: true), shared: true, over: ["kept", "boxed", "mine"]) == .ask(.location))
        }
        // A purge that left a version leaves the question too.
        var partly = ImageSaveState.on()
        partly.landed(edit, as: "mine", .replaced(.notAll))
        #expect(partly.plan(edit, shared: true, over: ["mine", "opened"]) == .ask(.redaction))
        // The server is asked only where the edit takes something away.
        let state = ImageSaveState.on(hasLocation: false)
        #expect(state.removes(ImageEdit([Self.box], removeDetails: true)) && state.removes(ImageEdit([Self.redactA])) && !state.removes(ImageEdit([Self.box])))
        // The switch alone is a save, and asks.
        #expect(ImageSaveState.on().plan(ImageEdit(removeDetails: true), shared: true) == .ask(.location))
    }

    /*
     * The question goes by the two pictures, not by what follows the part their lists share: every row of the shared table (a
     * redaction moved, resized, reached by another crop, drawn again over a text; one removed, recoloured, or with a mark
     * beside it changed). Fails if a redaction moved after a save goes as a plain version, its old self's cover left in
     * the history and what it hides now plain in it.
     */
    @Test func aSaveAsksWhenItHidesMoreThanAVersionBehindIt() throws {
        let rows = EditFixture.marks["hides"]!
        #expect(rows.count >= 88)
        for row in rows {
            let (width, height) = (UInt32(row["width"] as! Int), UInt32(row["height"] as! Int))
            let saved = (row["saved"] as! [[String: Any]]).map(EditFixture.op)
            let session = ImageSaveState(apart: false, width: width, height: height, hasLocation: false, versionId: nil)
            let now = (row["now"] as! [[String: Any]]).map(EditFixture.op)
            // The table's font is nobody's: its letters are where it says.
            let inks = (row["inks"] as! [String: [Any]]).mapValues { $0.map { ink in
                (ink as? [Double]).map { TextInk(left: $0[0], top: $0[1], right: $0[2], bottom: $0[3]) }
            } }
            let asks = imageEditHidesMore(width: width, height: height, saved: saved, now: now,
                                          savedInks: inks["saved"]!, nowInks: inks["now"]!)
            #expect(asks == row["out"] as! Bool, "\(row["name"]!)")
            // This phone's own letters: never quieter than no letters known, and the same answer with no text in it.
            if !now.contains(where: { if case .text = $0 { true } else { false } }) {
                #expect(session.plan(ImageEdit(now), shared: false, behind: [ImageShown(operations: saved, location: false)]) == (asks ? .ask(.redaction) : .version), "\(row["name"]!)")
            }
        }
    }

    /* As many operations as were saved is not the same edit. Fails if what is unsaved is told by counting. */
    @Test func aListAsLongAsTheSavedOneIsStillAChange() {
        var session = ImageSaveState.on()
        session.landed(ImageEdit([Self.box]), as: "mine", .version)
        #expect(session.changed(ImageEdit([.box(left: 6, top: 5, width: 30, height: 20, colour: 0xE53935, stroke: 2, angle: 0)])))
        #expect(session.close(ImageEdit([.box(left: 6, top: 5, width: 30, height: 20, colour: 0xE53935, stroke: 2, angle: 0)])) == .askDiscard)
        #expect(!session.changed(ImageEdit([Self.box])))
    }

    /*
     * A version this session neither opened nor saved may show anything, whichever is current and however old it is. No list,
     * or one without the version the save goes over, says nothing.
     */
    @Test func aVersionThisSessionDoesNotKnowIsAskedAbout() {
        let edit = ImageEdit([Self.redactA], removeDetails: true)
        var state = ImageSaveState.on()
        state.landed(edit, as: "mine", .newFile)
        #expect(state.plan(edit, shared: true, over: ["mine"]) == .version)
        for versions in [["theirs", "mine"], ["mine", "older"], [], nil, ["theirs"]] as [[String]?] {
            #expect(state.plan(edit, shared: true, behind: state.behind(versions, over: "mine")) == .ask(.redaction))
        }
        // Landed, but the save's version can't be told: not known either.
        state.landed(edit, as: nil, .version)
        #expect(state.plan(edit, shared: true, behind: state.behind(["landed", "mine"], over: "landed")) == .ask(.redaction))
    }

    /*
     * The switch is a change to save of its own: on is unsaved, back off is clean; after a save with it on, off is unsaved
     * and a close asks. Undo and Redo never touch it. Fails if it doesn't count, or an Undo takes it back.
     */
    @MainActor @Test func theSwitchIsAChangeOfItsOwn() {
        var state = ImageSaveState.on()
        let marking = ImageMarking(width: 256, height: 192)
        #expect(!state.changed(marking.edit))
        marking.remove(true)
        #expect(state.changed(marking.edit) && state.close(marking.edit) == .askDiscard)
        marking.remove(false)
        #expect(!state.changed(marking.edit) && state.close(marking.edit) == .close)
        marking.remove(true)
        marking.add(.rotate(turns: 1))
        marking.undo()
        #expect(marking.edit == ImageEdit(removeDetails: true))
        marking.redo()
        #expect(marking.edit == ImageEdit([.rotate(turns: 1)], removeDetails: true))
        state.landed(marking.edit, as: "mine", .version)
        #expect(!state.changed(marking.edit))
        marking.remove(false)
        #expect(state.changed(marking.edit))
    }

    /*
     * A HEIC saves a new JPEG while the editor still writes to the HEIC; once it writes to that JPEG, a version of it,
     * never another new file. Fails if a second save makes a second JPEG.
     */
    @Test func aHeicMakesOneJpegThenSavesVersionsOfIt() {
        var session = ImageSaveState.on(apart: true, hasLocation: false)
        #expect(session.plan(ImageEdit([Self.box]), shared: false) == .newFile(.none))
        session.landed(ImageEdit([Self.box]), as: "jpeg", .newFile)
        #expect(session.plan(ImageEdit([Self.box, .rotate(turns: 1)]), shared: false, over: ["jpeg"]) == .version)
        #expect(session.plan(ImageEdit([Self.box, Self.redactA]), shared: false, over: ["jpeg"]) == .ask(.redaction))
    }

    /* Who could already have the original: the file's and its folders' people by first name, the link last. */
    @Test func whoCouldHaveTheOriginalNamesPeopleThenTheLink() {
        #expect(ImageEditing.who(people: ["Sam", "Alex", "Sam"], links: true) == "Sam, Alex and anyone with the link")
        #expect(ImageEditing.who(people: [], links: true) == "Anyone with the link")
        #expect(ImageEditing.who(people: ["Sam"], links: false) == "Sam")
        #expect(ImageEditing.who(people: [], links: false) == nil)
        #expect(ImageEditing.confirmText(.redaction, who: "Sam and anyone with the link")
            == "The original and its earlier versions are deleted for good. Sam and anyone with the link could already have opened or kept it.")
        #expect(ImageEditing.confirmText(.location, who: nil)
            == "The original and its earlier versions are deleted for good.")
    }
}

// MARK: Review round 1

/* DELETE /drive/versions/:id as sent: the body recorded, the answer the test says. */
final class VersionDeleteProtocol: URLProtocol {
    nonisolated(unsafe) static var bodies: [[String: String]] = []
    nonisolated(unsafe) static var status = 200
    nonisolated(unsafe) static var reply = "{\"discarded\":true}"
    static let lock = NSLock()

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var data = request.httpBody ?? Data()
        if data.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                data.append(buffer, count: count)
            }
            stream.close()
        }
        let body = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]).compactMapValues { $0 as? String }
        let (status, reply) = Self.lock.withLock {
            Self.bodies.append(body.merging(["method": request.httpMethod ?? "", "path": request.url?.path ?? ""]) { a, _ in a })
            return (Self.status, Self.reply)
        }
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(reply.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@Suite(.serialized) struct ImageReviewTests {
    private func start(_ bench: TextBench) -> TextSave.Start {
        let rows = journal()
        return { targets, results in try await SaveRun.start(writer: bench, targets: targets, results: results, journal: rows) }
    }

    private static func listed(_ id: String, current: Bool) -> VersionListView {
        VersionListView(id: id, objectId: "o", contentKeyEnvelope: "", status: "ready", contentSuite: 3, contentNonce: "",
                        plaintextSize: nil, ciphertextSize: nil, current: current, supersededAt: nil, createdAt: "")
    }

    /*
     * Who can open a file of the own drive, from the server's answers. Fails if a folder the answer doesn't have reads as
     * the drive's top one: a located photo under a shared folder would then keep the original with nobody asked.
     */
    @Test func onlyFoldersThatLeadToTheTopSayPrivate() {
        let sam = SharingIndex.Entry(people: [ShareView.Grantee(id: "u-sam", name: "Sam Ortiz", email: "sam@example.org")], roles: ["u-sam": "viewer"], links: 0)
        let tree: [String: String?] = ["photos": "trip", "trip": "root", "root": nil]
        func who(_ entries: [String: SharingIndex.Entry] = [:], folders: [String: String?] = tree) -> ImageEditing.Audience {
            ImageEditing.audience(of: "f", in: "photos", folders: folders, entry: { entries[$0] },
                                  firstName: { String($0.name.split(separator: " ").first ?? "") })
        }
        #expect(who() == .init(shared: false, who: nil))
        #expect(who(["trip": sam]) == .init(shared: true, who: "Sam"))
        #expect(who(["f": .init(links: 1)]) == .init(shared: true, who: "Anyone with the link"))
        #expect(who(folders: ["photos": "trip"]) == .unknown)
        #expect(who(folders: [:]) == .unknown)
        // In a ring: never walked for ever, never private.
        #expect(who(folders: ["photos": "trip", "trip": "photos"]) == .unknown)
        // Possibly shared asks the location question at the first save.
        let unknown = ImageEditing.Audience.unknown
        #expect(ImageSaveState.on().plan(ImageEdit(removeDetails: true), shared: unknown.shared) == .ask(.location))
    }

    /*
     * Replace and delete's purge: every deletion carries the version the save made as `whileCurrent`, and once the
     * server answers `stale` (someone else's version became current between the listing and a deletion) nothing more
     * is deleted. Fails if the purge sends no precondition, or goes on deleting after a stale answer.
     */
    @Test func aPurgeHoldsTheSavedVersionCurrentAndStopsAtStale() async throws {
        let bench = TextBench()
        let file = await bench.add("photo.jpg", "first")
        _ = await bench.theirs(file.id, "second")
        let mine = await bench.theirs(file.id, "mine")
        #expect(await ImageSave.purge(keeping: mine, history: bench.history(file.id)) == .deleted)
        #expect(await bench.discarded().map(\.whileCurrent) == [mine])
        #expect(await bench.versions[file.id]?.map(\.id) == [mine])

        // Three earlier versions listed; someone else's version lands before the first deletion.
        let asked = SentIds()
        let history = ImageSave.History(versions: {
            [Self.listed("mine", current: true), Self.listed("e1", current: false), Self.listed("e2", current: false), Self.listed("e3", current: false)]
        }, discard: { version, current in
            asked.add(["\(version.id) while \(current)"])
            throw DriveAPIError.stale("This item changed since you last saw it.")
        })
        #expect(await ImageSave.purge(keeping: "mine", history: history) == .notAll)
        #expect(asked.ids == ["e1 while mine"])
    }

    /* The request itself: `whileCurrent` in the DELETE's body only when given, and the server's 409 `stale` read as stale. */
    @Test func theDeleteSendsWhileCurrentAndReadsStale() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [VersionDeleteProtocol.self]
        let api = DriveAPI(session: SharedKeychain.Session(origin: "https://drive.test", token: UUID().uuidString, userId: "u"), configuration: configuration)
        VersionDeleteProtocol.lock.withLock {
            VersionDeleteProtocol.bodies = []
            VersionDeleteProtocol.status = 200
            VersionDeleteProtocol.reply = "{\"discarded\":true}"
        }
        try await api.discardVersion("v-old", workspaceId: "ws", whileCurrent: "v-new")
        try await api.discardVersion("v-old", workspaceId: "ws")
        let sent = VersionDeleteProtocol.lock.withLock { VersionDeleteProtocol.bodies }
        // Held to the version on its own route (a server from before has none, and deletes nothing); the plain one for
        // the Versions screen.
        #expect(sent.map { $0["path"].map { ($0 as NSString).lastPathComponent } } == ["v-new", "v-old"])
        #expect(sent.map { $0["path"]?.hasSuffix("/versions/v-old/beneath/v-new") } == [true, false])
        #expect(sent.allSatisfy { $0["method"] == "DELETE" && $0["whileCurrent"] == nil && $0["workspaceId"] == "ws" })
        VersionDeleteProtocol.lock.withLock {
            VersionDeleteProtocol.status = 409
            VersionDeleteProtocol.reply = "{\"code\":\"stale\",\"message\":\"This version is no longer current.\",\"data\":{\"currentVersionId\":\"v-theirs\"}}"
        }
        await #expect {
            try await api.discardVersion("v-old", workspaceId: "ws", whileCurrent: "v-new")
        } throws: { error in
            if case DriveAPIError.stale = error { return true }
            return false
        }
    }

    /*
     * After a stale Replace and delete, Save on top is Replace and delete again: asked again ("Delete the original for
     * good?") against the newer version, nothing saved or deleted on No, and on Yes saved on top with every earlier
     * version (theirs included) deleted. A guard: iOS already did this.
     */
    @Test func saveOnTopAfterAStaleReplaceAsksAgainAndPurgesAgainstTheNewerVersion() async throws {
        let bench = TextBench()
        let file = await bench.add("photo.jpg", "first")
        let opened = file.node.currentVersion?.id
        let theirs = await bench.theirs(file.id, "theirs")
        let edited = try ImageEditing.edit(try EditFixture.data("photo.jpg"), operations: [.redact(left: 0, top: 0, width: 8, height: 8, colour: 0x000000)])
        let render: @Sendable () async throws -> RenderedEdit = { RenderedEdit(edited: edited, lease: ImagesPdf.Lease()) }
        let first = try await ImageSave.replace(render, of: file, in: HushOSKitTests.opened("f"), startedFrom: opened, start: start(bench),
                                                confirm: { true }, history: bench.history(file.id))
        #expect(first.saved == .stale(currentVersionId: theirs))
        #expect(first.purge == nil)
        let asks = SentIds()
        await #expect(throws: CancellationError.self) {
            _ = try await ImageSave.replace(render, of: file, in: HushOSKitTests.opened("f"), startedFrom: theirs, start: start(bench),
                                            confirm: { asks.add(["asked"]); return false }, history: bench.history(file.id))
        }
        #expect(await bench.text(file.id) == "theirs")
        let onTop = try await ImageSave.replace(render, of: file, in: HushOSKitTests.opened("f"), startedFrom: theirs, start: start(bench),
                                                confirm: { asks.add(["asked again"]); return true }, history: bench.history(file.id))
        guard case .saved(_, let versionId) = onTop.saved else { Issue.record("not saved"); return }
        #expect(asks.ids.count == 2)
        #expect(onTop.purge == .deleted)
        #expect(await bench.versions[file.id]?.map(\.id) == versionId.map { [$0] })
    }

    /*
     * The location question asks the core (EXIF GPS, XMP, IPTC, PNG and WebP metadata), held to the shared table
     * (edit.json `locations`); never ImageIO's GPS dictionary, which misses all but the first.
     */
    @Test func theLocationIsFoundAsTheSharedTableSays() throws {
        let rows = EditFixture.table["locations"] as! [[String: Any]]
        #expect(!rows.isEmpty)
        for row in rows {
            let name = row["file"] as! String
            #expect(ImageEditing.hasLocation(try EditFixture.data(name)) == (row["location"] as! Bool), "\(name)")
        }
    }

    /* The image pencil follows the place's edit tools (a key change on its way turns them off), as the text pencil does. */
    @Test func thePencilFollowsThePlacesEditTools() {
        #expect(ImageEditing.offersEdit(image: true, size: 1_000, earlierVersion: false, editTools: true))
        #expect(!ImageEditing.offersEdit(image: true, size: 1_000, earlierVersion: false, editTools: false))
        #expect(!ImageEditing.offersEdit(image: true, size: 1_000, earlierVersion: true, editTools: true))
        #expect(!ImageEditing.offersEdit(image: true, size: ImageEditing.maxBytes + 1, earlierVersion: false, editTools: true))
        // Its unsaved changes are here with their picture, whatever is in the file now.
        #expect(ImageEditing.offersEdit(image: false, size: ImageEditing.maxBytes + 1, earlierVersion: false, editTools: true, kept: true))
        #expect(!ImageEditing.offersEdit(image: true, size: 1_000, earlierVersion: false, editTools: false, kept: true))
        #expect(!ImageEditing.offersEdit(image: false, size: 1_000, earlierVersion: false, editTools: true))
    }

    /*
     * The header's name and mark stay on the row that was read until a save's row lists the very version it published
     * in the editor's folder: someone else's newer version (which may be Unverified, or verified) never replaces them.
     */
    @Test func theMarkMovesOnlyToTheVersionASavePublished() {
        let read = opened("n1", parent: "f", version: "v1", name: "photo.jpg")
        let destination = EditDestination(of: read)
        let mine = opened("n1", parent: "f", version: "v2", name: "photo.jpg")
        let theirs = opened("n1", parent: "f", version: "v3", name: "photo.jpg")
        #expect(ImageEditing.marked(read, after: mine, versionId: "v2", at: destination).node.currentVersion?.id == "v2")
        #expect(ImageEditing.marked(read, after: theirs, versionId: "v2", at: destination).node.currentVersion?.id == "v1")
        #expect(ImageEditing.marked(read, after: mine, versionId: nil, at: destination).node.currentVersion?.id == "v1")
    }

    /* A two-frame APNG, as ImageIO writes one. */
    static func apng() -> Data {
        let out = NSMutableData()
        let destination = CGImageDestinationCreateWithData(out, UTType.png.identifier as CFString, 2, nil)!
        CGImageDestinationSetProperties(destination, [kCGImagePropertyPNGDictionary: [kCGImagePropertyAPNGLoopCount: 0]] as CFDictionary)
        for shade in [0.2, 0.8] {
            let context = CGContext(data: nil, width: 8, height: 8, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            context.setFillColor(CGColor(srgbRed: shade, green: 0.4, blue: 0.4, alpha: 1))
            context.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
            CGImageDestinationAddImage(destination, context.makeImage()!, [kCGImagePropertyPNGDictionary: [kCGImagePropertyAPNGDelayTime: 0.1]] as CFDictionary)
        }
        CGImageDestinationFinalize(destination)
        return out as Data
    }

    /* A RIFF chunk: its type, little-endian length, payload and pad byte. */
    static func chunk(_ type: String, _ payload: [UInt8]) -> [UInt8] {
        let n = payload.count
        return Array(type.utf8) + [UInt8(n & 0xFF), UInt8(n >> 8 & 0xFF), UInt8(n >> 16 & 0xFF), UInt8(n >> 24 & 0xFF)] + payload + (n % 2 == 1 ? [0] : [])
    }

    static func riff(_ chunks: [[UInt8]]) -> Data {
        let body = Array("WEBP".utf8) + chunks.flatMap { $0 }
        let n = body.count
        return Data(Array("RIFF".utf8) + [UInt8(n & 0xFF), UInt8(n >> 8 & 0xFF), UInt8(n >> 16 & 0xFF), UInt8(n >> 24 & 0xFF)] + body)
    }

    /* A WebP's own image chunk (after its 12-byte header), made by the core's libwebp. */
    static func webpImageChunk(lossless: Bool) throws -> [UInt8] {
        let made = try imageWebpEncode(rgba: Data(repeating: 200, count: 8 * 8 * 4), width: 8, height: 8, lossless: lossless, quality: 90, icc: nil, exif: nil)
        return Array(made.dropFirst(12))
    }

    /* VP8X: flags, then the canvas's width and height less one, 24 bits each. */
    static func vp8x(flags: UInt8) -> [UInt8] { chunk("VP8X", [flags, 0, 0, 0, 7, 0, 0, 7, 0, 0]) }

    /*
     * An animated image (an APNG, an animated WebP) opens to the words and nothing editable, and a save of it is
     * refused: a save keeps one frame. A still PNG and a still WebP open. Fails if the first frame is edited and saved.
     */
    @Test func anAnimatedImageIsRefusedWithItsWords() throws {
        let refused = ImageEditing.Refused(ImageEditing.animated)
        #expect(ImageEditing.animated == "This image is animated, so it can’t be edited.")
        let apng = Self.apng()
        #expect(throws: refused) { try ImageEditing.open(apng) }
        #expect(throws: refused) { try ImageEditing.edit(apng, operations: [.rotate(turns: 1)]) }
        let frame = try Self.webpImageChunk(lossless: true)
        let animatedWebp = Self.riff([Self.vp8x(flags: 0x02), Self.chunk("ANIM", [0, 0, 0, 0, 0, 0]),
                                      Self.chunk("ANMF", [0, 0, 0, 0, 0, 0, 7, 0, 0, 7, 0, 0, 100, 0, 0, 0] + frame),
                                      Self.chunk("ANMF", [0, 0, 0, 0, 0, 0, 7, 0, 0, 7, 0, 0, 100, 0, 0, 0] + frame)])
        #expect(throws: refused) { try ImageEditing.open(animatedWebp) }
        #expect(throws: refused) { try ImageEditing.edit(animatedWebp, operations: [.rotate(turns: 1)]) }
        _ = try ImageEditing.open(try EditFixture.data("grid.png"))
        _ = try ImageEditing.open(try EditFixture.data("photo.webp"))
        // The shared table (edit.json `animated`): every animated file found so and, where the editor takes the kind,
        // refused with the words; every still one that it takes opens.
        // More chunks before acTL than the walk reads: without ImageIO's count, the walk's bound must still say yes.
        #expect(ImageEditing.isAnimated(try EditFixture.data("animated/many-chunks.png"), source: nil))
        // A still WebP of exactly as many chunks as the walk reads, ending at the file's end, is a still; one more
        // chunk and the walk can't tell, so it says yes.
        func webp(chunks: Int) -> Data {
            var body = Data("WEBP".utf8)
            for _ in 0 ..< chunks { body += Data("JUNK".utf8) + Data([0, 0, 0, 0]) }
            var size = UInt32(body.count).littleEndian
            return Data("RIFF".utf8) + Data(bytes: &size, count: 4) + body
        }
        #expect(!ImageEditing.isAnimated(webp(chunks: ImageEditing.chunkBound), source: nil))
        #expect(ImageEditing.isAnimated(webp(chunks: ImageEditing.chunkBound + 1), source: nil))
        let rows = EditFixture.table["animated"] as! [[String: Any]]
        #expect(rows.count >= 6)
        for row in rows {
            let name = row["file"] as! String
            let bytes = try EditFixture.data(name)
            let animated = row["animated"] as! Bool
            #expect(ImageEditing.isAnimated(bytes, source: CGImageSourceCreateWithData(bytes as CFData, nil)) == animated, "\(name)")
            guard ImageEditing.kind(bytes) != nil else { continue }
            if animated {
                #expect(throws: refused, "\(name)") { try ImageEditing.open(bytes) }
            } else {
                #expect(throws: Never.self, "\(name)") { _ = try ImageEditing.open(bytes) }
            }
        }
    }

    /*
     * A lossless WebP whose ICC profile (5,000 bytes) comes before its VP8L chunk is still found lossless, and saved
     * lossless: the walk goes by each chunk's declared length through the file, not its first 4 KiB.
     */
    @Test func aLosslessWebpIsFoundPastALargeProfile() throws {
        let image = try Self.webpImageChunk(lossless: true)
        #expect(String(decoding: image.prefix(4), as: UTF8.self) == "VP8L")
        let extended = Self.riff([Self.vp8x(flags: 0x20), Self.chunk("ICCP", [UInt8](repeating: 7, count: 5_000)), image])
        #expect(extended.count > 4_096 + 100)
        #expect(ImageEditing.isLosslessWebp(extended))
        let lossy = Self.riff([Self.vp8x(flags: 0x20), Self.chunk("ICCP", [UInt8](repeating: 7, count: 5_000)), try Self.webpImageChunk(lossless: false)])
        #expect(!ImageEditing.isLosslessWebp(lossy))
        // A declared length past the end stops the walk, never reads past it.
        #expect(!ImageEditing.isLosslessWebp(Self.riff([Self.chunk("ICCP", [1, 2, 3, 4])]) + Data([0x56, 0x50, 0x38, 0x4C, 0xFF, 0xFF, 0xFF, 0x7F])))
    }

    /*
     * A preview render a newer one superseded stops at its next operation and gives nothing: the render asks
     * `cancelled` between operations. Fails if a superseded render draws every operation of a long list anyway.
     */
    @Test func aSupersededPreviewStopsBetweenOperations() throws {
        let source = try ImageEditing.open(try EditFixture.data("grid.png"))
        let many = Array(repeating: ImageEditOp.rotate(turns: 1), count: 200)
        let asked = SentIds()
        var calls = 0
        let image = ImageEditing.preview(source, operations: many, cancelled: {
            calls += 1
            asked.add(["\(calls)"])
            return calls > 2
        })
        #expect(image == nil)
        #expect(calls <= 4)
        #expect(ImageEditing.preview(source, operations: many) != nil)
    }
}

// MARK: Review round 2

@MainActor @Suite struct ImageFinishTests {
    final class Session {}

    /*
     * The sharing index speaks only for the vault it was loaded under: after a sign-in adopts another vault nothing is
     * loaded for it, a load begun under the old one that lands afterwards is dropped, and only the new vault's own load
     * counts. Fails if readiness outlives the vault (a stale "private" answer suppressing the location question).
     */
    @Test func sharingReadinessBelongsToTheVaultThatLoadedIt() {
        let ready = SharingReadiness<Session>()
        let first = Session(), second = Session()
        #expect(!ready.loaded(for: first))
        #expect(ready.landed(first, current: first))
        #expect(ready.loaded(for: first))
        // A sign-in adopts the second vault.
        ready.reset()
        #expect(!ready.loaded(for: second))
        // The first vault's load, begun before, lands now: dropped.
        #expect(!ready.landed(first, current: second))
        #expect(!ready.loaded(for: second))
        #expect(ready.landed(second, current: second))
        #expect(ready.loaded(for: second) && !ready.loaded(for: first))
    }

    /*
     * While a question about the operations is open (or their save is on its way), Undo, Redo and every new operation
     * are refused, from wherever they come, and the save renders the list the question described; answered, the list
     * changes again. Fails if an Undo under "Save the redacted image" changes what the confirmed save writes.
     */
    @Test func aQuestionFreezesTheListItDescribes() {
        let redact = ImageEditOp.redact(left: 0, top: 0, width: 8, height: 8, colour: 0x000000)
        var list = ImageEditList()
        let first = list.add(.rotate(turns: 1)), second = list.add(redact)
        #expect(first && second)
        let asked = list.ask()
        #expect(asked == ImageEdit([.rotate(turns: 1), redact]))
        let undid = list.undo(), added = list.add(.flip(horizontal: true)), redid = list.redo(), removed = list.remove(true)
        #expect(!undid && !added && !redid && !removed)
        #expect(list.edit == asked && list.frozen)
        // Asked again while open (the confirmation after the question): the same list.
        let again = list.ask()
        #expect(again == asked)
        list.answered()
        let undidNow = list.undo()
        #expect(undidNow && list.operations == [.rotate(turns: 1)])
        let redidNow = list.redo()
        #expect(redidNow && list.edit == asked)
    }

    /*
     * A Replace and delete whose version landed but whose purge left an earlier version: the save counts (nothing is
     * unsaved), yet a close must first have the "couldn’t be deleted" notice acknowledged; acknowledged, it closes.
     * Fails if the editor can close silently after a partial purge.
     */
    @Test func aPartialPurgeIsAcknowledgedBeforeTheEditorCloses() async throws {
        let bench = TextBench()
        let file = await bench.add("photo.jpg", "first")
        _ = await bench.theirs(file.id, "second")
        let current = await bench.file(file.id)
        let operations: [ImageEditOp] = [.redact(left: 0, top: 0, width: 8, height: 8, colour: 0x000000)]
        let edited = try ImageEditing.edit(try EditFixture.data("photo.jpg"), operations: operations)
        let rows = journal()
        let (saved, purge) = try await ImageSave.replace({ RenderedEdit(edited: edited, lease: ImagesPdf.Lease()) }, of: current,
                                                         in: opened("f"), startedFrom: current.node.currentVersion?.id,
                                                         start: { try await SaveRun.start(writer: bench, targets: $0, results: $1, journal: rows) },
                                                         confirm: { true },
                                                         history: ImageSave.History(versions: { await bench.listing(file.id) },
                                                                                    discard: { _, _ in throw DriveAPIError.transport("offline") }))
        guard case .saved = saved else { Issue.record("not saved"); return }
        var state = ImageSaveState.on()
        let saving = ImageEdit(operations)
        state.landed(saving, as: "mine", .replaced(purge))
        #expect(!state.changed(saving))
        #expect(state.close(saving) == .acknowledgePurge)
        state.acknowledged()
        #expect(state.close(saving) == .close)
        // A full purge owes nothing; unsaved changes still ask.
        state.landed(saving, as: "again", .replaced(.deleted))
        #expect(state.close(saving) == .close)
        #expect(state.close(ImageEdit(operations + [.rotate(turns: 1)])) == .askDiscard)
    }
}
