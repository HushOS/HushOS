import Foundation
import HushOSCore

/* What the person chose for this phone alone as they turned photo backup on. Where the photos go is in the backup record (`Vault.backupPlaces`). */
public struct BackupChoice: Codable, Equatable, Sendable {
    public var mobileData: Bool
    public var videos: Bool
    public init(mobileData: Bool = false, videos: Bool = true) { (self.mobileData, self.videos) = (mobileData, videos) }
}

/* Who can open the folder photos go to. Never "nobody" where it couldn't be read. */
public enum BackupAudience: Equatable, Sendable {
    case onlyYou
    case others([BackupOpener])
    case unknown
}

/* What photos wait for, of the person: an answer, a folder chosen again (the record can't be read), or a newer app. */
public enum BackupAsks: Equatable, Sendable {
    case question(BackupQuestion)
    case again
    case update
}

/* Backup on this phone, for its screens. `place` is nil until a folder is chosen, `folder` its name where that is known now. */
public struct BackupView: Sendable {
    public let choice: BackupChoice
    public let place: BackupPlace?
    public let folder: String?
    public let audience: BackupAudience
    public let found: BackupFound?
    public let asks: BackupAsks?
    /* The family whose folder it is. */
    public let group: String?
}

/* What the person chooses before Turn on. */
public struct BackupDraft: Sendable {
    public var choice = BackupChoice()
    public var goal: BackupGoal?
    public var fromToday = false
    public init() {}
    /* `was`, `on`: whether backup was on at the look before, and is now. Turned off, the next setup begins with nothing of the last. */
    public func after(was: Bool, on: Bool) -> BackupDraft { was && !on ? BackupDraft() : self }
}

/* A folder photos could go to. `place` is nil for one that is made as backup is turned on; `question`: who can open it (`BackupDesk.question`). */
public struct BackupGoal: Equatable, Sendable {
    public let name: String
    public var place: BackupPlace?
    public var group: String?
    public var question: BackupQuestion?
    public var unknown = false
    public init(name: String, place: BackupPlace? = nil, group: String? = nil, question: BackupQuestion? = nil, unknown: Bool = false) {
        (self.name, self.place, self.group, self.question, self.unknown) = (name, place, group, question, unknown)
    }
}

/* What turning backup on would take. `photos`: those that HushOS hasn't got, as far as the phone knows. `about`: the library doesn't say how large each is. */
public struct BackupTakes: Equatable, Sendable {
    public let photos: Int
    public let bytes: UInt64
    public let about: Bool
    public init(photos: Int, bytes: UInt64, about: Bool = false) { (self.photos, self.bytes, self.about) = (photos, bytes, about) }
    /* What one takes whose size nobody says (docs/photos-design.md 3.2). */
    static let photo = UInt64(3) << 20, video = UInt64(60) << 20
}

/* What the phone itself shows of backup while nobody looks at it (docs/photos-design.md 3.1, 3.3). It names nobody and no folder: anyone may read it. */
public protocol BackupNotices: Sendable {
    /*
     * `account`: whose pass it was. What is shown or taken down is so within `FamilyCopyGate.perform`, which refuses once they
     * signed out: that took everything down, and nothing may come after it, for nobody or for whoever signs in next.
     */
    /* New photos wait for the person's answer. False where that wasn't shown: a later pass says it then. */
    func asks(for account: FamilyCopyGate) async -> Bool
    /* Backup got to its end, or was turned on: that it hasn't for a week is said a week from now, unless this comes again. */
    func wentThrough(for account: FamilyCopyGate) async
    func off(for account: FamilyCopyGate) async
}

/*
 * Everything the backup screens ask for and change (docs/photos-design.md 3.2, 3.3), in one place and without a screen, so that
 * they only draw it, and `pass`, which does the sending (`BackupPasses` says when). Android's twins are `BackupDesk.kt` and
 * `PhotoBackup.run`. Nothing opens these screens yet.
 */
public struct BackupDesk: Sendable {
    public typealias Phone = @Sendable (_ mobileData: @escaping @Sendable () -> Bool, _ asked: Bool) -> any BackupPhone
    /* `asking`: asked again and again as it goes through them, for that may take a while. What it throws ends it. */
    public typealias Photos = @Sendable (_ asking: @escaping @Sendable () throws -> Void) async throws -> [PickedPhoto]
    private let vault: Vault
    private let library: any PhotoLibrary
    private let photos: Photos
    private let carrier: any BackupCarrier
    private let phone: Phone
    private let notices: any BackupNotices
    private let name: @Sendable () async -> String
    /* A test's own, in place of the Keychain's. */
    private let key: Data?
    private let made: @Sendable (Vault, any PhotoLibrary, BackupPlace, any BackupPhone, any BackupCarrier) -> BackupRun

    /* `photos`: all the phone has. */
    public init(_ vault: Vault, _ library: any PhotoLibrary, photos: @escaping Photos, carrier: any BackupCarrier, phone: @escaping Phone, notices: any BackupNotices,
                thumbnail: @escaping @Sendable (URL, String, String?) async -> Data?) {
        self.init(vault, library, photos: photos, carrier: carrier, phone: phone, notices: notices, name: { await Auth.deviceName() }, key: nil) { BackupRun($0, $1, to: $2, phone: $3, carrier: $4, thumbnail: thumbnail) }
    }
    init(_ vault: Vault, _ library: any PhotoLibrary, photos: @escaping Photos, carrier: any BackupCarrier, phone: @escaping Phone, notices: any BackupNotices,
         name: @escaping @Sendable () async -> String, key: Data?, made: @escaping @Sendable (Vault, any PhotoLibrary, BackupPlace, any BackupPhone, any BackupCarrier) -> BackupRun) {
        (self.vault, self.library, self.photos, self.carrier, self.phone, self.notices, self.name, self.key, self.made) = (vault, library, photos, carrier, phone, notices, name, key, made)
    }

    private func list() async throws -> PhotoList { try await PhotoList.open(for: vault, key: key) }
    /* This session, and the app open: the lock closes it. */
    private var standing: @Sendable () throws -> Void { { [calls = vault.api.calls] in try calls.standing() } }
    private func target(_ place: BackupPlace) -> PhotoTarget { PhotoTarget(space: place.space, folder: place.folder, open: false) }

    // MARK: Looking

    /* Nil while backup is off. Without the server it says what the phone knows. */
    public func look() async throws -> BackupView? {
        guard let choice = try await list().chosen() else { return nil }
        let place: BackupPlace?
        do { place = try await vault.backupPlaces().first } catch {
            try Task.checkCancellation()
            place = try await vault.lastBackupPlaces().first
        }
        guard let place else { return BackupView(choice: choice, place: nil, folder: nil, audience: .unknown, found: nil, asks: nil, group: nil) }
        var found = try await vault.backupFound(at: place, of: [library.source], key: key)
        if let its = found?.seen { found?.seen.end = await now(its, choice) }
        let question = await Result { try await vault.backupQuestion(adding: place) }
        let audience: BackupAudience = switch question {
        case .success(let its): its.map { .others($0.folders.flatMap(\.who)) } ?? .onlyYou
        case .failure: .unknown
        }
        let asks = found?.seen.end == .asks || found?.seen.end == .unsure ? try? await asks(place) : nil
        try Task.checkCancellation()
        return BackupView(choice: choice, place: place, folder: await vault.item(NodeRef(workspaceId: place.space, nodeId: place.folder))?.name, audience: audience, found: found, asks: asks, group: await vault.familyGroup(of: place.space))
    }

    private func asks(_ place: BackupPlace) async throws -> BackupAsks? {
        let check = try await vault.backupCheck([BackupSpot(place: place)])
        switch check.decisions.values.first {
        case .ask: return check.question.map(BackupAsks.question)
        case .wait(.older), .wait(.broken): return .again
        case .wait(.later), .waitUnknown: return .update
        case .wait, .go, nil: return nil
        }
    }

    /*
     * What the phone waits for is asked now, and not of the last run: none begins without Wi-Fi, so nothing would say that this
     * is why, and one that ended for want of it would go on saying so at home.
     */
    private func now(_ seen: BackupSeen, _ choice: BackupChoice) -> BackupHalt? {
        guard [nil, .offline, .costly, .battery, .later].contains(seen.end) else { return seen.end }
        if BackupRun.running { return nil }
        return switch backupHeld(now: phone({ choice.mobileData }, false).now(), mobileData: choice.mobileData) {
        case .offline: .offline
        case .costly: .costly
        case .battery: .battery
        case nil: nil
        }
    }

    /* The size of it all, for Turn on: nothing is kept by asking. PhotosClosed where the photos can't be read. */
    public func takes(videos: Bool, at place: BackupPlace? = nil) async throws -> BackupTakes {
        var all = try await photos(standing).filter { videos || !$0.isVideo }
        if let place { all = try await missing(all, at: target(place)) }
        return BackupTakes(photos: all.count, bytes: all.reduce(0) { $0 + ($1.whole ?? ($1.isVideo ? BackupTakes.video : BackupTakes.photo)) }, about: all.contains { $0.size == nil })
    }

    /* Those of these that HushOS hasn't got as they are now, by the phone's own list: one that was edited since is another. */
    private func missing(_ photos: [PickedPhoto], at place: PhotoTarget) async throws -> [PickedPhoto] {
        let marks = try await list().knownMarks(at: place)
        var all: [PickedPhoto] = []
        for photo in photos {
            try standing()
            for file in photo.files {
                if let mark = marks[file] ?? nil, await library.mark(of: file) == mark { continue }
                all.append(photo)
                break
            }
        }
        return all
    }

    // MARK: Changing

    /* Where photos would go if the person picks nothing: the folder their other phones use, or Photos in My files, which isn't made by asking. */
    public func suggested() async throws -> BackupGoal {
        let own = try await vault.loadWorkspace()
        let others = (try? await vault.otherBackups()) ?? [:]
        for (place, _) in others.sorted(by: { ($1.value.count, $0.key.folder) < ($0.value.count, $1.key.folder) }) {
            // One that is gone, or can't be opened now, isn't suggested.
            guard (try? await vault.listChildren(of: place.folder, in: place.space)) != nil,
                  let folder = await vault.item(NodeRef(workspaceId: place.space, nodeId: place.folder)), folder.isFolder, folder.node.trashedAt == nil else { continue }
            return try await goal(place, name: folder.name)
        }
        try Task.checkCancellation()
        if let folder = try await photosThere(own) { return try await goal(BackupPlace(space: own.workspaceId, folder: folder), name: Self.photos) }
        return BackupGoal(name: Self.photos)
    }
    /* `place` as the choices show it. */
    public func goal(_ place: BackupPlace, name: String) async throws -> BackupGoal {
        let group = await vault.familyGroup(of: place.space)
        do { return BackupGoal(name: name, place: place, group: group, question: try await question(place)) } catch {
            try Task.checkCancellation()
            return BackupGoal(name: name, place: place, group: group, unknown: true)
        }
    }

    /* The other phones that back up, by their folders. */
    public func others() async throws -> [BackupPlace: [String]] { try await vault.otherBackups() }

    /* The folder out of the Trash again; false where it lies in one that is there itself, or isn't the person's to put back. */
    public func putBack(_ place: BackupPlace) async throws -> Bool {
        let family = await vault.familyGroup(of: place.space)
        let there = if family == nil { try await vault.trashList() } else { try await vault.trashList(inFamily: place.space) }
        guard let entry = there.rows.first(where: { $0.item.id.lowercased() == place.folder.lowercased() }), !entry.parentTrashed else { return false }
        _ = try await vault.restore(entry.item, parentTrashed: false, from: family.map(TrashPlace.family) ?? .mine)
        return true
    }

    private func photosThere(_ workspace: WorkspaceView) async throws -> String? {
        guard let root = workspace.root?.id else { throw DriveAPIError.notFound("This drive has no root yet.") }
        var there: [String] = []
        for one in try await vault.listChildren(of: root, in: workspace.workspaceId).children where one.isFolder && one.trashedAt == nil {
            if await vault.item(one.ref)?.name == Self.photos { there.append(one.id) }
        }
        return there.min()
    }
    /* Photos in My files, one that is there or a new one. */
    public func photosFolder() async throws -> BackupPlace {
        let own = try await vault.loadWorkspace()
        guard let root = own.root?.id else { throw DriveAPIError.notFound("This drive has no root yet.") }
        if let folder = try await photosThere(own) { return BackupPlace(space: own.workspaceId, folder: folder) }
        return BackupPlace(space: own.workspaceId, folder: try await vault.createFolder(in: root, of: own.workspaceId, name: Self.photos).id)
    }
    public static let photos = "Photos"

    /* Who can open it, before it is chosen; nil where nobody else can. */
    public func question(_ place: BackupPlace) async throws -> BackupQuestion? { try await vault.backupQuestion(adding: place) }

    /*
     * Turned on, or another folder chosen: `fromToday` sends only what comes from now on. The older photos are asked about
     * where HushOS may have had them before, on another phone, before a reinstall or in another folder: they go only once the
     * person says so. `answering`: what `question` gave, as it was shown. A run comes after (`pass`). One choice at a time: until
     * its answer is in, the list of the older photos is its own. Turned off meanwhile, it stays off: that was the person's last word.
     */
    public func choose(_ choice: BackupChoice, at place: BackupPlace, answering question: BackupQuestion?, fromToday: Bool) async throws -> BackupSaved {
        let offs = try await list().offs()
        try await Self.choices.take()
        let saved: Result<BackupSaved, any Error>
        do { saved = .success(try await chooses(choice, at: place, answering: question, fromToday: fromToday, offs: offs)) } catch { saved = .failure(error) }
        await Self.choices.give()
        return try saved.get()
    }
    private static let choices = ArchiveTurns()
    private func chooses(_ choice: BackupChoice, at place: BackupPlace, answering question: BackupQuestion?, fromToday: Bool, offs: Int) async throws -> BackupSaved {
        let list = try await list(), target = target(place), source = await library.source
        let before = try await vault.everBackedUp()
        let last = try await vault.lastBackupPlaces().map(self.target)
        let all = try await photos(standing)
        if try list.chosen() == nil || !last.contains(where: { $0.space == target.space && $0.folder == target.folder }) {
            // One that is edited later has its original beside it from then on, which was here all the same.
            var here = try await missing(all, at: target).flatMap { [$0.photo, $0.original].compactMap(\.self) }
            // And one the library can't list yet is here already.
            let marks = try list.knownMarks(at: target)
            for one in await library.unlisted() {
                if let mark = marks[one] ?? nil, await library.mark(of: one) == mark { continue }
                here.append(one)
            }
            try list.keepOlder(before || fromToday ? here : [], off: fromToday, at: target)
        }
        // On before anybody else may write the record: a pass that still tidies up after the last time finds it on (`letGo`).
        let kept = try await KeptChoice(self.list())
        let name = await name()
        func save() async throws -> BackupSaved { try await vault.chooseBackup(name: name, answering: question, saved: { try kept.choose(choice, at: target, offs: offs) }) {
            try kept.stands(offs)
            $0 = [place]
        } }
        var saved: BackupSaved
        do {
            saved = try await save()
            // A record that looks broken is read once more before that is believed.
            if saved == .wait(.again) { saved = try await save() }
        } catch is KeptChoice.TurnedOff {
            // The record hears of it from `turnOff`, whose write of it comes after this one.
            return .off
        }
        // What there is to do is said from now on, also where the first run has to wait.
        if saved == .saved {
            try await BackupWatch(list, at: target, of: source).listed(list.wanted(all, videos: choice.videos, at: target), marks: [:],
                                                                       apart: list.apart(library.unlisted(), but: all, at: target, of: source))
            await notices.wentThrough(for: list.gate)
        }
        return saved
    }

    /*
     * Off on this phone. What is in HushOS stays, and what was on its way is let go of by the next `pass`. `off`: at once as that is
     * written down, for the one that goes on now. The record waits for the server, and may wait long.
     */
    public func turnOff(_ off: @Sendable () async -> Void) async throws {
        let list = try await list()
        // With it, that the record is owed: whatever stops this, a pass tells it.
        try list.choose(nil)
        await off()
        await notices.off(for: list.gate)
        do { _ = try await tellRecord() } catch { try Task.checkCancellation() }
    }
    /* That this phone is off, if it still is by the time the record is written. False where the server hasn't said yes to it. */
    private func tellRecord() async throws -> Bool {
        let kept = try await KeptChoice(self.list())
        return try await vault.chooseBackup(name: await name(), saved: { try kept.told() }) { if try kept.now() == nil { $0 = [] } } == .saved
    }
    /* Mobile data, or videos. */
    public func change(_ to: @Sendable (inout BackupChoice) -> Void) async throws {
        let list = try await list()
        guard let was = try list.chosen() else { return }
        var choice = was
        to(&choice)
        try list.choose(choice, more: choice.videos && !was.videos)
        await carrier.use(mobileData: choice.mobileData)
    }

    /* "Keep backing up here". */
    public func answer(_ question: BackupQuestion) async throws -> BackupSaved { try await vault.answerBackup(question) }
    /* "Choose again", for a record nobody can read: the folder itself is asked about next. */
    public func startAgain() async throws -> BackupSaved { try await vault.startBackupAgain(name: await name()) }

    /* "Back up all", or "Only new ones": from this moment those wait like any other, or aren't counted any more. */
    public func older(all: Bool, at place: BackupPlace) async throws {
        let list = try await list(), target = target(place), source = await library.source
        try list.answerOlder(all: all, at: target)
        if all {
            // Photos that can't be read now: the next run says so.
            guard let photos = try? await photos(standing) else { return try Task.checkCancellation() }
            try await BackupWatch(self.list(), at: target, of: source).listed(list.wanted(photos, videos: list.chosen()?.videos != false, at: target), marks: [:])
        } else if var seen = try list.seen(at: target, of: source) {
            seen.older = 0
            try list.keepSeen(seen, at: target, of: source, anew: list.anew())
        }
    }

    // MARK: Sending

    /*
     * One pass to the folder this phone backs up to. True where another is to come soon; what the phone waits for (Wi-Fi, power,
     * an answer of the person's) the next one finds by itself.
     */
    public func pass(_ turn: BackupTurn = BackupTurn()) async throws -> Bool { try await BackupTurn.$current.withValue(turn) { try await sends(turn) } }
    private func sends(_ turn: BackupTurn) async throws -> Bool {
        let list = try await list()
        guard try list.chosen() != nil else { return try await letGo(turn) }
        // Asked anew each time: mobile data is taken back at once.
        let vault = vault, key = key, kept = try await KeptChoice(self.list())
        let phone = phone({ (try? kept.now())?.mobileData == true }, turn.asked)
        // An original that is only in iCloud comes down by the same word as what goes up.
        await library.loads { backupHeld(now: phone.now(), mobileData: phone.mobileData) == nil }
        // What the system still has on its way from before this start goes by the word as it is now.
        await carrier.use(mobileData: phone.mobileData)
        if backupHeld(now: phone.now(), mobileData: phone.mobileData) != nil { return false }
        // Twice at once where it was changed meanwhile; then what comes next begins another pass, as ever.
        var found: PhotoTarget?, at: BackupPlace?
        for _ in 0 ..< 3 where found == nil {
            // Read before the record, and compared after.
            let was = try list.goesTo()
            at = try await vault.backupPlaces().first
            guard let at else { return try await letGo(turn) }
            if try list.follows(self.target(at), was: was) { found = self.target(at) }
        }
        guard let place = at, let target = found else { return false }
        let photos = photos
        let ran = try await made(vault, library, place, phone, carrier).run({
            guard let now = try kept.now() else { throw CancellationError() }
            return try await PhotoList.open(for: vault, key: key).wanted(photos { try turn.mayWork() }, videos: now.videos, at: target)
        }, newer: { turn.newer() }, videosToo: {
            // Turned off altogether: that is no word on videos.
            guard let now = try kept.now() else { throw CancellationError() }
            return now.videos
        }, turn: turn)
        guard let ran else { return true }
        try await told(ran.ends, list)
        // Whatever it waits for starts one as it is over.
        if case .held = ran.ends { return false }
        return try [.stopped(.later), .unchecked].contains(ran.ends) || !list.asks().isEmpty
    }

    /* What nobody would hear of who doesn't open HushOS. Each question once, until it was answered. */
    private func told(_ ends: BackupEnds, _ list: PhotoList) async throws {
        switch ends {
        case .through:
            try list.notice(nil)
            await notices.wentThrough(for: list.gate)
        case .asks(let question?):
            let its = question.folders.map { "\($0.place.space) \($0.place.folder) " + $0.who.map(\.who).sorted().joined(separator: " ") }.sorted().joined(separator: "\n")
            if try list.noticed() != its, await notices.asks(for: list.gate) { try list.notice(its) }
        default: break
        }
    }

    /* Nothing is chosen: what an earlier choice left on its way holds room at the server. */
    private func letGo(_ turn: BackupTurn) async throws -> Bool {
        let list = try await list(), all = try list.waiting()
        // Marked first: nothing finishes them from then on, whatever the server says.
        for var one in all where one.left != true {
            one.left = true
            try list.wait(one)
        }
        // The system goes on with what it was given, whoever answers: all of it first.
        await carrier.forget(all.map(\.upload.id))
        // Without an answer to one the others wait for the next pass, too: each is a question to the server, and there may be hundreds.
        for one in all {
            guard await vault.dropBackup(one.upload) else {
                try turn.mayWork()
                return true
            }
            try list.waited(one.upload.id)
        }
        var unsettled = false
        for one in try list.asks() {
            guard let over = await vault.dropAsked(one, but: []) else {
                try turn.mayWork()
                return true
            }
            if over { try list.settled(one.id) } else { unsettled = true }
        }
        // What `turnOff` couldn't tell the record.
        let owes = try list.owes() ? try await !tellRecord() : false
        return owes || unsettled
    }
}

private extension Result where Failure == any Error {
    init(_ body: () async throws -> Success) async { do { self = .success(try await body()) } catch { self = .failure(error) } }
}
