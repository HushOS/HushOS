import Foundation
import HushOSCore

/* The phone as backup has to know it, asked anew before anything is sent or read. */
public protocol BackupPhone: Sendable {
    func now() -> BackupNow
    /* Whether the person lets backup use mobile data. */
    var mobileData: Bool { get }
    var charging: Bool { get }
    /* Of the day here, 0 to 23. */
    var hour: Int { get }
}

/* What became of an upload the system sends. `lost`: it gave up, or its parts are gone; the photo goes from its beginning. */
public enum BackupCarried: Equatable, Sendable {
    case going
    /* How the store called each part, in order. */
    case sent([String])
    case lost
}

/*
 * Who sends what is sealed: the system, which goes on while the app is closed. By the server's upload ids, and over starts of the
 * app: whatever it was given it still knows, until it is told to forget it.
 */
public protocol BackupCarrier: Sendable {
    /* Where the parts of an upload are written before `carry`; the carrier's own from then on. */
    func directory(for uploadId: String) -> URL
    /*
     * Sends the `part-N` in there, each to its address and to a fresh one where that expired.
     *
     * `session`: the one they were sealed in, by its tag (`SharedKeychain.Session.tag`). A sign-out can fall between the last look
     * at it and this. So it is compared with the one signed in now in the very step that takes the upload, and with another there,
     * or none, nothing is taken and SessionOver thrown. As a session ends the carrier stops all it has of it, and its files go.
     *
     * `mobileData`: only then over it. Once the person turns that off it holds for everything the carrier has already, at once:
     * what is on its way stops, and goes on over Wi-Fi.
     */
    func carry(_ uploadId: String, in space: String, urls: [Int: String], mobileData: Bool, for session: String) async throws
    /* Everything it has. */
    func carried() async -> [String: BackupCarried]
    /* Lets go of its files, and stops sending them. */
    func forget(_ uploadId: String) async
}

/* Where one photo stands once a run is over. Whatever was backed up, or thrown away in HushOS by the person, is `inHushOS`. */
public enum BackupStands: Sendable { case inHushOS, hidden, waits, compares, mayBeThere, tooLarge }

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

/* `restartedBy`: as `BackupCheck` says it. */
public struct BackupRan: Sendable {
    public let ends: BackupEnds
    public let photos: [PhotoRef: BackupStands]
    public let restartedBy: String?
}

/*
 * One run of photo backup to one folder (docs/photos-design.md 3), from finding what isn't there to the last photo that landed.
 * Nothing starts it yet, and nothing may before both halves of a Live Photo go together: here they are two photos that know
 * nothing of each other.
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
 */
public actor BackupRun {
    private struct Stop: Error { let ends: BackupEnds }

    private let vault: Vault
    private let library: any PhotoLibrary
    private let place: BackupPlace
    private let phone: any BackupPhone
    private let carrier: any BackupCarrier
    private let key: Data?
    private let thumbnail: @Sendable (URL, String, String?) async -> Data?
    private let now: @Sendable () -> Date
    /* Between two looks at what the system has sent. */
    private let rest: @Sendable () async throws -> Void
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
    private var going: [String: PhotoGoing] = [:]
    /* The server was asked to let go of one and didn't say it had. */
    private var silent = false
    /* When the first of those that are whole now came to be. */
    private var wholeSince: Date?
    /* Missed one after another, by the photo or the store. */
    private var failed = 0

    /* At once: how many photos in a look and a batch, and how much of the phone those on their way may take; a larger video goes alone. */
    private static let atOnce = 50
    private static let ahead = (count: 200, bytes: UInt64(500) << 20)

    /* `thumbnail`: of the photo's file, by its name and type. */
    public init(_ vault: Vault, _ library: any PhotoLibrary, to place: BackupPlace, phone: any BackupPhone, carrier: any BackupCarrier,
                thumbnail: @escaping @Sendable (URL, String, String?) async -> Data?) {
        self.init(vault, library, to: place, phone: phone, carrier: carrier, key: nil, thumbnail: thumbnail) { try await Task.sleep(for: .seconds(5)) }
    }
    init(_ vault: Vault, _ library: any PhotoLibrary, to place: BackupPlace, phone: any BackupPhone, carrier: any BackupCarrier, key: Data?,
         now: @escaping @Sendable () -> Date = { Date() }, thumbnail: @escaping @Sendable (URL, String, String?) async -> Data? = { _, _, _ in nil },
         rest: @escaping @Sendable () async throws -> Void) {
        (self.vault, self.library, self.place, self.phone, self.carrier) = (vault, library, place, phone, carrier)
        (self.key, self.now, self.thumbnail, self.rest) = (key, now, thumbnail, rest)
    }

    /* One run at a time in the app, whoever asked for it. */
    private static let one = NSLock()
    private nonisolated(unsafe) static var runs = false
    private static func begins() -> Bool { one.withLock { defer { runs = true }; return !runs } }
    private static func ended() { one.withLock { runs = false } }

    /*
     * `photos`: those of the phone, read anew at each round. `newer`: whether some came since; the round begins again then, for
     * they go before the old ones. `told`: after every step, where those stand now that stood elsewhere before; nil for a photo
     * that is gone from the phone. Nil while another run goes on.
     */
    public func run(_ photos: @escaping @Sendable () async throws -> [PickedPhoto], newer: @escaping @Sendable () -> Bool = { false },
                    told: @escaping @Sendable ([PhotoRef: BackupStands?]) -> Void = { _ in }) async throws -> BackupRan? {
        guard Self.begins() else { return nil }
        defer { Self.ended() }
        (silent, failed, made) = (false, 0, nil)
        let ends: BackupEnds
        do {
            try await through(photos, newer, told)
            ends = .through
        } catch let stop as Stop { ends = stop.ends } catch is PhotosClosed { ends = .photosClosed } catch is PhotoPlaceClosed { ends = .stopped(.folderGone) }
        tell(told)
        return BackupRan(ends: ends, photos: stands, restartedBy: restartedBy)
    }

    private func through(_ photos: @Sendable () async throws -> [PickedPhoto], _ newer: @Sendable () -> Bool, _ told: @Sendable ([PhotoRef: BackupStands?]) -> Void) async throws {
        try held()
        for one in try await list().waiting() where one.left == true { try await letGo(one) }
        try await agreed()
        // Those of an earlier run first: their bytes are there, and they hold room.
        try await settle(all: true)
        _ = try await finder().recheck()
        while true {
            try Task.checkCancellation()
            let all = try await photos().sorted { ($0.modified ?? .distantPast) > ($1.modified ?? .distantPast) }
            let listed = Set(all.map(\.photo))
            for photo in stands.keys where !listed.contains(photo) { stand(photo, nil) }
            if try await !step(all, newer, told) { continue }
            if try await !readAgain(all, newer, told) { continue }
            if try await !arrived(newer, told) { continue }
            // Once more: the second of a photo the library has twice is there by now.
            if try await !step(standing(.waits, all), newer, told) { continue }
            if try await !arrived(newer, told) { continue }
            // A look reads only so much. As long as one gets through a file, there may be another to do.
            var again = false
            while !standing(.compares, all).isEmpty {
                let before = await made?.finder.compared
                if try await !step(standing(.compares, all), newer, told) { again = true; break }
                if await made?.finder.compared == before { break }
            }
            if again { continue }
            if try await !arrived(newer, told) { continue }
            if !standing(.compares, all).isEmpty { try held() }
            return
        }
    }

    private func standing(_ where: BackupStands, _ all: [PickedPhoto]) -> [PickedPhoto] { all.filter { stands[$0.photo] == `where` } }

    private func stand(_ photo: PhotoRef, _ now: BackupStands?) {
        if stands[photo] == now { return }
        stands[photo] = now
        untold[photo] = .some(now)
    }
    private func tell(_ told: ([PhotoRef: BackupStands?]) -> Void) {
        if untold.isEmpty { return }
        told(untold)
        untold = [:]
    }

    /* False when new ones came. */
    private func step(_ some: [PickedPhoto], compareAll: Bool = false, _ newer: @Sendable () -> Bool, _ told: @Sendable ([PhotoRef: BackupStands?]) -> Void) async throws -> Bool {
        for from in stride(from: 0, to: some.count, by: Self.atOnce) {
            try await turn(Array(some[from ..< min(from + Self.atOnce, some.count)]), compareAll)
            tell(told)
            if newer() { return false }
        }
        return true
    }

    /*
     * Every photo is read again once a month, while the phone charges, where an edit can keep the mark (a picked folder's size and
     * date). It goes on where the last run left off. False when new ones came.
     */
    private func readAgain(_ all: [PickedPhoto], _ newer: @Sendable () -> Bool, _ told: @Sendable ([PhotoRef: BackupStands?]) -> Void) async throws -> Bool {
        if await library.exact { return true }
        let list = try await list(), source = await library.source
        guard let (ended, upTo) = try list.reading(at: target, of: source) else {
            try list.keepReading(at: target, of: source, ended: now(), upTo: nil)
            return true
        }
        if upTo == nil, now().timeIntervalSince(ended) < PhotoFinder.month { return true }
        func name(_ one: PickedPhoto) -> String { "\(one.photo.id) \(one.photo.role)" }
        let left = all.filter { name($0) > upTo ?? "" }.sorted { name($0) < name($1) }
        for from in stride(from: 0, to: left.count, by: Self.atOnce) {
            guard phone.charging else { return true }
            let some = Array(left[from ..< min(from + Self.atOnce, left.count)])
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
        try await rest()
        try Task.checkCancellation()
    }

    private func turn(_ some: [PickedPhoto], _ compareAll: Bool) async throws {
        try Task.checkCancellation()
        try held()
        try await settle()
        let finder = try await finder(), list = try await list()
        var goes: [PhotoGoing] = []
        // On its way already: sent again it would be there twice.
        let waiting = Set(try await waiting().filter(isHere).map(\.print))
        for found in try await finder.find(some.map(\.photo), compareAll: compareAll) {
            switch found {
            case .settled(let photo): stand(photo, .inHushOS)
            case .hidden(let photo): stand(photo, .hidden)
            case .waits(let photo): stand(photo, .waits)
            case .compares(let photo): stand(photo, .compares)
            case .mayBeThere(let photo): stand(photo, .mayBeThere)
            case .gone(let photo): stand(photo, nil)
            case .goes(let one):
                stand(one.photo, .waits)
                if !waiting.contains(list.keyed(one.fingerprint)) { goes.append(one) }
            }
        }
        // Nobody answers there: the rest of the library would be read for nothing.
        if await finder.unheard { throw Stop(ends: .stopped(.later)) }
        let its = Dictionary(some.map { ($0.photo, $0) }) { first, _ in first }
        var left = goes[...]
        while !left.isEmpty { left = left.dropFirst(try await send(Array(left), its)) }
    }

    /* The first of these, as many as there is room for on the phone; how many that was. */
    private func send(_ goes: [PhotoGoing], _ its: [PhotoRef: PickedPhoto]) async throws -> Int {
        var (count, bytes) = try await ahead()
        // Until there is room for all of these by number, and for the first by size. With nothing on its way there always is.
        while count > 0, count + goes.count > Self.ahead.count || bytes + goes[0].size > Self.ahead.bytes {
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
        var files: [(goes: PhotoGoing, file: BackupFile)] = []
        var taken = 0
        for one in goes {
            guard let photo = its[one.photo] else { taken += 1; continue }
            if !files.isEmpty || count > 0, bytes + one.size > Self.ahead.bytes { break }
            try Task.checkCancellation()
            taken += 1
            let url = directory.appendingPathComponent("\(taken)")
            guard try await copy(photo, to: url) else { continue }
            bytes += one.size
            files.append((one, BackupFile(url: url, name: photo.name, mime: photo.mime, thumbnail: await thumbnail(url, photo.name, photo.mime), fingerprint: one.fingerprint)))
        }
        if files.isEmpty { return taken }
        try held()
        try await agreed()
        // Open to others only since this look: what counts as there was found by the other rule.
        if audience.isEmpty == made?.open { throw Stop(ends: .stopped(.later)) }
        try await batch(files)
        return taken
    }

    private func batch(_ files: [(goes: PhotoGoing, file: BackupFile)]) async throws {
        let list = try await list()
        var whys: [BackupStop] = []
        var ready: [(goes: PhotoGoing, begun: BackupBegun.Ready)] = []
        do {
            // One request at a time: each one's answers are on the list before the next is asked.
            var asked = 0
            while asked < files.count {
                let some = try await vault.beginBackup(in: place, audience: audience, files[asked...].map(\.file))
                let before = ready.count
                for (one, begun) in zip(files[asked...], some) {
                    switch begun {
                    case .ready(let its): ready.append((one.goes, its))
                    case .stopped(let why):
                        whys.append(why)
                        if why == .tooLarge { stand(one.goes.photo, .tooLarge) }
                    }
                }
                // Only now that all are in hand: each holds room, and the phone may refuse to write one down.
                for (goes, its) in ready[before...] { try list.wait(row(goes, its, list)) }
                asked += some.count
            }
            while !ready.isEmpty {
                let (goes, begun) = ready.removeFirst()
                try await hand(goes, begun)
            }
        } catch {
            // Stopped by the system there is no time to say so: they are on the list, and the next run lets go of them.
            if !Task.isCancelled { for (goes, begun) in ready { try? await letGo(row(goes, begun, list)) } }
            throw error
        }
        if let why = Self.ending(whys, of: files.count) { throw Stop(ends: .stopped(why)) }
    }

    private func row(_ goes: PhotoGoing, _ begun: BackupBegun.Ready, _ list: PhotoList) -> WaitingBackup {
        WaitingBackup(upload: begun.upload, print: list.keyed(goes.fingerprint), size: goes.size)
    }

    /* Seals one's bytes and gives them to the system. */
    private func hand(_ goes: PhotoGoing, _ begun: BackupBegun.Ready) async throws {
        let id = begun.upload.id
        do {
            try held()
            let upload = try await vault.sealBackup(begun, into: carrier.directory(for: id))
            going[id] = goes
            try await carrier.carry(id, in: upload.space, urls: upload.urls, mobileData: phone.mobileData, for: vault.api.session.tag)
        } catch {
            if Task.isCancelled { throw error }
            going[id] = nil
            await carrier.forget(id)
            try await letGo(row(goes, begun, list()))
            if error is SourceChanged { return }
            if error is Stop || Vault.endsPhotoLook(error) || endsSession(error) { throw error }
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
    private func sending() async throws -> [WaitingBackup] { try await waiting().filter { $0.etags == nil } }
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
        let list = try await list(), carried = await carrier.carried()
        let rows = try await waiting()
        // The list lost its key, or was another account's.
        for id in carried.keys where !rows.contains(where: { $0.upload.id == id }) { await carrier.forget(id) }
        if rows.isEmpty { return wholeSince = nil }
        // The phone may back up to several; the others' wait for a run of their own.
        var chosen: [BackupPlace]?
        var whole: [WaitingBackup] = []
        var left = 0
        for var one in rows {
            if !isHere(one) {
                if chosen == nil { chosen = try await vault.backupPlaces() }
                if chosen?.contains(where: { $0.space.lowercased() == one.upload.space && $0.folder.lowercased() == one.upload.folder.lowercased() }) != true { try await drop(one); continue }
            }
            if one.etags == nil {
                switch carried[one.upload.id] {
                case .going:
                    if isHere(one) { left += 1 }
                    continue
                case .sent(let etags) where etags.count == one.upload.partCount:
                    failed = 0
                    one.etags = etags
                    try list.wait(one)
                    await carrier.forget(one.upload.id)
                default:
                    let its = going[one.upload.id] != nil
                    try await drop(one)
                    if its { try miss() }
                    continue
                }
            }
            if isHere(one) { whole.append(one) }
        }
        if whole.isEmpty { return wholeSince = nil }
        let since = wholeSince ?? now()
        wholeSince = since
        guard all || left == 0 || whole.count >= Self.atOnce || now().timeIntervalSince(since) >= 60 else { return }
        try await finish(whole)
        wholeSince = nil
    }

    /*
     * Its row says so before the server is asked, so nothing finishes it from here on, also after the app was stopped. With no
     * answer it stays on the list, only to be let go of by the next run. Nor is anything more asked then: each question would wait
     * out its time, and there may be two hundred. Except where it couldn't be written down.
     */
    private func letGo(_ one: WaitingBackup) async throws {
        let list = try await list()
        var left = one
        left.left = true
        let noted = (try? list.wait(left)) != nil
        if silent, noted { return }
        if await vault.dropBackup(one.upload) { try list.waited(one.upload.id) } else { silent = true }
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

    private func ended(_ id: String, _ end: BackupEnd) async throws {
        let list = try await list()
        switch end {
        case .landed(let copy):
            // Stopped before this, the next run finds the photo in HushOS by its fingerprint.
            if let its = going.removeValue(forKey: id) {
                try await finder().landed(its, as: copy)
                stand(its.photo, .inHushOS)
            }
            try list.waited(id)
        case .stopped(let refused):
            if refused.kept { return }
            going[id] = nil
            try list.waited(id)
        }
    }

    /* `first`: where the folder's keys are others than this phone knows of, it hears of them and asks once more. */
    private func finish(_ whole: [WaitingBackup], first: Bool = true) async throws {
        let rows = Dictionary(uniqueKeysWithValues: whole.map { ($0.upload.id, $0) })
        let ends = try await vault.finishBackup(whole.compactMap(\.sent), audience: { [self] in try await agreedAudience() }, ended: { [self] in try await ended($0.upload.id, $1) }) { [self] now in
            if let row = rows[now.upload.id] { try await keep(row, as: now.upload) }
        }
        let whys = ends.compactMap { if case .stopped(let refused) = $0 { refused.why } else { nil } }
        if first, whys.contains(.keys) {
            try await finder().catchUp()
            let ids = Set(rows.keys)
            let left = try await waiting().filter { ids.contains($0.upload.id) }
            return try await finish(left, first: false)
        }
        if let why = Self.ending(whys, of: whole.count) { throw Stop(ends: .stopped(why)) }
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

    private func held() throws { if let hold = backupHeld(now: phone.now(), mobileData: phone.mobileData) { throw Stop(ends: .held(hold)) } }

    /* Who may open the folder, as the person agreed to it by now, if it is still the one they chose. Nothing is begun or finished without. */
    private func agreed() async throws {
        let said: BackupCheck
        do { said = try await vault.backupCheck([spot]) } catch {
            try Task.checkCancellation()
            if Vault.endsPhotoLook(error) || endsSession(error) || error is CancellationError { throw error }
            throw Stop(ends: .unchecked)
        }
        restartedBy = restartedBy ?? said.restartedBy
        if !said.chosen.contains(where: { $0.space.lowercased() == place.space.lowercased() && $0.folder.lowercased() == place.folder.lowercased() }) {
            for one in try await waiting() where isHere(one) { try await drop(one) }
            throw Stop(ends: .notChosen)
        }
        switch said.decisions[spot] {
        case .go(let who): audience = who
        case .ask: throw Stop(ends: .asks(said.question))
        case let other: throw Stop(ends: other.map { .unsure($0) } ?? .unchecked)
        }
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
        let phone = phone
        let finder = try await PhotoFinder(vault, library, PhotoTarget(space: place.space, folder: place.folder, open: open), key: key,
                                           mayRead: { backupHeld(now: phone.now(), mobileData: phone.mobileData) == nil },
                                           again: { photoReadAgain(broken: UInt32($0), charging: phone.charging, hour: UInt32(phone.hour), asked: phone.now().asked) }, now: now)
        made = (open, finder)
        return finder
    }

    /*
     * The photo's bytes in one place, since its record says what they are before the first is sent. False for one that can't be had
     * now. Whether they are those that were compared is asked as it is begun, and as it is sealed.
     */
    private func copy(_ photo: PickedPhoto, to url: URL) async throws -> Bool {
        do {
            guard FileManager.default.createFile(atPath: url.path, contents: nil) else { return false }
            let file = try FileHandle(forWritingTo: url)
            defer { try? file.close() }
            try await library.read(photo.photo) { try file.write(contentsOf: $0) }
            if let modified = photo.modified { try? FileManager.default.setAttributes([.modificationDate: modified], ofItemAtPath: url.path) }
            return true
        } catch {
            try Task.checkCancellation()
            if error is CancellationError || error is PhotosClosed { throw error }
            if error is NoSuchPhoto { stand(photo.photo, nil) }
            try? FileManager.default.removeItem(at: url)
            return false
        }
    }
}
