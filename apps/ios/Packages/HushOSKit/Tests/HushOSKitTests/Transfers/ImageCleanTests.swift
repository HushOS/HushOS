import CoreGraphics
import Foundation
import HushOSCore
import ImageIO
import Testing
@testable import HushOSKit

/*
 * Sharing a photo without its location and camera details (ImageClean.swift; the web's
 * clean-copy.ts). The save path is the real one over a stand-in writer (SaveRunTests' FakeWriter);
 * the bytes are the fixture photo (sideways, GPS, a camera canary, Display P3) cleaned by the real
 * conversion. What must hold: what the sheet shares is the cleaned image beside the original, with
 * no GPS or camera details and the profile kept, upright; the original gets no version; a copy
 * that isn't shared is deleted; a replacement deletes every earlier version and refuses to go on
 * while one is left; a HEIC is never replaced; only the images the module cleans are offered.
 */
@Suite(.serialized) struct ImageCleanTests {
    /* The drive as cleaning meets it: the file in its folder, its bytes, its versions. */
    final class FakeDrive: ImageClean.Drive, @unchecked Sendable {
        let writer = FakeWriter()
        let folder = opened("folder")
        var file: Opened
        let bytes: Data
        var versions: [String]
        var stuck: Set<String> = []
        var discarded: [String] = []
        /* The version each deletion was held to. */
        var namedCurrent: [String] = []
        /* A server from before held deletes: their route answers 404. */
        var fromBefore = false
        /* Deletes that land, their answer lost on the way back. */
        var loseAnswer: Set<String> = []
        /* What the cleaning made, as it went to the save path; whether the file's bytes were read at all. */
        var made: Data?
        var read = false
        var cancelBeforeSave = false
        var onDiscard: (() -> Void)?

        init(file: Opened, bytes: Data, versions: [String] = ["v-original"]) {
            self.file = file
            self.bytes = bytes
            self.versions = versions
        }

        /* As the real save path does, each upload names the version it minted (ver-1, ver-2, ...). */
        static func make(file: Opened, bytes: Data, versions: [String] = ["v-original"], mints: Bool = true) async -> FakeDrive {
            let drive = FakeDrive(file: file, bytes: bytes, versions: versions)
            await drive.writer.set(mintsVersions: mints)
            return drive
        }

        func target(_ item: Opened) async throws -> (folder: Opened, file: Opened?) { (folder, file) }
        func clean(_ item: Opened, lease: ImagesPdf.Lease,
                   transform: @escaping @Sendable (Data, () throws -> Void) throws -> ImageConvert.Converted) async throws -> ImageConvert.Converted {
            read = true
            let converted: ImageConvert.Converted
            do {
                converted = try transform(bytes) {}
            } catch let refused as ImageConvert.Refused {
                // As produce() puts it: the refusal in the person's words.
                throw ImageConvertRefused(ImageConvert.words(code: refused.code, name: item.name))
            }
            made = converted.bytes
            if cancelBeforeSave { withUnsafeCurrentTask { $0?.cancel() } }
            return converted
        }
        func sources(of item: Opened) async throws -> SaveSources { .ownWriting }
        func start(_ targets: [Opened], _ results: [PlannedResult]) async throws -> SaveRun {
            try await SaveRun.start(writer: writer, targets: targets, results: results, journal: journal())
        }
        func versions(of item: Opened) async throws -> [VersionListView] {
            versions.enumerated().map { index, id in
                VersionListView(id: id, objectId: "o-\(id)", contentKeyEnvelope: "", status: "ready", contentSuite: 3, contentNonce: "",
                                plaintextSize: nil, ciphertextSize: nil, current: index == 0, supersededAt: index == 0 ? nil : "2026-12-01",
                                createdAt: "2026-12-01")
            }
        }
        func discard(_ version: VersionListView, of item: Opened, whileCurrent: String) async throws {
            discarded.append(version.id)
            namedCurrent.append(whileCurrent)
            if fromBefore { throw HeldDeleteUnsupported() }
            onDiscard?()
            // As the server does: refused stale once `whileCurrent` isn't current (under the file's lock), the current
            // version is never deleted, a stuck one refuses.
            if versions.first != whileCurrent { throw DriveAPIError.stale("Someone else saved a newer version.") }
            if stuck.contains(version.id) || versions.first == version.id { throw DriveAPIError.server(500, "refused") }
            versions.removeAll { $0 == version.id }
            if loseAnswer.contains(version.id) { throw DriveAPIError.transport("No answer.") }
        }
    }

    static func photo(_ name: String, mime: String? = nil, version: String = "v-original", size: UInt64? = nil, missing: Bool = false) -> Opened {
        let base = opened("photo", parent: "folder", version: version, name: name)
        var node = base.node
        if missing, let current = node.currentVersion {
            var changed = current
            changed.objectStatus = "missing"
            node = NodeView(id: node.id, workspaceId: node.workspaceId, parentId: node.parentId, kind: node.kind, keyEpoch: node.keyEpoch,
                            parentKeyEpoch: node.parentKeyEpoch, keyEnvelope: node.keyEnvelope, metadataVersion: node.metadataVersion,
                            metadataEnvelope: node.metadataEnvelope, currentVersion: changed, trashedAt: nil, changeSeq: node.changeSeq,
                            createdAt: nil, updatedAt: nil)
        }
        return Opened(node: node, metadata: NodeMetadata(name: name, mime: mime, size: size, modified: nil, attributes: [:]), nodeKey: nil)
    }

    static let quadrants = { try! ImageConvertTests.fixture("quadrants.jpg") }()

    /* Cleaned: no GPS, EXIF or canary; the original's Display P3 profile; upright. */
    static func expectCleaned(_ bytes: Data?) {
        guard let bytes else { Issue.record("nothing was made"); return }
        let out = ImageConvertTests.Read(bytes)
        #expect(out.latitude == nil)
        #expect(out.properties[kCGImagePropertyGPSDictionary] == nil)
        #expect(out.properties[kCGImagePropertyTIFFDictionary].flatMap { ($0 as? [CFString: Any])?[kCGImagePropertyTIFFMake] } == nil)
        #expect(bytes.range(of: Data("HushCanaryCam".utf8)) == nil)
        // Nothing the image editor's own location check looks for is left (the core's image_has_location).
        #expect(!imageHasLocation(bytes: bytes))
        #expect(out.profile == CGColorSpace.displayP3 as String)
        #expect((out.width, out.height) == (48, 64))
        #expect(ImageConvertTests.near(out.at(4, 4), ImageConvertTests.blue))
    }

    static func clean(_ drive: FakeDrive, _ mode: ImageClean.Mode, startedFrom: String = "v-original") async throws -> ImageClean.Cleaned {
        try await ImageClean.make(drive, item: drive.file, mode: mode, startedFrom: startedFrom)
    }

    @Test func theFixtureReallyCarriesWhatIsRemoved() {
        #expect(imageHasLocation(bytes: Self.quadrants))
        let source = ImageConvertTests.Read(Self.quadrants)
        #expect(source.latitude != nil)
        #expect(Self.quadrants.range(of: Data("HushCanaryCam".utf8)) != nil)
    }

    @Test func offeredForTheImagesTheModuleCleansAndNothingElse() {
        #expect(ImageClean.plan(Self.photo("IMG_0001.jpg")) == .init(format: .jpeg, replaceable: true))
        #expect(ImageClean.plan(Self.photo("scan", mime: "image/jpeg")) == .init(format: .jpeg, replaceable: true))
        #expect(ImageClean.plan(Self.photo("Beach.PNG")) == .init(format: .png, replaceable: true))
        #expect(ImageClean.plan(Self.photo("sticker.webp")) == .init(format: .webp, replaceable: true))
        #expect(ImageClean.plan(Self.photo("IMG_0002.HEIC")) == .init(format: .jpeg, replaceable: false))
        #expect(ImageClean.plan(Self.photo("IMG_0003", mime: "image/heif")) == .init(format: .jpeg, replaceable: false))
        for name in ["animation.gif", "photo.avif", "bitmap.bmp", "notes.md", "report.pdf"] {
            #expect(ImageClean.plan(Self.photo(name)) == nil, "\(name)")
        }
        // A typed kind decides: a PDF named like a photo isn't offered; typed as moving, neither.
        #expect(ImageClean.plan(Self.photo("looks-like.jpg", mime: "application/pdf")) == nil)
        #expect(ImageClean.plan(Self.photo("burst", mime: "image/heic-sequence")) == nil)
        #expect(ImageClean.plan(Self.photo("spinner.png", mime: "image/apng")) == nil)
        // Nothing to read: no cleaning, and no replacement to confirm.
        #expect(ImageClean.plan(Self.photo("IMG.jpg", missing: true)) == nil)
        #expect(ImageClean.plan(opened("Photos")) == nil)
    }

    @Test func theCopyIsNamedCleanedInItsCleanedFormatAsOnTheWeb() {
        #expect(ImageClean.cleanedName("IMG_0001.HEIC", format: .jpeg) == "IMG_0001 (cleaned).jpg")
        #expect(ImageClean.cleanedName("Beach.png", format: .png) == "Beach (cleaned).png")
        #expect(ImageClean.cleanedName(".hidden.jpeg", format: .jpeg) == ".hidden (cleaned).jpg")
        #expect(ImageClean.cleanedName("no-extension", format: .jpeg) == "no-extension (cleaned).jpg")
    }

    @Test func aCopyIsWhatIsSharedCleanedBesideTheOriginalWhichGetsNoVersion() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants)
        let cleaned = try await Self.clean(drive, .copy)
        Self.expectCleaned(drive.made)
        let uploads = await drive.writer.uploads
        #expect(uploads.count == 1)
        #expect(uploads.first?.name == "quadrants (cleaned).jpg")
        #expect(uploads.first?.folder == "folder")
        #expect(uploads.first?.replacing == nil)
        #expect(drive.discarded.isEmpty)
        #expect(cleaned.item.id != drive.file.id)
        // The version the grant is held to: the one this save minted.
        #expect(cleaned.versionId == "ver-1")
        await cleaned.keep()
        #expect(await drive.writer.live.contains(cleaned.item.id))
    }

    /* "Colour profile and nothing else": what a file holds after its profile (make_details.py) isn't in the copy that is shared. */
    @Test(arguments: ["jpg", "png", "webp"], ["after", "longer", "cut"])
    func nothingAfterAProfileIsShared(_ kind: String, _ end: String) async throws {
        let name = "profile-\(end).\(kind)"
        let drive = await FakeDrive.make(file: Self.photo(name), bytes: try ImageConvertTests.fixture("../edit/details/\(name)"))
        _ = try await Self.clean(drive, .copy)
        let made = try #require(drive.made)
        let profile = try ImageConvertTests.profile(of: made)
        #expect(made.range(of: ImageConvertTests.afterProfile) == nil && ImageConvert.isWhole([UInt8](profile)))
    }

    @Test func aCopyWhoseVersionCanNotBeToldIsDeletedAgain() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, mints: false)
        await #expect(throws: (any Error).self) { _ = try await Self.clean(drive, .copy) }
        #expect(await drive.writer.live.isEmpty)
    }

    @Test func aCopyThatIsNotSharedAfterAllIsDeletedAndSaysHow() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants)
        let cleaned = try await Self.clean(drive, .copy)
        let stopped = await cleaned.drop()
        #expect(stopped != nil)
        let live = await drive.writer.live
        let purged = await drive.writer.purged
        let trashed = await drive.writer.trashed
        #expect(!live.contains(cleaned.item.id))
        #expect(purged.contains(cleaned.item.id) || trashed.contains(cleaned.item.id))
    }

    @Test func stoppedBeforeItIsSavedLeavesNothing() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants)
        drive.cancelBeforeSave = true
        // Cancelled from inside its own task once cleaned, as closing the sheet cancels the sheet's task.
        let work = Task { try await Self.clean(drive, .copy) }
        await #expect(throws: CancellationError.self) { _ = try await work.value }
        #expect(await drive.writer.uploads.isEmpty)
        #expect(await drive.writer.live.isEmpty)
    }

    @Test(arguments: ["animated.webp", "animated.png", "animated.gif"])
    func aMovingImageIsRefusedNeverKeptAsItsFirstFrame(_ name: String) async throws {
        let drive = await FakeDrive.make(file: Self.photo("moving.webp", mime: "image/webp"), bytes: try ImageConvertTests.fixture(name),
                                         versions: ["v-original", "v-older"])
        await #expect(throws: ImageConvertRefused(ImageClean.animatedWords("moving.webp"))) { _ = try await Self.clean(drive, .replace) }
        #expect(await drive.writer.uploads.isEmpty)
        #expect(drive.discarded.isEmpty)
    }

    @Test func aStillWebpIsNotTakenForMoving() throws {
        #expect(!ImageClean.isAnimated(try ImageConvertTests.fixture("still.webp")))
        #expect(!ImageClean.isAnimated(Self.quadrants))
        #expect(!ImageClean.isAnimated(try ImageConvertTests.fixture("quadrants.heic")))
    }

    /* Motion photos (e2e/fixtures/images/convert/make_motion.py): a JPEG with its video after the picture. */
    @Test(arguments: ["motion-google.jpg", "motion-microvideo.jpg", "motion-samsung.jpg"])
    func aMotionPhotoIsRefusedNeverKeptAsItsPictureAlone(_ name: String) async throws {
        let bytes = try ImageConvertTests.fixture(name)
        #expect(ImageClean.isMotionPhoto(bytes))
        let drive = await FakeDrive.make(file: Self.photo("PXL_0001.jpg"), bytes: bytes, versions: ["v-original", "v-older"])
        await #expect(throws: ImageConvertRefused(ImageClean.motionWords("PXL_0001.jpg"))) { _ = try await Self.clean(drive, .replace) }
        #expect(await drive.writer.uploads.isEmpty)
        #expect(drive.discarded.isEmpty)
    }

    @Test func aStillIsNotTakenForAMotionPhoto() throws {
        for name in ["motion-off.jpg", "quadrants.jpg", "quadrants.heic", "still.webp", "wide.png"] {
            #expect(!ImageClean.isMotionPhoto(try ImageConvertTests.fixture(name)), "\(name)")
        }
        // A HEIF motion photo keeps its video in a top-level mpvd box.
        func box(_ type: String, _ body: [UInt8]) -> [UInt8] {
            let size = UInt32(8 + body.count)
            return [UInt8(size >> 24), UInt8((size >> 16) & 0xFF), UInt8((size >> 8) & 0xFF), UInt8(size & 0xFF)] + Array(type.utf8) + body
        }
        let still = box("ftyp", Array("heic\0\0\0\0mif1heic".utf8))
        #expect(!ImageClean.isMotionPhoto(Data(still)))
        #expect(ImageClean.isMotionPhoto(Data(still + box("mpvd", [0, 0, 0, 0]))))
    }

    @Test func aHeicBecomesACleanedJpegCopyAndIsNeverReplaced() async throws {
        let heic = try ImageConvertTests.fixture("quadrants.heic")
        let drive = await FakeDrive.make(file: Self.photo("quadrants.heic"), bytes: heic)
        await #expect(throws: (any Error).self) { _ = try await Self.clean(drive, .replace) }
        #expect(await drive.writer.uploads.isEmpty)
        let cleaned = try await Self.clean(drive, .copy)
        #expect(await drive.writer.uploads.first?.name == "quadrants (cleaned).jpg")
        let out = ImageConvertTests.Read(drive.made!)
        #expect(out.type == "public.jpeg")
        #expect(out.latitude == nil)
        await cleaned.keep()
    }

    @Test func whatIsReadIsTheVersionTheSheetOpenedNeverOneSeenSince() async throws {
        // Another device's save, listed now: never read, never saved over, nothing deleted.
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg", version: "v-theirs"), bytes: Self.quadrants,
                                         versions: ["v-theirs", "v-original"])
        await #expect(throws: ImageConvertRefused(ImageClean.staleWords("quadrants.jpg"))) { _ = try await Self.clean(drive, .replace) }
        #expect(!drive.read)
        #expect(await drive.writer.uploads.isEmpty)
        #expect(drive.discarded.isEmpty)
    }

    @Test func aListedFileTooLargeIsRefusedBeforeItIsRead() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg", size: 65 << 20), bytes: Self.quadrants)
        await #expect(throws: (any Error).self) { _ = try await Self.clean(drive, .copy) }
        #expect(!drive.read)
    }

    @Test func replacingSavesTheCleanedVersionThenDeletesEveryEarlierOne() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-original", "v-older"])
        let cleaned = try await Self.clean(drive, .replace)
        Self.expectCleaned(drive.made)
        let uploads = await drive.writer.uploads
        #expect(uploads.count == 1)
        #expect(uploads.first?.replacing == "photo")
        #expect(uploads.first?.startedFrom == "v-original")
        #expect(drive.discarded.sorted() == ["v-older", "v-original"])
        #expect(drive.versions == ["ver-1"])
        #expect(cleaned.item.id == "photo")
        #expect(cleaned.versionId == "ver-1")
    }

    @Test func aReplacementWhoseVersionCanNotBeToldDeletesNothing() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["v-theirs", "v-clean", "v-original"],
                                         mints: false)
        await #expect(throws: ImageConvertRefused(ImageClean.unknownVersionWords("quadrants.jpg"))) { _ = try await Self.clean(drive, .replace) }
        #expect(drive.discarded.isEmpty)
    }

    @Test func theListDeletedFromMustNameTheCleanedVersionCurrent() async throws {
        // Someone else saved twice on top: deleting from this list would lose their first save.
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants,
                                         versions: ["v-theirs-2", "v-theirs-1", "ver-1", "v-original"])
        await #expect(throws: ImageConvertRefused(ImageClean.purgeWords("quadrants.jpg"))) { _ = try await Self.clean(drive, .replace) }
        #expect(drive.discarded.isEmpty)
    }

    @Test func anEarlierVersionThatWillNotGoStopsItSoNothingIsShared() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-original"])
        drive.stuck = ["v-original"]
        await #expect(throws: ImageConvertRefused(ImageClean.purgeWords("quadrants.jpg"))) { _ = try await Self.clean(drive, .replace) }
    }

    @Test func deletingStopsAtTheFirstVersionTheServerRefusesAsStale() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants,
                                         versions: ["ver-1", "v-a", "v-b", "v-c"])
        // Between the first deletion and the second, another device saves: theirs is current.
        var deletions = 0
        drive.onDiscard = {
            deletions += 1
            if deletions == 2 { drive.versions.insert("v-theirs", at: 0) }
        }
        await #expect(throws: ImageConvertRefused(ImageClean.purgeWords("quadrants.jpg"))) { _ = try await Self.clean(drive, .replace) }
        // Each deletion was held to the cleaned version; the second was refused stale and nothing after it was asked.
        #expect(drive.namedCurrent.allSatisfy { $0 == "ver-1" })
        #expect(drive.discarded == ["v-a", "v-b"])
        #expect(drive.versions == ["v-theirs", "ver-1", "v-b", "v-c"])
    }

    @Test func aServerFromBeforeHeldDeletesDeletesNothingSharesNothingAndSaysWhy() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-a", "v-b"])
        drive.fromBefore = true
        await #expect(throws: ImageConvertRefused(ImageClean.purgeUnsupportedWords("quadrants.jpg"))) {
            _ = try await Self.clean(drive, .replace)
        }
        #expect(drive.discarded == ["v-a"])
        #expect(drive.versions == ["ver-1", "v-a", "v-b"])
    }

    @Test func aDeleteThatLandedButLostItsAnswerCountsOnceTheHistoryShowsItGone() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-a", "v-b"])
        drive.loseAnswer = ["v-a"]
        let cleaned = try await Self.clean(drive, .replace)
        #expect(cleaned.versionId == "ver-1")
        #expect(drive.versions == ["ver-1"])
    }

    @Test func aSheetClosedWhileItDeletesStopsBeforeTheNext() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-original", "v-older"])
        drive.onDiscard = { withUnsafeCurrentTask { $0?.cancel() } }
        let work = Task { try await Self.clean(drive, .replace) }
        await #expect(throws: CancellationError.self) { _ = try await work.value }
        #expect(drive.discarded.count == 1)
    }

    /*
     * Closed while the bytes go up, past the save path's last check of the task: the completion is never sent, so no
     * replacement becomes current (and no copy lands) after the sheet has gone. The reservation goes instead.
     */
    @Test(arguments: [ImageClean.Mode.replace, .copy])
    func aSheetClosedWhileItUploadsSendsNoCompletion(_ mode: ImageClean.Mode) async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants)
        await drive.writer.set(uploading: { withUnsafeCurrentTask { $0?.cancel() } })
        let work = Task { try await Self.clean(drive, mode) }
        await #expect(throws: (any Error).self) { _ = try await work.value }
        let finished = await drive.writer.finished
        let aborted = await drive.writer.aborted
        #expect(finished.isEmpty)
        #expect(aborted.contains("up-1"))
        #expect(drive.discarded.isEmpty)
    }

    @Test func someoneElsesVersionSinceReplacesNothingAndDeletesNothing() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["v-theirs", "v-original"])
        await drive.writer.answer { _ in throw SaveStale(currentVersionId: "v-theirs") }
        await #expect(throws: ImageConvertRefused(ImageClean.staleWords("quadrants.jpg"))) { _ = try await Self.clean(drive, .replace) }
        #expect(drive.discarded.isEmpty)
    }

    @Test func theQuestionNamesWhoCouldAlreadyHaveIt() {
        #expect(ImageClean.alreadyOpened([], linked: false) == "")
        #expect(ImageClean.alreadyOpened(["Sam Okafor"], linked: false) == "Sam Okafor could already have opened or kept it.")
        #expect(ImageClean.alreadyOpened(["Priya Nair"], linked: true) == "Priya Nair and anyone with a link could already have opened or kept it.")
        #expect(ImageClean.alreadyOpened(["A", "B", "C", "D"], linked: false) == "A, B and 2 others could already have opened or kept it.")
    }
}
