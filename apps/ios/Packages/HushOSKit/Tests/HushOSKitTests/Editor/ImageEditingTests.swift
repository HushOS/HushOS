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
 * reads it. Then what a save keeps of the source (its colour profile, nothing else), and how it saves
 * (a HEIC's new JPEG, a redaction's new file, replace and delete) against the text editor's stand-in
 * server (TextBench), which keeps versions as the server does.
 */
private enum EditFixture {
    static let folder = Checkout.file("e2e/fixtures/images/edit")

    static func data(_ name: String) throws -> Data { try Data(contentsOf: folder.appendingPathComponent(name)) }

    nonisolated(unsafe) static let table: [String: Any] = {
        let data = try! Data(contentsOf: folder.appendingPathComponent("edit.json"))
        return try! JSONSerialization.jsonObject(with: data) as! [String: Any]
    }()

    static var pixels: [[String: Any]] { table["pixels"] as! [[String: Any]] }
    static var caseNames: [String] { pixels.map { $0["name"] as! String } }
    static func pixelCase(_ name: String) -> [String: Any] { pixels.first { $0["name"] as! String == name }! }

    static func colour(_ name: Any?) -> EditColour {
        switch name as? String {
        case "red": .red
        case "yellow": .yellow
        case "blue": .blue
        case "white": .white
        default: .black
        }
    }

    /* One of the table's operations as the core's ImageEditOp. */
    static func op(_ o: [String: Any]) -> ImageEditOp {
        func u(_ key: String) -> UInt32 { UInt32(o[key] as! Int) }
        func i(_ key: String) -> Int32 { Int32(o[key] as! Int) }
        switch o["op"] as! String {
        case "crop": return .crop(left: u("left"), top: u("top"), width: u("width"), height: u("height"))
        case "rotate": return .rotate(turns: u("turns"))
        case "flip": return .flip(horizontal: o["direction"] as! String == "horizontal")
        case "resize": return .resize(width: u("width"), height: u("height"))
        case "redact": return .redact(left: u("left"), top: u("top"), width: u("width"), height: u("height"), colour: colour(o["colour"]))
        case "arrow": return .arrow(x1: i("x1"), y1: i("y1"), x2: i("x2"), y2: i("y2"), colour: colour(o["colour"]), stroke: u("stroke"))
        case "box":
            return .box(left: i("left"), top: i("top"), width: u("width"), height: u("height"), colour: colour(o["colour"]), stroke: u("stroke"))
        case "highlight":
            let points = (o["points"] as! [[Int]]).map { EditPoint(x: Int32($0[0]), y: Int32($0[1])) }
            return .highlight(points: points, colour: colour(o["colour"]), stroke: u("stroke"))
        default:
            return .text(x: i("x"), y: i("y"), text: o["text"] as! String, colour: colour(o["colour"]), size: u("size"))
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
                for x in left..<(left + width) where out.at(x, y) != rgb { off += 1 }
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
                    if off > 24 { thumbOff += 1 }
                }
            }
            #expect(thumbOff == 0, "\(name): \(thumbOff) thumbnail pixels in the box aren't \(rgb), \(worst) off at worst, thumbnail \(thumbnail.width) x \(thumbnail.height)")
        }
    }

    /*
     * The camera's photo (a JPEG and the same as HEIC, both with GPS, a camera make and model, and a Display P3
     * profile) edited: nothing of its EXIF, GPS, TIFF, IPTC or XMP left, read back by ImageIO or found in the
     * bytes; the profile kept. Fails if a save copies the source's properties, lets ImageIO write an EXIF
     * block of its own, or draws into sRGB.
     */
    @Test(arguments: ["photo.jpg", "photo.heic"])
    func aSavedPhotoKeepsItsProfileAndNothingElse(_ name: String) throws {
        let source = try EditFixture.data(name)
        // The fixture does carry them: otherwise this proves nothing.
        #expect(source.range(of: Data("HushCanaryCam".utf8)) != nil || name.hasSuffix(".heic"))
        #expect(imageHasLocation(bytes: source))
        let edited = try ImageEditing.edit(source, operations: [
            .crop(left: 8, top: 8, width: 200, height: 160),
            .box(left: 20, top: 20, width: 60, height: 40, colour: .red, stroke: 4),
        ])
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

    /*
     * The sideways phone photo (orientation 6) comes out upright with no orientation but 1 or none, and the
     * size the core works out from its upright size. Fails if the pixels are left as stored with the tag dropped.
     */
    @Test func aSidewaysPhotoIsSavedUprightWithNoOrientation() throws {
        let source = try Data(contentsOf: Checkout.file("e2e/fixtures/images/convert/quadrants.jpg"))
        let opened = try ImageEditing.open(source)
        #expect((opened.width, opened.height) == (48, 64))
        #expect(ImageEditing.size(opened, operations: [.crop(left: 0, top: 0, width: 48, height: 64)]).map { [$0.width, $0.height] } == [48, 64])
        let out = Decoded(try ImageEditing.edit(source, operations: []).bytes)
        #expect(out.orientation == nil || out.orientation == 1)
        #expect((out.width, out.height) == (48, 64))
        // Stored bottom-left (blue) is the top-left upright.
        #expect(zip(out.at(4, 4).prefix(3), [20, 20, 230]).allSatisfy { abs($0 - $1) <= 28 })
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

    /* A list the core refuses saves nothing. */
    @Test func aRefusedListSavesNothing() throws {
        #expect(throws: ImageEditing.Refused(ImageEditing.notSaved)) {
            try ImageEditing.edit(try EditFixture.data("grid.png"), operations: [.crop(left: 1, top: 0, width: 96, height: 64)])
        }
    }

    /* Crop ratios follow the image as it stands: a portrait image's 4:3 is 3 wide by 4 tall. */
    @Test func cropRatiosFollowTheImagesOrientation() {
        #expect(ImageEditing.ratio(.fourThree, width: 3000, height: 4000) == 0.75)
        #expect(ImageEditing.ratio(.fourThree, width: 4000, height: 3000) == 4.0 / 3.0)
        let box = ImageEditing.fitted(ratio: 0.75, width: 3000, height: 4000)
        #expect((box.width, box.height) == (3000, 4000))
        let wide = ImageEditing.fitted(ratio: 16.0 / 9.0, width: 4000, height: 3000)
        #expect((wide.left, wide.top, wide.width, wide.height) == (0, 375, 4000, 2250))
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

    /* DELETE /drive/versions/:id: an earlier version only. */
    func discard(_ versionId: String, of id: String) throws {
        guard let list = versions[id], let at = list.firstIndex(where: { $0.id == versionId }), at != list.count - 1 else {
            throw DriveAPIError.server(409, "The current version cannot be discarded.")
        }
        versions[id]!.remove(at: at)
    }

    func allNames() -> [String] { Array(names.values).sorted() }
}

@Suite(.serialized) struct ImageSaveTests {
    private func start(_ bench: TextBench) -> TextSave.Start {
        let rows = journal()
        return { targets, results in try await SaveRun.start(writer: bench, targets: targets, results: results, journal: rows) }
    }

    private static func photo() throws -> Data { try EditFixture.data("photo.jpg") }

    /*
     * A HEIC is never a new version: always a new JPEG beside it, named by the core, the original left as it
     * was, never asked about (Replace and delete is never offered for one). Fails if a HEIC's edit would be
     * saved as a version, or as a HEIC.
     */
    @Test func aHeicSavesANewJpegBesideItAndLeavesTheOriginal() async throws {
        let heic = try EditFixture.data("photo.heic")
        let heicSession = ImageSaveState(heic: true)
        #expect(heicSession.plan([.rotate(turns: 1)], hasLocation: true, shared: false) == .newFile(.none))
        #expect(heicSession.plan([.rotate(turns: 1)], hasLocation: true, shared: true) == .newFile(.noLocation))
        #expect(heicSession.plan([.redact(left: 0, top: 0, width: 4, height: 4, colour: .black)], hasLocation: false, shared: false)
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
     * A redaction asks first; its default saves a new file "<name> (redacted)" under the next free name and
     * leaves the original's bytes and versions alone. A shared photo with a location asks the same way with no
     * redaction; an unshared one saves a version. Fails if a redacted edit would go out as a new version by default.
     */
    @Test func aRedactedEditSavesANewFileAndLeavesTheOriginalAlone() async throws {
        let redact = ImageEditOp.redact(left: 10, top: 10, width: 40, height: 30, colour: .black)
        let session = ImageSaveState(heic: false)
        #expect(session.plan([redact], hasLocation: false, shared: false) == .ask(.redaction))
        #expect(session.plan([.rotate(turns: 1)], hasLocation: true, shared: true) == .ask(.location))
        #expect(session.plan([.rotate(turns: 1)], hasLocation: true, shared: false) == .version)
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
        let edited = try ImageEditing.edit(try Self.photo(), operations: [.redact(left: 0, top: 0, width: 16, height: 16, colour: .white)])
        let drawn = SessionFlag()
        drawn.off()
        await #expect(throws: CancellationError.self) {
            _ = try await ImageSave.replace({ drawn.on(); return RenderedEdit(edited: edited, lease: ImagesPdf.Lease()) }, of: current, in: opened("f"), startedFrom: current.node.currentVersion?.id, start: start(bench),
                                            confirm: { false }, versions: { await bench.listing($0) },
                                            discard: { try await bench.discard($0, of: file.id) })
        }
        #expect(await bench.versions[file.id]?.count == 2)
        #expect(await bench.text(file.id) == "second")
        #expect(!drawn.isOn)
        let (saved, purge) = try await ImageSave.replace({ RenderedEdit(edited: edited, lease: ImagesPdf.Lease()) }, of: current, in: opened("f"), startedFrom: current.node.currentVersion?.id,
                                                         start: start(bench), confirm: { true }, versions: { await bench.listing($0) },
                                                         discard: { try await bench.discard($0, of: file.id) })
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
        let edited = try ImageEditing.edit(try Self.photo(), operations: [.redact(left: 0, top: 0, width: 16, height: 16, colour: .black)])
        let (saved, purge) = try await ImageSave.replace({ RenderedEdit(edited: edited, lease: ImagesPdf.Lease()) }, of: file, in: opened("f"), startedFrom: file.node.currentVersion?.id,
                                                         start: start(bench), confirm: { true }, versions: { await bench.listing($0) },
                                                         discard: { try await bench.discard($0, of: file.id) })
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
        let edited = try ImageEditing.edit(try Self.photo(), operations: [.redact(left: 0, top: 0, width: 16, height: 16, colour: .black)])
        let (_, purge) = try await ImageSave.replace({ RenderedEdit(edited: edited, lease: ImagesPdf.Lease()) }, of: file, in: opened("f"), startedFrom: file.node.currentVersion?.id,
                                                     start: start(bench), confirm: { true }, versions: { await bench.listing($0) },
                                                     discard: { _ in throw DriveAPIError.transport("offline") })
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
        let task = Task { try await ImageSave.rendered(big, operations: [.rotate(turns: 1), .resize(width: 1500, height: 2000)], name: "big.jpg") }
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

    /* A 4,000 x 3,000 JPEG made here: rendering it takes long enough for a cancel to land inside the run. */
    static func bigJpeg() throws -> Data {
        let context = CGContext(data: nil, width: 4000, height: 3000, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
        context.setFillColor(CGColor(srgbRed: 0.2, green: 0.5, blue: 0.8, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: 4000, height: 3000))
        return try ImageConvert.write(context.makeImage()!, type: .jpeg, metadata: nil, quality: 0.9)
    }

    private static let redactA = ImageEditOp.redact(left: 0, top: 0, width: 10, height: 10, colour: .black)
    private static let redactB = ImageEditOp.redact(left: 20, top: 20, width: 10, height: 10, colour: .white)
    private static let box = ImageEditOp.box(left: 5, top: 5, width: 30, height: 20, colour: .red, stroke: 2)

    /*
     * A redaction added after a save asks again, however that save went (a new file, or replace and delete): the
     * version it left in the history doesn't have the new box. Undone back past the save and redacted again asks
     * too. Fails if any save stops the questions for the rest of the session.
     */
    @Test func aRedactionAddedAfterASaveAsksAgain() {
        for newFile in [true, false] {
            var session = ImageSaveState(heic: false)
            #expect(session.plan([Self.redactA], hasLocation: false, shared: false) == .ask(.redaction))
            session.landed([Self.redactA], newFile: newFile)
            #expect(session.plan([Self.redactA, Self.redactB], hasLocation: false, shared: false) == .ask(.redaction), "after newFile: \(newFile)")
            session.landed([Self.redactA, Self.box], newFile: false)
            // Undo the box, redact instead: the list since the save holds a redaction.
            #expect(session.plan([Self.redactA, Self.redactB], hasLocation: false, shared: false) == .ask(.redaction))
        }
    }

    /*
     * Nothing redacted since the last save: no question, a plain version, even though the list still holds the
     * redaction saved before (its version is already the one in the history). Undo alone asks nothing either.
     * Fails if every save of an edit that ever held a redaction asks again.
     */
    @Test func noQuestionWhenNothingNewWasRedactedSinceTheLastSave() {
        var session = ImageSaveState(heic: false)
        session.landed([Self.redactA], newFile: false)
        #expect(session.plan([Self.redactA, Self.box], hasLocation: false, shared: false) == .version)
        #expect(session.plan([], hasLocation: false, shared: false) == .version)
        #expect(ImageEditing.sinceSave([Self.redactA, Self.box], saved: [Self.redactA]) == [Self.box])
        #expect(ImageEditing.sinceSave([Self.box], saved: [Self.redactA, Self.box]) == [Self.box])
    }

    /*
     * A shared photo's location asks only at the session's first save: once saved, the current version carries none.
     * Fails if the question comes back at every save, or never comes for the first.
     */
    @Test func theLocationIsAskedOnlyAtTheFirstSave() {
        var session = ImageSaveState(heic: false)
        #expect(session.plan([Self.box], hasLocation: true, shared: true) == .ask(.location))
        session.landed([Self.box], newFile: false)
        #expect(session.plan([Self.box, .rotate(turns: 1)], hasLocation: true, shared: true) == .version)
    }

    /*
     * A HEIC saves a new JPEG while the editor still writes to the HEIC; once it writes to that JPEG, a version of it,
     * never another new file. Fails if a second save makes a second JPEG.
     */
    @Test func aHeicMakesOneJpegThenSavesVersionsOfIt() {
        var session = ImageSaveState(heic: true)
        #expect(session.plan([Self.box], hasLocation: false, shared: false) == .newFile(.none))
        session.landed([Self.box], newFile: true)
        #expect(session.plan([Self.box, .rotate(turns: 1)], hasLocation: false, shared: false) == .version)
        #expect(session.plan([Self.box, Self.redactA], hasLocation: false, shared: false) == .ask(.redaction))
    }

    /* Who could already have the original: the file's and its folders' people by first name, the link last. */
    @Test func whoCouldHaveTheOriginalNamesPeopleThenTheLink() {
        #expect(ImageEditing.who(people: ["Sam", "Alex", "Sam"], links: true) == "Sam, Alex and anyone with the link")
        #expect(ImageEditing.who(people: [], links: true) == "Anyone with the link")
        #expect(ImageEditing.who(people: ["Sam"], links: false) == "Sam")
        #expect(ImageEditing.who(people: [], links: false) == nil)
        #expect(ImageEditing.confirmText(.redaction, who: "Sam and anyone with the link")
            == "The unredacted original and its earlier versions are deleted for good. Sam and anyone with the link could already have opened or kept it.")
        #expect(ImageEditing.confirmText(.location, who: nil)
            == "The original, with its location and camera details, and its earlier versions are deleted for good.")
    }
}
