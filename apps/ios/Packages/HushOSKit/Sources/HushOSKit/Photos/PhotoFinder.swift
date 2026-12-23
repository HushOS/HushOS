import CryptoKit
import Foundation
import HushOSCore

/* What is to be done about one photo now. */
public enum PhotoFound: Sendable, Equatable {
    /* Backed up, or deleted in HushOS by the person. */
    case settled(PhotoRef)
    /* Changed while the phone hides places: not backed up until it shows them. */
    case hidden(PhotoRef)
    /* Nothing could be decided: it changed while it was read, or HushOS didn't answer. The next look asks again. */
    case waits(PhotoRef)
    /* No longer on the phone, or not the app's to see. */
    case gone(PhotoRef)
    case goes(PhotoGoing)
}

/*
 * A photo that goes up: `step` is send, edited or original. `over`: the only version it may replace, and only with the bytes of
 * `fingerprint`; if they change on the way nothing is sent. Without one it is a file of its own. `era`: the library's when it
 * was read.
 */
public struct PhotoGoing: Sendable, Equatable {
    public let photo: PhotoRef
    public let step: PhotoStep
    public let fingerprint: String
    public let over: PhotoCopy?
    let list: PhotoSent
    let era: String
}

/* HushOS says that this folder is closed to the person, though the phone's own list of families still has it: another one is needed. */
public struct PhotoPlaceClosed: Error {}

/*
 * Which photos of the phone still have to go up to one place: never twice, and never left out for a copy that isn't there
 * (docs/photos-design.md 3.5). The core decides (backup_photo.rs); here is where its questions are answered from: the phone's
 * list, its library, the opened tree and the server.
 *
 * Asked right before a batch is sent, and `landed` as each of its files is in HushOS. Between the two the phone may stop: then
 * the list knows nothing of the file, and the next look finds it by its fingerprint and asks the server for it, so it isn't
 * sent a second time. That is why the tree is brought up to date before this is asked.
 */
public actor PhotoFinder {
    private let vault: Vault
    private let library: any PhotoLibrary
    private let place: PhotoTarget
    private let now: @Sendable () -> Date
    private let list: PhotoList
    private var mirror: Mirror { list.mirror }

    /* Fingerprints of files already opened here, by version and value, held by this phone's key; `none` where the record doesn't say. In memory alone. */
    private var prints: [String: String] = [:]
    private static let none = ""
    private static let month: TimeInterval = 30 * 24 * 60 * 60

    private struct Reading {
        let read: PhotoRead
        let fingerprint: String
        let size: UInt64
    }
    private struct Look {
        let photo: PhotoRef
        let listed: ListedPhoto?
        let reading: Reading
        let copies: [PhotoCopy]
        var matched: PhotoMatch { copies.isEmpty ? .none : .found }
        func compare(_ matched: PhotoMatch, _ over: PhotoOver) -> PhotoCompared { photoCompare(listed: listed?.sent, read: reading.read, matched: matched, target: over) }
    }
    /* HushOS couldn't be asked now. */
    private struct NoAnswer: Error {}

    init(_ vault: Vault, _ library: any PhotoLibrary, _ place: PhotoTarget, key: Data? = nil, now: @escaping @Sendable () -> Date = { Date() }) async throws {
        self.vault = vault
        self.library = library
        self.place = place
        self.now = now
        // Its own connection to the vault's store: over one, a write here would land inside whatever the vault was writing then.
        guard let store = await vault.photoStore(), let mirror = Mirror(url: store.url, stands: store.stands) else { throw Mirror.PhotosUnkept() }
        if let key { list = try PhotoList(mirror, key: key) } else { list = try PhotoList(mirror, key: try await SharedKeychain.photoListKey(for: vault.api.session)) }
    }

    /*
     * `compareAll`: read every photo again though nothing seems to have changed: when the library no longer says what changed,
     * and once a month where its marks prove little.
     */
    public func find(_ photos: [PhotoRef], compareAll: Bool = false) async throws -> [PhotoFound] {
        // Asked at every look, also of a finder that is kept: marks that began again mean nothing.
        let era = await library.era
        try mirror.photosFollow(era: era)
        let whole = await library.whole()
        var found: [PhotoRef: PhotoFound] = [:]
        var read: [(PhotoRef, ListedPhoto?, Reading)] = []
        for photo in photos {
            try Task.checkCancellation()
            let listed = try mirror.photo(photo, at: place)
            switch photoLook(listed: listed?.sent, mark: await library.mark(of: photo), whole: whole, compareAll: compareAll) {
            case .leave: found[photo] = .settled(photo)
            case .hidden: found[photo] = .hidden(photo)
            default:
                let reading: Reading
                do { reading = try await self.read(photo, whole: whole) } catch is NoSuchPhoto {
                    found[photo] = .gone(photo)
                    continue
                } catch {
                    try Task.checkCancellation()
                    if error is CancellationError { throw error }
                    // The phone couldn't read it now: that says nothing of what it is.
                    found[photo] = .waits(photo)
                    continue
                }
                // It changed while it was read. Its mark goes now, whatever becomes of this look: the library may come back to it.
                if reading.read.before != reading.read.after {
                    let look = Look(photo: photo, listed: listed, reading: reading, copies: [])
                    found[photo] = try settle(look, look.compare(.none, .notAsked), era)
                } else { read.append((photo, listed, reading)) }
            }
        }
        // The library began again under this look: nothing it said goes with a mark from before.
        guard await library.era == era else { return photos.map { .waits($0) } }
        if !read.isEmpty {
            // Without the whole tree nobody knows what is there already: nothing is sent, and nothing left out.
            if let files = await vault.photoFiles(in: place) { try await decide(read, among: files, into: &found, era) } else {
                for (photo, _, _) in read { found[photo] = .waits(photo) }
            }
        }
        // The library has one photo twice: the second is found there once the first has landed.
        var on: Set<String> = []
        return photos.map { photo in
            if case .goes(let going) = found[photo], going.over == nil, !on.insert(going.fingerprint).inserted { return .waits(photo) }
            return found[photo] ?? .waits(photo)
        }
    }

    private func decide(_ read: [(PhotoRef, ListedPhoto?, Reading)], among files: [Opened], into found: inout [PhotoRef: PhotoFound], _ era: String) async throws {
        var known: [String: [PhotoCopy]] = [:]
        var silent: [UInt64: [Opened]] = [:]
        for file in files {
            try Task.checkCancellation()
            guard let copy = file.photoCopy else { continue }
            if let print = try await print(of: file) { known[print, default: []].append(copy) }
            // Its record doesn't say what its bytes are: compared by reading it once, if one of the same exact size comes up.
            else if let size = file.size { silent[size, default: []].append(file) }
        }
        var looks: [Look] = []
        var asks: Set<PhotoCopy> = []
        for (photo, listed, reading) in read {
            var copies = known[reading.read.fingerprint] ?? []
            do {
                for file in silent[reading.size] ?? [] { if let copy = try await sameBytes(file, reading) { copies.append(copy) } }
            } catch is NoAnswer {
                found[photo] = .waits(photo)
                continue
            }
            let look = Look(photo: photo, listed: listed, reading: reading, copies: copies)
            looks.append(look)
            // What this photo's answers will be needed of, so that many are asked about at once.
            switch look.compare(look.matched, .notAsked).step {
            case .ask: asks.formUnion(copies)
            case .target: asks.formUnion(copies + [listed?.copy].compactMap { $0 })
            default: break
            }
        }
        // A folder that is closed: the month's question about its photos says so (`recheck`).
        var said: [PhotoCopy: CopySaid] = [:]
        do { said = try await ask(asks) } catch DriveAPIError.notFound {}
        for look in looks { found[look.photo] = try await resolve(look, said, era) }
        // A photo that was found in HushOS stands at its file from now on, so none that was looked at before may go over it.
        // Each is decided once more at most, so this ends whatever the answers are; what still would go over one waits.
        func overNeeded(_ look: Look) throws -> Bool {
            guard case .goes(let going) = found[look.photo], let over = going.over else { return false }
            return try mirror.photoNeeded(by: look.photo, at: place, over)
        }
        var left = looks
        while true {
            let again = try left.filter(overNeeded)
            if again.isEmpty { break }
            let photos = Set(again.map(\.photo))
            left.removeAll { photos.contains($0.photo) }
            for look in again { found[look.photo] = try await resolve(look, said, era) }
        }
        for look in looks where try overNeeded(look) { found[look.photo] = .waits(look.photo) }
    }

    /* One photo, until the core has no question left. Each is answered once: asked again, the photo waits for the next look. `said`: the server's word on each copy, as far as it gave one. */
    private func resolve(_ look: Look, _ said: [PhotoCopy: CopySaid], _ era: String) async throws -> PhotoFound {
        try Task.checkCancellation()
        var (matched, over) = (look.matched, PhotoOver.notAsked)
        while true {
            let compared = look.compare(matched, over)
            switch compared.step {
            case .target where over == .notAsked:
                guard let listed = look.listed else { return .waits(look.photo) }
                over = try await replaceable(look.photo, listed.copy, said)
            case .ask where matched == .found:
                switch photoAnswered(asked: UInt32(look.copies.count), said: look.copies.compactMap { said[$0] }) {
                case .kept(let copy), .deleted(let copy): return try keep(look, look.copies[Int(copy)], compared, era)
                case .wait: return .waits(look.photo)
                case .send: matched = .noneCounts
                }
            default: return try settle(look, compared, era)
            }
        }
    }

    /*
     * Whether what was sent may get a new version (`PhotoOver`). Its shares and links are asked of the server now, not the
     * tree, which may not have heard of one made a moment ago.
     */
    private func replaceable(_ photo: PhotoRef, _ sent: PhotoCopy, _ said: [PhotoCopy: CopySaid]) async throws -> PhotoOver {
        guard await vault.photoFile(sent.id, in: place)?.version == sent.versionId else { return .taken }
        if try mirror.photoNeeded(by: photo, at: place, sent) { return .taken }
        guard let word = said[sent] else { return .unknown }
        guard word.state == "there", word.placed else { return .taken }
        switch try await sharedItself(sent) {
        case nil: return .unknown
        case true?: return .taken
        case false?: return .free
        }
    }

    /* The copy that was found stands for the photo from now on. */
    private func keep(_ look: Look, _ copy: PhotoCopy, _ compared: PhotoCompared, _ era: String) throws -> PhotoFound {
        guard let list = compared.list else { return .waits(look.photo) }
        let sent = photoLanded(list: list, asRead: true, listed: look.listed?.sent)
        try mirror.putPhoto(look.photo, at: place, ListedPhoto(sent: sent, copy: copy, askedAt: now(), shared: place.open), era: era)
        return .settled(look.photo)
    }

    private func settle(_ look: Look, _ compared: PhotoCompared, _ era: String) throws -> PhotoFound {
        let photo = look.photo
        // The list is taken from every answer, `read` too: that one drops the mark of a photo that changed as it was read.
        func kept() throws {
            guard var row = look.listed, let sent = compared.list else { return }
            row.sent = sent
            try mirror.putPhoto(photo, at: place, row, era: era)
        }
        switch compared.step {
        case .same, .leave:
            try kept()
            return .settled(photo)
        case .hidden:
            try kept()
            return .hidden(photo)
        case .read, .ask, .target:
            try kept()
            return .waits(photo)
        case .send, .edited, .original:
            guard let sent = compared.list else { return .waits(photo) }
            return .goes(PhotoGoing(photo: photo, step: compared.step, fingerprint: look.reading.fingerprint, over: compared.over ? look.listed?.copy : nil, list: sent, era: era))
        }
    }

    /*
     * `going` is in HushOS as `copy`. `asRead`: the bytes sent were those it was decided by; if the photo changed on its way
     * nobody knows them, and the next look reads it again.
     */
    public func landed(_ going: PhotoGoing, as copy: PhotoCopy, asRead: Bool) throws {
        let sent = photoLanded(list: going.list, asRead: asRead, listed: try mirror.photo(going.photo, at: place)?.sent)
        try mirror.putPhoto(going.photo, at: place, ListedPhoto(sent: sent, copy: copy, askedAt: now(), shared: place.open), era: going.era, over: going.over)
    }

    /*
     * The month's question: whether what this phone sent is still there. At most `most` photos, those asked about longest ago
     * first; how many got an answer. Nothing is changed without one. A photo whose stored file was lost is sent by the next
     * look, and said to be lost until HushOS has the same bytes again.
     */
    public func recheck(most: Int = 200) async throws -> Int {
        let due = try mirror.photosToAsk(at: place, before: now().addingTimeInterval(-Self.month), most: most)
        if due.isEmpty { return 0 }
        let copies = Set(due.map(\.1.copy))
        var said: [PhotoCopy: CopySaid]
        do { said = try await ask(copies) } catch DriveAPIError.notFound {
            // The question itself is refused where the whole folder is closed, and also where the person may only look there now.
            // The phone's own families say which, brought up to date first.
            guard let closed = await vault.photoSpaceClosed(place.space) else { return 0 }
            guard closed else { throw PhotoPlaceClosed() }
            said = Dictionary(uniqueKeysWithValues: copies.map { ($0, CopySaid(state: "gone", placed: false)) })
        }
        var files: [PhotoCopy: Vault.PhotoFile] = [:]
        for copy in copies { files[copy] = await vault.photoFile(copy.id, in: place) }
        // Whose the version after it is can't be told while the tree still has the one that was asked about.
        func behind(_ copy: PhotoCopy) -> Bool { said[copy]?.state == "replaced" && (files[copy] == nil || files[copy]?.version == copy.versionId) }
        var fresh = true
        if copies.contains(where: behind) {
            fresh = try await vault.photoTreeUpToDate(place.space)
            for copy in copies { files[copy] = await vault.photoFile(copy.id, in: place) }
        }
        var answered = 0
        for (photo, row) in due {
            guard let word = said[row.copy] else { continue }
            let file = files[row.copy]
            if behind(row.copy), !fresh || file != nil { continue }
            // Open to others now, or when it was last asked about: `gone` says nothing of where it was.
            let open = place.open || word.state != "gone" && !word.placed
            let sent = photoChecked(sent: row.sent, state: word.state, inFolder: file?.inFolder == true, shared: open || row.shared, ownVersion: file?.own == true,
                                    overtaken: try mirror.photoOvertaken(at: place, row.copy))
            try mirror.photoChecked(photo, at: place, row.copy, lost: sent.lost, askedAt: now(), shared: open || word.state == "gone" && row.shared)
            answered += 1
        }
        return answered
    }

    /* How many photos of this place aren't backed up any more, and why. */
    public func lost() throws -> [PhotoLoss: Int] { try mirror.photosLost(at: place) }

    // MARK: The phone

    /* One reading of a photo's bytes, the library's mark taken before and after it. */
    private func read(_ photo: PhotoRef, whole: Bool) async throws -> Reading {
        let before = await library.mark(of: photo)
        let untouched = await library.untouched(photo)
        let hashing = Hashing()
        try await library.read(photo) { try hashing.take($0) }
        let (fingerprint, size) = hashing.end()
        // The person may have changed what the phone shows meanwhile: bytes read half with places would count as whole.
        let shows = await library.whole()
        let read = PhotoRead(before: before, after: await library.mark(of: photo), exact: await library.exact, fingerprint: list.keyed(fingerprint), whole: whole && shows, untouched: untouched)
        return Reading(read: read, fingerprint: fingerprint, size: size)
    }

    /* The library hands its pieces over on a thread of its own, one after another. */
    private final class Hashing: @unchecked Sendable {
        private let lock = NSLock()
        private var hash = SHA256()
        private var size: UInt64 = 0
        func take(_ piece: Data) throws {
            try Task.checkCancellation()
            lock.withLock {
                hash.update(data: piece)
                size += UInt64(piece.count)
            }
        }
        func end() -> (String, UInt64) { lock.withLock { (base64urlEncode(bytes: Data(hash.finalize())), size) } }
    }

    // MARK: HushOS

    /* What the file's bytes are, by this account's own word alone: whoever can edit a file can write any fingerprint into its record. */
    private func print(of file: Opened) async throws -> String? {
        guard let version = file.node.currentVersion?.id else { return nil }
        let name = version + "|" + (file.metadata.attributes[photoAttribute()] ?? "")
        let print: String
        if let held = prints[name] { print = held } else {
            print = await vault.ownPhoto(of: file)?.fingerprint.map(list.keyed) ?? Self.none
            prints[name] = print
        }
        return try print == Self.none ? mirror.photoRead(version) : print
    }

    /* The file, if its bytes are the photo's: read from HushOS once, and what they are is kept. NoAnswer where that can't be told now. */
    private func sameBytes(_ file: Opened, _ reading: Reading) async throws -> PhotoCopy? {
        guard let copy = file.photoCopy else { return nil }
        if let print = try mirror.photoRead(copy.versionId) { return print == reading.read.fingerprint ? copy : nil }
        // Only one that would count is worth fetching.
        var said: [PhotoCopy: CopySaid] = [:]
        do { said = try await ask([copy]) } catch DriveAPIError.notFound {}
        guard let word = said[copy] else { throw NoAnswer() }
        guard word.placed, word.state == "there", let print = try await fetched(file, copy) else { return nil }
        return print == reading.read.fingerprint ? copy : nil
    }

    /* Nil for one whose bytes don't come whole: the photo goes up, for a copy nobody can read is none. */
    private func fetched(_ file: Opened, _ copy: PhotoCopy) async throws -> String? {
        let hashing = Hashing()
        do { try await vault.readThrough(file, versionId: copy.versionId) { try hashing.take($0) } } catch {
            try Task.checkCancellation()
            if error is CancellationError || Self.ended(error) { throw error }
            switch error {
            // What HushOS handed over isn't the file, or it has none.
            case is CoreError, DriveAPIError.notFound: return nil
            case DriveAPIError.server(let status, _) where 400 ..< 500 ~= status && ![403, 408, 429].contains(status): return nil
            // Anything else says nothing of the copy: no network, a family that was closed.
            default: throw NoAnswer()
            }
        }
        let print = list.keyed(hashing.end().0)
        try mirror.putPhotoRead(copy.versionId, print)
        return print
    }

    /*
     * The server's word on each of these, asked once however many photos wait for it; one it gave none on is left out.
     * `notFound` where the question itself is refused.
     */
    private func ask(_ copies: Set<PhotoCopy>) async throws -> [PhotoCopy: CopySaid] {
        let all = Array(copies)
        var said: [PhotoCopy: CopySaid] = [:]
        for question in photoQuestions(files: all.map(\.id)) {
            try Task.checkCancellation()
            let asked = question.map { all[Int($0)] }
            do {
                for (copy, word) in zip(asked, try await vault.api.checkCopies(workspaceId: place.space, within: place.open ? place.folder : nil, asked)) { said[copy] = word }
            } catch where Self.unanswered(error) {
                // Too many questions this minute, or a server that is down: the next look asks again.
                break
            }
        }
        return said
    }

    /* Whether the file itself, not a folder above it, has a share or a link; nil when the server didn't say. */
    private func sharedItself(_ copy: PhotoCopy) async throws -> Bool? {
        do {
            if try await !vault.api.shares(of: copy.id, workspaceId: place.space).isEmpty { return true }
            return try await !vault.api.links(of: copy.id, workspaceId: place.space).isEmpty
        } catch {
            try Task.checkCancellation()
            if Self.ended(error) { throw error }
            return nil
        }
    }

    private static func ended(_ error: any Error) -> Bool { if case DriveAPIError.notAuthenticated = error { true } else { false } }
    private static func unanswered(_ error: any Error) -> Bool {
        switch error {
        case DriveAPIError.transport: true
        case DriveAPIError.server(let status, _): status == 429 || status >= 500
        default: false
        }
    }
}

extension Opened {
    var photoCopy: PhotoCopy? { isFolder ? nil : node.currentVersion.map { PhotoCopy(id: id, versionId: $0.id) } }
}

extension DriveAPI {
    /*
     * Whether these files are still here at the versions named (photo backup): in `within`, or, without it, where nobody but
     * the drive's owner can open them. At most 200 at once. Changes nothing.
     */
    func checkCopies(workspaceId: String, within: String?, _ copies: [PhotoCopy]) async throws -> [CopySaid] {
        struct Answer: Decodable { let id: String; let state: String; let placed: Bool }
        struct Body: Decodable { let results: [Answer] }
        var body: [String: Any] = ["items": copies.map { ["id": $0.id, "versionId": $0.versionId] }]
        body["within"] = within
        let answers = try await performPublic(try mutationPublic("/workspaces/\(workspaceId)/copies/check", body: body), as: Body.self).results
        // Each in its place, or one file's answer would be taken for another's.
        guard answers.map({ $0.id.lowercased() }) == copies.map({ $0.id.lowercased() }) else { throw DriveAPIError.transport(DriveAPIError.noReply) }
        return answers.map { CopySaid(state: $0.state, placed: $0.placed) }
    }
}

extension Vault {
    func photoStore() -> (url: URL, stands: @Sendable () -> Bool)? { mirror.map { ($0.url, $0.stands) } }

    /*
     * Every file of the place's drive, those in the Trash too, or a photo the person deleted would come back; nil while the
     * tree isn't whole. In a family folder only what this account sealed: a copy somebody else put there is theirs.
     */
    func photoFiles(in place: PhotoTarget) -> [Opened]? {
        let rows: [Opened]
        if isFamilyWorkspace(place.space) {
            guard let index = areaIndexes[place.space], index.pulled else { return nil }
            rows = index.ids.compactMap { trustedRow(NodeRef(workspaceId: place.space, nodeId: $0)) }.filter(isOwnVersion)
        } else {
            guard place.space == shownWorkspace?.workspaceId.lowercased(), let ids = catalogueHeldIds() else { return nil }
            rows = ids.compactMap { trustedRow(NodeRef(workspaceId: place.space, nodeId: $0)) }
        }
        return rows.filter { $0.photoCopy != nil }
    }

    /* Whether this account made the version there now: after a key change that is who first wrote it, not who sealed it again. */
    private func isOwnVersion(_ file: Opened) -> Bool {
        guard let version = file.node.currentVersion else { return false }
        return (version.rekey == nil ? version.signer : version.rekey?.origin.signer)?.id.lowercased() == session.userId.lowercased()
    }

    struct PhotoFile {
        let version: String?
        let inFolder: Bool
        /* This account made that version. */
        let own: Bool
    }
    func photoFile(_ id: String, in place: PhotoTarget) -> PhotoFile? {
        guard let file = trustedRow(NodeRef(workspaceId: place.space, nodeId: id)) else { return nil }
        var above = file.node.parentId?.lowercased()
        var inFolder = false
        for _ in 0 ..< 256 {
            guard let at = above, !inFolder else { break }
            inFolder = at == place.folder
            above = trustedRow(NodeRef(workspaceId: place.space, nodeId: at))?.node.parentId?.lowercased()
        }
        return PhotoFile(version: file.photoCopy?.versionId, inFolder: inFolder, own: isOwnVersion(file))
    }

    /* Brings the place's tree up to date; false when it couldn't be. What the screens don't hear of is owed to their next sync. */
    func photoTreeUpToDate(_ space: String) async throws -> Bool {
        do {
            if isFamilyWorkspace(space) {
                guard let families = FamilySync.shared(for: self), let group = await families.familyAreas()[space],
                      let summary = try await families.list().first(where: { $0.id.lowercased() == group.lowercased() }) else { return false }
                if case .accepted = await families.sync(summary) { return true }
                return false
            }
            guard let touched = try await sync() else { return false }
            catalogueOwed.formUnion(touched)
            return true
        } catch {
            try Task.checkCancellation()
            if case DriveAPIError.notAuthenticated = error { throw error }
            return false
        }
    }

    /* Whether the family folder is closed to this person, once its families are up to date; nil when that can't be told. */
    func photoSpaceClosed(_ space: String) async -> Bool? {
        if space == shownWorkspace?.workspaceId.lowercased() { return nil }
        guard let families = FamilySync.shared(for: self), let group = await families.familyAreas()[space] else { return isFamilyWorkspace(space) ? nil : true }
        guard let listed = try? await families.list() else { return nil }
        guard let summary = listed.first(where: { $0.id.lowercased() == group.lowercased() }) else { return true }
        switch await families.sync(summary) {
        case .accepted: return await families.familyAreas()[space] == nil
        case .wiped: return true
        default: return nil
        }
    }
}
