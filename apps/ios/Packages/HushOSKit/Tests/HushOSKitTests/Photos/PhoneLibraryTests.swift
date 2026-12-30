import Foundation
@testable import HushOSKit
import Photos
import Testing
import UniformTypeIdentifiers

/* Which files of a photo go up, by what Photos says of them (`Its`): the library itself is the phone's, and no test has one. */
struct PhoneLibraryTests {
    private func file(_ type: PHAssetResourceType, _ name: String, _ kind: UTType, _ size: UInt64 = 1) -> Its.File { Its.File(type: type, name: name, kind: kind, size: size) }
    private func listed(_ files: [Its.File], live: Bool = false) -> [String] {
        Its.photos("A/L0/001", files, live: live, taken: nil).map { one in
            let video = switch one.video { case .beside: " + video"; case .missing: " without its video"; case nil: "" }
            return "\(one.photo.id): \(one.name)\(one.edited ? " edited" : "")\(video)"
        }
    }

    /* Fails if an edited photo's original is left behind, if either has the other's name or bytes, or if a photo loses its plain id by an edit. */
    @Test func anEditedPhotoIsTwo() throws {
        let taken = file(.photo, "IMG_4021.HEIC", .heic, 7), edit = file(.fullSizePhoto, "FullSizeRender.jpg", .jpeg, 9), steps = file(.adjustmentData, "Adjustments.plist", .propertyList)
        #expect(listed([taken]) == ["A/L0/001: IMG_4021.HEIC"])
        #expect(listed([taken, steps, edit]) == ["A/L0/001 original: IMG_4021.HEIC", "A/L0/001: IMG_4021.JPEG edited"])
        #expect(Its.photos("A", [taken, steps, edit], live: false, taken: nil).map(\.size) == [7, 9])
        let types = [taken, steps, edit].map(\.type)
        #expect(Its.file(types, .original, video: false) == 0 && Its.file(types, .now, video: false) == 2)
        #expect(listed([file(.video, "IMG_1.MOV", .quickTimeMovie), file(.fullSizeVideo, "FullSizeRender.mov", .quickTimeMovie)]) == ["A/L0/001 original: IMG_1.MOV", "A/L0/001: IMG_1.MOV edited"])
        // What it will be called is known before, for one that was left out.
        #expect(Its.photos("A", [taken], live: false, taken: nil).map(\.original) == [PhotoRef(id: "A original")])
        #expect(Its.photos("A", [taken, steps, edit], live: false, taken: nil).allSatisfy { $0.original == nil })
        // An edit that Photos keeps no picture of: there is nothing but the original.
        #expect(listed([taken, steps]) == ["A/L0/001: IMG_4021.HEIC"])
        #expect(listed([steps]).isEmpty)
    }

    /* Videos are off. Fails if one goes all the same because iOS has no kind for it, or if a photo stays behind for that. */
    @Test func aVideoOfNoKnownKindIsAVideo() {
        func isVideo(_ type: PHAssetResourceType, live: Bool = false) -> [Bool] {
            Its.photos("A", [Its.File(type: type, name: "IMG_1.XYZ", kind: nil, size: 1)], live: live, taken: nil).map(\.isVideo)
        }
        #expect(isVideo(.video) == [true] && isVideo(.fullSizeVideo) == [true])
        #expect(isVideo(.photo) == [false] && isVideo(.photo, live: true) == [false])
    }

    /* Fails if a half goes with the other's edit, or if a missing video is said to be there. */
    @Test func aLivePhotoIsAPair() {
        let picture = file(.photo, "IMG_1.HEIC", .heic), video = file(.pairedVideo, "IMG_1.MOV", .quickTimeMovie)
        let editedPicture = file(.fullSizePhoto, "FullSizeRender.heic", .heic), editedVideo = file(.fullSizePairedVideo, "FullSizeRender.mov", .quickTimeMovie)
        #expect(listed([picture, video], live: true) == ["A/L0/001: IMG_1.HEIC + video"])
        #expect(listed([picture], live: true) == ["A/L0/001: IMG_1.HEIC without its video"])
        // Both count for the space it takes, and the picture's own length is what it is read by.
        let its = Its.photos("A", [file(.photo, "IMG_1.HEIC", .heic, 3), file(.pairedVideo, "IMG_1.MOV", .quickTimeMovie, 4)], live: true, taken: nil)
        #expect(its.map(\.whole) == [7] && its.map(\.size) == [3])
        #expect(listed([picture, video, editedPicture, editedVideo], live: true) == ["A/L0/001 original: IMG_1.HEIC + video", "A/L0/001: IMG_1.HEIC edited + video"])
        let types: [PHAssetResourceType] = [.photo, .pairedVideo, .fullSizePhoto, .fullSizePairedVideo]
        #expect(Its.file(types, .original, video: true) == 1 && Its.file(types, .now, video: true) == 3)
        #expect(Its.file([.photo, .pairedVideo, .fullSizePhoto], .now, video: true) == 1, "only the picture was edited")
    }

    /* Fails if one of the two files of a RAW with JPEG isn't listed, or can't be told from the other by its id. */
    @Test func bothFilesOfARawAreListed() {
        let files = [file(.photo, "IMG_2.JPG", .jpeg), file(.alternatePhoto, "IMG_2.DNG", .rawImage)]
        #expect(listed(files) == ["A/L0/001: IMG_2.JPG", "A/L0/001 raw: IMG_2.DNG"])
        #expect(Its.of("A/L0/001 raw") == ("A/L0/001", .raw) && Its.of("A/L0/001 original") == ("A/L0/001", .original) && Its.of("A/L0/001") == ("A/L0/001", .now))
        #expect(Its.file(files.map(\.type), .raw, video: false) == 1 && Its.file([.photo], .raw, video: false) == nil)
    }

    /* Fails if a photo whose files aren't named yet could later be listed under a name nobody left out. */
    @Test func everyNameAPhotoCanHaveIsKnown() {
        let files = [file(.photo, "IMG_1.HEIC", .heic), file(.fullSizePhoto, "FullSizeRender.heic", .heic), file(.alternatePhoto, "IMG_1.DNG", .rawImage)]
        #expect(Set(Its.photos("1", files, live: false, taken: nil).map(\.photo)) == Set(Its.names(of: "1")))
    }
}
