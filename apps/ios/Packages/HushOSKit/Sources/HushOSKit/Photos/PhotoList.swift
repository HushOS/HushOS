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
 * the server, from the first on; `apart`: of those that are there behind a gap, by their numbers, for the system lost one before
 * them. `wave`: how many of the others were given to the system (`next`).
 */
struct LargeWaiting: Codable, Equatable, Sendable {
    let parts: Data
    let id: String
    let era: String
    var mark: String?
    let blanked: Bool
    let source: String
    var etags: [String] = []
    var apart: [Int: String]? = nil
    var wave = 0

    var photo: PhotoRef { PhotoRef(id: id) }
    /* How many parts are at the server. */
    var there: Int { etags.count + (apart?.count ?? 0) }
    /* The numbers of the first `count` parts that aren't. */
    func next(_ count: Int) -> [Int] {
        var some: [Int] = [], part = etags.count + 1
        while some.count < count {
            if apart?[part] == nil { some.append(part) }
            part += 1
        }
        return some
    }
    mutating func take(_ parts: [Int: String]) {
        var all = (apart ?? [:]).merging(parts) { $1 }
        while let next = all.removeValue(forKey: etags.count + 1) { etags.append(next) }
        apart = all.isEmpty ? nil : all
    }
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
    /* Of the library it is in (`PhotoLibrary.source`): another one can't say that it is gone. */
    let source: String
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

/* A file of a photo as a look found it, and a screen counted it: `print` is of its bytes, as `PhotoList.keyed` has it. "Back up anyway" is a yes to those. */
public struct AskedPhoto: Hashable, Sendable {
    public let photo: PhotoRef
    let print: String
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
    /* `alone`: to this place, as the picture of a Live Photo that went without its video. */
    func waited(_ uploadId: String, alone place: PhotoTarget? = nil) throws { try mirror.photoWaited(uploadId, alone: place, gate: gate) }
    /* How many went so. */
    func alone(at place: PhotoTarget) throws -> Int { try mirror.photosAlone(at: place) }

    /* The requests that begin photos whose uploads aren't all on this list, or may not be (`UnheardBegin`). One that can't be read is over: the server lets go of those by itself. */
    func asks() throws -> [UnheardBegin] {
        try mirror.photosAsks().compactMap { id, record in
            if let one = try? JSONDecoder().decode(UnheardBegin.self, from: Data(record.utf8)) { return one }
            try settled(id)
            return nil
        }
    }
    func ask(_ asked: UnheardBegin) throws { try mirror.putPhotosAsk(asked.id, String(decoding: JSONEncoder().encode(asked), as: UTF8.self), gate: gate) }
    /* The answer named everything it began. Until that is on the list too (`answeredListed`), it may be needed all the same. */
    func answered(_ id: String) throws { try mirror.photosAskAnswered(id, gate: gate) }
    /* As a run begins: what was answered by now and isn't over is to be asked about, whatever this run lists. */
    func answeredUnlisted() throws { try mirror.photosAsksUnlisted(gate: gate) }
    func answeredListed() throws { try mirror.photosAsksListed(gate: gate) }
    func settled(_ id: String) throws { try mirror.photosAskOver(id, gate: gate) }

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
     * "Back up anyway": photos that may already be in HushOS, in a file that doesn't open here. `may`: those the last look found
     * so. What it gives back goes up all the same: the person said yes to those very bytes. `clear`: the others it looked at. A
     * yes among them stays for as long as the photo hasn't landed (`changePhoto`), for the next look may find it so again. `source`:
     * of the library they are in.
     */
    func mayBeThere(_ may: [AskedPhoto], clear: [AskedPhoto], at place: PhotoTarget, of source: String) throws -> Set<PhotoRef> {
        try mirror.photosMayBeThere(may, clear: clear, at: place, of: source, gate: gate)
    }
    /* Those a screen counts, and may ask about: none with a yes. */
    func asked(at place: PhotoTarget, of sources: [String]) throws -> [AskedPhoto] { try sources.flatMap { try mirror.photosAsked(at: place, of: $0).filter { !$0.value }.map(\.key) } }
    /* The person's yes, to these as they were counted. One that was edited since, or isn't asked about any more, isn't meant. */
    func anyway(_ photos: [AskedPhoto], at place: PhotoTarget) throws { try mirror.photosAnyway(photos, at: place, gate: gate) }
    /* Nothing is asked about these any more: they are settled, or gone from the phone. */
    func notAsked(_ photos: [PhotoRef], at place: PhotoTarget) throws { try mirror.notAskPhotos(photos, at: place, gate: gate) }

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

    /* What the person chose for this phone (`BackupChoice`); nil while backup is off. Throws where it can't be read: that is no word of theirs, and nothing is let go of for it. */
    func chosen() throws -> BackupChoice? { try mirror.photosChosen().map { try JSONDecoder().decode(BackupChoice.self, from: Data($0.utf8)) } }
    /* `more`: more is backed up by it than before. Nothing is called backed up then until a run has looked, whatever one says that began before. */
    func choose(_ choice: BackupChoice?, more: Bool = false) throws { try mirror.putPhotosChosen(choice.map { try String(decoding: JSONEncoder().encode($0), as: UTF8.self) }, more: more, gate: gate) }
    /* Read before the choice that the photos are listed by, and given back with what was found of them (`keepSeen`). */
    func anew() throws -> String? { try mirror.photosAnew() }

    /*
     * The photos that were on the phone as backup to a folder was turned on (docs/photos-design.md 3.2), where the person has to
     * say first whether those HushOS hasn't got are to go up: false. True: they said no, or wanted only what comes from then on.
     * By the photo and no date: one that came later may be old, and one that was edited later is still one of these.
     */
    func older(at place: PhotoTarget) throws -> [PhotoRef: Bool] { try mirror.photosOlder(at: place) }
    /* Of these alone: a run asks for each few it takes up, of a list that may have 50,000. */
    func older(_ some: [PhotoRef], at place: PhotoTarget) throws -> [PhotoRef: Bool] { try mirror.photosOlder(some, at: place) }
    /*
     * The place a pass goes to now, by the record it just read. One nobody chose on this phone is the folder it went to before,
     * which another device moved to another drive: what was said of the older photos there goes with it, or they would all go up.
     *
     * `was`: what `goesTo` said before the record was read. False where it no longer is: a choice, or another pass, came between,
     * and what was read may be older than that. Nothing is sent by it then; the record is read anew.
     */
    func follows(_ place: PhotoTarget, was: String?) throws -> Bool { try mirror.photosFollow(to: place, was: was, gate: gate) }
    func goesTo() throws -> String? { try mirror.photosGoTo() }
    /* The person's choice, once the record has it. `offs`: what it was as they made the choice; false where backup was turned off since, and it stays off. */
    @discardableResult func choose(_ choice: BackupChoice, at place: PhotoTarget, offs: Int? = nil) throws -> Bool {
        try mirror.photosChoose(String(decoding: JSONEncoder().encode(choice), as: UTF8.self), at: place, offs: offs, gate: gate)
    }
    func offs() throws -> Int { try mirror.photosOffs() }
    /* Before the record is asked to take that choice: with no answer to that, a later pass finds what it was about (`follows`). */
    func keepOlder(_ photos: [PhotoRef], off: Bool, at place: PhotoTarget) throws { try mirror.putPhotosOlder(photos, off: off, at: place, gate: gate) }
    /* Those that are in HushOS, or were: nobody left them out. */
    /* Whether the backup record may still name this phone though backup is off here. */
    func owes() throws -> Bool { try mirror.photosOwe() }
    func owes(_ record: Bool) throws { try mirror.putPhotosOwe(record, gate: gate) }
    /* Every file that is there as far as the phone knows, with the library's mark it was sent or found at. */
    func knownMarks(at place: PhotoTarget) throws -> [PhotoRef: String?] { try mirror.photosKnownMarks(at: place) }
    func known(at place: PhotoTarget) throws -> Set<PhotoRef> { try mirror.photosKnown(at: place) }
    /* They are in HushOS: like any other photo from now on. */
    func notOlder(_ photos: [PhotoRef], at place: PhotoTarget) throws { if !photos.isEmpty { try mirror.photosNotOlder(photos, at: place, gate: gate) } }
    /* "Back up all", or "Only new ones". */
    func answerOlder(all: Bool, at place: PhotoTarget) throws { try mirror.answerPhotosOlder(all: all, at: place, gate: gate) }
    /*
     * Those of the phone that backup is about. Without videos, one that is in HushOS already is still looked after: it was
     * counted as backed up, and somebody may delete it there. A Live Photo is a photo.
     */
    func wanted(_ photos: [PickedPhoto], videos: Bool, at place: PhotoTarget) throws -> [PickedPhoto] {
        let older = try older(at: place), known = videos ? [] : try known(at: place)
        return photos.filter { one in older[one.photo] != true && (videos || known.contains(one.photo) || !one.isVideo) }
    }

    /* What the runs of a library to a place found (`BackupWatch`); nil: nothing is said of it any more, or a later version wrote it. */
    func seen(at place: PhotoTarget, of source: String) throws -> BackupSeen? { try mirror.photosSeen(at: place, of: source).flatMap { try? JSONDecoder().decode(BackupSeen.self, from: Data($0.utf8)) } }
    func keepSeen(_ seen: BackupSeen?, at place: PhotoTarget, of source: String, anew: String?) throws {
        try mirror.putPhotosSeen(seen.map { try String(decoding: JSONEncoder().encode($0), as: UTF8.self) }, at: place, of: source, anew: anew, gate: gate)
    }
    /* The question the phone last showed a notice of. */
    func noticed() throws -> String? { try mirror.photosNoticed() }
    func notice(_ question: String?) throws { if try noticed() != question { try mirror.putPhotosNoticed(question, gate: gate) } }
    /* Those of these files that no longer are there as they were sent. One edited since is not among them: HushOS lacks an earlier picture of it. */
    func lostOnes(at place: PhotoTarget, among here: Set<PhotoRef>) throws -> [PhotoRef: PhotoLoss] { try mirror.photosLostOnes(at: place, edited: false, among: here) }
    /* Where the photos of this place stand by what the phone knows, before anybody looks. One that is new, or goes up again, waits. */
    func stood(at place: PhotoTarget) throws -> (PickedPhoto) -> BackupStands {
        let older = try older(at: place), sent = try mirror.photosSentOnes(at: place), held = try Dictionary(mirror.photosHeld(at: place).compactMap { id, its in Self.held(its).map { (id, $0) } }) { first, _ in first }
        // An edit too: its row is of the picture before.
        let asked = try Dictionary(mirror.photosAsked(at: place).map { ($0.photo, $1 ? BackupStands.waits : .mayBeThere) }) { first, _ in first }
        return { photo in
            let files = photo.files
            if files.count == 2, let its = held[photo.photo.id] { return its.anyway ? .waits : its.unread ? .placeUnread(its.asks) : .placeInVideo(its.asks) }
            // Whether HushOS has an older one is only known once a run looked.
            let unknown: BackupStands = older[photo.photo] == nil ? .waits : .compares
            let stands = files.map { asked[$0] ?? sent[$0].map { $0 ? .hidden : .inHushOS } ?? unknown }
            return [.mayBeThere, .waits, .compares, .hidden].first(where: stands.contains) ?? .inHushOS
        }
    }
    /*
     * Of files the library can't list just now, `but` those it did, the photos that wait for the person's answer, for the sending
     * after their yes, or to be compared. They are there all the same, and with one of them not all is backed up.
     */
    func apart(_ there: [PhotoRef], but listed: [PickedPhoto], at place: PhotoTarget, of source: String) throws -> [PhotoRef: BackupStands] {
        let ids = Set(there.map(\.id)).subtracting(listed.map(\.photo.id))
        var all: [PhotoRef: BackupStands] = [:]
        // Whether it has an original besides, nobody can say until Photos names its files.
        for (one, off) in try older(at: place) where !off && ids.contains(one.id) && (Its.of(one.id).1 == .now || !ids.contains(Its.of(one.id).0)) { all[PhotoRef(id: one.id)] = .compares }
        // Of a Live Photo each half is asked about by itself.
        for (one, yes) in try mirror.photosAsked(at: place, of: source) where ids.contains(one.photo.id) && all[PhotoRef(id: one.photo.id)] != .mayBeThere { all[PhotoRef(id: one.photo.id)] = yes ? .waits : .mayBeThere }
        for (id, record) in try mirror.photosHeld(at: place) where ids.contains(id) {
            if let its = Self.held(record), its.source == source { all[PhotoRef(id: id)] = its.anyway ? .waits : its.unread ? .placeUnread(its.asks) : .placeInVideo(its.asks) }
        }
        return all
    }
    /* When the last photo landed there, sent by this phone. */
    func lastLanded(at place: PhotoTarget) throws -> Date? { try mirror.photosLanded(at: place).flatMap(Double.init).map(Date.init(timeIntervalSince1970:)) }
    func landed(at place: PhotoTarget, _ at: Date) throws { try mirror.putPhotosLanded("\(at.timeIntervalSince1970)", at: place, gate: gate) }
    /* The large videos of these libraries on their way there, by the parts the server has. */
    func large(at place: PhotoTarget, of sources: [String]) throws -> BackupLarge? {
        let all = try waiting().filter { $0.left != true && $0.large.map { sources.contains($0.source) } == true && $0.upload.space.lowercased() == place.space && $0.upload.folder.lowercased() == place.folder }
        return all.isEmpty ? nil : BackupLarge(videos: all.count, sent: all.reduce(0) { $0 + min(UInt64($1.large?.there ?? 0) * PhotoParts.bytes, $1.size) }, size: all.reduce(0) { $0 + $1.size })
    }
    /* The Live Photos held back that nobody said yes to yet: by which of the two doubts there is. */
    func heldBack(at place: PhotoTarget, of sources: [String], unread: Bool) throws -> [PhotoRef: HeldBackup] {
        let all = try mirror.photosHeld(at: place).compactMap { id, record in Self.held(record).map { (PhotoRef(id: id), $0) } }
        return Dictionary(all.filter { !$1.anyway && $1.unread == unread && sources.contains($1.source) }.map { ($0, $1.asks) }) { first, _ in first }
    }
    /* What is held back or asked about of files of a library that aren't in it any more. A Live Photo made a still has lost its video, and is held no longer. */
    func only(_ files: Set<PhotoRef>, at place: PhotoTarget, of source: String) throws {
        try notAsked(mirror.photosAsked(at: place, of: source).keys.map(\.photo).filter { !files.contains($0) }, at: place)
        for (id, its) in try mirror.photosHeld(at: place) where Self.held(its)?.source == source && !files.contains(PhotoRef(id: id, role: PhotoRef.video)) { try notHeld(id, at: place) }
    }

    /* A fingerprint as this phone keeps and compares it. */
    func keyed(_ fingerprint: String) -> String {
        base64urlEncode(bytes: Data(HMAC<SHA256>.authenticationCode(for: Data(fingerprint.utf8), using: key)))
    }
}

/* The choice as the disk has it now, for whoever asks from any thread, over a connection of its own. */
final class KeptChoice: @unchecked Sendable {
    private let lock = NSLock()
    private let list: PhotoList
    init(_ list: sending PhotoList) { self.list = list }
    func now() throws -> BackupChoice? { try lock.withLock { try list.chosen() } }
    func choice(of place: PhotoTarget) throws -> Int { try lock.withLock { try list.choice(of: place) } }
    /* From now on, and not from the first pass: another device may move the folder before one can begin. */
    func choose(_ choice: BackupChoice, at place: PhotoTarget, offs: Int) throws { guard try lock.withLock({ try list.choose(choice, at: place, offs: offs) }) else { throw TurnedOff() } }
    func stands(_ offs: Int) throws { guard try lock.withLock({ try list.offs() }) == offs else { throw TurnedOff() } }
    /* Backup was turned off after the choice was made. */
    struct TurnedOff: Error {}
    var notes: BackupNotes {
        BackupNotes(asked: { [self] one in try lock.withLock { try list.ask(one) } }, answered: { [self] id in try lock.withLock { try list.answered(id) } })
    }
    /* The record is written. Chosen again meanwhile, it owes nothing either. */
    func told() throws { try lock.withLock { try list.owes(false) } }
}
