import CryptoKit
import Foundation
import HushOSCore

/* The end of a whole look, thrown by whoever is asked whether a photo may be read: it says nothing of that photo. */
protocol EndsPhotoLook: Error {}

/* What is to be done about one photo now. */
public enum PhotoFound: Sendable, Equatable {
    /* Backed up, or deleted in HushOS by the person. */
    case settled(PhotoRef)
    /* Changed while the phone hides places: not backed up until it shows them. */
    case hidden(PhotoRef)
    /* Nothing could be decided: it changed while it was read, or HushOS didn't answer. The next look asks again. */
    case waits(PhotoRef)
    /*
     * HushOS has a file of its size whose contents aren't known yet, and this look didn't read it: the network is to be spared,
     * the battery is low, or it had read enough. It is neither backed up nor about to go up.
     */
    case compares(PhotoRef)
    /*
     * It would go up, but HushOS has a file that doesn't open on this phone and may be this very photo. Not sent for as long as
     * that lasts, which may be for good, unless the person says "Back up anyway" (`PhotoList.asked`).
     */
    case mayBeThere(PhotoRef)
    /* No longer on the phone, or not the app's to see. */
    case gone(PhotoRef)
    case goes(PhotoGoing)
}

/*
 * A photo that goes up as a file of its own, whatever `step` says (send or edited): backup never writes over, moves or deletes
 * what is in HushOS. `era`: the library's when it was read.
 */
public struct PhotoGoing: Sendable, Equatable {
    public let photo: PhotoRef
    public let step: PhotoStep
    public let fingerprint: String
    /* Of the bytes that have it. */
    public let size: UInt64
    var compared: PhotoCompared
    let era: String
    /* The SHA-256 of each part, one after the other, where the look was asked for them and read the photo itself. */
    var parts: Data? = nil
}

/* What became of a photo that is settled. */
enum PhotoKept: Equatable, Sendable {
    case thrownAway
    /* `print`: of the bytes that are there, as the phone's list has it. `name`: its name there. `video`: whether one with its number lies beside it. */
    case there(pair: String?, print: String, copy: PhotoCopy, name: String?, video: Bool)
}

/*
 * What a place has in HushOS. `shut`: what is there and says nothing of its contents here, so that it may be any photo of its
 * length; nil for one that doesn't even say what it is. `all`: whoever put it there, for a name that is taken is taken.
 */
struct PhotoTree {
    let files: [Opened]
    let shut: [NodeView?]
    var all: [Opened] = []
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
 * sent a second time. That is why the tree is brought up to date each time.
 *
 * `mayRead`: whether files may be read from HushOS now to compare them, by the rule for uploads (`backupHeld`). Asked before
 * each piece. `again`: whether one is read once more, after so many readings that broke off halfway (`photoReadAgain`).
 */
public actor PhotoFinder {
    private let vault: Vault
    private let library: any PhotoLibrary
    private let place: PhotoTarget
    private let mayRead: @Sendable () -> Bool
    private let again: @Sendable (Int) -> Bool
    private let now: @Sendable () -> Date
    private let list: PhotoList
    private var mirror: Mirror { list.mirror }
    private let given: FamilySync?
    private var families: FamilySync? { given ?? FamilySync.shared(for: vault) }

    /* Fingerprints of files already opened here, by version and value, held by this phone's key; `none` where the record doesn't say. In memory alone. */
    private var prints: [String: String] = [:]
    private static let none = ""

    /* Files HushOS has no bytes of, by its own word: not asked for again by this finder. */
    private var empty: Set<String> = []

    /* How many files of HushOS this finder has settled by reading them, each once, and whether its last look had no answer from there. */
    private(set) var compared = 0
    private(set) var unheard = false
    /* What was read of the photos whose comparing isn't over, with the era it was read in: a long video isn't read again for each file it is compared with. */
    private var begun: [PhotoRef: (era: String, reading: Reading)] = [:]

    /* The names in the very folder photos go to, as the last look at an edited one found it. */
    private(set) var names: [String] = []
    /* What this account has there that opens here, as the last look found it. */
    private var files: [Opened] = []

    /* What the last month's question (`recheck`) found to be lost of the photos it asked about. */
    private(set) var missed: Set<PhotoRef> = []

    /* What HushOS said of these couldn't be written down for Files (`Vault.note`): their photos stay due for the month's question. */
    private var unnoted: Set<PhotoCopy> = []
    private func askedAt(_ copy: PhotoCopy) -> Date { unnoted.contains(copy) ? Date(timeIntervalSince1970: 0) : now() }

    static let month: TimeInterval = 30 * 24 * 60 * 60

    private struct Reading {
        let read: PhotoRead
        let fingerprint: String
        let size: UInt64
        var parts: Data? = nil
    }
    private struct Look {
        let photo: PhotoRef
        let listed: ListedPhoto?
        let reading: Reading
        let copies: [PhotoCopy]
        func compare(_ matched: Bool) -> PhotoCompared { photoCompare(listed: listed?.sent, read: reading.read, matched: matched) }
    }
    /* HushOS couldn't be asked now. */
    private struct NoAnswer: Error {}
    /* A file that may not be read from HushOS now, or not in this look any more. */
    private struct Unread: Error {}

    /*
     * What one look asks HushOS, and what it reads from there to compare it. The server is asked about `files` a question at a
     * time, as they come up: about one at a time they would use up what it answers in a minute, and about all of them when only a
     * few are read, too. Once a question went unanswered it is asked nothing more: a photo that waits for one answer has left out
     * what else could be compared with it, so an answer that came later in the same look would send it.
     */
    private struct Reads {
        var said: [PhotoCopy: CopySaid] = [:]
        /* What the files read in this look hold, by version; `none` for one that can't be read. */
        var prints: [String: String] = [:]
        var bytes: UInt64 = 0
        var files: [PhotoCopy] = []
        var next = 0
        var unanswered = false
    }

    private func ask(_ copies: Set<PhotoCopy>, _ reads: inout Reads) async throws {
        if reads.unanswered || copies.isEmpty { return }
        reads.said.merge(try await answers(copies)) { $1 }
        reads.unanswered = copies.contains { reads.said[$0] == nil }
    }

    private func word(on copy: PhotoCopy, _ reads: inout Reads) async throws -> CopySaid? {
        while reads.said[copy] == nil, !reads.unanswered, reads.next < reads.files.count {
            let asked = reads.files[reads.next...].prefix(200)
            reads.next += asked.count
            try await ask(Set(asked), &reads)
        }
        return reads.said[copy]
    }

    init(_ vault: Vault, _ library: any PhotoLibrary, _ place: PhotoTarget, key: Data? = nil, families: FamilySync? = nil, mayRead: @escaping @Sendable () -> Bool, again: @escaping @Sendable (Int) -> Bool, now: @escaping @Sendable () -> Date = { Date() }) async throws {
        self.vault = vault
        self.library = library
        self.place = place
        self.mayRead = mayRead
        self.again = again
        self.now = now
        given = families
        list = try await PhotoList.open(for: vault, key: key)
    }

    /*
     * `compareAll`: read every photo again though nothing seems to have changed: when the library no longer says what changed,
     * and once a month where its marks prove little. `large`: those that may be too large to be copied, whose parts are hashed as
     * well. With `later` none of them is read: they wait, for reading them all could take longer than the app is given. `naming`:
     * `names` is asked for whatever is found.
     *
     * One that is to be read again goes without its mark until it is settled, so that one that can't be read now, or an edit that
     * can't be sent, stays due for the next look. A large video keeps it until it was read or can't be: read so far it is due where
     * the month's reading left off, which goes on only while the phone charges.
     */
    public func find(_ photos: [PhotoRef], compareAll: Bool = false, large: [PickedPhoto] = [], later: Bool = false, naming: Bool = false) async throws -> [PhotoFound] {
        let large = Dictionary(large.map { ($0.photo, $0) }) { first, _ in first }
        // Asked at every look, also of a finder that is kept: marks that began again mean nothing.
        let era = await library.era
        try mirror.photosFollow(era: era, gate: list.gate)
        let whole = await library.whole()
        unheard = false
        var found: [PhotoRef: PhotoFound] = [:]
        var read: [(PhotoRef, ListedPhoto?, Reading)] = []
        func due(_ photo: PhotoRef) throws {
            try mirror.changePhoto(photo, at: place, era: era, gate: list.gate) { row in
                guard var row else { return nil }
                row.sent.mark = nil
                return row
            }
        }
        for photo in photos {
            try Task.checkCancellation()
            let listed = try mirror.photo(photo, at: place)
            switch photoLook(listed: listed?.sent, mark: await library.mark(of: photo), whole: whole, compareAll: compareAll) {
            case .leave: found[photo] = .settled(photo)
            case .hidden: found[photo] = .hidden(photo)
            default:
                if compareAll {
                    if large[photo] == nil { try due(photo) }
                    begun[photo] = nil
                }
                if later, large[photo] != nil {
                    found[photo] = .waits(photo)
                    continue
                }
                let reading: Reading
                do { if let held = await held(photo, whole: whole, era) { reading = held } else { reading = try await self.read(photo, whole: whole, large: large[photo]) } } catch is NoSuchPhoto {
                    // It may come back under the mark it had, and nobody read it.
                    if compareAll { try due(photo) }
                    found[photo] = .gone(photo)
                    continue
                } catch {
                    try Task.checkCancellation()
                    if error is CancellationError || error is PhotosClosed || Vault.endsPhotoLook(error) { throw error }
                    // The phone couldn't read it now: that says nothing of what it is.
                    if compareAll { try due(photo) }
                    found[photo] = .waits(photo)
                    continue
                }
                // It changed while it was read. Its mark goes now, whatever becomes of this look: the library may come back to it.
                if reading.read.before != reading.read.after {
                    let look = Look(photo: photo, listed: listed, reading: reading, copies: [])
                    found[photo] = try settle(look, look.compare(false), era)
                } else {
                    // Before anything is asked of HushOS: with no answer the next run would take the old mark's word for these bytes.
                    if compareAll, let listed, listed.sent.fingerprint != reading.read.fingerprint { try due(photo) }
                    read.append((photo, listed, reading))
                }
            }
        }
        // The library began again under this look: nothing it said goes with a mark from before.
        guard await library.era == era else { return photos.map { .waits($0) } }
        if !read.isEmpty {
            // Without the whole tree as it is now nobody knows what is there already: nothing is sent, and nothing left out.
            if let tree = try await vault.photoTree(in: place, families, of: family()) { try await decide(read, among: tree, into: &found, era, naming: naming) } else {
                unheard = true
                for (photo, _, _) in read { found[photo] = .waits(photo) }
            }
            for (photo, _, reading) in read {
                let again = switch found[photo] {
                case .compares: true
                // A large video that couldn't go now isn't read again for the next look.
                case .goes: reading.parts != nil && backupIsLarge(size: reading.size)
                default: false
                }
                begun[photo] = again ? (era, reading) : nil
            }
        }
        try list.notAsked(found.filter {
            switch $1 {
            case .settled, .gone: true
            default: false
            }
        }.map(\.key), at: place)
        return photos.map { found[$0] ?? .waits($0) }
    }

    private func decide(_ read: [(PhotoRef, ListedPhoto?, Reading)], among tree: PhotoTree, into found: inout [PhotoRef: PhotoFound], _ era: String, naming: Bool) async throws {
        var known: [String: [PhotoCopy]] = [:]
        var silent: [UInt64: [Opened]] = [:]
        var shut = tree.shut
        files = tree.files
        for file in tree.files {
            try Task.checkCancellation()
            guard let copy = file.photoCopy else { continue }
            if let print = try await print(of: file) { known[print, default: []].append(copy) }
            // Its record doesn't say what its bytes are: compared by reading it once, if one of the same exact size comes up.
            else if let size = file.size { silent[size, default: []].append(file) } else { shut.append(file.node) }
        }
        // A photo that wouldn't go up whatever HushOS has needs nothing looked up. Nor does one that is there by a file's own word.
        let open = read.filter { photoCompare(listed: $0.1?.sent, read: $0.2.read, matched: true).step == .ask }
        var reads = Reads()
        try await ask(Set(open.flatMap { known[$0.2.read.fingerprint] ?? [] }), &reads)
        let ofKnown = reads.said
        let undecided = open.filter { !Self.decided(known[$0.2.read.fingerprint] ?? [], ofKnown) }
        let compared = Dictionary(undecided.map { ($0.0, silent[$0.2.size] ?? []) }) { first, _ in first }
        // By length, and not by photo: a thousand raw photos of one length would name a thousand files each.
        var lengths: Set<UInt64> = []
        reads.files = undecided.map(\.2.size).filter { lengths.insert($0).inserted }.flatMap { (silent[$0] ?? []).compactMap(\.photoCopy) }
        var looks: [Look] = []
        var asks: Set<PhotoCopy> = []
        for (photo, listed, reading) in read {
            var copies = known[reading.read.fingerprint] ?? []
            var left = false
            do {
                for file in compared[photo] ?? [] {
                    if Self.decided(copies, reads.said) { break }
                    if let version = file.photoCopy?.versionId, empty.contains(version) { continue }
                    // It broke off too often. The others go on: one of them may be the photo.
                    if let version = file.photoCopy?.versionId, reads.prints[version] == nil, !again(try mirror.photoBroken(version)) { left = true; continue }
                    if let copy = try await sameBytes(file, reading, &reads) { copies.append(copy) }
                }
                if left, !Self.decided(copies, reads.said) { throw Unread() }
            } catch is NoAnswer {
                found[photo] = .waits(photo)
                continue
            } catch is Unread {
                found[photo] = .compares(photo)
                continue
            }
            let look = Look(photo: photo, listed: listed, reading: reading, copies: copies)
            looks.append(look)
            // What this photo's answers will be needed of, so that many are asked about at once.
            if look.compare(!copies.isEmpty).step == .ask { asks.formUnion(copies) }
        }
        // What is lost of an earlier picture of a photo may be back, too: out of the Trash, or from another phone.
        let owed = Dictionary(uniqueKeysWithValues: try mirror.photosOwed(at: place).map { ($0, known[$0] ?? []) })
        try await ask(asks.union(owed.values.joined()).subtracting(reads.said.keys), &reads)
        unheard = reads.unanswered
        let said = reads.said
        let back = owed.filter { $1.contains { said[$0]?.placed == true && said[$0]?.state == "there" } }
        if !back.isEmpty { try mirror.photosBack(Set(back.keys), at: place, gate: list.gate) }
        var going: [Look] = []
        for look in looks {
            let its = try resolve(look, said, era)
            found[look.photo] = its
            if case .goes = its { going.append(look) }
        }
        if naming || looks.contains(where: { if case .goes(let its) = found[$0.photo] { its.step == .edited } else { false } }) {
            names = tree.all.filter { $0.node.parentId?.lowercased() == place.folder }.map(\.name)
        }
        // Asked of the core once for all of them: a first backup has thousands, and each file here is read only once for it.
        let mayBe = going.isEmpty || shut.isEmpty ? going.map { _ in false } : photosMayBe(photos: going.map(\.reading.size), shut: Array(Set(shut.map(Self.length))))
        func asked(_ mayBeThere: Bool) -> [AskedPhoto] {
            zip(going, mayBe).filter { $1 == mayBeThere }.map { look, _ in AskedPhoto(photo: look.photo, print: look.reading.read.fingerprint) }
        }
        let anyway = try list.mayBeThere(asked(true), clear: asked(false), at: place, of: await library.source)
        for one in asked(true) where !anyway.contains(one.photo) { found[one.photo] = .mayBeThere(one.photo) }
    }

    /* Whether these copies settle the photo without another being looked at: one is there, or nobody could say. */
    private static func decided(_ copies: [PhotoCopy], _ said: [PhotoCopy: CopySaid]) -> Bool {
        guard !copies.isEmpty else { return false }
        switch photoAnswered(asked: UInt32(copies.count), said: copies.compactMap { said[$0] }) {
        case .kept, .wait: return true
        case .deleted, .send: return false
        }
    }

    /* All that is known of the contents of a file that doesn't open here: nothing, where not even its row can be read. */
    private static func length(_ file: NodeView?) -> ShutFile {
        ShutFile(suite: file?.currentVersion?.contentSuite ?? 0, sealed: file?.currentVersion?.ciphertextSize.flatMap { UInt64($0) })
    }

    /* Whose folder it is; none for the own drive. Kept with the list once the family's own check said so. */
    private func family() async throws -> String? {
        guard let group = await families?.familyAreas()[place.space] else { return try mirror.photoFamily(of: place.space) }
        try mirror.keepPhotoFamily(group, of: place.space, gate: list.gate)
        return group
    }

    /* One photo. `said`: the server's word on each copy, as far as it gave one. */
    private func resolve(_ look: Look, _ said: [PhotoCopy: CopySaid], _ era: String) throws -> PhotoFound {
        try Task.checkCancellation()
        let compared = look.compare(!look.copies.isEmpty)
        guard compared.step == .ask else { return try settle(look, compared, era) }
        switch photoAnswered(asked: UInt32(look.copies.count), said: look.copies.compactMap { said[$0] }) {
        case .kept(let copy): return try keep(look, look.copies[Int(copy)], compared, era, deleted: false)
        case .deleted(let copy): return try keep(look, look.copies[Int(copy)], compared, era, deleted: true)
        case .wait: return .waits(look.photo)
        // None of them counts.
        case .send: return try settle(look, look.compare(false), era)
        }
    }

    /* The copy that was found stands for the photo from now on. What the month's question found meanwhile is in the row as it is now. */
    private func keep(_ look: Look, _ copy: PhotoCopy, _ compared: PhotoCompared, _ era: String, deleted: Bool) throws -> PhotoFound {
        try mirror.changePhoto(look.photo, at: place, era: era, gate: list.gate) { row in inHushOS(compared, row, copy, deleted: deleted) }
        try holds(copy, look.reading.read.fingerprint)
        return .settled(look.photo)
    }

    private func inHushOS(_ compared: PhotoCompared, _ row: ListedPhoto?, _ copy: PhotoCopy, deleted: Bool = false) -> ListedPhoto? {
        guard let list = compared.list else { return nil }
        var sent = photoLanded(list: list, placeOnly: compared.placeOnly, listed: row?.sent)
        // Only in the Trash: where others can change things nobody knows who put it there, so it is said at once as the month's question would.
        if deleted, let checked = photoChecked(sent: sent, state: "trashed", file: nil, shared: place.open) { sent = checked }
        return ListedPhoto(sent: sent, copy: copy, askedAt: askedAt(copy), shared: place.open)
    }

    private func settle(_ look: Look, _ compared: PhotoCompared, _ era: String) throws -> PhotoFound {
        let photo = look.photo
        // The list is taken from every answer, `read` too: that one drops the mark of a photo that changed as it was read. Of what
        // is lost and owed only the row as it is now speaks, and one that speaks of another file by now is left alone.
        func kept() throws {
            guard let copy = look.listed?.copy, let sent = compared.list else { return }
            try mirror.changePhoto(photo, at: place, era: era, gate: list.gate) { row in
                guard var row, row.copy == copy else { return nil }
                let (lost, owed) = (row.sent.lost, row.sent.owed)
                row.sent = sent
                (row.sent.lost, row.sent.owed) = (lost, owed)
                return row
            }
        }
        switch compared.step {
        case .same, .leave:
            try kept()
            return .settled(photo)
        case .hidden:
            try kept()
            return .hidden(photo)
        case .read, .ask:
            try kept()
            return .waits(photo)
        case .send, .edited:
            return .goes(PhotoGoing(photo: photo, step: compared.step, fingerprint: look.reading.fingerprint, size: look.reading.size, compared: compared, era: era, parts: look.reading.parts))
        }
    }

    /*
     * Of each of these, which a look settled: whether the person still has it in HushOS, and its number if it is half of a Live
     * Photo that lies in the very folder the other half goes to, since a number pairs files of one folder only. Only the plain
     * word that it is there counts. Of any other the month's question is decided now, and the next look goes by that: one that is
     * missing, set aside or replaced, which is left out, as is one the server said nothing of or something this app doesn't
     * know; and one that was deleted, which is lost at once where somebody else may have done it.
     */
    func kept(_ photos: [PhotoRef]) async throws -> [PhotoRef: PhotoKept] {
        let rows = try photos.compactMap { photo in try mirror.photo(photo, at: place).map { (photo, $0) } }
        let said = try await answers(Set(rows.map(\.1.copy)))
        var kept: [PhotoRef: PhotoKept] = [:]
        var videos: Set<String>?
        for (photo, row) in rows {
            switch said[row.copy]?.state {
            // Out of a folder others can open somebody else may have taken it. It isn't sent again either.
            case "trashed", "gone": kept[photo] = .thrownAway
            case "there":
                let pair = await vault.photoPair(row.copy, in: place)
                if pair != nil, videos == nil { videos = await vault.pairedVideos(among: files, in: place) }
                let name = files.first { $0.photoCopy == row.copy }?.name
                kept[photo] = .there(pair: pair, print: row.sent.fingerprint ?? "", copy: row.copy, name: name, video: pair.map { videos?.contains($0) == true } ?? false)
            default: break
            }
        }
        _ = try await judge(rows.filter { if case .there = kept[$0.0] { false } else { true } }, said)
        return kept
    }

    /* Whether each of these is in HushOS by the server's plain word. Nothing of one it said nothing of. */
    func there(_ copies: Set<PhotoCopy>) async throws -> [PhotoCopy: Bool] { try await answers(copies).mapValues { $0.state == "there" } }

    /* The next look reads it, whatever the library's mark says. */
    func readAgain(_ photo: PhotoRef) async throws {
        begun[photo] = nil
        try mirror.changePhoto(photo, at: place, era: await library.era, gate: list.gate) { row in
            guard var row else { return nil }
            row.sent.mark = nil
            return row
        }
    }

    /* `going` is in HushOS as `copy`, with the very bytes that have its fingerprint. */
    public func landed(_ going: PhotoGoing, as copy: PhotoCopy) throws {
        try mirror.changePhoto(going.photo, at: place, era: going.era, gate: list.gate) { row in inHushOS(going.compared, row, copy) }
        try holds(copy, list.keyed(going.fingerprint))
    }

    /*
     * What this very version holds, for the day its record no longer says so to this account (a new account key): or every later
     * photo of the same size would have it fetched. Not taken from the photo's row, which goes on to what the phone reads later.
     * `print`: as this phone keeps it.
     */
    private func holds(_ copy: PhotoCopy, _ print: String) throws {
        try mirror.putPhotoRead(copy.versionId, print, gate: list.gate)
    }

    /*
     * The month's question: whether what this phone sent is still there. At most `most` photos, those asked about longest ago
     * first; how many got an answer. Nothing is changed without one. A photo whose stored file was lost is sent by the next
     * look, and said to be lost until HushOS has the same bytes again.
     *
     * `more`: whether another `most` may be asked about; not once an answer didn't come. `since`: one that couldn't be decided
     * since then isn't asked about again; without it, one that this very call couldn't decide.
     */
    public func recheck(most: Int = 200, since: Date? = nil, more: @Sendable () -> Bool = { false }) async throws -> Int {
        var answered = 0
        missed = []
        let began = now()
        var tried = since ?? .distantFuture
        while true {
            let due = try mirror.photosToAsk(at: place, before: now().addingTimeInterval(-Self.month), tried: tried, most: most)
            tried = since ?? began
            guard let its = try await recheck(due) else { return answered }
            answered += its.answered
            if !its.heard || due.count < most || !more() { return answered }
        }
    }

    /* Whether more of them are due than were asked about since. */
    func asksMore(since: Date) throws -> Bool { try !mirror.photosToAsk(at: place, before: now().addingTimeInterval(-Self.month), tried: since, most: 1).isEmpty }

    /* Nil where there is nothing to ask, or nobody can say who the folder is open to. `heard`: the server had a word on each. */
    private func recheck(_ due: [(PhotoRef, ListedPhoto)]) async throws -> (answered: Int, heard: Bool)? {
        if due.isEmpty { return nil }
        let copies = Set(due.map(\.1.copy))
        var said: [PhotoCopy: CopySaid]
        do { said = try await ask(copies) } catch DriveAPIError.notFound {
            // The question itself is refused where the whole folder is closed, and also where the person may only look there now.
            // The family says which, as the server has it now.
            guard let closed = try await vault.photoSpaceClosed(place.space, families, of: family()) else { return nil }
            guard closed else { throw PhotoPlaceClosed() }
            said = Dictionary(uniqueKeysWithValues: copies.map { ($0, CopySaid(state: "gone", placed: false)) })
        }
        return (try await judge(due, said), copies.allSatisfy { said[$0] != nil })
    }

    /* What the server's word on their copies makes of these; how many it decided. */
    private func judge(_ due: [(PhotoRef, ListedPhoto)], _ said: [PhotoCopy: CopySaid]) async throws -> Int {
        if due.isEmpty { return 0 }
        // Open to others now, or when it was last asked about: `gone` says nothing of where it was.
        func open(_ word: CopySaid) -> Bool { place.open || word.state != "gone" && !word.placed }
        func checked(_ row: ListedPhoto, _ word: CopySaid, _ file: PhotoStands?) -> PhotoSent? {
            photoChecked(sent: row.sent, state: word.state, file: file, shared: open(word) || row.shared)
        }
        // Where a lost file is, and whose a new version, only the tree says, and only as it is now. The rest need none.
        let asksTree = due.contains { _, row in said[row.copy].map { checked(row, $0, nil) == nil } ?? false }
        let current = try await asksTree ? vault.photoTree(in: place, families, of: family()) != nil : true
        var answered = 0
        for (photo, row) in due {
            guard let word = said[row.copy] else { continue }
            let file = await current ? vault.photoStands(row.copy, in: place) : nil
            let late = unnoted.contains(row.copy), sent = checked(row, word, file)
            if sent != nil || late {
                let shared = sent == nil ? row.shared : open(word) || word.state == "gone" && row.shared
                try mirror.photoChecked(photo, at: place, row.copy, lost: (sent ?? row.sent).lost, askedAt: askedAt(row.copy), shared: shared, gate: list.gate)
            }
            if sent == nil || late { try mirror.photoUndecided(photo, at: place, now(), gate: list.gate) }
            guard let sent else { continue }
            if sent.lost != nil, sent.lost != row.sent.lost { missed.insert(photo) }
            answered += 1
        }
        return answered
    }

    /* How many photos of this place aren't backed up any more, and why. */
    public func lost() throws -> [PhotoLoss: Int] { try mirror.photosLost(at: place) }

    // MARK: The phone

    /*
     * What was read of a photo that is held back, by its list: it isn't read again while nothing says that it changed, and is
     * still found if HushOS has it by now. In place of a fingerprint a look says `print` then, with which nothing can be sent.
     */
    func remember(_ photo: PhotoRef, _ its: HeldPhoto.File, _ era: String) async {
        let read = PhotoRead(before: its.mark, after: its.mark, exact: await library.exact, fingerprint: its.print, whole: !its.blanked)
        begun[photo] = (era, Reading(read: read, fingerprint: its.print, size: its.size))
    }

    /* A large video on its way, as it was read when it was begun. */
    func remember(_ its: LargeWaiting, _ fingerprint: String, size: UInt64) async {
        guard begun[its.photo] == nil else { return }
        let read = PhotoRead(before: its.mark, after: its.mark, exact: await library.exact, fingerprint: list.keyed(fingerprint), whole: !its.blanked)
        begun[its.photo] = (its.era, Reading(read: read, fingerprint: fingerprint, size: size))
    }
    /* The next look reads it itself. */
    func forget(_ photo: PhotoRef) { begun[photo] = nil }

    /* What an earlier look read of it, while the library says that nothing has changed since. */
    private func held(_ photo: PhotoRef, whole: Bool, _ era: String) async -> Reading? {
        guard let (its, reading) = begun[photo], its == era, reading.read.whole == whole, let mark = reading.read.after, await library.mark(of: photo) == mark else { return nil }
        return reading
    }

    /*
     * One reading of a photo's bytes, the library's mark taken before and after it. `large`: a video that goes by the hashes of
     * this reading. One that broke off would make a beginning pass for the whole, so it has to be as long as the library says.
     */
    private func read(_ photo: PhotoRef, whole: Bool, large: PickedPhoto?) async throws -> Reading {
        let before = await library.mark(of: photo)
        let hashing = Hashing(inParts: large != nil)
        try await library.read(photo) { try hashing.take($0) }
        let (fingerprint, size) = hashing.end()
        if let says = large?.size, size < says { throw SourceChanged() }
        // The person may have changed what the phone shows meanwhile: bytes read half with places would count as whole.
        let shows = await library.whole()
        let read = PhotoRead(before: before, after: await library.mark(of: photo), exact: await library.exact, fingerprint: list.keyed(fingerprint), whole: whole && shows)
        return Reading(read: read, fingerprint: fingerprint, size: size, parts: hashing.parts)
    }

    /* The library hands its pieces over on a thread of its own, one after another. */
    final class Hashing: @unchecked Sendable {
        private let lock = NSLock()
        private var hash = SHA256()
        private var size: UInt64 = 0
        /* Of the part that isn't whole yet, and of those before it. */
        private var part = SHA256()
        private var whole = Data()
        private let inParts: Bool
        init(inParts: Bool = false) { self.inParts = inParts }
        func take(_ piece: Data) throws {
            try Task.checkCancellation()
            lock.withLock {
                hash.update(data: piece)
                guard inParts else { return size += UInt64(piece.count) }
                var left = piece[...]
                while !left.isEmpty {
                    let some = left.prefix(Int(PhotoParts.bytes - size % PhotoParts.bytes))
                    part.update(data: some)
                    size += UInt64(some.count)
                    left = left.dropFirst(some.count)
                    if size % PhotoParts.bytes == 0 {
                        whole.append(contentsOf: part.finalize())
                        part = SHA256()
                    }
                }
            }
        }
        /* The hash of each part, once every byte was taken. */
        var parts: Data? { lock.withLock { inParts ? whole + (size % PhotoParts.bytes != 0 || size == 0 ? Data(part.finalize()) : Data()) : nil } }
        var taken: UInt64 { lock.withLock { size } }
        func end() -> (String, UInt64) { lock.withLock { (base64urlEncode(bytes: Data(hash.finalize())), size) } }
    }

    // MARK: HushOS

    /* Has the vault hear of what changed in the place's drive, its folder's keys among it. */
    func catchUp() async throws { _ = try await vault.photoTree(in: place, families, of: family()) }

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

    /*
     * The file, if its bytes are the photo's: read from HushOS once, and what they are is kept. One in the Trash too, or a photo
     * they threw away would come back. NoAnswer where that can't be told now.
     */
    private func sameBytes(_ file: Opened, _ reading: Reading, _ reads: inout Reads) async throws -> PhotoCopy? {
        guard let copy = file.photoCopy else { return nil }
        if let print = reads.prints[copy.versionId] { return print == reading.read.fingerprint ? copy : nil }
        guard mayRead(), photoReadFits(already: reads.bytes, size: reading.size) else { throw Unread() }
        // Only one that would count is worth fetching.
        guard let word = try await word(on: copy, &reads) else { throw NoAnswer() }
        guard word.placed, ["there", "trashed"].contains(word.state) else { return nil }
        let print = try await fetched(file, copy, &reads)
        reads.prints[copy.versionId] = print
        compared += 1
        return print == reading.read.fingerprint ? copy : nil
    }

    /* `none` for one HushOS hasn't got whole: the photo goes up, for a copy nobody can read is none. */
    private func fetched(_ file: Opened, _ copy: PhotoCopy, _ reads: inout Reads) async throws -> String {
        let hashing = Hashing()
        defer { reads.bytes += hashing.taken }
        // Counted before it can break off: most often it is the phone that stops HushOS, and nothing is written then.
        let tries = try mirror.photoBroken(copy.versionId)
        try mirror.setPhotoBroken(copy.versionId, tries + 1, gate: list.gate)
        // Nothing came at all: that says nothing of the file.
        func uncounted() { if hashing.taken == 0 { try? mirror.setPhotoBroken(copy.versionId, tries, gate: list.gate) } }
        // The phone may leave its Wi-Fi in the middle of a file.
        do { try await vault.readThrough(file, versionId: copy.versionId, before: { [mayRead] in if !mayRead() { throw Unread() } }) { try hashing.take($0) } } catch is Unread {
            uncounted()
            throw Unread()
        } catch {
            uncounted()
            try Task.checkCancellation()
            if error is CancellationError || Vault.endsPhotoLook(error) { throw error }
            switch error {
            // A piece came whole and isn't of the file. Kept as what this version holds, or it would be read again at every look and
            // those behind it never.
            case is CoreError:
                try mirror.putPhotoRead(copy.versionId, Self.none, gate: list.gate)
                return Self.none
            // The server's own word, or its store's, that there are no bytes.
            case DriveAPIError.notFound, DriveAPIError.server(404, _), DriveAPIError.server(409, _):
                empty.insert(copy.versionId)
                return Self.none
            // Anything else says nothing of the copy: no network, half an answer, a family that was closed.
            default: throw NoAnswer()
            }
        }
        let print = list.keyed(hashing.end().0)
        try mirror.putPhotoRead(copy.versionId, print, gate: list.gate)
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
            var here: [PhotoCopy: CopySaid] = [:]
            do {
                for (copy, word) in zip(asked, try await vault.api.checkCopies(workspaceId: place.space, within: place.open ? place.folder : nil, asked)) { here[copy] = word }
                said.merge(here) { $1 }
                unnoted.subtract(asked)
                let late = await vault.note(here, in: place.space)
                unnoted.formUnion(late)
                // On disk at once: whoever asked may look at no photo of theirs, and this may be the last that the app does.
                try mirror.photosDue(late, gate: list.gate)
            } catch where Self.unanswered(error) {
                // Too many questions this minute, or a server that is down: the next look asks again.
                break
            }
        }
        return said
    }

    /* The same as `ask` in a folder that is closed, too: the month's question about its photos says so (`recheck`). */
    private func answers(_ copies: Set<PhotoCopy>) async throws -> [PhotoCopy: CopySaid] {
        do { return try await ask(copies) } catch DriveAPIError.notFound { return [:] }
    }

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
     * the drive's owner can open them. At most 200 at once. Changes nothing. `notFound` is the server's own word (`certain`).
     */
    func checkCopies(workspaceId: String, within: String?, _ copies: [PhotoCopy]) async throws -> [CopySaid] {
        struct Answer: Decodable { let id: String; let state: String; let placed: Bool }
        struct Body: Decodable { let results: [Answer] }
        var body: [String: Any] = ["items": copies.map { ["id": $0.id, "versionId": $0.versionId] }]
        body["within"] = within
        let answers = try await performPublic(try mutationPublic("/workspaces/\(workspaceId)/copies/check", body: body), as: Body.self, certain: true).results
        // Each in its place, or one file's answer would be taken for another's.
        guard answers.map({ $0.id.lowercased() }) == copies.map({ $0.id.lowercased() }) else { throw DriveAPIError.transport(DriveAPIError.noReply) }
        return answers.map { CopySaid(state: $0.state, placed: $0.placed) }
    }
}

extension Vault {
    func photoStore() -> (url: URL, stands: @Sendable () -> Bool)? { mirror.map { (URL(fileURLWithPath: $0.path), $0.stands) } }

    /*
     * What the place has now, those in the Trash too, or a photo the person deleted would come back; nil unless the tree was brought
     * up to date and is whole, by keys that are open in this very vault. What the screens don't hear of is owed to their next sync.
     * `family`: whose folder it is; none for the own drive.
     */
    func photoTree(in place: PhotoTarget, _ families: FamilySync?, of family: String?) async throws -> PhotoTree? {
        let tree: PhotoTree?
        do { tree = if let family { try await photoTree(in: place.space, families, of: family) } else { try await ownPhotoTree(in: place.space) } } catch {
            try Task.checkCancellation()
            if Self.endsPhotoLook(error) { throw error }
            return nil
        }
        // Where others can add photos only what this account put there: a copy somebody else has is theirs to delete.
        let mineOnly = family != nil || place.open
        func counts(_ file: NodeView) -> Bool { !file.isFolder && file.currentVersion != nil && (!mineOnly || isOwnVersion(file)) }
        return tree.map { PhotoTree(files: $0.files.filter { counts($0.node) }, shut: $0.shut.filter { $0.map(counts) ?? true }, all: $0.files) }
    }

    private func ownPhotoTree(in space: String) async throws -> PhotoTree? {
        guard let touched = try await sync() else { return nil }
        catalogueOwed.formUnion(touched)
        guard space == shownWorkspace?.workspaceId.lowercased(), let ids = catalogueHeldIds() else { return nil }
        let files = ids.compactMap { trustedRow(NodeRef(workspaceId: space, nodeId: $0)) }
        let opened = Set(files.map { $0.id.lowercased() })
        let left = ids.filter { !opened.contains($0.lowercased()) }
        guard !left.isEmpty else { return PhotoTree(files: files, shut: []) }
        guard let bodies = mirror?.bodies(space, left) else { return nil }
        return PhotoTree(files: files, shut: left.map { id in bodies[id]?.body.flatMap { try? JSONDecoder().decode(NodeView.self, from: $0) } })
    }

    /* A family's folder has a feed of its own, read only once its family was checked. */
    private func photoTree(in space: String, _ families: FamilySync?, of family: String) async throws -> PhotoTree? {
        guard let families else { return nil }
        try await families.ensureOpen(family)
        // Without its keys no row opens, and the folder would look empty.
        guard isFamilyWorkspace(space), areaLedger.isArea(workspaceId: space) else { return nil }
        return try await areaHeld(space).map { PhotoTree(files: $0.open, shut: $0.shut) }
    }

    /* Whether this account made the version there now: after a key change that is who first wrote it, not who sealed it again. */
    private func isOwnVersion(_ file: NodeView) -> Bool {
        guard let version = file.currentVersion else { return false }
        return (version.rekey == nil ? version.signer : version.rekey?.origin.signer)?.id.lowercased() == session.userId.lowercased()
    }

    /* Where the tree has the file; nil when it hasn't, or has a newer row of it, or of a folder above it, that doesn't open. */
    func photoStands(_ copy: PhotoCopy, in place: PhotoTarget) -> PhotoStands? {
        let ref = NodeRef(workspaceId: place.space, nodeId: copy.id)
        guard !unplaced(NodeRef(workspaceId: place.space, nodeId: copy.id.lowercased())), catalogueClosed[ref] == nil, let file = trustedRow(ref) else { return nil }
        var above = file.node.parentId?.lowercased()
        var inFolder = false
        for _ in 0 ..< 256 {
            guard let at = above, !inFolder else { break }
            inFolder = at == place.folder
            above = trustedRow(NodeRef(workspaceId: place.space, nodeId: at))?.node.parentId?.lowercased()
        }
        return PhotoStands(inFolder: inFolder, sameVersion: file.photoCopy?.versionId == copy.versionId, ownVersion: isOwnVersion(file.node))
    }

    /* The numbers of the Live Photos' videos this account has in that folder itself, but for those in the Trash. */
    func pairedVideos(among files: [Opened], in place: PhotoTarget) -> Set<String> {
        Set(files.compactMap { file in
            guard file.node.trashedAt == nil, file.node.parentId?.lowercased() == place.folder, ItemKind.of(file) == .video,
                  case .liveVideo(let id) = ownPhoto(of: file)?.pair else { return nil }
            return id
        })
    }

    /* The number this account gave the file as half of a Live Photo, if it is in that folder itself. */
    func photoPair(_ copy: PhotoCopy, in place: PhotoTarget) -> String? {
        guard let file = trustedRow(NodeRef(workspaceId: place.space, nodeId: copy.id)), file.node.parentId?.lowercased() == place.folder else { return nil }
        return switch ownPhoto(of: file)?.pair {
        case .liveStill(let id), .liveVideo(let id): id
        default: nil
        }
    }

    /* The session is over, or the server asks for a newer app: no look gets further, and the person has to hear of it. */
    static func endsPhotoLook(_ error: any Error) -> Bool {
        switch error {
        case DriveAPIError.notAuthenticated, DriveAPIError.server(426, _), is SessionOver, is EndsPhotoLook: true
        default: false
        }
    }

    /*
     * Whether the family folder is closed to this person, by the family as the server has it now; nil when that can't be told.
     * Not by the folders this phone knows: it goes on knowing one that was deleted (`familyAreas`).
     */
    func photoSpaceClosed(_ space: String, _ families: FamilySync?, of group: String?) async throws -> Bool? {
        guard let families, let group else { return nil }
        do {
            guard let listed = try await families.list().first(where: { $0.id.lowercased() == group.lowercased() }) else {
                // A list can leave a family out by mistake; only its own answer says that the person isn't in it.
                return try await families.notMember(group) ? true : nil
            }
            switch await families.sync(listed) {
            case .accepted(let view): return !view.areas.contains { $0.workspaceId.lowercased() == space }
            case .wiped: return true
            default: return nil
            }
        } catch {
            try Task.checkCancellation()
            if Self.endsPhotoLook(error) { throw error }
            return nil
        }
    }
}
