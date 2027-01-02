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
        /* What each delete of the history was held to, and whether one is refused for good. */
        var namedCurrent: [String] = []
        var stuck = false
        /* A server from before that delete: its route answers 501. */
        var fromBefore = false
        /* The delete lands, its answer lost on the way back. */
        var losesAnswer = false
        var changes = 1
        /* The list of versions gives no count: no answer, or a server that doesn't say one. */
        var uncounted: Uncounted?
        enum Uncounted: CaseIterable { case noAnswer, notTold, unsaid }
        /* What the cleaning made, as it went to the save path; whether the file's bytes were read at all. */
        var made: Data?
        var read = false
        var cancelBeforeSave = false
        /* Each act's family check, and what it throws; the copies asked to be removed ("<copy>/<version>"), and what became of them. */
        var mayShareAsked = 0
        var refusesSharing: (any Error)?
        /* The ask it is refused from (1: the first). */
        var refusesFrom = 1
        var removalsAsked: [String] = []
        var removal: CopyRemoval = .gone
        let rows = journal()
        var onDiscard: (() -> Void)?
        /* Versions this person may not delete. */
        var others: Set<String> = []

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
        func requireMayShare(_ item: Opened) async throws {
            mayShareAsked += 1
            if let refusesSharing, mayShareAsked >= refusesFrom { throw refusesSharing }
        }
        /* The item under the key the family has now, once it was re-keyed meanwhile. */
        var reopened: Opened?
        func openedToShare(_ item: Opened) async throws -> Opened {
            try await requireMayShare(item)
            return reopened ?? item
        }
        func removeCopy(_ copy: Opened, whileOnly versionId: String, savedInto folder: String) async -> CopyRemoval {
            removalsAsked.append("\(copy.id)/\(versionId)")
            #expect(folder == self.folder.id)
            return removal
        }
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
            // What it saves is one more change of the file.
            changes += 1
            return try await SaveRun.start(writer: writer, targets: targets, results: results, journal: rows)
        }
        func versionsNow(of item: Opened) async throws -> FileVersions? {
            if uncounted == .noAnswer { throw DriveAPIError.transport("No answer.") }
            if uncounted == .notTold { return nil }
            return FileVersions(versions: versions.enumerated().map { index, id in
                VersionListView(id: id, objectId: "o-\(id)", contentKeyEnvelope: "", status: "ready", contentSuite: 3, contentNonce: "",
                                plaintextSize: nil, ciphertextSize: nil, current: index == 0, supersededAt: index == 0 ? nil : "2026-12-01",
                                createdAt: "2026-12-01", mayDelete: !others.contains(id))
            }, whole: true, changes: uncounted == nil ? changes : nil)
        }
        /* As the server: all beneath the current version or none, held to the file's changes as they were read. */
        func history(of item: Opened) -> VersionHistory {
            VersionHistory(now: { [self] in HistoryTop(currentVersionId: versions.first, versionChanges: changes, alone: versions.count == 1) }, discard: { [self] current, read, _, allowed in
                onDiscard?()
                guard await allowed() else { throw FamilyWriteError.notOpen }
                namedCurrent.append(current)
                if fromBefore { throw HeldDeleteUnsupported() }
                guard versions.first == current, changes == read else { throw DriveAPIError.stale("Someone else saved a newer version.") }
                if !others.isDisjoint(with: versions) { throw DriveAPIError.forbidden("Only a manager can delete these.") }
                if stuck { throw DriveAPIError.server(500, "refused") }
                versions = [current]
                if losesAnswer { throw DriveAPIError.transport("No answer.") }
            })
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
        try await ImageClean.make(drive, item: drive.file, mode: mode, startedFrom: startedFrom, asked: drive.changes)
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
        #expect(drive.namedCurrent.isEmpty)
        #expect(cleaned.item.id != drive.file.id)
        // The version the grant is held to: the one this save minted.
        #expect(cleaned.versionId == "ver-1")
        #expect(try await cleaned.granting { _, _ in } == nil)
        #expect(await drive.writer.live.contains(cleaned.item.id))
        #expect(drive.removalsAsked.isEmpty)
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

    struct Refused: WordedError { var errorDescription: String? { "They can’t be shared with." } }

    /* What a grant came to, and what must become of the copy it was for. */
    enum Outcome: CaseIterable, Sendable { case refusedGone, refusedChanged, refusedLeft, unknown, unlisted, unrecorded, stopped, stoppedLeft }

    /*
     * The grant's outcome decides what becomes of the copy. Made (though the family's list or the settings note failed), or
     * maybe made (no definite answer): it stays. Refused or stopped first: it is asked to go, held to the version made, and
     * one someone changed, or that couldn't go, is said. Its run ended as it landed, so nothing deletes it by its id: a save
     * someone else made to it since would go with it. Fails if a copy that was or may have been shared is removed, one that
     * wasn't is left unsaid, or the run still owns it.
     */
    @Test(arguments: Outcome.allCases)
    func theGrantsOutcomeDecidesWhatBecomesOfTheCopy(_ outcome: Outcome) async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants)
        // Moved by someone before the save was answered: what is removed is named by the folder it was saved into (removeCopy).
        await drive.writer.set(landsIn: "elsewhere")
        let cleaned = try await Self.clean(drive, .copy)
        #expect(drive.rows.list().isEmpty, "its run still owns the copy")
        let name = "quadrants (cleaned).jpg"
        drive.removal = [.refusedChanged: .changed, .refusedLeft: .left, .stoppedLeft: .left][outcome] ?? .gone
        let work = Task { () async throws -> FamilySharesUnlisted? in
            if outcome == .stopped || outcome == .stoppedLeft { withUnsafeCurrentTask { $0?.cancel() } }
            return try await cleaned.granting { _, _ in
                switch outcome {
                case .refusedGone, .refusedChanged, .refusedLeft: throw Refused()
                case .unknown: throw GrantUnknown(reason: DriveAPIError.transport("lost"))
                case .unlisted: throw FamilySharesUnlisted()
                case .unrecorded: throw GrantUnrecorded(granted: 1, reason: "")
                case .stopped, .stoppedLeft: Issue.record("granted after a stop")
                }
            }
        }
        var said: String?
        var unlisted: FamilySharesUnlisted?
        do { unlisted = try await work.value } catch { said = ErrorWords.say(error) }
        #expect((unlisted != nil) == (outcome == .unlisted))
        switch outcome {
        case .refusedGone: #expect(said == "They can’t be shared with.")
        case .refusedChanged: #expect(said == "They can’t be shared with. “\(name)” was changed or shared meanwhile, so it was kept.")
        case .refusedLeft: #expect(said == "They can’t be shared with. “\(name)” is still in the folder.")
        case .unknown: #expect(said == "“\(name)” may have been shared, so it was kept. Check who can open it.")
        case .unrecorded: #expect(said != nil)
        case .unlisted, .stopped: #expect(said == nil)
        case .stoppedLeft: #expect(said == "“\(name)” is still in the folder.")
        }
        let goes = [.refusedGone, .refusedChanged, .refusedLeft, .stopped, .stoppedLeft].contains(outcome)
        #expect(drive.removalsAsked == (goes ? ["\(cleaned.item.id)/\(cleaned.versionId)"] : []))
        #expect(await drive.writer.purged.isEmpty)
        #expect(await drive.writer.trashed.isEmpty)
    }

    /*
     * The copy landed but its run's record couldn't be let go of (a full disk): it is never shared, or the next launch's
     * recovery could delete what someone was given, and it goes by its version as a refused one does, never by its id. Fails
     * if it is shared all the same, or left there unsaid.
     */
    @Test(arguments: [CopyRemoval.gone, .changed, .left])
    func aCopyWhoseRecordCantBeLetGoOfIsNeverShared(_ removal: CopyRemoval) async throws {
        struct Full: Error {}
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants)
        drive.removal = removal
        // Retiring writes the row away, or marks it done.
        drive.rows.fault = { rows in if rows.isEmpty || rows.contains(where: { $0.done == true }) { throw Full() } }
        var granted = false
        do {
            _ = try await ImageClean.act(drive, item: drive.file, mode: .copy, before: {}) { _, _, _ in granted = true }
            Issue.record("shared")
        } catch {
            let name = try #require(await drive.writer.uploads.first?.name)
            let left = [CopyRemoval.changed: " “\(name)” was changed or shared meanwhile, so it was kept.",
                        .left: " “\(name)” is still in the folder."][removal] ?? ""
            #expect(ErrorWords.say(error) == toolFailedMessage() + left)
        }
        #expect(!granted)
        #expect(drive.removalsAsked.count == 1)
        #expect(await drive.writer.purged.isEmpty)
        #expect(await drive.writer.trashed.isEmpty)
    }

    /* A replaced original is no copy: a grant refused, or not answered, removes nothing and is said in its own words. */
    @Test func aReplacedOriginalIsNeverRemovedOverItsGrant() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-original"])
        let cleaned = try await Self.clean(drive, .replace)
        await #expect(throws: Refused.self) { _ = try await cleaned.granting { _, _ in throw Refused() } }
        await #expect(throws: DriveAPIError.self) { _ = try await cleaned.granting { _, _ in throw GrantUnknown(reason: DriveAPIError.transport("lost")) } }
        #expect(drive.removalsAsked.isEmpty)
    }

    /*
     * The account turned out changed once the photo was cleaned: Review opens as for any share. A copy still there is said,
     * and an original already replaced is what the next try shares. Fails if Review isn't offered, or the photo is cleaned
     * and its version deleted a second time.
     */
    @Test(arguments: [CopyRemoval.gone, .left])
    func aChangedAccountMetOnTheWayGoesToReviewWithWhatIsLeft(_ removal: CopyRemoval) async throws {
        let change = AccountChange(contactId: "maya", name: "Maya Lind", email: "maya@example.com")
        func met(_ drive: FakeDrive, _ mode: ImageClean.Mode) async throws -> (change: AccountChange, copy: String?, replaced: ImageClean.Replaced?) {
            do {
                _ = try await ImageClean.act(drive, item: drive.file, mode: mode, asked: drive.changes, before: {}) { _, _, _ in throw AccountChangedError(change: change) }
            } catch { return try #require(ImageClean.changedAccount(error)) }
            throw Refused()
        }
        let copying = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants)
        copying.removal = removal
        let copied = try await met(copying, .copy)
        #expect(copied.change == change && copied.replaced == nil)
        #expect(copied.copy == (removal == .left ? "“quadrants (cleaned).jpg” is still in the folder." : nil))

        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-original"])
        let first = try await met(drive, .replace)
        let replaced = try #require(first.replaced)
        #expect(first.copy == nil)
        let (saves, deleted) = (await drive.writer.uploads.count, drive.namedCurrent)
        var granted: [String] = []
        let made = try await ImageClean.act(drive, item: drive.file, mode: .replace, replaced: replaced, before: {}) { _, item, version in granted.append("\(item.id)/\(version)") }
        #expect(granted == ["\(replaced.item.id)/\(replaced.versionId)"] && made.item == replaced.item)
        #expect(await drive.writer.uploads.count == saves)
        #expect(drive.namedCurrent == deleted && drive.removalsAsked.isEmpty)
        // Opened again under the folder's new key: shared as that, at the version it was replaced with.
        drive.reopened = await FakeDrive.make(file: Self.photo("again.jpg"), bytes: Self.quadrants).file
        let again = try await ImageClean.act(drive, item: drive.file, mode: .replace, replaced: replaced, before: {}) { _, item, version in granted.append("\(item.name)/\(version)") }
        #expect(granted.last == "again.jpg/\(replaced.versionId)" && again.item.name == "again.jpg")
        drive.reopened = nil
        // Changed once more: it still goes to the one replaced.
        do {
            _ = try await ImageClean.act(drive, item: drive.file, mode: .replace, replaced: replaced, before: {}) { _, _, _ in throw AccountChangedError(change: change) }
            Issue.record("shared")
        } catch { #expect(ImageClean.changedAccount(error)?.replaced == replaced) }
        #expect(ImageClean.changedAccount(Refused()) == nil)
        // Nobody is looked up for a share the family stopped allowing during Review.
        drive.refusesSharing = Refused()
        await #expect(throws: Refused.self) {
            _ = try await ImageClean.act(drive, item: drive.file, mode: .replace, replaced: replaced, before: { Issue.record("looked up") }) { _, _, _ in }
        }
    }

    /*
     * The option on for `photo.jpg` of a generic type, and the file renamed `photo` under the open sheet: its name was the
     * only sign of what it is. Share and New link both stop before anyone is looked up or anything is read, say that it
     * can't be cleaned now, and hand back the file as it is; so does one whose bytes went missing. Fails if the original
     * goes out instead, or a copy of something that can't be cleaned is tried.
     */
    @Test(arguments: [ImageClean.Mode.copy, .replace], ["share", "link"])
    func aPhotoThatStopsBeingOneUnderTheOpenSheetStopsTheAct(_ mode: ImageClean.Mode, _ kind: String) async throws {
        let generic = "application/octet-stream"
        let open = Self.photo("photo.jpg", mime: generic)
        #expect(ImageClean.choice(open, on: true, mode: mode, mayReplace: true) == (mode == .copy ? .copy : .replace))
        for now in [Self.photo("photo", mime: generic), Self.photo("photo.jpg", mime: generic, missing: true)] {
            let drive = await FakeDrive.make(file: now, bytes: Self.quadrants, versions: ["v-original"])
            var (lookedUp, granted) = (false, false)
            do {
                _ = try await ImageClean.act(drive, item: open, mode: mode, before: { lookedUp = kind == "share" }) { _, _, _ in granted = true }
                Issue.record("not stopped")
            } catch {
                #expect(ErrorWords.say(error) == "Nothing was shared: “\(now.name)” can’t be cleaned now. Turn the option off to share it with its details.")
                #expect((error as? ImageClean.Changed)?.now.name == now.name)
            }
            #expect(!lookedUp && !granted && !drive.read)
            #expect(await drive.writer.uploads.isEmpty)
            #expect(drive.namedCurrent.isEmpty)
            // The sheet goes on with the file as it is, the option still on: never the plain route.
            #expect(ImageClean.choice(now, on: true, mode: mode, mayReplace: true) == .copy)
        }
    }

    /*
     * Whether this account may still share is asked first of all, in both modes: refused, nobody is looked up and nothing is
     * made, replaced or deleted. Fails if it is asked only where the share is made, the original already gone.
     */
    @Test(arguments: [ImageClean.Mode.copy, .replace])
    func anActThatMayNoLongerShareMakesAndDeletesNothing(_ mode: ImageClean.Mode) async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-original"])
        drive.refusesSharing = Refused()
        var reached = false
        await #expect(throws: Refused.self) {
            _ = try await ImageClean.act(drive, item: drive.file, mode: mode, before: { reached = true }) { _, _, _ in reached = true }
        }
        #expect(!reached && !drive.read)
        #expect(await drive.writer.uploads.isEmpty)
        #expect(drive.namedCurrent.isEmpty)
    }

    /*
     * A manager turns Sharing off while the cleaned version uploads: it is asked again before the earlier versions go, so the
     * cleaned one stays, the original with it, and nothing is shared. Fails if what was allowed at the start is enough: the
     * original would be gone for good, for a share the server then refuses.
     */
    @Test func nothingIsDeletedOnceSharingIsTurnedOffWhileItUploads() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-original"])
        (drive.refusesSharing, drive.refusesFrom) = (Refused(), 2)
        var granted = false
        await #expect(throws: Refused.self) { _ = try await ImageClean.act(drive, item: drive.file, mode: .replace, asked: drive.changes, before: {}) { _, _, _ in granted = true } }
        #expect(await drive.writer.uploads.count == 1)
        #expect(drive.namedCurrent.isEmpty && drive.versions == ["ver-1", "v-original"])
        #expect(!granted && drive.removalsAsked.isEmpty)
    }

    /* Someone looked up whose account changed, or a stop by then, stops it there too: nothing is made. */
    @Test func nothingIsMadeOnceTheLookUpFailsOrTheSheetIsClosed() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants)
        await #expect(throws: Refused.self) { _ = try await ImageClean.act(drive, item: drive.file, mode: .copy, before: { throw Refused() }) { _, _, _ in } }
        let work = Task {
            _ = try await ImageClean.act(drive, item: drive.file, mode: .copy, before: { withUnsafeCurrentTask { $0?.cancel() } }) { _, _, _ in }
        }
        await #expect(throws: CancellationError.self) { try await work.value }
        #expect(!drive.read)
        #expect(await drive.writer.uploads.isEmpty)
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
        #expect(drive.namedCurrent.isEmpty)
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
        #expect(drive.namedCurrent.isEmpty)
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
        #expect(cleaned.item.id != drive.file.id)
    }

    @Test func whatIsReadIsTheVersionTheSheetOpenedNeverOneSeenSince() async throws {
        // Another device's save, listed now: never read, never saved over, nothing deleted.
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg", version: "v-theirs"), bytes: Self.quadrants,
                                         versions: ["v-theirs", "v-original"])
        await #expect(throws: ImageConvertRefused(ImageClean.staleWords("quadrants.jpg"))) { _ = try await Self.clean(drive, .replace) }
        #expect(!drive.read)
        #expect(await drive.writer.uploads.isEmpty)
        #expect(drive.namedCurrent.isEmpty)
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
        #expect(drive.namedCurrent == ["ver-1"])
        #expect(drive.versions == ["ver-1"])
        #expect(cleaned.item.id == "photo")
        #expect(cleaned.versionId == "ver-1")
    }

    /* A member who doesn't manage the family, over a version somebody else wrote. Fails if anything is read or saved before the refusal. */
    @Test func anOriginalThisPersonCannotDeleteIsNeverReplaced() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["v-original", "v-older"])
        drive.others = ["v-older"]
        await #expect(throws: ImageConvertRefused(ImageClean.notYoursToReplaceWords("quadrants.jpg"))) { _ = try await Self.clean(drive, .replace) }
        #expect(!drive.read && drive.namedCurrent.isEmpty)
        // A cleaned copy beside it is still theirs to make.
        _ = try await Self.clean(drive, .copy)
        #expect(drive.read)
    }

    @Test func aReplacementWhoseVersionCanNotBeToldDeletesNothing() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["v-theirs", "v-clean", "v-original"],
                                         mints: false)
        await #expect(throws: ImageConvertRefused(ImageClean.unknownVersionWords("quadrants.jpg"))) { _ = try await Self.clean(drive, .replace) }
        #expect(drive.namedCurrent.isEmpty)
    }

    @Test func theListDeletedFromMustNameTheCleanedVersionCurrent() async throws {
        // Someone else saved twice on top: deleting from this list would lose their first save.
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants,
                                         versions: ["v-theirs-2", "v-theirs-1", "ver-1", "v-original"])
        await #expect(throws: ImageConvertRefused(ImageClean.purgeWords("quadrants.jpg"))) { _ = try await Self.clean(drive, .replace) }
        #expect(drive.namedCurrent.isEmpty)
    }

    @Test func anEarlierVersionThatWillNotGoStopsItSoNothingIsShared() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-original"])
        drive.stuck = true
        await #expect(throws: ImageConvertRefused(ImageClean.purgeWords("quadrants.jpg"))) { _ = try await Self.clean(drive, .replace) }
    }

    /* Another device saves between the look and the delete. Fails if any version goes, or the delete is sent again under what is there by then. */
    @Test func aSaveSinceTheLookLeavesEveryVersion() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-a", "v-b"])
        drive.onDiscard = {
            drive.versions.insert("v-theirs", at: 0)
            drive.changes += 1
        }
        await #expect(throws: ImageConvertRefused(ImageClean.purgeWords("quadrants.jpg"))) { _ = try await Self.clean(drive, .replace) }
        #expect(drive.namedCurrent == ["ver-1"])
        #expect(drive.versions == ["v-theirs", "ver-1", "v-a", "v-b"])
    }

    /*
     * A yes is for the photo as it was when it was asked for: with a change before the cleaning began nothing is read or saved, with
     * one while it went nothing is deleted.
     */
    @Test func aReplacementIsHeldToItsQuestion() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["v-original", "v-older"])
        let asked = try await ImageClean.asks(drive, item: drive.file)
        #expect(asked.changes == drive.changes)
        (drive.versions, drive.changes) = (["v-original", "v-theirs", "v-older"], drive.changes + 2)
        await #expect(throws: ImageConvertRefused(ImageClean.staleWords("quadrants.jpg"))) {
            _ = try await ImageClean.act(drive, item: asked.item, mode: .replace, asked: asked.changes, before: {}) { _, _, _ in Issue.record("shared") }
        }
        #expect(!drive.read && drive.namedCurrent.isEmpty)

        let late = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-theirs", "v-original"])
        await late.writer.set(uploading: { late.changes += 2 })
        await #expect(throws: ImageConvertRefused(ImageClean.purgeWords("quadrants.jpg"))) { _ = try await Self.clean(late, .replace) }
        #expect(late.namedCurrent.isEmpty && late.versions == ["ver-1", "v-theirs", "v-original"])
    }

    /*
     * No count, no replacement: the question opens without one, and even answered nothing is read, saved or deleted. Asked again it has
     * the count of then. Fails if a missing count passes for one that hasn't changed.
     */
    @Test(arguments: FakeDrive.Uncounted.allCases) func withoutACountNothingIsReplaced(_ why: FakeDrive.Uncounted) async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["v-original", "v-older"])
        drive.uncounted = why
        let asked = try await ImageClean.asks(drive, item: drive.file)
        #expect(asked.changes == nil)
        await #expect(throws: ImageConvertRefused(ImageClean.uncounted)) {
            _ = try await ImageClean.act(drive, item: asked.item, mode: .replace, asked: asked.changes, before: {}) { _, _, _ in Issue.record("shared") }
        }
        #expect(!drive.read && drive.namedCurrent.isEmpty)
        #expect(await drive.writer.uploads.isEmpty)
        drive.uncounted = nil
        #expect(try await ImageClean.asks(drive, item: drive.file).changes == drive.changes)
    }

    /* Not every version is this person's to delete. Fails if they are asked about a deletion that can't be. */
    @Test func nobodyIsAskedToDeleteWhatTheyCannot() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["v-original", "v-older"])
        drive.others = ["v-older"]
        await #expect(throws: ImageConvertRefused(ImageClean.notYoursToReplaceWords("quadrants.jpg"))) { _ = try await ImageClean.asks(drive, item: drive.file) }
    }

    /* A manager stopped being one, or somebody else saved below, since the question. Fails if some go, or the person is sent to Versions, where they can't delete them either. */
    @Test func somebodyElsesVersionAmongThemLeavesEveryVersion() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-a", "v-b"])
        drive.onDiscard = { drive.others = ["v-b"] }
        await #expect(throws: ImageConvertRefused(ImageClean.purgeNotYoursWords("quadrants.jpg"))) { _ = try await Self.clean(drive, .replace) }
        #expect(drive.versions == ["ver-1", "v-a", "v-b"])
    }

    @Test func aServerFromBeforeDeletesNothingSharesNothingAndSaysWhy() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-a", "v-b"])
        drive.fromBefore = true
        await #expect(throws: ImageConvertRefused(ImageClean.purgeUnsupportedWords("quadrants.jpg"))) {
            _ = try await Self.clean(drive, .replace)
        }
        #expect(drive.versions == ["ver-1", "v-a", "v-b"])
    }

    @Test func aDeleteThatLandedButLostItsAnswerCountsOnceTheHistoryShowsThemGone() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-a", "v-b"])
        drive.losesAnswer = true
        let cleaned = try await Self.clean(drive, .replace)
        #expect(cleaned.versionId == "ver-1")
        #expect(drive.versions == ["ver-1"] && drive.namedCurrent == ["ver-1"])
    }

    /* Closed as the delete waits to go. Fails if it is asked only before that whether the sheet is still open. */
    @Test func aSheetClosedBeforeTheDeleteGoesDeletesNothing() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["ver-1", "v-original", "v-older"])
        drive.onDiscard = { withUnsafeCurrentTask { $0?.cancel() } }
        let work = Task { try await Self.clean(drive, .replace) }
        await #expect(throws: CancellationError.self) { _ = try await work.value }
        #expect(drive.namedCurrent.isEmpty && drive.versions.count == 3)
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
        #expect(drive.namedCurrent.isEmpty)
    }

    @Test func someoneElsesVersionSinceReplacesNothingAndDeletesNothing() async throws {
        let drive = await FakeDrive.make(file: Self.photo("quadrants.jpg"), bytes: Self.quadrants, versions: ["v-theirs", "v-original"])
        await drive.writer.answer { _ in throw SaveStale(currentVersionId: "v-theirs") }
        await #expect(throws: ImageConvertRefused(ImageClean.staleWords("quadrants.jpg"))) { _ = try await Self.clean(drive, .replace) }
        #expect(drive.namedCurrent.isEmpty)
    }

    /*
     * On for a photo whose folder has since stopped taking copies (a family folder's key change, read-only): what is shared
     * stays a cleaned copy, which the save path then refuses. Fails if the choice falls back to off: the original, with
     * its location, would be what is shared.
     */
    @Test func aChoiceMadeNeverFallsBackToTheOriginal() {
        let (jpeg, heic) = (Self.photo("a.jpg"), Self.photo("a.heic"))
        #expect(ImageClean.choice(jpeg, on: true, mode: .copy, mayReplace: false) == .copy)
        #expect(ImageClean.choice(jpeg, on: true, mode: .replace, mayReplace: false) == .copy)
        #expect(ImageClean.choice(jpeg, on: true, mode: .replace, mayReplace: true) == .replace)
        #expect(ImageClean.choice(heic, on: true, mode: .replace, mayReplace: true) == .copy)
        #expect(ImageClean.choice(jpeg, on: false, mode: .replace, mayReplace: true) == .off)
        // Not a photo any more: asked for all the same, for the act to refuse (aPhotoThatStopsBeingOneUnderTheOpenSheetStopsTheAct).
        #expect(ImageClean.choice(Self.photo("a.txt"), on: true, mode: .replace, mayReplace: true) == .copy)
    }

    @Test func theQuestionNamesWhoCouldAlreadyHaveIt() {
        #expect(ImageClean.alreadyOpened([], linked: false) == "")
        #expect(ImageClean.alreadyOpened(["Sam Okafor"], linked: false) == "Sam Okafor could already have opened or kept it.")
        #expect(ImageClean.alreadyOpened(["Priya Nair"], linked: true) == "Priya Nair and anyone with a link could already have opened or kept it.")
        #expect(ImageClean.alreadyOpened(["A", "B", "C", "D"], linked: false) == "A, B and 2 others could already have opened or kept it.")
    }
}
