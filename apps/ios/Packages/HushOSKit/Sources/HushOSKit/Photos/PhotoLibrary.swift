import Foundation

/*
 * The photos of this phone, as backup sees them (docs/photos-design.md 3.4, 3.5): behind a protocol, so that what is decided
 * about them is one thing and Apple's library another.
 */

/* One file of a photo, by the library's id: `role` tells its files apart where it has several (a Live Photo's video beside its picture). */
public struct PhotoRef: Hashable, Sendable {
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
    /* Every change moves the mark. */
    var exact: Bool { get async }
    /* Whether the phone shows photos with their place now. */
    func whole() async -> Bool
    /* The library's change mark of the photo as it is now; nil where it gives none. */
    func mark(of photo: PhotoRef) async -> String?
    /* Whether the library says that nobody changed the photo since it was taken, or that every change was undone; false where it doesn't say. */
    func untouched(_ photo: PhotoRef) async -> Bool
    /* The photo's bytes as the phone has them, handed over piece by piece; NoSuchPhoto for one the library doesn't hold any more. */
    func read(_ photo: PhotoRef, into take: @escaping @Sendable (Data) throws -> Void) async throws
}

/* Gone from the phone, or not the app's to see any more. Never a reason to change anything in HushOS. */
public struct NoSuchPhoto: Error {
    public init() {}
}
