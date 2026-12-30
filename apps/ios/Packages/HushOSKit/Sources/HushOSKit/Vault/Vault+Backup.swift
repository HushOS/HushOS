import Foundation
import HushOSCore

/*
 * The `backup` record of this account's own drive (docs/photos-design.md 3.3) as a phone uses it: which devices back
 * photos up, to which folders, and who the person said may see what arrives there. Only it and Tags.swift write a
 * document of the drive; what the record's changes mean is the core's.
 *
 * Each write is one set of changes made on the newest record there is, and made again on the next one when another device
 * wrote first. None is prepared earlier and none waits on the phone: an answer the server didn't take is asked for again.
 */
extension Vault {
    static let backupKind = "backup"
    private static let backupTries = 3

    // MARK: Looking

    /*
     * Whether photos may go up, for each spot this phone is about to send to: asked before a batch begins and again before
     * one is finished. Somebody without a yes is looked at twice, some seconds apart, before anything is asked.
     *
     * Where the record is new to this phone, its other folders are looked at too, since the one question is about them all.
     */
    public func backupCheck(_ spots: [BackupSpot]) async throws -> BackupCheck {
        let first = try await lookAtBackup(spots)
        let unsure = first.decisions.values.contains { $0 == .ask || $0 == .wait(.again) }
        guard unsure else { return first }
        try await Task.sleep(for: backupRest)
        let second = try await lookAtBackup(spots)
        return BackupCheck(decisions: second.decisions, question: second.question, restartedBy: first.restartedBy ?? second.restartedBy, chosen: second.chosen)
    }

    private func lookAtBackup(_ asked: [BackupSpot]) async throws -> BackupCheck {
        var reading = try await readBackup()
        let restartedBy = reading.restarted() ? reading.startedBy() ?? "" : nil
        // Started again elsewhere, or tidied away by mistake: a phone that still backs up puts its own entry back.
        // Asked again inside the write: the person may turn backup off in this very moment, through another vault.
        if reading.state() == .ready, try keptBackupEntry(missingIn: reading) != nil {
            _ = try await writeBackup { try self.keptBackupEntry(missingIn: $0).map { [$0] } ?? [] }
            reading = try await readBackup()
            // That write didn't get through: a question now would be about a record this phone has no part in.
            if reading.state() == .ready, try keptBackupEntry(missingIn: reading) != nil { throw BackupUntold() }
        }
        let met = reading.state() == .ready && reading.mark()?.agreed != true
        var spots = asked
        if met { spots += (backupEntry(in: reading)?.to ?? []).filter { place in !asked.contains { $0.place == place } }.map { BackupSpot(place: $0) } }

        let shown = reading.asked()
        // An answer saved while this look runs counts from the next: a batch has one before it begins and one before it is finished.
        let kept = try backupKept()
        var decisions: [BackupSpot: BackupDecision] = [:]
        var folders: [BackupQuestion.Folder] = []
        var seen: [BackupChange] = []
        for spot in spots {
            let sharing = try await folderSharing(spot)
            let everyone = try sharing.openers(of: spot.into)
            let open = everyone.filter { !kept.hasAnswer(about: $0, at: spot.place, shown) }
            switch reading.check(place: spot.place, open: open.map(\.viewer)) {
            case .go:
                decisions[spot] = .go(audience: everyone.filter(\.served).map(\.who).sorted())
                // Named in the yes only by a look at the backup folder itself: a share of one year's would else lend its yes to one on them all.
                let around = try sharing.openers(of: spot.place.folder).filter { !kept.hasAnswer(about: $0, at: spot.place, shown) }
                if case .go(_, let named) = reading.check(place: spot.place, open: around.map(\.viewer)) { seen += named }
            case .ask(let who, let first, _):
                decisions[spot] = .ask
                let without = Set(who.map(\.who))
                folders.append(BackupQuestion.Folder(place: spot.place, who: first ? everyone : open.filter { without.contains($0.who) }))
            case .wait(let state): decisions[spot] = .wait(state)
            case .waitUnknown: decisions[spot] = .waitUnknown
            }
        }
        // Not worth waiting for, or failing over: the next look names them again.
        if !seen.isEmpty {
            let named = seen
            _ = try? await writeBackup { _ in named }
        }
        return BackupCheck(decisions: decisions, question: folders.isEmpty ? nil : BackupQuestion(folders: folders, asked: shown, first: met), restartedBy: restartedBy,
                           chosen: try chosenBackup(reading))
    }

    /*
     * The folders this phone backs up to, by its own entry in the record: another device may have moved one, and nothing
     * here puts the old one back. As last seen while the record can't be gone by.
     */
    public func backupPlaces() async throws -> [BackupPlace] {
        try chosenBackup(await readBackup())
    }

    /* The same as this phone last knew them, without a word of the server's. */
    func lastBackupPlaces() throws -> [BackupPlace] { try backupKept().to.map(\.core) }
    /* Whether any device of the account ever backed up, this one before it was set up anew among them. */
    func everBackedUp() async throws -> Bool { try await readBackup(noting: false).state() != .new }

    /* The folders of the account's other devices, with whose they are; none while the record can't be gone by. */
    func otherBackups() async throws -> [BackupPlace: [String]] {
        let reading = try await readBackup(noting: false)
        guard reading.state() == .ready else { return [:] }
        let me = backupDevice()
        return reading.devices().filter { $0.id != me }.reduce(into: [:]) { all, one in
            for to in one.to { all[BackupPlace(space: to.space.lowercased(), folder: to.folder.lowercased()), default: []].append(one.name) }
        }
    }

    /* By the record as `reading` has it, unless this phone knows of a later one: the choice made since may be another. */
    private func chosenBackup(_ reading: BackupReading) throws -> [BackupPlace] {
        let kept = try backupKept()
        let old = reading.mark().map { !BackupKept.follows(kept.mark, BackupKept.Mark($0)) } ?? false
        return (old ? nil : backupEntry(in: reading)?.to) ?? kept.to.map(\.core)
    }

    /* Who can open a folder before this phone backs up to it; nil for one nobody else can. */
    public func backupQuestion(adding place: BackupPlace) async throws -> BackupQuestion? {
        let reading = try await readBackup()
        let who = try await folderSharing(BackupSpot(place: place)).openers(of: place.folder)
        guard !who.isEmpty else { return nil }
        return BackupQuestion(folders: [.init(place: place, who: who)], asked: reading.asked(), first: false)
    }

    // MARK: Answering

    /* "Keep backing up here", to everything `question` named. */
    public func answerBackup(_ question: BackupQuestion) async throws -> BackupSaved {
        let saved = try await writeBackup(whole: true) { _ in Self.yeses(question) + (question.first ? [.agree(asked: question.asked)] : []) }
        if saved == .saved { keepAnswers(question) }
        return saved
    }

    /*
     * The person changed where this phone backs up to: `change` is made on its entry as the record has it now. A folder
     * others can open is added with the answer to `backupQuestion(adding:)`, in the one write. It counts as chosen once
     * this says `saved`.
     *
     * What this phone keeps of it on the disk is the word every vault goes by: only what stands there is ever put back into
     * a record that lost it. So a folder leaves it before the record is written, and a new one comes to it after. Thrown
     * where the disk refuses that. `then`: once it is saved, and before anybody else writes the record.
     */
    public func chooseBackup(name: String, answering question: BackupQuestion? = nil, saved then: @escaping @Sendable () throws -> Void = {}, _ change: @escaping @Sendable (inout [BackupPlace]) throws -> Void) async throws -> BackupSaved {
        var to: [BackupPlace] = []
        let saved = try await writeBackup(whole: true, starts: true, choice: { (to.isEmpty ? nil : name, to) }, then: then) { reading in
            let before = try self.backupEntry(in: reading)?.to ?? (reading.state() == .ready ? self.backupKept().to.map(\.core) : [])
            to = before
            try change(&to)
            // Nobody has a record begun only to be taken out of it.
            if to.isEmpty, reading.state() == .new { return [] }
            guard !to.isEmpty else { return self.backupDevice().map { [.dropDevice(id: $0)] } ?? [] }
            // The first folder's answer is about all there is, so meeting the record needs no second question.
            let agree: [BackupChange] = question.map { before.isEmpty ? [.agree(asked: $0.asked)] : [] } ?? []
            return [.device(name: name, to: to)] + (question.map(Self.yeses) ?? []) + agree
        }
        if saved == .saved, let question { keepAnswers(question) }
        return saved
    }

    /*
     * The yes that letting somebody in was, written once the share or link is there: `who` is the person or the link,
     * `share` the share that was made. `question`: what the record said when the dialog was shown. Where it can't be
     * saved, the person is asked before the next photo goes.
     */
    public func agreeToOpener(_ who: String, share: String?, at places: [BackupPlace], asked: BackupAsked) async throws -> BackupSaved {
        guard who.hasPrefix("link:") || share != nil else { throw BackupUntold() }
        let shares = share.map { [$0.lowercased()] } ?? []
        return try await writeBackup(whole: true) { _ in places.map { .yes(place: $0, who: who.lowercased(), shares: shares, asked: asked) } }
    }

    /*
     * "Choose again", for a record that can't be used: a new one in its place, with this phone's own entry and no yes, so
     * every device asks again. The core refuses it before two looks agreed.
     */
    public func startBackupAgain(name: String) async throws -> BackupSaved {
        try await writeBackup(whole: true) { reading in
            guard [.older, .broken].contains(reading.state()) else { return [] }
            let to = try self.backupKept().to.map(\.core)
            return [.start(id: UUID().uuidString.lowercased())] + (to.isEmpty ? [] : [.device(name: name, to: to)])
        }
    }

    /* Somebody without a share is known to this phone alone: no yes in the record could name one (`keepAnswers`). */
    private static func yeses(_ question: BackupQuestion) -> [BackupChange] {
        question.folders.flatMap { folder in
            folder.who.filter { !$0.unlisted }.map { .yes(place: folder.place, who: $0.who, shares: $0.shares, asked: question.asked) }
        }
    }

    private func keepAnswers(_ question: BackupQuestion) { Self.backupKeeping.withLock {
        // Where it can't be read: the person is asked once more.
        guard var kept = try? backupKept() else { return }
        // Of this record, at this count: whatever is older holds nothing any more. A first record's id is the write's own.
        let record = question.asked.record ?? kept.mark?.id
        let undone = question.asked.undone
        kept.answered.removeAll { $0.record != record || $0.undone != undone }
        for folder in question.folders {
            for opener in folder.who where opener.unlisted {
                let answer = BackupKept.Answered(place: .init(folder.place), who: opener.who, record: record, undone: undone)
                if !kept.answered.contains(answer) { kept.answered.append(answer) }
            }
        }
        keepBackup(kept)
    } }

    // MARK: The record

    /* The device this phone is in the account; nil where it has no device key of this account's. */
    func backupDevice() -> String? { (backupDeviceId ?? DeviceApprovals.identity(for: session)?.deviceId)?.lowercased() }

    private func backupEntry(in reading: BackupReading) -> BackupDevice? {
        let me = backupDevice()
        return reading.devices().first { $0.id == me }
    }

    private func keptBackupEntry(missingIn reading: BackupReading) throws -> BackupChange? {
        let kept = try backupKept()
        guard let name = kept.name, !kept.to.isEmpty, backupEntry(in: reading) == nil else { return nil }
        return .device(name: name, to: kept.to.map(\.core))
    }

    /*
     * Every device's folders, this drive's own; none where nothing was ever backed up, nil while the record can't be gone by.
     * Only a look: that another device started the record again is left to whoever checks it (`backupCheck`).
     */
    func foldersBackedUpTo() async throws -> Set<String>? {
        let reading = try await readBackup(noting: false)
        switch reading.state() {
        case .new: return []
        case .ready: return Set(reading.devices().flatMap(\.to).map { $0.folder.lowercased() })
        default: return nil
        }
    }

    /* The record as the server has it now, judged by what this phone saw before. No answer is that, and nothing else. `noting`: this counts as seen from now on. */
    func readBackup(noting: Bool = true) async throws -> BackupReading {
        guard let me = backupDevice() else { throw DriveAPIError.notAuthenticated(session: session.tag) }
        let reading = backupRecordRead(row: try await backupRow(), mark: try backupKept().mark?.core, me: me)
        try Self.backupKeeping.withLock {
            var kept = try backupKept()
            guard noting, let mark = reading.mark().map(BackupKept.Mark.init), BackupKept.follows(kept.mark, mark) else { return }
            kept.mark = mark
            if let entry = backupEntry(in: reading) { (kept.name, kept.to) = (entry.name, entry.to.map(BackupKept.Place.init)) }
            keepBackup(kept)
        }
        return reading
    }

    private func backupRow() async throws -> BackupRow {
        do {
            let drive = try await loadWorkspace().workspaceId
            guard let key = workspaceKeyData() else { return .noAnswer }
            guard let document = try await api.document(workspaceId: drive, kind: Self.backupKind) else { return .missing }
            // Sealed as only a later app reads it: waited for, never taken for broken, which could be written over.
            guard (document.envelopeSuite ?? NodeView.readableEnvelopeSuite) == NodeView.readableEnvelopeSuite else { return .noAnswer }
            // Not opened: the core says what that means. No age: nothing writes a yes before its share, so nothing waits to be tidied.
            let context = DocumentContext(workspaceId: drive, kind: Self.backupKind, version: UInt64(document.version))
            let opened = try? documentOpen(ctx: context, workspaceKey: key, envelope: base64urlDecode(value: document.envelope))
            return .served(version: UInt64(document.version), document: opened, age: nil)
        } catch DriveAPIError.transport { return .noAnswer } catch DriveAPIError.server(500..., _) { return .noAnswer }
    }

    /*
     * Makes `changes` on the newest record and sends it, and again on the next one when another device wrote first.
     * `whole`: all of them stand or nothing is sent. `starts`: begins the account's first record where there is none. `choice`:
     * this phone's name and folders as `changes` has made them, for the write that is the person's own choice.
     */
    private func writeBackup(whole: Bool = false, starts: Bool = false, choice: (() -> (name: String?, to: [BackupPlace]))? = nil, then: () throws -> Void = {},
                             _ changes: (BackupReading) throws -> [BackupChange]) async throws -> BackupSaved {
        try await inWriteTurn {
            try await Self.backupTurns.take()
            let saved: Result<BackupSaved, any Error>
            do {
                let its = try await writeBackupInTurn(whole, starts, choice, changes)
                if its == .saved { try then() }
                saved = .success(its)
            } catch { saved = .failure(error) }
            await Self.backupTurns.give()
            return try saved.get()
        }
    }

    /* One write of the record at a time in the app, whichever vault makes it, with what the phone keeps of it. */
    private static let backupTurns = ArchiveTurns()
    /* From reading what the phone keeps to writing it down: the vaults share it. */
    private static let backupKeeping = NSRecursiveLock()

    private func writeBackupInTurn(_ whole: Bool, _ starts: Bool, _ choice: (() -> (name: String?, to: [BackupPlace]))?,
                                   _ changes: (BackupReading) throws -> [BackupChange]) async throws -> BackupSaved {
        let drive = try await loadWorkspace().workspaceId
        func chosen() throws {
            if let (name, to) = choice?() { try keepBackupChoice { ($0.name, $0.to) = (name, to.map(BackupKept.Place.init)) } }
        }
        for _ in 0 ..< Self.backupTries {
            let reading = try await readBackup()
            let its = try changes(reading), begins = starts && reading.state() == .new && !its.isEmpty
            let write = try reading.change(changes: (begins ? [.start(id: UUID().uuidString.lowercased())] : []) + its)
            if write.full { return .full }
            if whole, write.applied.contains(false) { return reading.state() == .ready || begins ? .askAgain : .wait(reading.state()) }
            guard let document = write.document else {
                // Nothing to send, so its mark counts at once.
                if let mark = write.mark { keepBackupWrite(mark) }
                guard [.ready, .new].contains(reading.state()) else { return .wait(reading.state()) }
                try chosen()
                return .saved
            }
            if let to = choice?().to.map(BackupKept.Place.init) {
                try keepBackupChoice { $0.to.removeAll { !to.contains($0) } }
            }
            guard let key = workspaceKeyData() else { throw notOpened("Workspace not opened") }
            let envelope = try documentSeal(ctx: DocumentContext(workspaceId: drive, kind: Self.backupKind, version: write.over + 1), workspaceKey: key, json: document)
            do {
                _ = try await api.putDocument(workspaceId: drive, kind: Self.backupKind, version: Int(write.over), envelope: base64urlEncode(bytes: envelope))
            } catch DriveAPIError.stale { continue }
            // Only now that the server took it: kept after a stale one, it would say the person agreed to a record that was never written.
            if let mark = write.mark { keepBackupWrite(mark) }
            try chosen()
            return .saved
        }
        return .askAgain
    }

    /* The mark of a write. Its name and its folders this phone keeps by the person's own choice (`chosen`) or by what it reads, and by no other write. */
    private func keepBackupWrite(_ mark: BackupMark) { Self.backupKeeping.withLock {
        guard var kept = try? backupKept() else { return }
        let next = BackupKept.Mark(mark)
        guard BackupKept.follows(kept.mark, next) else { return }
        kept.mark = next
        keepBackup(kept)
    } }

    // MARK: What this phone keeps

    private var backupKey: String { "backup:\(session.userId)" }

    /*
     * `backupHeld`: what the disk refused, so that such a phone goes by what it saw until it stops. Never of where it backs up
     * to: the app has more vaults than one, and on what the disk says of that they all agree. Thrown where the disk can't be
     * read just now: as if this phone had never backed up, no folder would count as chosen, and an older record would pass.
     */
    func backupKept() throws -> BackupKept {
        let disk = try mirror?.documentRead(backupKey).flatMap { try? JSONDecoder().decode(BackupKept.self, from: $0) } ?? BackupKept()
        guard var held = backupHeld, let mark = held.mark, BackupKept.follows(disk.mark, mark) else { return disk }
        (held.name, held.to) = (disk.name, disk.to)
        return held
    }

    private func keepBackup(_ kept: BackupKept) {
        if let now = try? backupKept(), kept == now { return }
        backupHeld = (try? putBackup(kept)) == nil ? kept : nil
    }
    private func keepBackupChoice(_ change: (inout BackupKept) -> Void) throws {
        try Self.backupKeeping.withLock {
            var kept = try backupKept()
            change(&kept)
            if try kept != backupKept() { try putBackup(kept) }
        }
    }
    private func putBackup(_ kept: BackupKept) throws {
        guard let mirror else { throw Mirror.PhotosUnkept() }
        func targets(_ kept: BackupKept) -> [PhotoTarget] { kept.to.map { PhotoTarget(space: $0.space, folder: $0.folder, open: false) } }
        let next = targets(kept), before = try targets(backupKept())
        try mirror.putBackup(backupKey, JSONEncoder().encode(kept), leaving: before.filter { !next.contains($0) }, gate: copyGate(familyWorkspace: nil))
    }

    /*
     * "Back up anyway", for Live Photos as a run held them back (`BackupStands.held`): both halves of just these go as they are,
     * at this run or a later one. One that is edited since is asked about again.
     */
    public func backUpAnyway(_ photos: [PhotoRef: HeldBackup], to place: BackupPlace) async throws { try await backUpAnyway(photos, to: place, key: nil) }
    func backUpAnyway(_ photos: [PhotoRef: HeldBackup], to place: BackupPlace, key: Data?) async throws {
        try await PhotoList.open(for: self, key: key).anyway(photos, at: PhotoTarget(space: place.space, folder: place.folder, open: false))
    }

    /* The same for photos that may already be in HushOS, as `backupFound` counted them. */
    public func backUpAnyway(_ photos: [AskedPhoto], to place: BackupPlace) async throws { try await backUpAnyway(photos, to: place, key: nil) }
    func backUpAnyway(_ photos: [AskedPhoto], to place: BackupPlace, key: Data?) async throws {
        try await PhotoList.open(for: self, key: key).anyway(photos, at: PhotoTarget(space: place.space, folder: place.folder, open: false))
    }
    /* How backup of these libraries (`PhotoLibrary.source`) to a folder stands; nil before its first run. */
    public func backupFound(at place: BackupPlace, of sources: [String]) async throws -> BackupFound? { try await backupFound(at: place, of: sources, key: nil) }
    func backupFound(at place: BackupPlace, of sources: [String], key: Data?) async throws -> BackupFound? {
        try await BackupFound(PhotoList.open(for: self, key: key), at: PhotoTarget(space: place.space, folder: place.folder, open: false), of: sources)
    }

    // MARK: Who can open it

    /*
     * The sharing of `spot`'s folder and of everything above it, as the server says now, and by this phone's own sealed
     * list beside it: a server that leaves somebody out must not make the list shorter. Thrown where it can't be told.
     */
    func folderSharing(_ spot: BackupSpot) async throws -> FolderSharing {
        let space = spot.place.space
        let page: Listing
        let itself = spot.into.lowercased() == spot.place.folder.lowercased()
        do { page = try await api.children(of: spot.into, workspaceId: space, after: nil, certain: true) } catch DriveAPIError.notFound where itself {
            throw BackupFolderAway(place: spot.place, why: .folderGone)
        } catch DriveAPIError.trashed where itself { throw BackupFolderAway(place: spot.place, why: .trash) }
        let rows = page.ancestors + [page.folder]
        let path = try FolderSharing.path(to: spot.into, page: rows)
        // Opened, each under the one above it, or the server could name any folders it likes.
        let known = knownAbove(spot.into)
        _ = try openChain(Listing(folder: page.folder, ancestors: page.ancestors, children: [], nextCursor: nil))
        for row in rows {
            guard let held = item(row.ref), held.node.parentId?.lowercased() == row.parentId?.lowercased() else { throw BackupUntold() }
        }
        var shares: [String: [ShareView]] = [:]
        var links: [String: [LinkView]] = [:]
        for id in path {
            shares[id] = try await api.shares(of: id, workspaceId: space)
            links[id] = try await api.links(of: id, workspaceId: space)
        }
        // One that is above it on this phone alone, and there no more, has none.
        for id in known where !path.contains(id) {
            do {
                shares[id] = try await api.shares(of: id, workspaceId: space)
                links[id] = try await api.links(of: id, workspaceId: space)
            } catch DriveAPIError.notFound {}
        }
        let noted = try await notedSharing(space)
        // Where they can't be read, somebody only this phone's list has is somebody.
        let contacts = (try? await settingsToLook().contacts.values.map { ($0.userId.lowercased(), $0.email) }) ?? []
        return FolderSharing(path: path, known: known, shares: shares, links: links, noted: noted, family: familyGroup(of: space), contacts: Dictionary(contacts) { one, _ in one })
    }

    /* The folders above `id` by this phone's own copy of the tree. */
    private func knownAbove(_ id: String) -> [String] {
        var above: [String] = []
        var at = parents[id]
        while let next = at?.lowercased(), !above.contains(next) {
            above.append(next)
            at = parents[next]
        }
        return above
    }

    /* Whom the account's own sealed list has the drive's items shared with: the settings' ledger, or the family folder's list. */
    private func notedSharing(_ space: String) async throws -> [FolderSharing.Noted] {
        if isFamilyWorkspace(space) {
            let (_, entries) = try await FamilySharesList.checked(space, on: self) { try await self.checkList(space, read: $0) }
            return entries.map { FolderSharing.Noted(nodeId: $0.nodeId, grantee: $0.grantee) }
        }
        guard try await loadWorkspace().workspaceId.lowercased() == space.lowercased() else { throw BackupUntold() }
        let ledger = try await loadSettings().ledger
        return ledger.shares.flatMap { node, people in people.map { FolderSharing.Noted(nodeId: node, grantee: $0) } }
            + ledger.links.map { FolderSharing.Noted(nodeId: $0.value, grantee: "link:\($0.key)") }
    }
}
