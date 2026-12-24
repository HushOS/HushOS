import Foundation
import HushOSCore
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
        for error in [unreadable, DriveAPIError.server(400, "Bad size."), DriveAPIError.server(422, "No.")] {
            #expect(LivePhoto.isLost(error), "\(error) would keep the picture out for good")
        }
        // No network, a full drive, a full phone, signed out, a key change, a pause, access gone, a check of the folder: these pass, or stop the picture as much.
        let passing: [Error] = [
            DriveAPIError.transport("offline"), DriveAPIError.server(503, "busy"), DriveAPIError.server(402, "full"), DriveAPIError.server(413, "full"),
            CocoaError(.fileWriteOutOfSpace), DriveAPIError.notAuthenticated(), DriveAPIError.server(409, KeyChangeWait.gaveUp), DriveAPIError.held("Paused."),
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
