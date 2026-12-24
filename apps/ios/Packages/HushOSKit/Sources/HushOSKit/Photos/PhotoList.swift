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
public struct PhotoCopy: Hashable, Codable, Sendable {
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
 * on the phone until it is sent. `etags`: once every byte is at the server. `left`: let go of, and the server hasn't said so
 * yet. Nothing finishes it any more, whatever the person chooses since.
 *
 * `half`: which one of a Live Photo it is. `other`: the upload of its other half, for as long as they wait for each other: the
 * picture until it is a file, the video until the picture is one. A row whose other one isn't here any more is let go of. None
 * where HushOS had the other half already. `beside`: the picture in HushOS that a video goes with; it is asked for before the
 * video becomes a file. `noVideo`: a Live Photo that goes without one, since Photos holds none of it.
 *
 * `choice`: of its folder, as its run began (`Mirror.photosChoice`). `large`: of a large video, for as long as not every part of
 * it is at the server.
 */
struct WaitingBackup: Codable, Sendable {
    var upload: BackupUpload
    let print: String
    let size: UInt64
    var etags: [String]? = nil
    var left: Bool? = nil
    var half: PhotoHalf.Part? = nil
    var other: String? = nil
    var beside: PhotoCopy? = nil
    var noVideo: Bool? = nil
    var choice = 0
    var large: LargeWaiting? = nil

    var sent: BackupSent? { etags.map { BackupSent(upload: upload, etags: $0) } }
}

/*
 * What the phone keeps of a large video on its way (docs/photos-design.md 3.8). `parts`: the hash of each and the small picture,
 * sealed (`LargeBackup`). The photo as it was read, so that it isn't read whole again to go on with it (`PhotoFinder.remember`).
 * `source`: of its library (`PhotoLibrary.source`), since another one can't say that it is gone. `etags`: of the parts that are at
 * the server, from the first on. `wave`: how many after those were given to the system.
 */
struct LargeWaiting: Codable, Equatable, Sendable {
    let parts: Data
    let id: String
    let era: String
    var mark: String?
    let blanked: Bool
    let source: String
    var etags: [String] = []
    var wave = 0

    var photo: PhotoRef { PhotoRef(id: id) }
}

/*
 * A Live Photo that isn't sent by itself: its video says where it was taken, and its picture doesn't; or, with `unread`, nobody
 * can tell whether it does. `files`: both of its files as they were read, also one HushOS has already, so that neither is read
 * or copied anew before one changes. `anyway`: the person wants just these sent as they are. Another picture or video of the
 * photo is asked about again.
 */
struct HeldPhoto: Codable, Equatable, Sendable {
    struct File: Codable, Equatable, Sendable {
        let role: String
        let mark: String?
        let print: String
        let size: UInt64
        let blanked: Bool
    }
    let era: String
    let files: [File]
    let unread: Bool
    var anyway = false

    /* What the person is asked about: the two files, and which doubt there is. */
    var asks: HeldBackup { HeldBackup(what: files.map { "\($0.role) \($0.print)" } + ["\(unread)"]) }
    /* `print` is of one of these files. */
    func has(_ print: String, as role: String) -> Bool { files.contains { $0.role == role && $0.print == print } }
}

/* A Live Photo as a run held it back and a screen counted it: "Back up anyway" is a yes to these very files (`Vault.backUpAnyway`). */
public struct HeldBackup: Hashable, Sendable { let what: [String] }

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
    func waiting() throws -> [WaitingBackup] {
        try mirror.photosWaiting().compactMap { upload, record in
            if let one = try? JSONDecoder().decode(WaitingBackup.self, from: Data(record.utf8)) { return one }
            // Without it nothing can finish that one, and it must not stop the others: the server lets go of it by itself.
            try waited(upload)
            return nil
        }
    }
    func wait(_ photo: WaitingBackup) throws {
        try mirror.putPhotoWaiting(photo.upload.id, String(decoding: JSONEncoder().encode(photo), as: UTF8.self), gate: gate)
    }
    func waited(_ uploadId: String) throws { try mirror.photoWaited(uploadId, gate: gate) }

    func choice(of place: PhotoTarget) throws -> Int { try mirror.photosChoice(of: place) }

    /* A Live Photo held back at a place, by the library's id. One a later version wrote is found anew. */
    func held(_ photo: String, at place: PhotoTarget) throws -> HeldPhoto? { try mirror.photoHeld(photo, at: place).flatMap(Self.held) }
    func holdBack(_ photo: String, at place: PhotoTarget, _ its: HeldPhoto) throws { try changeHeld(photo, at: place) { _ in its } }
    func notHeld(_ photo: String, at place: PhotoTarget) throws { try changeHeld(photo, at: place) { _ in nil } }
    /* The person wants these sent as they are: `photos` as a run counted them. One that is held back for other files by now isn't meant. */
    func anyway(_ photos: [PhotoRef: HeldBackup], at place: PhotoTarget) throws {
        for (photo, asked) in photos {
            try changeHeld(photo.id, at: place) { its in
                var its = its
                if its?.asks == asked { its?.anyway = true }
                return its
            }
        }
    }
    private func changeHeld(_ photo: String, at place: PhotoTarget, _ change: (HeldPhoto?) -> HeldPhoto?) throws {
        try mirror.changePhotoHeld(photo, at: place, gate: gate) { record in
            change(record.flatMap(Self.held)).flatMap { try? JSONEncoder().encode($0) }.map { String(decoding: $0, as: UTF8.self) }
        }
    }
    private static func held(_ record: String) -> HeldPhoto? { try? JSONDecoder().decode(HeldPhoto.self, from: Data(record.utf8)) }

    /*
     * The month's reading of every photo of a library whose marks prove little (`source`), for one place: when the last one ended,
     * and how far one that has begun is.
     */
    func reading(at place: PhotoTarget, of source: String) throws -> (ended: Date, upTo: String?)? {
        guard let said = try mirror.photosReading(at: place, of: source)?.split(separator: " ", maxSplits: 1), let ended = said.first.flatMap({ Double($0) }) else { return nil }
        return (Date(timeIntervalSince1970: ended), said.count > 1 ? String(said[1]) : nil)
    }
    func keepReading(at place: PhotoTarget, of source: String, ended: Date, upTo: String?) throws {
        try mirror.putPhotosReading(["\(ended.timeIntervalSince1970)", upTo].compactMap(\.self).joined(separator: " "), at: place, of: source, gate: gate)
    }

    /* A fingerprint as this phone keeps and compares it. */
    func keyed(_ fingerprint: String) -> String {
        base64urlEncode(bytes: Data(HMAC<SHA256>.authenticationCode(for: Data(fingerprint.utf8), using: key)))
    }
}
