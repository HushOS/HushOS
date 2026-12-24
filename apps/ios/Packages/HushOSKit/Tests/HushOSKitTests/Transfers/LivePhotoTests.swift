import Foundation
import HushOSCore
import Photos
import Testing
@testable import HushOSKit

/*
 * A Live Photo's picture and video (LivePhoto.swift): one name, one answer to "already here", and both live or neither, but
 * for a video that can never be sent, which doesn't keep its picture out.
 */
struct LivePhotoTests {
    @Test func theVideoTakesItsPicturesNameAndAsksWithIt() {
        // Only the picture's name is free, then only the video's: one question each, never one half renamed alone.
        var taken = ["IMG_1.mov", "IMG_2.HEIC"]
        let placed = UploadNames.place([("IMG_1.HEIC", true), ("IMG_2.HEIC", true), ("IMG_3.HEIC", true), ("IMG_3.JPG", true)], existingFiles: taken, taken: &taken)
        #expect(placed == [.clash, .clash, .free("IMG_3.HEIC"), .free("IMG_3 (2).JPG")])
        #expect(taken.suffix(4) == ["IMG_3.HEIC", "IMG_3.mov", "IMG_3 (2).JPG", "IMG_3 (2).mov"])
        // Keep both: "(2)" is free for the picture but not for its video.
        #expect(UploadNames.freeName("IMG_1.HEIC", live: true, among: ["IMG_1.HEIC", "img_1 (2).MOV"]) == "IMG_1 (3).HEIC")
    }

    /* Asked about for its picture, it still brings its video under that name if the answer is Replace: no other pick may take it, in either order. */
    @Test func whatALivePhotoThatIsAskedAboutWouldAddIsHeldForIt() {
        for (picks, expected) in [
            ([("IMG_1.HEIC", true), ("IMG_1.JPG", true)], [UploadNames.Placement.clash, .free("IMG_1 (2).JPG")]),
            ([("IMG_1.JPG", true), ("IMG_1.HEIC", true)], [.free("IMG_1 (2).JPG"), .clash]),
        ] {
            var taken = ["IMG_1.HEIC"]
            #expect(UploadNames.place(picks, existingFiles: taken, taken: &taken) == expected)
        }
    }

    /* A Cancel takes both off the queue at once, or the app ending right after leaves half a photo that goes on alone. A landed half stays. */
    @Test func aHalfTakenOffTheQueueTakesTheOtherWithIt() {
        struct Queued: QueuedHalf { let id = UUID(); var half: PhotoHalf?; var hasLanded = false }
        let halves = PhotoHalf.both(), others = PhotoHalf.both()
        let picture = Queued(half: halves.picture), video = Queued(half: halves.video), plain = Queued(), other = Queued(half: others.video)
        for half in [picture, video] {
            var queue = [picture, plain, video, other]
            #expect(Set(LivePhoto.takeOut(half.id, of: &queue).map(\.id)) == [picture.id, video.id])
            #expect(queue.map(\.id) == [plain.id, other.id])
        }
        var queue = [Queued(half: halves.picture, hasLanded: true), video, plain]
        #expect(LivePhoto.takeOut(video.id, of: &queue).map(\.id) == [video.id] && queue.count == 2)
        #expect(LivePhoto.takeOut(plain.id, of: &queue).count == 1 && queue.count == 1)
    }

    /* On a full phone the queue can't be written until the files are gone, and the server may never answer: by then both must be over here, on disk too. */
    @MainActor @Test func aCancelIsOverOnThePhoneBeforeTheServerIsTold() async {
        for full in [true, false] {
            var log: [String] = [], onDisk = false
            await LivePhoto.giveUp(["picture", "video"], save: {
                let room = !full || log.filter { $0.hasPrefix("ended") }.count == 2
                if room { onDisk = true }
                return room
            }, endHere: { log.append("ended " + $0) }, tellServer: { log.append("told " + $0 + (onDisk ? "" : ", still in the queue")) })
            #expect(log == ["ended picture", "ended video", "told picture", "told video"])
        }
    }

    /* The folder and the file it was to replace are gone: a new file in My files, never a version of what isn't there, which is refused for ever. */
    @Test func aPhotoWhoseFolderIsGoneGoesIntoMyFilesAsANewOne() {
        let family = FamilyUpload.Family(groupId: "g", workspaceId: "w")
        let picture = UploadGoal(folderId: "gone", family: family, name: "IMG_1.HEIC", replacingId: "p", replacingVersionId: "p1")
        let video = UploadGoal(folderId: "gone", family: family, name: "IMG_1.mov", replacingId: "v", replacingVersionId: "v1")
        #expect(FolderGone.inFiles([picture, video], root: "root", among: ["IMG_1.mov"])
            == [UploadGoal(folderId: "root", name: "IMG_1 (2).HEIC"), UploadGoal(folderId: "root", name: "IMG_1 (2).mov")])
        #expect(FolderGone.inFiles([video], root: "root", among: []) == [UploadGoal(folderId: "root", name: "IMG_1.mov")])
    }

    @Test func thePictureWaitsForAVideoThatCanStillGoAndTheVideoForThePicture() {
        for stage in [QueuedUpload.Stage.waiting, .sending, .failed] {
            #expect(!LivePhoto.mayFinish(.picture, other: stage) && !LivePhoto.mayFinish(.video, other: stage))
        }
        // Both sent: exactly one of them goes first, or they would wait for each other for ever.
        #expect(LivePhoto.mayFinish(.picture, other: .finishing) && !LivePhoto.mayFinish(.video, other: .finishing))
        #expect(LivePhoto.mayFinish(.video, other: nil) && LivePhoto.mayFinish(.picture, other: nil))
    }

    @Test func onlyAVideoThatCanNeverBeSentIsLeftBehind() throws {
        let gone = FileManager.default.temporaryDirectory.appendingPathComponent("gone-" + UUID().uuidString)
        let unreadable = try #require(throws: (any Error).self) { try FileHandle(forReadingFrom: gone) }
        for error in [unreadable, DriveAPIError.server(413, DriveAPIError.fileTooLarge), PHPhotosError(.missingResource)] as [any Error] {
            #expect(LivePhoto.isLost(error), "\(error) would keep the picture out for good")
        }
        // No network, a full drive, a full phone, a locked one, signed out, a signature that didn't fit, a key change, an app too old, a pause, access gone, a check of the folder, a
        // video still in iCloud, and an answer nobody thought of: these pass, or stop the picture as much.
        let passing: [Error] = [
            DriveAPIError.transport("offline"), DriveAPIError.server(503, "busy"), DriveAPIError.server(402, "full"), DriveAPIError.server(413, "full"),
            CocoaError(.fileWriteOutOfSpace), CocoaError(.fileReadNoPermission), DriveAPIError.notAuthenticated(), DriveAPIError.server(409, KeyChangeWait.versionMoved),
            DriveAPIError.server(426, "Update the app."), DriveAPIError.server(400, "This change was not signed by your keys."), DriveAPIError.server(422, "No."), PHPhotosError(.networkError), PHPhotosError(.networkAccessRequired), DriveAPIError.server(409, KeyChangeWait.gaveUp), DriveAPIError.held("Paused."),
            DriveAPIError.forbidden("No."), DriveAPIError.trashed("Gone."), UploadSetback.unsureWords, FolderGone(), GuardError.late, CancellationError(),
        ]
        for error in passing { #expect(!LivePhoto.isLost(error), "\(error) would cost the photo its video") }
    }

    /* The picture's place was taken out in Photos' picker: the video beside it must not bring it. */
    @Test func aVideoNeverPutsBackAPlaceItsPictureLost() async throws {
        let placed = Checkout.file("e2e/fixtures/images/edit/details/camera.jpg"), bare = Checkout.file("e2e/fixtures/images/plain.jpg")
        let withPlace = Checkout.file("e2e/fixtures/media/clip.mov"), without = Checkout.file("e2e/fixtures/media/clip.mp4")
        let broken = FileManager.default.temporaryDirectory.appendingPathComponent("broken-\(UUID().uuidString).mov")
        try Data("not a video".utf8).write(to: broken)
        defer { try? FileManager.default.removeItem(at: broken) }
        #expect(await LivePhoto.videoMayGo(withPlace, with: placed))
        #expect(await !LivePhoto.videoMayGo(withPlace, with: bare))
        #expect(await LivePhoto.videoMayGo(without, with: bare), "a Live Photo that never had a place keeps its video")
        #expect(await !LivePhoto.videoMayGo(broken, with: bare))
    }
}
