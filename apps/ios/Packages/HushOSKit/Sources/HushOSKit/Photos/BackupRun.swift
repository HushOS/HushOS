import Foundation
import HushOSCore
import Synchronization

/* The phone as backup has to know it, asked anew before anything is sent or read. */
public protocol BackupPhone: Sendable {
    func now() -> BackupNow
    /* Whether the person lets backup use mobile data. */
    var mobileData: Bool { get }
    var charging: Bool { get }
    /* Of the day here, 0 to 23. */
    var hour: Int { get }
    /* The bytes free on it; nil where that can't be told. */
    var room: UInt64? { get }
}

/*
 * What became of an upload the system sends. `lost`: it gave up, or its parts are gone, but for those that are at the store by
 * then, by their numbers. A large video goes on with the others; any other photo goes from its beginning.
 */
public enum BackupCarried: Equatable, Sendable {
    case going
    /* How the store called each part, in order. */
    case sent([String])
    case lost([Int: String])
}

/*
 * Who sends what is sealed: the system, which goes on while the app is closed. By the server's upload ids, and over starts of the
 * app: whatever it was given it still knows, until it is told to forget it.
 */
public protocol BackupCarrier: Sendable {
    /* Where the parts of an upload are written before `carry`; the carrier's own from then on. */
    func directory(for uploadId: String) -> URL
    /*
     * Sends the `part-N` in there, each to its address and to a fresh one where that expired: the parts `urls` names, which may be
     * a few in the middle of a large video. `sent` then has the etags of just those, in order. Once it was told to forget them it
     * may be given others of the same upload.
     *
     * `session`: the one they were sealed in, by its tag (`SharedKeychain.Session.tag`). A sign-out can fall between the last look
     * at it and this. So it is compared with the one signed in now in the very step that takes the upload, and with another there,
     * or none, nothing is taken and SessionOver thrown. As a session ends the carrier stops all it has of it, and its files go.
     *
     * `asking`: the word on the photo itself (`BackupMay`), asked in that step too, as its last thing: whoever gives something may
     * have waited for it since. What it throws is thrown on, and nothing is taken.
     *
     * `mobileData`: only then over it. Once the person turns that off it holds for everything the carrier has already, at once:
     * what is on its way stops, and goes on over Wi-Fi. Turned on, it stops nothing that is on its way.
     *
     * `family`: it goes into a family's folder. Behind the app's lock such a one sends what it was given and nothing again, and asks
     * for no address: the phone doesn't hear then whether the person still may (docs/photos-design.md 3.8).
     */
    func carry(_ uploadId: String, in space: String, family: Bool, urls: [Int: String], mobileData: Bool, for session: String, asking: @Sendable () throws -> Void) async throws
    /* Everything it has. One it can't say anything of just now is still `going`; nil where it can't say what it has. */
    func carried() async -> [String: BackupCarried]?
    /* Lets go of their files, and stops sending them: all at once, for each time the system is asked what it has. */
    func forget(_ uploadIds: [String]) async
    /* The person's word on mobile data, for everything it has: said at each start before anything else is asked of it, and as the word changes. */
    func use(mobileData: Bool) async
}
extension BackupCarrier {
    public func forget(_ uploadId: String) async { await forget([uploadId]) }
}

/*
 * Where one photo stands once a run is over. Whatever was backed up, or thrown away in HushOS by the person, is `inHushOS`.
 *
 * `placeInVideo`: a Live Photo whose video says where it was taken while its picture doesn't; `placeUnread`: whether it says so
 * can't be told. It goes once the person wants it as it is (`Vault.backUpAnyway`), or either half changed. `noRoom`: the phone
 * has too little free to get it ready. `older`: not in HushOS, and the person has to say whether it is to go up
 * (`PhotoList.older`).
 */
public enum BackupStands: Hashable, Sendable {
    case inHushOS, hidden, waits, compares, mayBeThere, tooLarge, placeInVideo(HeldBackup), placeUnread(HeldBackup), noRoom, older

    /* Of one that waits for the person's yes: what `Vault.backUpAnyway` takes. */
    public var held: HeldBackup? {
        switch self {
        case .placeInVideo(let its), .placeUnread(let its): its
        default: nil
        }
    }
}

/* Why a run ended. */
public enum BackupEnds: Equatable, Sendable {
    /* It got to every photo. Some may wait all the same (`BackupStands`). */
    case through
    case held(BackupHold)
    case asks(BackupQuestion?)
    /* The backup record can't be gone by, or somebody this app doesn't know can open the folder. */
    case unsure(BackupDecision)
    /* The person chose another folder meanwhile, or turned backup off. Nothing waits for this one any more. */
    case notChosen
    /* Who can open the folder couldn't be read. */
    case unchecked
    case stopped(BackupStop)
    /* The phone's photos can't be read at all. */
    case photosClosed
}

/*
 * `restartedBy`: as `BackupCheck` says it. `withoutVideo`: how many Live Photos went up as a picture alone, since Photos holds
 * no video of them (`LivePhoto.withoutVideo` has the words).
 */
public struct BackupRan: Sendable {
    public let ends: BackupEnds
    public let photos: [PhotoRef: BackupStands]
    public let restartedBy: String?
    public let withoutVideo: Int
}

/*
 * One run of photo backup to one folder (docs/photos-design.md 3), from finding what isn't there to the last photo that landed.
 *
 * A Live Photo is one photo here and two files in HushOS, with one name and one number between them. Neither goes up without the
 * other: if one can't be read, has changed, may not go or is given up, both wait. The picture becomes a file first, once every
 * byte of both is at the server, and the video right after it. Only a half whose other one HushOS has already goes by itself,
 * with that one's number, for the same bytes are never sent twice; and a picture of which Photos holds no video.
 *
 * Whether photos may go up, and still to this folder, is asked before each batch begins and again before it is finished. The
 * newest go first; what has to be read from HushOS to be compared goes a few files at a time between them, and the rest of it
 * once every new photo is there.
 *
 * It ends by itself: a photo is tried twice in a round, and a new round begins only for a photo that is new.
 *
 * iOS lets the app run for minutes and sends for hours: photos are sealed ahead, as many as the phone has room for, and handed to
 * the system (`BackupCarrier`). So a run may be stopped at any point. What the system has goes on, and the next run finishes it;
 * whatever else was begun is let go of there, and its photo found again.
 *
 * A large video goes after every other photo, one at a time and a wave of parts after another (`backupWave`), each read straight
 * from the library: there is never a copy of it on the phone, nor more than one wave of it sealed. What is at the server of it
 * stays there for the next run.
 */
public actor BackupRun {
    /* `changed`: the folder was taken out since this run began, or backup turned off. What waits of it is let go of. */
    private struct Stop: EndsPhotoLook {
        let ends: BackupEnds
        var changed = false
    }
    private struct NoRoom: Error {}
    /* A photo came while a large video is sent, which goes on after it. */
    private struct Newer: Error {}

    /* What goes up of one photo: its file, or both halves of a Live Photo, the picture first. */
    private struct Going {
        let photo: PickedPhoto
        let files: [(goes: PhotoGoing, half: PhotoHalf?)]
        /* The fingerprint of its picture in HushOS, as the phone's list has it, where only the video goes. */
        var picture: String? = nil
        /* That picture: the video becomes a file only while it is there, also one with a number of its own. */
        var beside: PhotoCopy? = nil
        /* The name of that picture there, where the video becomes its other half. */
        var name: String? = nil
        var size: UInt64 { files.reduce(0) { $0 + $1.goes.size } }
        var edited: Bool { photo.edited || files.contains { $0.goes.step == .edited } }
    }
    private struct Begun {
        let goes: PhotoGoing
        /* The fingerprints of all that goes of its photo. */
        let all: Set<String>
        let begun: BackupBegun.Ready
        var row: WaitingBackup
    }

    private let vault: Vault
    private let library: OpenLibrary
    private let place: BackupPlace
    private let phone: any BackupPhone
    private let carrier: any BackupCarrier
    private let key: Data?
    private let thumbnail: @Sendable (URL, String, String?) async -> Data?
    private let now: @Sendable () -> Date
    /* Between two looks at what the system has sent. */
    private let rest: @Sendable () async throws -> Void
    /* How many parts of a large video are sealed at once: `backupWave`. */
    private let waves: @Sendable (UInt64, UInt64) -> UInt64
    private var spot: BackupSpot { BackupSpot(place: place) }
    private var target: PhotoTarget { PhotoTarget(space: place.space, folder: place.folder, open: false) }

    private var kept: PhotoList?
    private var audience: [String] = []
    private var restartedBy: String?
    private var made: (open: Bool, finder: PhotoFinder)?
    private var stands: [PhotoRef: BackupStands] = [:]
    /* Of `stands`, what nobody was told yet; nil for a photo that is gone. */
    private var untold: [PhotoRef: BackupStands?] = [:]
    /* Begun by this run and not finished yet, by upload: the list hears of these as they land. Of another run's, the next look does. */
    private var going: [String: (goes: PhotoGoing, all: Set<String>)] = [:]
    /* The fingerprints of what still has to go of a photo, by the last look at it. */
    private var looked: [PhotoRef: Set<String>] = [:]
    /* The server was asked to let go of one and didn't say it had. */
    private var silent = false
    /* When the first of those that are whole now came to be. */
    private var wholeSince: Date?
    /* Missed one after another, by the photo or the store. */
    private var failed = 0
    private var withoutVideo = 0
    /* Which choice of the folder this run is for (`Mirror.photosChoice`). */
    private var choice = 0
    /* The names an edit can't have, for as long as a turn goes on: those of all that go now under their own, of the edits so far, and once one is `named` all there are. */
    private var names: [String] = []
    private var named = false
    /* Whether the large videos go now. */
    private var larges = false
    /* Of this round, what may be too large to be copied. */
    private var videos: [PickedPhoto] = []
    /* What the phone keeps of the choice, read anew by whoever asks (`may`). */
    private var word: KeptChoice?
    /* Whether videos go too, as the person has it now. */
    private var videosToo: @Sendable () throws -> Bool = { true }
    private var turn = BackupTurn()
    /* Those whose very bytes were on their way already, as another photo of the library: once these are there, they are too. */
    private var twins: Set<PhotoRef> = []
    /* Videos that wait at the server, and nobody could say whether their picture is still in HushOS. The next run asks again. */
    private var unsaid: Set<String> = []

    /* At once: how many photos in a look and a batch, and how much of the phone those on their way may take; a larger video goes alone. */
    private static let atOnce = 50
    private static let ahead = (count: 200, bytes: UInt64(500) << 20)

    /* What stays free on the phone, whatever is sent. */
    private static let spare = UInt64(100) << 20

    /* `thumbnail`: of the photo's file, by its name and type. */
    public init(_ vault: Vault, _ library: any PhotoLibrary, to place: BackupPlace, phone: any BackupPhone, carrier: any BackupCarrier,
                thumbnail: @escaping @Sendable (URL, String, String?) async -> Data?) {
        self.init(vault, library, to: place, phone: phone, carrier: carrier, key: nil, thumbnail: thumbnail) { try await Task.sleep(for: .seconds(5)) }
    }
    init(_ vault: Vault, _ library: any PhotoLibrary, to place: BackupPlace, phone: any BackupPhone, carrier: any BackupCarrier, key: Data?,
         waves: @escaping @Sendable (UInt64, UInt64) -> UInt64 = { backupWave(free: $0, left: $1) }, now: @escaping @Sendable () -> Date = { Date() }, thumbnail: @escaping @Sendable (URL, String, String?) async -> Data? = { _, _, _ in nil },
         rest: @escaping @Sendable () async throws -> Void) {
        (self.vault, self.library, self.place, self.phone, self.carrier) = (vault, OpenLibrary(library), place, phone, carrier)
        (self.key, self.waves, self.now, self.thumbnail, self.rest) = (key, waves, now, thumbnail, rest)
    }

    /* One run at a time in the app, whoever asked for it. */
    private static let one = NSLock()
    private nonisolated(unsafe) static var runs = false
    private static func begins() -> Bool { one.withLock { defer { runs = true }; return !runs } }
    /* Whether one goes on now. */
    static var running: Bool { one.withLock { runs } }
    private static func ended() { one.withLock { runs = false } }

    /*
     * `photos`: those of the phone, read anew at each round. `newer`: whether some came since; the round begins again then, for
     * they go before the old ones. `told`: after every step, where those stand now that stood elsewhere before; nil for a photo
     * that is gone from the phone. `videosToo`: asked before each is sent, and thrown where nobody can tell. `turn`: whose
     * run it is. Nil while another run goes on.
     */
    func run(_ photos: @escaping @Sendable () async throws -> [PickedPhoto], newer: @escaping @Sendable () -> Bool = { false }, videosToo: @escaping @Sendable () throws -> Bool = { true },
                    turn: BackupTurn = BackupTurn(), told: @escaping @Sendable ([PhotoRef: BackupStands?]) -> Void = { _ in }) async throws -> BackupRan? {
        guard Self.begins() else { return nil }
        defer { Self.ended() }
        (silent, failed, made, withoutVideo, twins, unsaid) = (false, 0, nil, 0, [], [])
        (self.videosToo, self.turn) = (videosToo, turn)
        word = try await KeptChoice(PhotoList.open(for: vault, key: key))
        return try await BackupTurn.$current.withValue(turn) { try await ran(photos, newer, told) }
    }
    private func ran(_ photos: @escaping @Sendable () async throws -> [PickedPhoto], _ newer: @escaping @Sendable () -> Bool, _ told: @escaping @Sendable ([PhotoRef: BackupStands?]) -> Void) async throws -> BackupRan {
        var ends: BackupEnds
        let watch = BackupWatch(try await list(), at: target, of: await library.source)
        let told: @Sendable ([PhotoRef: BackupStands?]) -> Void = { watch.told($0); told($0) }
        do {
            try await through({
                watch.lists()
                let all = try await photos()
                watch.listed(all, marks: try await self.marks(of: Set(all.flatMap(\.files))), apart: try await self.apart(but: all))
                return all
            }, newer, told)
            ends = .through
        } catch let stop as Stop {
            ends = stop.ends
            if stop.changed {
                for one in try await list().waiting() where isHere(one) { try await drop(one) }
                // Not chosen again either: there is nothing here to come back to.
                if try await !vault.lastBackupPlaces().contains(where: isThis) { ends = .notChosen }
            }
        } catch is PhotosClosed { ends = .photosClosed } catch is PhotoPlaceClosed { ends = .stopped(.folderGone) }
        tell(told)
        watch.ended(ends, marks: (try? await marks(of: watch.files)) ?? [:])
        return BackupRan(ends: ends, photos: stands, restartedBy: restartedBy, withoutVideo: withoutVideo)
    }

    /* The library's marks of those of these files that HushOS lost. */
    private func marks(of here: Set<PhotoRef>) async throws -> [PhotoRef: String] {
        var marks: [PhotoRef: String] = [:]
        for (file, mark) in try await list().mirror.photosLostMarks(at: target) where mark != nil && here.contains(file) {
            try Task.checkCancellation()
            marks[file] = await library.mark(of: file)
        }
        return marks
    }

    /* Of those the library can't list just now, the ones that wait for an answer, or to be compared. */
    private func apart(but all: [PickedPhoto]) async throws -> [PhotoRef: BackupStands] {
        let there = await library.unlisted()
        return there.isEmpty ? [:] : try await list().apart(there, but: all, at: target, of: library.source)
    }

    private func through(_ photos: @Sendable () async throws -> [PickedPhoto], _ newer: @Sendable () -> Bool, _ told: @Sendable ([PhotoRef: BackupStands?]) -> Void) async throws {
        choice = try await list().choice(of: target)
        library.goes(by: may)
        try held()
        let left = try await list().waiting().filter { $0.left == true }
        await carrier.forget(left.map(\.upload.id))
        for one in left { try await letGo(one) }
        try await unheard()
        try await agreed()
        // Those of an earlier run first: their bytes are there, and they hold room.
        try await settle(all: true)
        let began = now()
        _ = try await finder().recheck(since: began)
        // Before the first is sent: a first round may take many runs, and what it sent may be edited before its end.
        if await !library.exact {
            let list = try await list(), source = await library.source
            for one in [source, Self.large(source)] where try list.reading(at: target, of: one) == nil { try list.keepReading(at: target, of: one, ended: began, upTo: nil) }
        }
        while true {
            try Task.checkCancellation()
            // One the library names twice is one photo.
            var seen: Set<PhotoRef> = []
            let all = try await photos().filter { seen.insert($0.photo).inserted }.sorted { ($0.modified ?? .distantPast) > ($1.modified ?? .distantPast) }
            library.listed(all)
            let listed = Set(all.map(\.photo))
            for photo in stands.keys where !listed.contains(photo) { stand(photo, nil) }
            // Of another picked folder nothing is known here.
            let source = await library.source
            // There, and not to be listed just now: nothing of theirs is over. Nor of a video beside one: whether it still has that,
            // Photos can't say yet.
            let apart = await library.unlisted().filter { !listed.contains(PhotoRef(id: $0.id)) }
            let here = Set(all.flatMap(\.files)).union(apart.flatMap { [$0, PhotoRef(id: $0.id, role: PhotoRef.video)] })
            try await list().only(here, at: target, of: source)
            let without = try !videosToo()
            for one in try await waiting() where isHere(one) && one.large.map({ $0.source == source && (without || !here.contains($0.photo)) }) == true { try await drop(one) }
            larges = false
            videos = all.filter(Self.mayBeLarge)
            if try await !step(all, newer, told) { continue }
            if try await !readAgain(all.filter { !Self.mayBeLarge($0) }, of: source, atOnce: Self.atOnce, newer, told) { continue }
            if try await !arrived(newer, told) { continue }
            // Once more: the second of a photo the library has twice is there by now, and what held the phone's room is gone.
            // The large videos go only now.
            larges = true
            if try await !step(standing([.waits, .noRoom], all), newer, told) { continue }
            // Each of them read and dealt with before the month's reading moves on: a run may end within a single one.
            if try await !readAgain(videos, of: Self.large(source), atOnce: 1, newer, told) { continue }
            if try await !arrived(newer, told) { continue }
            if !twins.isEmpty {
                if try await !step(all.filter { twins.contains($0.photo) }, newer, told) { continue }
                if try await !arrived(newer, told) { continue }
            }
            // A look reads only so much. As long as one gets through a file, there may be another to do.
            var again = false
            while !standing([.compares], all).isEmpty {
                let before = await made?.finder.compared
                if try await !step(standing([.compares], all), newer, told) { again = true; break }
                if await made?.finder.compared == before { break }
            }
            if again { continue }
            if try await !arrived(newer, told) { continue }
            // The rest of the month's question, last: it may use up what the server answers in a minute.
            if phone.charging {
                // It may say so only once.
                let came = Mutex(false)
                let finder = try await finder()
                _ = try await finder.recheck(since: began) { [phone] in
                    guard phone.charging else { return false }
                    if newer() { came.withLock { $0 = true } }
                    return came.withLock { !$0 }
                }
                if came.withLock({ $0 }) || newer() { continue }
                // Those HushOS hasn't got any more were called backed up by this run, and go up again.
                let missed = await finder.missed
                if !missed.isEmpty {
                    if try await !step(all.filter { !missed.isDisjoint(with: $0.files) }, newer, told) { continue }
                    if try await !arrived(newer, told) { continue }
                }
            }
            // The charger may have been pulled in the middle of it.
            if !phone.charging, try await finder().asksMore(since: began) { turn.needsPower() }
            if !standing([.compares], all).isEmpty { try held() }
            return
        }
    }

    private func standing(_ where: Set<BackupStands>, _ all: [PickedPhoto]) -> [PickedPhoto] { all.filter { stands[$0.photo].map(`where`.contains) ?? false } }

    private func stand(_ photo: PhotoRef, _ now: BackupStands?) {
        if now == nil { looked[photo] = nil }
        // One that is gone is always said: a screen may count it, though no look of this run got to it.
        if let now, stands[photo] == now { return }
        stands[photo] = now
        untold[photo] = .some(now)
    }
    private func tell(_ told: ([PhotoRef: BackupStands?]) -> Void) {
        if untold.isEmpty { return }
        told(untold)
        untold = [:]
    }

    /*
     * False when new ones came. Once the large videos go, each has a turn of its own: read, begun and sent before the next is
     * read, so a run that is cut short got one of them further. Those first that are partly there: the server keeps them for a week.
     */
    private func step(_ some: [PickedPhoto], compareAll: Bool = false, _ newer: @Sendable () -> Bool, _ told: @Sendable ([PhotoRef: BackupStands?]) -> Void) async throws -> Bool {
        let alone = larges ? some.filter(Self.mayBeLarge) : [], others = larges ? some.filter { !Self.mayBeLarge($0) } : some
        let partly = Set(alone.isEmpty ? [] : try await waiting().compactMap { $0.large?.photo })
        let turns = stride(from: 0, to: others.count, by: Self.atOnce).map { Array(others[$0 ..< min($0 + Self.atOnce, others.count)]) }
            + (alone.filter { partly.contains($0.photo) } + alone.filter { !partly.contains($0.photo) }).map { [$0] }
        for some in turns {
            do { try await turn(some, compareAll, newer) } catch is Newer {
                tell(told)
                return false
            }
            tell(told)
            if newer() { return false }
        }
        return true
    }

    /* The series of a library's large videos (`readAgain`). */
    private static func large(_ source: String) -> String { "\(source) large" }

    /*
     * Every photo is read again once a month, while the phone charges, where an edit can keep the mark (a picked folder's size and
     * date). It goes on where the last run left off, for each series `of` them by itself, so many at once. False when new ones came.
     */
    private func readAgain(_ all: [PickedPhoto], of source: String, atOnce: Int, _ newer: @Sendable () -> Bool, _ told: @Sendable ([PhotoRef: BackupStands?]) -> Void) async throws -> Bool {
        if await library.exact { return true }
        let list = try await list()
        guard let (ended, upTo) = try list.reading(at: target, of: source) else { return true }
        if upTo == nil, now().timeIntervalSince(ended) < PhotoFinder.month { return true }
        func name(_ one: PickedPhoto) -> String { "\(one.photo.id) \(one.photo.role)" }
        let left = all.filter { name($0) > upTo ?? "" }.sorted { name($0) < name($1) }
        for from in stride(from: 0, to: left.count, by: atOnce) {
            guard phone.charging else {
                turn.needsPower()
                return true
            }
            let some = Array(left[from ..< min(from + atOnce, left.count)])
            let more = try await step(some, compareAll: true, newer, told)
            try list.keepReading(at: target, of: source, ended: ended, upTo: some.last.map(name))
            if !more { return false }
        }
        try list.keepReading(at: target, of: source, ended: now(), upTo: nil)
        return true
    }

    /* Waits until all of this run's that is on its way is there. False when new ones came. */
    private func arrived(_ newer: @Sendable () -> Bool, _ told: @Sendable ([PhotoRef: BackupStands?]) -> Void) async throws -> Bool {
        while true {
            try await settle()
            tell(told)
            if newer() { return false }
            if try await !sending().contains(where: isHere) { return true }
            try await look()
        }
    }

    /* The system goes on by itself; this run doesn't wait for a Wi-Fi that isn't there. */
    private func look() async throws {
        try held()
        try await turn.rest(rest)
    }

    private func turn(_ some: [PickedPhoto], _ compareAll: Bool, _ newer: @Sendable () -> Bool) async throws {
        try Task.checkCancellation()
        try held()
        (names, named) = ([], false)
        try await settle()
        let finder = try await finder(), list = try await list(), source = await library.source
        // On its way already: sent again it would be there twice.
        let rows = try await waiting().filter(isHere), waiting = Set(rows.filter { $0.large == nil }.map(\.print))
        let begun = Dictionary(rows.compactMap { row in row.large.map { ($0.photo, row) } }) { first, _ in first }
        let files = some.flatMap(\.files)
        var back: [String: HeldPhoto] = [:]
        for photo in some {
            guard let its = try list.held(photo.photo.id, at: target) else { continue }
            back[photo.photo.id] = its
            if !its.anyway { await remember(photo, its, finder) }
        }
        for photo in some {
            guard let row = begun[photo.photo], let its = row.large else { continue }
            if let fingerprint = await vault.largeFingerprint(row.upload) { await finder.remember(its, fingerprint, size: row.size) }
        }
        let found = Dictionary(zip(files, try await finder.find(files, compareAll: compareAll, large: some.filter(Self.mayBeLarge), later: !larges, naming: some.contains(where: \.edited)))) { first, _ in first }
        // Changed, gone, or there by now: nobody needs the rest of it.
        for (photo, row) in begun {
            switch found[photo] {
            case .goes(let one) where list.keyed(one.fingerprint) != row.print: try await drop(row)
            case .settled: try await drop(row)
            // Another picked folder may have it all the same.
            case .gone: if row.large?.source == source { try await drop(row) }
            // Read again and undecided, or it couldn't be: what was read as it was begun doesn't speak for it any more.
            case .waits where compareAll, .compares where compareAll, .mayBeThere where compareAll, .hidden where compareAll:
                var row = row
                row.large?.mark = nil
                try list.wait(row)
            default: break
            }
        }
        // One on its way that isn't what the phone has now, or nobody can tell: it lands without a mark, so the next look reads the photo.
        if compareAll {
            for (id, its) in going where files.contains(its.goes.photo) {
                if case .goes(let now) = found[its.goes.photo], now.fingerprint == its.goes.fingerprint { continue }
                going[id]?.goes.compared.list?.mark = nil
            }
        }
        // Nobody answers there: the rest of the library would be read for nothing.
        let unheard = await finder.unheard
        var goes: [(photo: PickedPhoto, files: [PhotoGoing])] = []
        // The library has one file twice: the second is found in HushOS once the first has landed. Only of a photo that goes.
        var on: Set<String> = []
        // Read anew: the answer may come while a run goes on, and so may the word on videos.
        let older = try list.older(some.map(\.photo), at: target)
        let clips = try some.contains(where: \.isVideo) && !videosToo()
        var there: [PhotoRef] = []
        for photo in some {
            let its = photo.files.compactMap { found[$0] }
            let (now, going) = Self.stands(its)
            // Left out since these were listed, before it was read or after.
            if older[photo.photo] == true || clips && photo.isVideo && (!going.isEmpty || now == .waits) {
                stand(photo.photo, nil)
                if let row = begun[photo.photo], row.large?.source == source { try await drop(row) }
                continue
            }
            if older[photo.photo] != nil {
                if now == .inHushOS { there.append(photo.photo) }
                if !going.isEmpty {
                    stand(photo.photo, .older)
                    looked[photo.photo] = nil
                    continue
                }
            }
            // As they were when they were held back: HushOS still hasn't got them. Of one that changed under the look the next decides.
            if let its = back[photo.photo.id], going.contains(where: { its.has($0.fingerprint, as: $0.photo.role) }) {
                stand(photo.photo, going.allSatisfy { its.has($0.fingerprint, as: $0.photo.role) } ? Self.held(its) : .waits)
                looked[photo.photo] = nil
                continue
            }
            stand(photo.photo, now)
            looked[photo.photo] = Set(going.map(\.fingerprint))
            twins.remove(photo.photo)
            if now == .inHushOS, back[photo.photo.id] != nil { try list.notHeld(photo.photo.id, at: target) }
            if going.isEmpty { continue }
            if going.contains(where: { on.contains($0.fingerprint) || waiting.contains(list.keyed($0.fingerprint)) }) {
                twins.insert(photo.photo)
                continue
            }
            on.formUnion(going.map(\.fingerprint))
            goes.append((photo, going))
        }
        try list.notOlder(there, at: target)
        if unheard { throw Stop(ends: .stopped(.later)) }
        let all = try await paired(goes, finder)
        // Before any edit is named: it may go first.
        names = all.filter { !$0.edited }.map(\.photo.name)
        var left = all.filter { !Self.isLarge($0) }[...]
        while !left.isEmpty {
            left = left.dropFirst(try await send(Array(left)))
        }
        for one in all where Self.isLarge(one) { try await sendLarge(one, newer) }
    }

    /* A video that may be too large to be copied before it is sent, by what the library says of it. A picture is copied whatever its size, and so is a Live Photo's video, which is a few seconds long. */
    private static func mayBeLarge(_ photo: PickedPhoto) -> Bool {
        photo.isVideo && photo.video == nil && photo.size.map(backupIsLarge) != false
    }
    private static func isLarge(_ one: Going) -> Bool { mayBeLarge(one.photo) && backupIsLarge(size: one.size) }

    /* One large video, from where an earlier run left off, or from its beginning. Whatever stops it, the parts that are there stay, unless the video itself changed. */
    private func sendLarge(_ one: Going, _ newer: @Sendable () -> Bool) async throws {
        let goes = one.files[0].goes, photo = one.photo.photo, print = try await list().keyed(goes.fingerprint)
        try held()
        try await stillAgreed()
        func now() async throws -> WaitingBackup? { try await waiting().first { isHere($0) && $0.large != nil && $0.print == print } }
        var first = true
        do {
            if var row = try await now() {
                // Begun as another of the same bytes, which the library has twice, or read again since. The very same one stays of the folder it was begun from.
                if let its = row.large {
                    let now = await large(its.parts, goes, from: its.photo == photo ? its.source : nil, before: its)
                    row.large = now
                    if now != its { try await list().wait(row) }
                }
            } else if try await !beginLarge(one) { return }
            while let row = try await now(), let its = row.large {
                going[row.upload.id] = (goes, [goes.fingerprint])
                try Task.checkCancellation()
                try may.ask(.takes(photo))
                if newer() { throw Newer() }
                if its.wave == 0 {
                    // It may take days: who can open the folder is asked again before each wave.
                    if !first { try await stillAgreed() }
                    first = false
                    if try await !wave(row, its) { return }
                } else {
                    // Also after one that an earlier run left with the system.
                    first = false
                    try await settle()
                    if let left = try await now()?.large, left.wave > 0 { try await look() }
                }
            }
            // The folder may have been taken out meanwhile, in another vault too: its row isn't among those that wait any more.
            if try await list().choice(of: target) != choice { try await agreed() }
        } catch {
            // Looked at anew without the videos, which lets go of it.
            if error is BackupMay.VideosOff { throw Newer() }
            if error is CancellationError || Task.isCancelled || error is Newer || error is PhotosClosed || Vault.endsPhotoLook(error) || endsSession(error) { throw error }
            guard error is SourceChanged || error is UploadOver || error is NoSuchPhoto else { return try miss() }
            if let row = try await now() {
                let source = await library.source
                if !(error is NoSuchPhoto) || row.large?.source == source { try await drop(row) }
            }
            await made?.finder.forget(photo)
            if error is NoSuchPhoto { stand(photo, nil) }
        }
    }

    /* False if it doesn't go now, or went another way. */
    private func beginLarge(_ one: Going) async throws -> Bool {
        let goes = one.files[0].goes, photo = one.photo
        // What was read of it was for an upload that was let go of: the next look reads its parts.
        guard let parts = goes.parts else {
            await made?.finder.forget(photo.photo)
            return false
        }
        try may.ask(.takes(photo.photo))
        // Without a file nothing can be said of when and where it was taken, nor a small picture made of it: copied, as any other.
        guard let file = try await library.file(of: photo.photo) else {
            _ = try await send([one])
            return false
        }
        let small = await thumbnail(file.url, photo.name, photo.mime)
        // As many as `wave` will count, those among them that only hide its length.
        let count = (try? contentLayout(suite: contentSuite(), plaintextSize: goes.size, thumbnailBytes: UInt32(small?.count ?? 0)))?.chunkCount ?? UInt64(parts.count / 32)
        guard waves(phone.room ?? .max, count) > 0 else {
            stand(photo.photo, .noRoom)
            return false
        }
        let sent = BackupFile(source: .file(file.url), name: try await self.name(of: one), mime: photo.mime, thumbnail: small, fingerprint: goes.fingerprint,
                              modified: photo.modified, large: true)
        // Its picture and its name took a while.
        let began = try await vault.beginBackup(in: place, audience: audience, [sent], notes: notes(), asking: asks(photo.photo))
        withExtendedLifetime(file) {}
        switch began[0] {
        case .stopped(let why):
            try await list().answeredListed()
            if why == .tooLarge { stand(photo.photo, .tooLarge) }
            if let why = Self.ending([why], of: 1) { throw Stop(ends: .stopped(why)) }
            return false
        case .ready(let begun):
            let list = try await list()
            var row = self.row(goes, begun, list, nil, photo, nil)
            do {
                row.large = await large(try vault.largeParts(of: begun, parts), goes)
                try list.wait(row)
                try list.answeredListed()
            } catch {
                try? await letGo(row)
                throw error
            }
            return true
        }
    }

    private func large(_ parts: Data, _ goes: PhotoGoing, from source: String? = nil, before: LargeWaiting? = nil) async -> LargeWaiting {
        let here = await library.source
        return LargeWaiting(parts: parts, id: goes.photo.id, era: goes.era, mark: goes.compared.list?.mark, blanked: goes.compared.list?.blanked ?? false, source: source ?? here, etags: before?.etags ?? [], apart: before?.apart, wave: before?.wave ?? 0)
    }

    /* Seals the next parts of a large video and gives them to the system. False: there is no room for any, and those that are there stay. */
    private func wave(_ row: WaitingBackup, _ its: LargeWaiting) async throws -> Bool {
        let id = row.upload.id
        // The last one's files, or those of one that was never handed over.
        await carrier.forget(id)
        let count = Int(waves(phone.room ?? .max, UInt64(row.upload.partCount - its.there)))
        if count == 0 {
            stand(its.photo, .noRoom)
            return false
        }
        // A wave is hundreds of megabytes, and comes out of a file that is open by then.
        let asking = asks(its.photo)
        do {
            let urls = try await vault.sealLarge(row.upload, its, count, of: row.size, into: carrier.directory(for: id), asking: asking) { [library] parts, each in
                try await PhotoParts.read(its.photo, of: library, parts, size: row.size, asking: asking, each)
            }
            var row = row
            row.large?.wave = count
            // Before the system has them: what it says of this upload from here on is about these parts.
            try await list().wait(row)
            try await carrier.carry(id, in: row.upload.space, family: vault.isFamilyWorkspace(row.upload.space), urls: urls, mobileData: phone.mobileData, for: vault.api.session.tag, asking: asking)
        } catch {
            await carrier.forget(id)
            try? await list().wait(row)
            throw error
        }
        return true
    }

    private static func held(_ its: HeldPhoto) -> BackupStands { its.unread ? .placeUnread(its.asks) : .placeInVideo(its.asks) }

    /* Not where any of its files changed since. */
    private func remember(_ photo: PickedPhoto, _ its: HeldPhoto, _ finder: PhotoFinder) async {
        guard photo.files.map(\.role) == its.files.map(\.role) else { return }
        for (file, old) in zip(photo.files, its.files) { guard let mark = old.mark, await library.mark(of: file) == mark else { return } }
        for (file, old) in zip(photo.files, its.files) { await finder.remember(file, old, its.era) }
    }

    /*
     * Where a photo stands by what was found of its files, and which of them go. Of a Live Photo the half that can't go holds up
     * the other: what is gone or changed under a look is there again, or not listed any more, at the next.
     */
    private static func stands(_ files: [PhotoFound]) -> (BackupStands?, [PhotoGoing]) {
        var goes: [PhotoGoing] = [], held: [BackupStands] = []
        for (at, found) in files.enumerated() {
            switch found {
            case .settled: break
            case .goes(let one): goes.append(one)
            case .hidden: held.append(.hidden)
            case .waits: held.append(.waits)
            case .compares: held.append(.compares)
            case .mayBeThere: held.append(.mayBeThere)
            case .gone:
                if at == 0 { return (nil, []) }
                held.append(.waits)
            }
        }
        // What lasts is said before what the next look may settle.
        if let its = [BackupStands.mayBeThere, .hidden, .compares, .waits].first(where: held.contains) { return (its, []) }
        return goes.isEmpty ? (.inHushOS, []) : (.waits, goes)
    }

    /*
     * Gives both halves of a Live Photo one number. Where only one goes, HushOS had the other: it takes that one's number, and
     * none if it has none there. A half the person threw away isn't sent again: the video then stays behind with its picture,
     * and a new picture goes by itself. A video whose picture has one already, there or on its way, is an item of its own: an edit
     * of it alone, as every edit is. With the picture's number it would be hidden behind it, beside the first video.
     */
    private func paired(_ goes: [(photo: PickedPhoto, files: [PhotoGoing])], _ finder: PhotoFinder) async throws -> [Going] {
        func other(_ one: (photo: PickedPhoto, files: [PhotoGoing])) -> PhotoRef? {
            one.files.count == 1 && one.photo.files.count == 2 ? one.photo.files.first { $0 != one.files[0].photo } : nil
        }
        let others = goes.compactMap(other)
        let kept = others.isEmpty ? [:] : try await finder.kept(others)
        let waits = try await others.isEmpty ? [] : waiting().filter { $0.half == .video }
        var some: [Going] = []
        for one in goes {
            let both = PhotoHalf.both()
            if one.photo.files.count == 1 { some.append(Going(photo: one.photo, files: [(one.files[0], nil)])); continue }
            guard let other = other(one) else { some.append(Going(photo: one.photo, files: [(one.files[0], both.picture), (one.files[1], both.video)])); continue }
            let isVideo = one.files[0].photo.role == PhotoRef.video
            switch kept[other] {
            case nil: break
            case .thrownAway:
                if isVideo { stand(one.photo.photo, .inHushOS) } else { some.append(Going(photo: one.photo, files: [(one.files[0], nil)])) }
            case .there(let pair, let print, let copy, let name, let video):
                let alone = isVideo && (video || waits.contains { $0.beside == copy })
                let half = alone ? both.video : PhotoHalf(pair: pair ?? both.video.pair, part: isVideo ? .video : .picture)
                some.append(Going(photo: one.photo, files: [(one.files[0], half)], picture: isVideo ? print : nil, beside: isVideo ? copy : nil, name: isVideo && !alone ? name : nil))
            }
        }
        return some
    }

    /* The first of these, as many as there is room for on the phone; how many that was. */
    private func send(_ goes: [Going]) async throws -> Int {
        var (count, bytes) = try await ahead()
        let files = goes.reduce(0) { $0 + $1.files.count }
        // Until there is room for all of these by number, and for the first by size. With nothing on its way there always is.
        while count > 0, count + files > Self.ahead.count || bytes + goes[0].size > Self.ahead.bytes {
            // Not by what is on its way to another folder, though: that may take days, and no other run goes on meanwhile.
            guard try await sending().contains(where: isHere) else { throw Stop(ends: .stopped(.later)) }
            try await look()
            try await settle()
            (count, bytes) = try await ahead()
        }
        // Swept with every copy left by a process that was stopped (TemporaryCopies).
        let directory = AppGroup.temporary.appendingPathComponent("copy-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        var copied: [(photo: PickedPhoto, files: [(goes: PhotoGoing, file: BackupFile)], beside: PhotoCopy?)] = []
        var taken = 0
        // What those copied and not sealed yet will take besides.
        var unsealed: UInt64 = 0
        for one in goes {
            if !copied.isEmpty || count > 0, bytes + one.size > Self.ahead.bytes { break }
            // It is sealed beside its copy, and so are those copied before it. The others go on without one there is no room for.
            let sealed = Self.sealed(one)
            let needs = one.size + sealed + unsealed + Self.spare
            // Its picture too, where that is copied only to be looked at.
            if let room = phone.room, room < needs + (one.picture == nil ? 0 : one.photo.size ?? 0) {
                if !copied.isEmpty { break }
                taken += 1
                stand(one.photo.photo, .noRoom)
                continue
            }
            do { try may.ask(.takes(one.photo.photo)) } catch is BackupMay.VideosOff {
                taken += 1
                stand(one.photo.photo, nil)
                continue
            }
            taken += 1
            let name = try await self.name(of: one)
            guard let its = try await copies(of: one, named: name, in: directory, as: "\(taken)", needs: needs) else { continue }
            bytes += one.size
            unsealed += sealed
            copied.append((one.photo, its, one.beside))
        }
        if copied.isEmpty { return taken }
        try held()
        try await stillAgreed()
        try await batch(copied)
        return taken
    }

    /* What it is called in HushOS. An edit's name is taken from then on, for as long as this turn goes on. */
    private func name(of one: Going) async throws -> String {
        if let name = one.name { return name }
        var name = one.photo.name
        if one.edited {
            // Those that wait for a turn of their own, too.
            if !named { (names, named) = (try await names + namesThere() + videos.filter { stands[$0.photo] != .inHushOS }.map(\.name), true) }
            name = editedName(name: name, taken: names)
            names.append(name)
        }
        return name
    }

    /* What its parts take on the phone. */
    private static func sealed(_ one: Going) -> UInt64 { one.files.reduce(0) { $0 + ((try? resultEstimate(plaintextSize: $1.goes.size, thumbnail: true)) ?? $1.goes.size) } }

    /* The names in the folder, and of what is on its way there. */
    private func namesThere() async throws -> [String] {
        let waiting = try await waiting().filter(isHere).map(\.upload)
        return try await finder().names + vault.backupNames(of: waiting)
    }

    /*
     * The files of one photo, each in one place; nil, and nothing left of them, if one can't be had now. They have a name on the
     * disk only for as long as the phone's own libraries read them by it: for the small picture, and for the place. A Live Photo's video
     * stays behind, and its picture with it, where the picture's place was taken out and the video would bring it
     * (`LivePhoto.video(_:tellsMoreThan:)`), also where the picture went up before, until the person wants them sent as they are.
     * `needs`: what has to be free beside a picture that is copied only to be looked at.
     */
    private func copies(of one: Going, named name: String, in directory: URL, as number: String, needs: UInt64) async throws -> [(goes: PhotoGoing, file: BackupFile)]? {
        let photo = one.photo
        let picture = directory.appendingPathComponent(number), video = directory.appendingPathComponent(number + LivePhoto.videoEnding)
        let goesVideo = one.files.contains { $0.half?.part == .video }
        defer { for file in [picture, video] { try? FileManager.default.removeItem(at: file) } }
        guard let still = try await copy(photo.photo, of: photo, to: picture, leaving: one.picture.map { _ in needs }) else { return nil }
        if goesVideo {
            // Another than the one in HushOS: the two are looked at anew, or this one's place would speak for that one's.
            if let print = one.picture, still.print != print {
                try await finder().readAgain(photo.photo)
                return nil
            }
            guard let moving = try await copy(photo.files[1], of: photo, to: video) else { return nil }
            let tells = await LivePhoto.video(video, tellsMoreThan: picture)
            if tells != .no, try await !mayGoAsItIs(one, [still, moving], unread: tells == .unread) { return nil }
        }
        var files: [(goes: PhotoGoing, file: BackupFile)] = []
        for (goes, half) in one.files {
            let isVideo = half?.part == .video
            let (url, its) = isVideo ? (video, LivePhoto.videoName(beside: name)) : (picture, name)
            var mime = photo.mime
            if isVideo, case .beside(let said) = photo.video { mime = said }
            let small = await thumbnail(url, its, mime)
            // Not to be had now.
            guard let bytes = try? NamelessFile(taking: url) else {
                try may.ask(.takes(photo.photo))
                try miss()
                return nil
            }
            files.append((goes, BackupFile(source: .nameless(bytes), name: its, mime: mime, thumbnail: small, fingerprint: goes.fingerprint, half: half)))
        }
        return files
    }

    /* Whether the person wants just these two files sent, `files`, whatever the video says. If not, the photo is held back until they do. */
    private func mayGoAsItIs(_ one: Going, _ files: [HeldPhoto.File], unread: Bool) async throws -> Bool {
        let list = try await list(), id = one.photo.photo.id
        // Changed since the look: the next one decides.
        guard one.files.allSatisfy({ goes, _ in files.contains { $0.role == goes.photo.role && $0.print == list.keyed(goes.fingerprint) } }) else { return false }
        let its = HeldPhoto(era: one.files[0].goes.era, source: await library.source, files: files, unread: unread)
        if let before = try list.held(id, at: target), before.anyway, before.asks == its.asks { return true }
        try list.holdBack(id, at: target, its)
        stand(one.photo.photo, Self.held(its))
        return false
    }

    private func batch(_ all: [(photo: PickedPhoto, files: [(goes: PhotoGoing, file: BackupFile)], beside: PhotoCopy?)]) async throws {
        // Videos may be off since they were copied.
        let photos = try all.filter { one in
            do { try may.ask(.takes(one.photo.photo)) } catch is BackupMay.VideosOff {
                stand(one.photo.photo, nil)
                return false
            }
            return true
        }
        let list = try await list()
        let most = Int(backupBatch(parts: photos.flatMap { $0.files.map { _ in 1 } }))
        var whys: [BackupStop] = []
        var ready: [[Begun]] = []
        // Begun, and its other half wasn't.
        var alone: [WaitingBackup] = []
        do {
            // One request at a time: each one's answers are on the list before the next is asked. Both halves go in one.
            var left = photos[...]
            while !left.isEmpty {
                var count = 0
                let some = left.prefix { count += $0.files.count; return count <= most }
                left = left.dropFirst(some.count)
                // One by one they are asked about as they are sealed (`hand`): a video among them holds up no picture.
                var answers = try await vault.beginBackup(in: place, audience: audience, some.flatMap { $0.files.map(\.file) }, notes: notes(), asking: asks(nil))[...]
                let before = ready.count
                for (photo, files, beside) in some {
                    var its: [Begun] = []
                    for ((goes, file), answer) in zip(files, answers) {
                        switch answer {
                        case .ready(let begun): its.append(Begun(goes: goes, all: Set(files.map(\.goes.fingerprint)), begun: begun, row: row(goes, begun, list, file.half?.part, photo, beside)))
                        case .stopped(let why):
                            whys.append(why)
                            if why == .tooLarge { stand(photo.photo, .tooLarge) }
                        }
                    }
                    answers = answers.dropFirst(files.count)
                    if its.count < files.count {
                        whys += its.map { _ in .again }
                        alone += its.map(\.row)
                        continue
                    }
                    if its.count == 2 { (its[0].row.other, its[1].row.other) = (its[1].row.upload.id, its[0].row.upload.id) }
                    ready.append(its)
                }
                // Only now that all are in hand: each holds room, and the phone may refuse to write one down.
                for one in ready[before...].joined() { try list.wait(one.row) }
                while let one = alone.first {
                    try await letGo(one)
                    alone.removeFirst()
                }
                try list.answeredListed()
            }
            while let next = ready.first {
                ready.removeFirst()
                try await hand(next)
            }
        } catch {
            // Stopped by the system there is no time to say so: they are on the list, and the next run lets go of them.
            if !Task.isCancelled { for one in alone + ready.joined().map(\.row) { try? await letGo(one) } }
            throw error
        }
        if let why = Self.ending(whys, of: photos.reduce(0) { $0 + $1.files.count }) { throw Stop(ends: .stopped(why)) }
    }

    private func row(_ goes: PhotoGoing, _ begun: BackupBegun.Ready, _ list: PhotoList, _ half: PhotoHalf.Part?, _ photo: PickedPhoto, _ beside: PhotoCopy?) -> WaitingBackup {
        WaitingBackup(upload: begun.upload, print: list.keyed(goes.fingerprint), size: goes.size, half: half, beside: beside, noVideo: photo.video == .missing ? true : nil, choice: choice)
    }

    /* Seals one photo's bytes and gives them to the system, a Live Photo's both or none. */
    private func hand(_ photo: [Begun]) async throws {
        do {
            for one in photo {
                let id = one.row.upload.id, asking = asks(one.goes.photo)
                let upload = try await vault.sealBackup(one.begun, into: carrier.directory(for: id), asking: asking)
                going[id] = (one.goes, one.all)
                try await carrier.carry(id, in: upload.space, family: vault.isFamilyWorkspace(upload.space), urls: upload.urls, mobileData: phone.mobileData, for: vault.api.session.tag, asking: asking)
            }
        } catch {
            if Task.isCancelled { throw error }
            for one in photo { try await drop(one.row) }
            if error is SourceChanged { return }
            // Switched off since: a Live Photo is no video.
            if error is BackupMay.VideosOff { return stand(photo[0].goes.photo, nil) }
            if Vault.endsPhotoLook(error) || endsSession(error) { throw error }
            try miss()
        }
    }

    /* One the phone or the store can't do now holds up no other; three running are no photo's doing. */
    private func miss() throws {
        failed += 1
        if failed >= 3 { throw Stop(ends: .stopped(.later)) }
    }

    // MARK: What is on its way

    private func isHere(_ one: WaitingBackup) -> Bool { one.upload.space == place.space.lowercased() && one.upload.folder.lowercased() == place.folder.lowercased() }
    /* But for the large videos: one of them may be on its way for days, and what it takes of the phone is gone from `room`. */
    private func sending() async throws -> [WaitingBackup] { try await waiting().filter { $0.etags == nil && $0.large == nil } }
    /* What takes up room on the phone: sent, a photo's parts are gone from it. */
    private func ahead() async throws -> (Int, UInt64) {
        let some = try await sending()
        return (some.count, some.reduce(0) { $0 + $1.size })
    }

    /*
     * Takes what the system has sent, and finishes it: many in one request, but none waits a minute for the others. One whose
     * folder isn't chosen any more is let go of, and so is what the system lost or never got.
     */
    private func settle(all: Bool = false) async throws {
        // Not told, nothing is taken for lost.
        guard let carried = await carrier.carried() else { throw Stop(ends: .stopped(.later)) }
        let list = try await list()
        let rows = try await waiting()
        // The list lost its key, or was another account's.
        let known = Set(rows.map(\.upload.id))
        await carrier.forget(carried.keys.filter { !known.contains($0) })
        if rows.isEmpty { return wholeSince = nil }
        // The phone may back up to several; the others' wait for a run of their own.
        var chosen: [BackupPlace]?
        var whole: [WaitingBackup] = []
        // Their etags are written down. If the app is stopped before the system forgets them, the next look does it.
        var through: [String] = []
        var left = 0
        for var one in rows {
            if !isHere(one) {
                if chosen == nil { chosen = try await vault.backupPlaces() }
                if chosen?.contains(where: { $0.space.lowercased() == one.upload.space && $0.folder.lowercased() == one.upload.folder.lowercased() }) != true { try await drop(one); continue }
            }
            // The other half of a Live Photo was let go of, for whatever reason, by this run or another.
            if let other = one.other, !rows.contains(where: { $0.upload.id == other }) { try await drop(one); continue }
            if let large = one.large {
                // Turned off with its last parts on their way: its first ones are there only to be let go of.
                do { try may.ask(.counts) } catch is BackupMay.VideosOff { try await drop(one); continue }
                guard try await settle(&one, large, carried[one.upload.id]) else { continue }
            } else if one.etags == nil {
                switch carried[one.upload.id] {
                case .going:
                    if isHere(one) { left += 1 }
                    continue
                case .sent(let etags) where etags.count == one.upload.partCount:
                    failed = 0
                    one.etags = etags
                    try list.wait(one)
                    through.append(one.upload.id)
                default:
                    let its = going[one.upload.id] != nil
                    try await drop(one)
                    if its { try miss() }
                    continue
                }
            }
            if isHere(one) { whole.append(one) }
        }
        await carrier.forget(through)
        // Neither half of a Live Photo without the last byte of the other.
        let sent = Set(whole.map(\.upload.id))
        whole.removeAll { unsaid.contains($0.upload.id) || $0.other.map { !sent.contains($0) } ?? false }
        if whole.isEmpty { return wholeSince = nil }
        let since = wholeSince ?? now()
        wholeSince = since
        guard all || left == 0 || whole.count >= Self.atOnce || now().timeIntervalSince(since) >= 60 else { return }
        try await finish(whole)
        wholeSince = nil
    }

    /*
     * Notes the wave the system has sent of a large video, or what is there of one it lost: the others are sealed anew. True once every part is
     * there. Their etags and that there is no wave any more are written down as one: if the app is stopped before the system
     * forgot them, they aren't taken for the next parts.
     */
    private func settle(_ one: inout WaitingBackup, _ its: LargeWaiting, _ carried: BackupCarried?) async throws -> Bool {
        if its.wave == 0, carried == nil { return false }
        var (its, lost) = (its, false)
        switch carried {
        case .going where its.wave > 0: return false
        case .sent(let etags) where its.wave > 0 && etags.count == its.wave:
            failed = 0
            its.take(Dictionary(uniqueKeysWithValues: zip(its.next(its.wave), etags)))
        default:
            lost = its.wave > 0 && going[one.upload.id] != nil
            // Of an earlier wave it may say so once more: those are written down.
            if case .lost(let there)? = carried, its.wave > 0 {
                let wave = Set(its.next(its.wave))
                its.take(there.filter { wave.contains($0.key) })
            }
        }
        its.wave = 0
        let whole = its.etags.count == one.upload.partCount
        (one.large, one.etags) = whole ? (nil, its.etags) : (its, nil)
        try await list().wait(one)
        await carrier.forget(one.upload.id)
        if lost { try miss() }
        return whole
    }

    /*
     * Its row says so before the server is asked, so nothing finishes it from here on, also after the app was stopped. With no
     * answer it stays on the list, only to be let go of by the next run. Nor is anything more asked then: each question would wait
     * out its time, and there may be two hundred. Nor once the run was stopped, or behind the lock. Except where it couldn't be
     * written down.
     */
    private func letGo(_ one: WaitingBackup) async throws {
        let list = try await list()
        var left = one
        left.left = true
        let noted = one.left == true || (try? list.wait(left)) != nil
        if noted, silent || (try? turn.mayWork()) == nil { return }
        if await vault.dropBackup(one.upload) { try list.waited(one.upload.id) } else { silent = true }
    }
    /* What an earlier run asked the server to begin and never heard of, or never wrote down. As in `letGo`, nobody is asked for the others once one question went unanswered. */
    private func unheard() async throws {
        let list = try await list()
        try list.answeredUnlisted()
        for one in try list.asks() where !silent {
            let over = try await vault.dropAsked(one, but: Set(list.waiting().map(\.upload.id)))
            if over == true { try list.settled(one.id) }
            silent = over == nil
        }
    }
    private func notes() throws -> BackupNotes {
        guard let word else { throw Mirror.PhotosUnkept() }
        return word.notes
    }
    private func waiting() async throws -> [WaitingBackup] { try await list().waiting().filter { $0.left != true } }

    private func drop(_ one: WaitingBackup) async throws {
        going[one.upload.id] = nil
        await carrier.forget(one.upload.id)
        try await letGo(one)
    }

    private func agreedAudience() async throws -> [String] {
        try await agreed()
        return audience
    }

    /* `video`: the other half's row, of a Live Photo's picture. */
    private func ended(_ one: WaitingBackup, _ end: BackupEnd, video: WaitingBackup?) async throws {
        let list = try await list(), id = one.upload.id
        switch end {
        case .landed(let copy):
            try list.landed(at: target, now())
            // Stopped before this, the next run finds the photo in HushOS by its fingerprint.
            if let its = going.removeValue(forKey: id) {
                try await finder().landed(its.goes, as: copy)
                let photo = PhotoRef(id: its.goes.photo.id)
                // A look since may have found another picture there, or none: then the next one says where it stands.
                if video == nil, let left = looked[photo], !left.isEmpty, left.isSubset(of: its.all) {
                    stand(photo, .inHushOS)
                }
            }
            // Before the picture's own row goes, or the video would be let go of.
            if var video {
                (video.other, video.beside) = (nil, copy)
                try list.wait(video)
            }
            try list.waited(id, alone: one.noVideo == true ? target : nil)
            if one.noVideo == true { withoutVideo += 1 }
        case .stopped(let refused):
            if refused.kept { return }
            going[id] = nil
            try list.waited(id)
        }
    }

    /* The picture of a Live Photo first, and its video once that is a file: nobody sees a video whose picture was refused. */
    private func finish(_ whole: [WaitingBackup]) async throws {
        let videos = Set(whole.filter { $0.half == .video && $0.other != nil }.map(\.upload.id))
        let rows = Dictionary(uniqueKeysWithValues: whole.map { ($0.upload.id, $0) })
        var why = try await finish(whole.filter { !videos.contains($0.upload.id) }, among: rows)
        let free = try await videos.isEmpty ? [] : waiting().filter { videos.contains($0.upload.id) && $0.other == nil }
        if !free.isEmpty {
            let its = try await finish(free, among: [:])
            why = why ?? its
        }
        if let why { throw Stop(ends: .stopped(why)) }
    }

    /* What ends the run, if anything does. `first`: where the folder's keys are others than this phone knows of, it hears of them and asks once more. */
    private func finish(_ whole: [WaitingBackup], among all: [String: WaitingBackup], first: Bool = true) async throws -> BackupStop? {
        let rows = Dictionary(uniqueKeysWithValues: whole.map { ($0.upload.id, $0) })
        let ends = try await vault.finishBackup(whole.compactMap(\.sent), audience: { [self] in try await agreedAudience() }, refused: { [self] in try await withoutTheirPictures($0.compactMap { rows[$0.upload.id] }) }, asking: { [may] in try may.ask(.finishes) }, ended: { [self] in
            guard let row = rows[$0.upload.id] else { return }
            try await ended(row, $1, video: row.half == .picture ? row.other.flatMap { all[$0] } : nil)
        }) { [self] now in
            if let row = rows[now.upload.id] { try await keep(row, as: now.upload) }
        }
        let whys = ends.compactMap { if case .stopped(let refused) = $0 { refused.why } else { nil } }
        if first, whys.contains(.keys) {
            try await finder().catchUp()
            let ids = Set(rows.keys)
            let left = try await waiting().filter { ids.contains($0.upload.id) }
            return try await finish(left, among: all, first: false)
        }
        return Self.ending(whys, of: whole.count)
    }

    /*
     * The videos among these that can't become files now. Each has its picture in HushOS (`beside`), which may have been thrown
     * away or lost since: while the video waited here for days, or before this phone heard that it landed. Asked right before
     * every request that makes files. Where the server says anything but "there" the video is let go of, and the next look decides
     * about both. Where it says nothing, the video waits for the next run.
     */
    private func withoutTheirPictures(_ rows: [WaitingBackup]) async throws -> [String: BackupRefused] {
        let pictures = Set(rows.compactMap(\.beside))
        if pictures.isEmpty { return [:] }
        let there = try await finder().there(pictures)
        var refused: [String: BackupRefused] = [:]
        for one in rows {
            guard let picture = one.beside else { continue }
            let id = one.upload.id, said = there[picture]
            if said == nil { unsaid.insert(id) } else { unsaid.remove(id) }
            if said != true { refused[id] = BackupRefused(why: .again, kept: said == nil) }
        }
        return refused
    }

    private func keep(_ row: WaitingBackup, as upload: BackupUpload) async throws {
        var row = row
        row.upload = upload
        try await list().wait(row)
    }

    /* What ends the run, of the reasons why some of `all` photos didn't go on. The others are about one photo, unless none got further. */
    private static func ending(_ whys: [BackupStop], of all: Int) -> BackupStop? {
        whys.first { ![.tooLarge, .again, .later, .newKeys].contains($0) } ?? (whys.count == all && whys.contains(.later) ? .later : nil)
    }

    // MARK: What it goes by

    /* The word every step of a photo goes by, for whoever takes it: asked by him, right before he does. */
    private var may: BackupMay {
        BackupMay(turn: turn, chosen: { [word, target, choice, calls = vault.api.calls] in
            // This very session: another one's turn is another's.
            try calls.standing()
            if try word?.choice(of: target) != choice { throw Stop(ends: .stopped(.later), changed: true) }
        }, isVideo: { [kinds = library.kinds] in kinds.isVideo($0) }, videos: videosToo, held: { [phone] in
            if let hold = backupHeld(now: phone.now(), mobileData: phone.mobileData) { throw Stop(ends: .held(hold)) }
        })
    }
    private func asks(_ photo: PhotoRef?) -> @Sendable () throws -> Void { { [may] in try may.ask(.takes(photo)) } }
    /* Before what is no photo's own step, but would be for nothing. */
    private func held() throws { try may.ask(.takes(nil)) }

    /* Who may open the folder, as the person agreed to it by now, if it is still the one they chose. Nothing is begun or finished without. */
    private func agreed() async throws {
        try may.ask(.finishes)
        let said: BackupCheck
        do { said = try await vault.backupCheck([spot]) } catch {
            try Task.checkCancellation()
            if Vault.endsPhotoLook(error) || endsSession(error) || error is CancellationError { throw error }
            if let away = error as? BackupFolderAway, PhotoTarget(space: away.place.space, folder: away.place.folder, open: false) == target { throw Stop(ends: .stopped(away.why)) }
            throw Stop(ends: .unchecked)
        }
        restartedBy = restartedBy ?? said.restartedBy
        if !said.chosen.contains(where: isThis) {
            for one in try await list().waiting() where isHere(one) { try await drop(one) }
            throw Stop(ends: .notChosen)
        }
        // The answer takes its time. Taken out since this run began, and chosen again: that is for a run of its own, which begins each photo anew.
        try may.ask(.finishes)
        switch said.decisions[spot] {
        case .go(let who): audience = who
        case .ask: throw Stop(ends: .asks(said.question))
        case let other: throw Stop(ends: other.map { .unsure($0) } ?? .unchecked)
        }
    }

    private func isThis(_ other: BackupPlace) -> Bool { other.space.lowercased() == place.space.lowercased() && other.folder.lowercased() == place.folder.lowercased() }

    /* The same for what a look found. Open to others only since then: what counts as there was found by the other rule. */
    private func stillAgreed() async throws {
        try await agreed()
        if audience.isEmpty == made?.open { throw Stop(ends: .stopped(.later)) }
    }

    private func list() async throws -> PhotoList {
        if let kept { return kept }
        let list = try await PhotoList.open(for: vault, key: key)
        kept = list
        return list
    }

    private func finder() async throws -> PhotoFinder {
        let open = !audience.isEmpty
        if let made, made.open == open { return made.finder }
        let phone = phone, turn = turn
        let finder = try await PhotoFinder(vault, library, PhotoTarget(space: place.space, folder: place.folder, open: open), key: key,
                                           mayRead: { backupHeld(now: phone.now(), mobileData: phone.mobileData) == nil },
                                           again: { broken in
            func may(_ charging: Bool) -> Bool { photoReadAgain(broken: UInt32(broken), charging: charging, hour: UInt32(phone.hour), asked: phone.now().asked) }
            if may(phone.charging) { return true }
            if may(true) { turn.needsPower() }
            return false
        }, now: now)
        made = (open, finder)
        return finder
    }

    /*
     * One file's bytes in one place, since its record says what they are before the first is sent. Nil for one that can't be had
     * now. Dated as the photo, a Live Photo's video too, so that the two stay side by side in a list. Whether they are those that were compared is asked as it is begun, and as it is sealed.
     * `leaving`: what has to stay free of the phone meanwhile, for the library may not say how large it is.
     */
    private func copy(_ its: PhotoRef, of photo: PickedPhoto, to url: URL, leaving least: UInt64? = nil) async throws -> HeldPhoto.File? {
        do {
            // Before its bytes: were it changed meanwhile, they'd pass for what this mark stands for.
            let mark = await library.mark(of: its), whole = await library.whole()
            let hashing = PhotoFinder.Hashing()
            guard FileManager.default.createFile(atPath: url.path, contents: nil) else { return nil }
            let file = try FileHandle(forWritingTo: url)
            defer { try? file.close() }
            try await library.read(its) { [phone] in
                if let least, let room = phone.room, room < least + UInt64($0.count) { throw NoRoom() }
                try file.write(contentsOf: $0)
                try hashing.take($0)
            }
            if let modified = photo.modified { try? FileManager.default.setAttributes([.modificationDate: modified], ofItemAtPath: url.path) }
            let (fingerprint, size) = hashing.end()
            return HeldPhoto.File(role: its.role, mark: mark, print: try await list().keyed(fingerprint), size: size, blanked: !whole)
        } catch {
            try Task.checkCancellation()
            if error is CancellationError || error is PhotosClosed || Vault.endsPhotoLook(error) { throw error }
            if error is BackupMay.VideosOff { stand(photo.photo, nil) }
            if error is NoSuchPhoto, its == photo.photo { stand(its, nil) }
            if error is NoRoom { stand(photo.photo, .noRoom) }
            try? FileManager.default.removeItem(at: url)
            return nil
        }
    }
}

/*
 * The one word before each step of a photo (docs/photos-design.md 3.8 says which step asks what), and there is no narrower one
 * beside it: before it is opened and before each piece of it is read, once it is read and before it is sealed, and before it is
 * sent, also where an address was waited for. The person may lock the app, sign out, turn backup or videos off or take mobile data
 * back at any moment, so it is asked anew each time, all of it, and by whoever takes the step, as the last thing before it:
 * `sealBackup`, `sealLarge`, `BackupCarrier.carry` and `finishBackup` take it along, and none can be called without. What can't be
 * read is no yes.
 */
struct BackupMay: Sendable {
    enum Step {
        /* This photo is opened, read, sealed or sent. Without one: a request about several, or what would be for nothing. */
        case takes(PhotoRef?)
        /* A large video has all its parts there, and is finished like any other from here on. Until then it is one that goes. */
        case counts
        /* A file is made of what is whole at the server. No byte of a photo goes, so neither its kind nor the network and the battery have a say. */
        case finishes
    }
    /* Videos are off, which stops this one and no other. */
    struct VideosOff: Error {}
    /* Stopped, signed out, locked, or not served any more. */
    let turn: BackupTurn
    /* Thrown once the folder was taken out, or backup turned off, since the run began. */
    let chosen: @Sendable () throws -> Void
    /* One that is no Live Photo's. */
    let isVideo: @Sendable (PhotoRef) -> Bool
    let videos: @Sendable () throws -> Bool
    /* The network and the battery. */
    let held: @Sendable () throws -> Void

    func ask(_ step: Step) throws {
        try turn.mayWork()
        try chosen()
        switch step {
        case .takes(let photo):
            if let photo, isVideo(photo), try !videos() { throw VideosOff() }
            try held()
        case .counts: if try !videos() { throw VideosOff() }
        case .finishes: break
        }
    }
}

/* The library as a run reads it: nothing comes out of it unasked (`BackupMay`), in the middle of a batch or of a photo either. */
private final class OpenLibrary: PhotoLibrary {
    private let its: any PhotoLibrary
    private let word = Mutex<BackupMay?>(nil)
    /* By itself: the word asks it, and this holds the word. Were it this one, neither would ever go, nor the pass's connection with them. */
    let kinds = Kinds()
    init(_ its: any PhotoLibrary) { self.its = its }
    func goes(by may: BackupMay) { word.withLock { $0 = may } }
    func listed(_ all: [PickedPhoto]) { kinds.listed(all) }

    /* Of all that a round is about, those that are videos. */
    final class Kinds: Sendable {
        private let videos = Mutex<Set<PhotoRef>>([])
        func listed(_ all: [PickedPhoto]) {
            let its = Set(all.filter(\.isVideo).flatMap(\.files))
            videos.withLock { $0 = its }
        }
        func isVideo(_ photo: PhotoRef) -> Bool { videos.withLock { $0.contains(photo) } }
    }
    private func asks(_ photo: PhotoRef) throws -> @Sendable () throws -> Void {
        // Before a run began nobody may read by it.
        guard let may = word.withLock({ $0 }) else { throw CancellationError() }
        return { try may.ask(.takes(photo)) }
    }

    var era: String { get async { await its.era } }
    var source: String { get async { await its.source } }
    var exact: Bool { get async { await its.exact } }
    func whole() async -> Bool { await its.whole() }
    func mark(of photo: PhotoRef) async -> String? { await its.mark(of: photo) }
    func unlisted() async -> [PhotoRef] { await its.unlisted() }
    func loads(_ may: @escaping @Sendable () -> Bool) async { await its.loads(may) }
    func read(_ photo: PhotoRef, into take: @escaping @Sendable (Data) throws -> Void) async throws {
        let asks = try asks(photo)
        // Before it is asked for, too: it may have to come down from iCloud first.
        try asks()
        // Its pieces come on a thread of the library's, which hears by itself that this task is stopped.
        try await its.read(photo) {
            try asks()
            try take($0)
        }
    }
    func file(of photo: PhotoRef) async throws -> PhotoFile? {
        let asks = try asks(photo)
        try asks()
        let file = try await its.file(of: photo)
        try asks()
        return file
    }
}
