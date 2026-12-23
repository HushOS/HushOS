import CryptoKit
import Foundation
import HushOSCore

/* Where photos go. `open`: others can open it, so only a copy in this very folder counts. */
public struct PhotoTarget: Hashable, Sendable {
    public let space: String
    public let folder: String
    public let open: Bool
    public init(space: String, folder: String, open: Bool) {
        self.space = space.lowercased()
        self.folder = folder.lowercased()
        self.open = open
    }
}

/* A file in HushOS at the version this phone knows. */
public struct PhotoCopy: Hashable, Sendable {
    public let id: String
    public let versionId: String
    public init(id: String, versionId: String) {
        self.id = id
        self.versionId = versionId
    }
}

/* Why a photo on the list isn't backed up, as the last question found: shown until it is there again. */
public enum PhotoLoss: String, Sendable { case notBackedUp = "not-backed-up", lostThere = "lost-there" }

/*
 * What the phone keeps of one photo it sent, or found in HushOS. `edited`: `copy` is the edited picture beside the original.
 * `askedAt`: when the server last said something of it. `shared`: others could change it then.
 */
struct ListedPhoto: Equatable {
    var sent: PhotoSent
    var copy: PhotoCopy
    var edited: Bool
    var askedAt: Date
    var shared: Bool
    var lost: PhotoLoss?
}

/*
 * This phone's list of what it sent (docs/photos-design.md 3.5), a table of the mirror: it goes with the account, and a write
 * after a wipe is refused there. The library's ids and marks are in the clear, and no name: they mean something only beside
 * the phone's own library.
 *
 * A fingerprint is kept only under a key made on this phone and held by its keychain: as it is, it would say that the phone
 * once had that very file, also after the photo was deleted. Not under the account's key, or the list would die with "Rotate
 * account key" and the whole library be read again. The core only asks whether two are equal, so it takes these as they are.
 */
struct PhotoList {
    let mirror: Mirror
    let key: SymmetricKey

    init(_ mirror: Mirror, key: Data) throws {
        self.mirror = mirror
        self.key = SymmetricKey(data: key)
        // A list that came without its key (a restore, a keychain that lost it): nothing compares equal to its fingerprints, and
        // every photo would look like an edit. Without them it is read again, and HushOS is asked for a match.
        try mirror.photosBegin(key: keyed("this list's key"))
    }

    /* A fingerprint as this phone keeps and compares it. */
    func keyed(_ fingerprint: String) -> String {
        base64urlEncode(bytes: Data(HMAC<SHA256>.authenticationCode(for: Data(fingerprint.utf8), using: key)))
    }
}
