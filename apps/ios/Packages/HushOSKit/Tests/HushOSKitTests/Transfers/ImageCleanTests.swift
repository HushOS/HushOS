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
        /* What the cleaning made, as it went to the save path. */
        var made: Data?
        var cancelBeforeSave = false

        init(file: Opened, bytes: Data, versions: [String] = ["v-original"]) {
            self.file = file
            self.bytes = bytes
            self.versions = versions
        }

        func target(_ item: Opened) async throws -> (folder: Opened, file: Opened?) { (folder, file) }
        func clean(_ item: Opened, lease: ImagesPdf.Lease,
                   transform: @escaping @Sendable (Data, () throws -> Void) throws -> ImageConvert.Converted) async throws -> ImageConvert.Converted {
            let converted = try transform(bytes) {}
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
        func discard(_ version: VersionListView, of item: Opened) async throws {
            discarded.append(version.id)
            if stuck.contains(version.id) { throw DriveAPIError.server(500, "refused") }
            versions.removeAll { $0 == version.id }
        }
    }

    static func photo(_ name: String, mime: String? = nil, version: String = "v-original") -> Opened {
        let base = opened("photo", parent: "folder", version: version, name: name)
        return Opened(node: base.node, metadata: NodeMetadata(name: name, mime: mime, size: nil, modified: nil, attributes: [:]), nodeKey: nil)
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
        #expect(out.profile == CGColorSpace.displayP3 as String)
        #expect((out.width, out.height) == (48, 64))
        #expect(ImageConvertTests.near(out.at(4, 4), ImageConvertTests.blue))
    }

    @Test func theFixtureReallyCarriesWhatIsRemoved() {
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
        // A typed kind decides: a PDF named like a photo isn't offered.
        #expect(ImageClean.plan(Self.photo("looks-like.jpg", mime: "application/pdf")) == nil)
        #expect(ImageClean.plan(opened("Photos")) == nil)
    }

    @Test func theCopyIsNamedCleanedInItsCleanedFormatAsOnTheWeb() {
        #expect(ImageClean.cleanedName("IMG_0001.HEIC", format: .jpeg) == "IMG_0001 (cleaned).jpg")
        #expect(ImageClean.cleanedName("Beach.png", format: .png) == "Beach (cleaned).png")
        #expect(ImageClean.cleanedName(".hidden.jpeg", format: .jpeg) == ".hidden (cleaned).jpg")
        #expect(ImageClean.cleanedName("no-extension", format: .jpeg) == "no-extension (cleaned).jpg")
    }

    @Test func aCopyIsWhatIsSharedCleanedBesideTheOriginalWhichGetsNoVersion() async throws {
        let drive = FakeDrive(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants)
        let cleaned = try await ImageClean.make(drive, item: drive.file, mode: .copy)
        Self.expectCleaned(drive.made)
        let uploads = await drive.writer.uploads
        #expect(uploads.count == 1)
        #expect(uploads.first?.name == "quadrants (cleaned).jpg")
        #expect(uploads.first?.folder == "folder")
        // A new file: the original isn't replaced, and none of its versions go.
        #expect(uploads.first?.replacing == nil)
        #expect(drive.discarded.isEmpty)
        #expect(cleaned.item.id != drive.file.id)
        await cleaned.keep()
        #expect(await drive.writer.live.contains(cleaned.item.id))
    }

    @Test func aCopyThatIsNotSharedAfterAllIsDeletedAgain() async throws {
        let drive = FakeDrive(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants)
        let cleaned = try await ImageClean.make(drive, item: drive.file, mode: .copy)
        await cleaned.drop()
        let live = await drive.writer.live
        let purged = await drive.writer.purged
        let trashed = await drive.writer.trashed
        #expect(!live.contains(cleaned.item.id))
        #expect(purged.contains(cleaned.item.id) || trashed.contains(cleaned.item.id))
    }

    @Test func stoppedBeforeItIsSavedLeavesNothing() async throws {
        let drive = FakeDrive(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants)
        drive.cancelBeforeSave = true
        // Cancelled from inside its own task once cleaned, as closing the sheet cancels the sheet's task.
        let work = Task { try await ImageClean.make(drive, item: drive.file, mode: .copy) }
        await #expect(throws: CancellationError.self) { _ = try await work.value }
        #expect(await drive.writer.uploads.isEmpty)
        #expect(await drive.writer.live.isEmpty)
    }

    @Test func aHeicBecomesACleanedJpegCopyAndIsNeverReplaced() async throws {
        let heic = try ImageConvertTests.fixture("quadrants.heic")
        let drive = FakeDrive(file: Self.photo("quadrants.heic"), bytes: heic)
        await #expect(throws: (any Error).self) { _ = try await ImageClean.make(drive, item: drive.file, mode: .replace) }
        #expect(await drive.writer.uploads.isEmpty)
        let cleaned = try await ImageClean.make(drive, item: drive.file, mode: .copy)
        #expect(await drive.writer.uploads.first?.name == "quadrants (cleaned).jpg")
        let out = ImageConvertTests.Read(drive.made!)
        #expect(out.type == "public.jpeg")
        #expect(out.latitude == nil)
        await cleaned.keep()
    }

    @Test func replacingSavesTheCleanedVersionThenDeletesEveryEarlierOne() async throws {
        let drive = FakeDrive(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["v-clean", "v-original"])
        let cleaned = try await ImageClean.make(drive, item: drive.file, mode: .replace)
        Self.expectCleaned(drive.made)
        let uploads = await drive.writer.uploads
        #expect(uploads.count == 1)
        #expect(uploads.first?.replacing == "photo")
        #expect(uploads.first?.startedFrom == "v-original")
        #expect(drive.discarded == ["v-original"])
        #expect(drive.versions == ["v-clean"])
        #expect(cleaned.item.id == "photo")
    }

    @Test func anEarlierVersionThatWillNotGoStopsItSoNothingIsShared() async throws {
        let drive = FakeDrive(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["v-clean", "v-original"])
        drive.stuck = ["v-original"]
        await #expect(throws: ImageConvertRefused(ImageClean.purgeWords("quadrants.jpg"))) {
            _ = try await ImageClean.make(drive, item: drive.file, mode: .replace)
        }
    }

    @Test func someoneElsesVersionSinceReplacesNothingAndDeletesNothing() async throws {
        let drive = FakeDrive(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["v-theirs", "v-original"])
        await drive.writer.answer { _ in throw SaveStale(currentVersionId: "v-theirs") }
        await #expect(throws: ImageConvertRefused(ImageClean.staleWords("quadrants.jpg"))) {
            _ = try await ImageClean.make(drive, item: drive.file, mode: .replace)
        }
        #expect(drive.discarded.isEmpty)
    }

    @Test func theQuestionNamesWhoCouldAlreadyHaveIt() {
        #expect(ImageClean.alreadyOpened([], linked: false) == "")
        #expect(ImageClean.alreadyOpened(["Sam Okafor"], linked: false) == "Sam Okafor could already have opened or kept it.")
        #expect(ImageClean.alreadyOpened(["Priya Nair"], linked: true) == "Priya Nair and anyone with a link could already have opened or kept it.")
        #expect(ImageClean.alreadyOpened(["A", "B", "C", "D"], linked: false) == "A, B and 2 others could already have opened or kept it.")
    }
}
