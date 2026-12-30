import Foundation

/*
 * The photos of this phone, as backup sees them (docs/photos-design.md 3.4, 3.5): behind a protocol, so that what is decided
 * about them is one thing and Apple's library another.
 */

/*
 * One file of a photo, by the library's id: `role` tells its files apart where it has several (a Live Photo's video beside its
 * picture). In every library with one `era` the id stands for the same file, for what the phone knows of a photo is kept by it
 * alone: that one was sent, and at which mark. A library that numbers its files within a folder has that in the id.
 */
public struct PhotoRef: Hashable, Sendable {
    /* The role of a Live Photo's video; its picture has none, as any photo. */
    public static let video = "video"
    public let id: String
    public let role: String
    public init(id: String, role: String = "") {
        self.id = id
        self.role = role
    }
}

public protocol PhotoLibrary: Sendable {
    /* Which library this is, and since when its marks count: another value and no mark kept from before means anything. */
    var era: String { get async }
    /* Which of the libraries with that `era` it is, where there may be several. No name of anything. */
    var source: String { get async }
    /* Every change moves the mark. */
    var exact: Bool { get async }
    /* Whether the phone shows photos with their place now. */
    func whole() async -> Bool
    /* The library's change mark of the photo as it is now; nil where it gives none, and another once its id stands for another file. */
    func mark(of photo: PhotoRef) async -> String?
    /* The photo's bytes as the phone has them, handed over piece by piece; NoSuchPhoto for one the library doesn't hold any more. What `take` throws ends it. */
    func read(_ photo: PhotoRef, into take: @escaping @Sendable (Data) throws -> Void) async throws
    /* A file with just those bytes, to be read at any place in it; nil where the library has none that the app may open. */
    func file(of photo: PhotoRef) async throws -> PhotoFile?
    /* What the last listing had to leave out though it is on the phone, by every name it may be listed under later. */
    func unlisted() async -> [PhotoRef]
    /* What isn't on the phone itself may be fetched for as long as this says so. */
    func loads(_ may: @escaping @Sendable () -> Bool) async
}
public extension PhotoLibrary {
    func unlisted() async -> [PhotoRef] { [] }
    func loads(_ may: @escaping @Sendable () -> Bool) async {}
}

/* `keeps`: what has to be there for as long as the file is read. */
public struct PhotoFile: @unchecked Sendable {
    public let url: URL
    private let keeps: AnyObject?
    public init(url: URL, keeps: AnyObject? = nil) { (self.url, self.keeps) = (url, keeps) }
}

/* The video of a Live Photo, as the library has it. `missing`: Photos says it is one and holds no video of it. */
public enum PickedVideo: Equatable, Sendable {
    /* Read as the same photo in the role `PhotoRef.video`. */
    case beside(mime: String?)
    case missing
}

/*
 * A photo as the library lists it, a Live Photo as one of them. `modified`: what its file is dated in HushOS, and the newest
 * goes up first. `video`: nil for a photo that is no Live Photo. `edited`: it was edited already, and its original is listed beside it.
 */
public struct PickedPhoto: Sendable {
    public let photo: PhotoRef
    public let name: String
    public let mime: String?
    public let size: UInt64?
    public let modified: Date?
    public let video: PickedVideo?
    public let edited: Bool
    /* Of both files of a Live Photo, or its picture's where the library says no more; `size` is the picture's. */
    let whole: UInt64?
    /* What its original will be called once it is edited, where the library lists that beside it then. */
    let original: PhotoRef?
    /* The library says that it is a video, also one of a kind that has no name here. */
    let film: Bool
    public init(photo: PhotoRef, name: String, mime: String?, size: UInt64?, modified: Date?, video: PickedVideo? = nil, edited: Bool = false, whole: UInt64? = nil, original: PhotoRef? = nil, film: Bool = false) {
        (self.photo, self.name, self.mime, self.size, self.modified, self.video, self.edited) = (photo, name, mime, size, modified, video, edited)
        (self.whole, self.original, self.film) = (whole ?? size, original, film)
    }
    /* A Live Photo is a photo. */
    var isVideo: Bool { film || mime?.lowercased().hasPrefix("video/") == true || ItemKind.file(name: name, mime: mime) == .video }
    /* Its files: one, or both halves of a Live Photo, the picture first. */
    var files: [PhotoRef] {
        if case .beside = video { [photo, PhotoRef(id: photo.id, role: PhotoRef.video)] } else { [photo] }
    }
}

/* The phone's photos can't be read at all. */
public struct PhotosClosed: Error {
    public init() {}
}

/* Gone from the phone, or not the app's to see any more. Never a reason to change anything in HushOS. */
public struct NoSuchPhoto: Error {
    public init() {}
}
