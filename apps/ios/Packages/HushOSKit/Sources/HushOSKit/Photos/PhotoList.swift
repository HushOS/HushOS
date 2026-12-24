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

/* What the phone keeps of one photo it sent, or found in HushOS. `askedAt`: when the server last said something of it. `shared`: others could change it then. */
struct ListedPhoto: Equatable {
    var sent: PhotoSent
    var copy: PhotoCopy
    var askedAt: Date
    var shared: Bool
}

/*
 * A photo the server holds room for. On the list from the moment it was begun, since nothing else knows of it, until it is a
 * file or is let go of. `print`: of its bytes, under this phone's key; it isn't sent again while it waits. `size`: what it takes
 * on the phone until it is sent. `etags`: once every byte is at the server.
 */
struct WaitingBackup: Codable, Sendable {
    var upload: BackupUpload
    let print: String
    let size: UInt64
    var etags: [String]? = nil

    var sent: BackupSent? { etags.map { BackupSent(upload: upload, etags: $0) } }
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
    /* Every write goes through it: none after the session it was asked for in ended, or was suspended. */
    let gate: FamilyCopyGate

    init(_ mirror: Mirror, key: Data, gate: FamilyCopyGate) throws {
        self.mirror = mirror
        self.gate = gate
        self.key = SymmetricKey(data: key)
        // A list that came without its key (a restore, a keychain that lost it): nothing compares equal to its fingerprints, and
        // every photo would look like an edit. Without them it is read again, and HushOS is asked for a match. What is owed goes
        // too: nobody could ever tell that those bytes are back, and it would be said to be lost for good.
        try mirror.photosBegin(key: keyed("this list's key"), gate: gate)
    }

    /* `key`: a test's own; else the one in the keychain. */
    static func open(for vault: Vault, key: Data? = nil) async throws -> sending PhotoList {
        // Its own connection to the vault's store: over one, a write here would land inside whatever the vault was writing then.
        guard let store = await vault.photoStore(), let mirror = Mirror(url: store.url, stands: store.stands) else { throw Mirror.PhotosUnkept() }
        // Kept to this vault's session, whatever becomes of a family: what is written speaks of the phone's photos.
        let gate = vault.copyGate(familyWorkspace: nil)
        let its = if let key { key } else { try await SharedKeychain.photoListKey(for: vault.api.session) }
        return try PhotoList(mirror, key: its, gate: gate)
    }

    /* Those begun and not finished yet, oldest first. */
    func waiting() throws -> [WaitingBackup] { try mirror.photosWaiting().map { try JSONDecoder().decode(WaitingBackup.self, from: Data($0.utf8)) } }
    func wait(_ photo: WaitingBackup) throws {
        try mirror.putPhotoWaiting(photo.upload.id, String(decoding: JSONEncoder().encode(photo), as: UTF8.self), gate: gate)
    }
    func waited(_ uploadId: String) throws { try mirror.photoWaited(uploadId, gate: gate) }

    /* A fingerprint as this phone keeps and compares it. */
    func keyed(_ fingerprint: String) -> String {
        base64urlEncode(bytes: Data(HMAC<SHA256>.authenticationCode(for: Data(fingerprint.utf8), using: key)))
    }
}
