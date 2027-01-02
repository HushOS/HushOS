import BackgroundTasks
import Foundation
import HushOSKit
import Observation
import os
import UIKit

/*
 * Uploads and keeps that outlive the app. iOS does not let an app run its own
 * code for long in the background, but it will carry out transfers itself, even
 * after the app is closed, if they are handed over as files to a background
 * URLSession. So an upload is sealed here first (the server's upload begun,
 * every part encrypted to disk), each part is handed to the session, and the
 * upload is finished here when the app next runs; iOS relaunches it in the
 * background for that when the last part lands. A keep is the same in reverse:
 * the session fetches the encrypted chunks, and they are decrypted here.
 *
 * What waits is kept in the app group, so it survives the app being closed:
 * one record per transfer, its parts or chunks beside it. An upload picked while
 * offline cannot be sealed yet (the server allocates its node), so it waits for
 * the app to run with a network: in the foreground, or when iOS grants the
 * background task below. Once sealed, iOS's own session waits for a network.
 *
 * An upload's file stays beside its parts until it lands: an upload the server closed before
 * that (a phone off for a day) begins again from it by itself. What an answer means for it is
 * HushOSKit's `UploadSetback`.
 *
 * An upload into a family folder is sealed with the area ledger's keys (the family checked in
 * this process first, which a background launch does from its device record). A key change the
 * folder hasn't reached yet (the ledger's KEY_CHANGE_PENDING, the server's 409 `rotating`) is a
 * wait, not a failure: the row says "Finishing a key change…" and the upload is looked up and
 * sealed again (5 s, doubling to a minute), in a task of its own so the rest of the queue keeps
 * moving, until it goes or half an hour from when it began waiting (kept in the record) has
 * passed. A key change that reaches the folder while the parts are in flight makes the server
 * refuse the completion, and the upload is sealed afresh from the file, waiting as before.
 *
 * A family folder's file kept on this phone goes through its family alone (HushOSKit's FamilyKeeps):
 * planned, given fresh addresses and decrypted in a task of the family's own, once the family is
 * accepted in this process. Until it is (no answer, a refusal, a key change on its way) the file
 * waits, looked at again after a pause that doubles to ten minutes or as soon as the family is
 * accepted on screen; only leaving the family takes it off the queue.
 */
@MainActor
@Observable
final class BackgroundTransfers {
    static let shared = BackgroundTransfers()
    static let sessionIdentifier = "com.hushos.app.transfers"
    static let taskIdentifier = "com.hushos.app.transfers.start"

    struct Record: Codable, Identifiable, Equatable {
        enum Kind: String, Codable { case upload, keep }
        enum State: String, Codable { case waiting, sending, finishing, done, failed }
        let id: UUID
        let kind: Kind
        var name: String
        var state: State = .waiting
        // An upload: where it goes, what it replaces, and once sealed, what the server gave it.
        var folderId: String?
        var mime: String?
        var replacingId: String?
        var sealed: Vault.SealedUpload?
        var etags: [Int: String] = [:]
        // A keep: the file, and once planned, its chunk ranges.
        var nodeId: String?
        var plan: KeepPlan?
        var fetched: Set<Int> = []
        /* Parts or chunks whose address expired, to be signed again before they go. */
        var expired: Set<Int> = []
        var failures = 0
        var message: String?
        /* Bytes in all, for the row's "3.7 of 6.0 MB"; nil on records saved before it was kept. */
        var size: Int64?
        /* Refused because the account is out of room: the row offers Make room. */
        var noRoom: Bool?
        /* A keep that belongs to a kept folder: the folder's id and name, so the panel shows one row for them all. */
        var group: String?
        var groupName: String?
        /* Whose transfer it is: it runs only while that account is signed in, and is dropped once another is (TransferOwnership). */
        var owner: AccountOwner?
        /* That `owner` is who picked the file. An older app wrote whoever was signed in as the queue took it (`settleOwners`). */
        var ownerPicked: Bool?
        /* Into or from a family folder: which family and folder, and for an upload since when it has waited out a key change there. */
        typealias Family = FamilyUpload.Family
        var family: Family?
        var keyChangeSince: Date?
        /* The server makes room for it (MakingRoom): when it is asked again. There is no end to that wait, and it is no failure. */
        var roomAt: Date?
        /*
         * The version a replacement goes over: the one the person chose, or the one its first look found, saved before anything
         * is sent (`goesOver`) and kept until the upload lands or is dropped, a Retry included. Someone else's newer one is
         * never overwritten.
         */
        var replacingVersionId: String?
        /* A family replacement that went live whose name record is still to be signed again (FamilyUploads). */
        var published: Vault.Published?
        /* How often the upload was begun again because the server closed it (UploadSetback.limit). */
        var restarts: Int?
        /* The server's upload it was last asked to finish: what an answer that never came may have made (UploadSetback.unsure). */
        var asked: String?
        /* A keep that is no family's: the drive its file is in. */
        var workspace: String?
        /* A family's keep: the family's mark as it was asked for, moved once what was kept from the family is let go of (Offline.mark). */
        var keepMark: String?
        /* Which half of a Live Photo it is: both wait, fail, go again and go together (`LivePhoto`). */
        var half: PhotoHalf?
        /* A Live Photo's picture whose video was left behind: said once it is up. */
        var videoLeft: Bool?

        var total: Int { sealed?.partCount ?? plan?.chunkCount ?? 0 }
        /* As its folder's pending row reads it, with whose it is. */
        var queued: QueuedUpload {
            let stage: QueuedUpload.Stage = switch state {
            case .waiting: .waiting
            case .sending: .sending
            case .finishing: .finishing
            case .done: .done
            case .failed: .failed
            }
            return QueuedUpload(id: id, name: name, folderId: kind == .upload ? folderId : nil, replacing: replacingId != nil, stage: stage,
                                node: sealed.map { NodeRef(workspaceId: $0.workspaceId, nodeId: $0.nodeId) }, owner: owner)
        }
        var landed: Int { kind == .upload ? etags.count : fetched.count }
        /* Where it goes, as HushOSKit decides about it. */
        var goal: UploadGoal {
            get { UploadGoal(folderId: folderId, family: family, name: name, replacingId: replacingId, replacingVersionId: replacingVersionId) }
            set {
                folderId = newValue.folderId; family = newValue.family; name = newValue.name
                replacingId = newValue.replacingId; replacingVersionId = newValue.replacingVersionId
            }
        }
        /* Whether only another pass moves it on: a sending one's pieces go by themselves, but not one waiting for a new address. */
        /* Whether a pass takes it on while the app is locked (LockedTransfers). */
        var goesOnLocked: Bool {
            let step: LockedTransfers.Step
            switch state {
            case .sending: step = .send
            case .finishing: step = .finish
            default: return false
            }
            return LockedTransfers.goesOn(step, upload: kind == .upload, family: family != nil, replacing: replacingId != nil, expired: !expired.isEmpty)
        }
        var waitsForPass: Bool { state == .waiting || state == .finishing || (state == .sending && !expired.isEmpty) }
    }

    private(set) var records: [Record] = []
    /* The list was there at the start and couldn't be read: what waited in it can't be told. */
    let unread: Bool
    /* Bytes in flight per record and piece, for the bars; not persisted. */
    private(set) var inFlight: [UUID: [Int: Double]] = [:]
    /* Called when an upload or keep lands: kept until a drive listens, so one finished before any screen exists is still told. */
    let landings = LandingRelay()
    /* Each upload's `Upload start` mark, from queueing to landing (this process's only: a relaunch starts none). */
    private var uploadMarks: [UUID: WriteMarks.Mark] = [:]
    /* The vault the signed-in app holds; a background launch without the UI makes its own. */
    var vault: Vault?
    /* Handed over by iOS when it relaunches the app for a session (by its identifier); called once its events are handled. */
    var eventsHandled: [String: () -> Void] = [:]

    private let root: URL
    private var session: URLSession!
    /*
     * Save to HushOS's session, connected only when iOS wakes the app for it (or to stop it on
     * sign-out): the extension may hold the same identifier while it is open, and two processes
     * on one background session is undefined.
     */
    private var shareSession: URLSession?
    private let relay = SessionRelay()
    private var pumping = false
    private var passBegan = Date.distantPast
    private var pumpAgain = false
    private var retryScheduled = false
    /* The next pass for what waits for room. */
    private var roomPass: Task<Void, Never>?
    /*
     * The server no longer serves this version of the app: nothing runs or is asked for again meanwhile (QueuePause). An
     * update starts the app anew; the app coming on screen, or iOS giving it time, asks once more, in case the server
     * serves it again.
     */
    private var pause = QueuePause()
    /* What to tell the person then. */
    var outdated: String? { pause.words }
    private var networkToken: UUID?
    /* What is picked or kept from now on comes in it (QueueSession). */
    private var queueSession: QueueSession?
    /* Family uploads being sealed (or waiting out a key change) in a task of their own, a few at a time. */
    private var sealing: [UUID: Task<Void, Never>] = [:]
    /* Uploads whose version to go over isn't on disk yet (`goesOver`). */
    private var unkept: Set<UUID> = []
    private static let sealingAtOnce = 2
    /* Each family whose kept files are being planned or finished, and when one that had to wait is looked at again. */
    private var keepingFamilies: [String: Task<Void, Never>] = [:]
    private var familyWaits: [String: (attempts: Int, until: Date)] = [:]
    /* The uploads into families that got no answer, until each is asked about again. */
    private var pauses = RetryPauses()
    /* Files taken off this phone while a newer version of them may be landing: that one goes too. */
    private var removedKeeps: Set<Offline.KeptID> = []
    /* The ids in `records`, for a keep being put together off the main thread: whether it still stands as it is recorded. */
    private let queued = OSAllocatedUnfairLock(initialState: Set<UUID>())

    private init() {
        root = Unbacked.transfers
        // Plaintext waiting to be sealed and the records naming it: on this phone only, never in a backup.
        Unbacked.folder(root)
        relay.root = root
        let list = root.appendingPathComponent("records.json")
        let saved = (try? Data(contentsOf: list)).flatMap { try? JSONDecoder().decode([Record].self, from: $0) }
        unread = saved == nil && FileManager.default.fileExists(atPath: list.path)
        if let saved {
            // Before any of them is sent, and its record goes: a file the queue has never comes again.
            ShareWaiting.drop(Set(saved.map(\.id)))
            records = saved.filter { $0.state != .done }
            // Landed, and the app stopped before its folder went: the file in it goes now.
            for landed in saved where landed.state == .done { try? FileManager.default.removeItem(at: root.appendingPathComponent(landed.id.uuidString, isDirectory: true)) }
        }
        let configuration = URLSessionConfiguration.background(withIdentifier: Self.sessionIdentifier)
        configuration.sessionSendsLaunchEvents = true
        configuration.isDiscretionary = false
        configuration.sharedContainerIdentifier = SharedKeychain.accessGroup
        session = URLSession(configuration: configuration, delegate: relay, delegateQueue: nil)
        relay.owner = self
        // Save to HushOS uploads waiting: after init, since adopting reads `shared`, which this init is building.
        Task { @MainActor in BackgroundTransfers.shared.adoptHandoffs() }
        // Back on a network: seal what was waiting and start what is ready.
        networkToken = NetworkWatch.shared.observe { online in
            guard online else { return }
            Task { @MainActor in await BackgroundTransfers.shared.pump() }
        }
    }

    /* Registers the background task that starts waiting transfers; before the app finishes launching. */
    static func registerTask() {
        // Whoever finds the end of a family, the queue's own families are asked about too (StillHere).
        StillHere.asks { await BackgroundTransfers.shared.families }
        BGTaskScheduler.shared.register(forTaskWithIdentifier: taskIdentifier, using: .main) { task in
            task.expirationHandler = { task.setTaskCompleted(success: false) }
            Task { @MainActor in
                await BackgroundTransfers.shared.look()
                await BackgroundTransfers.shared.familyKeepsSettled()
                task.setTaskCompleted(success: true)
            }
        }
    }

    /* Asks iOS for background time with a network while something still waits to be sealed or planned. */
    func scheduleIfWaiting() {
        guard records.contains(where: \.waitsForPass) else { return }
        let request = BGProcessingTaskRequest(identifier: Self.taskIdentifier)
        request.requiresNetworkConnectivity = true
        request.requiresExternalPower = false
        try? BGTaskScheduler.shared.submit(request)
    }

    // MARK: - Queueing

    /* A file to queue: what it is called there, and the file and version it goes over. */
    struct Sent {
        let url: URL
        let name: String
        let mime: String?
        var replacing: Opened?
    }

    /*
     * Queues a file for upload into `folderId`; the file is copied into the queue, so the picker's copy can go. Returns its
     * record's id; nil once `session` ended, and the file goes. `video`: a Live Photo's, on disk in one write with its picture.
     */
    func upload(_ file: Sent, video: Sent? = nil, videoLeft: Bool = false, folderId: String, family: Record.Family? = nil, in session: QueueSession) -> UUID? {
        guard session.keeps([file.url] + [video?.url].compactMap { $0 }) else { return nil }
        let halves = video.map { _ in PhotoHalf.both() }
        let id = add(file, folderId: folderId, family: family, half: halves?.picture, in: session)
        if videoLeft { update(id) { $0.videoLeft = true } }
        if let video { _ = add(video, folderId: folderId, family: family, half: halves?.video, in: session) }
        save()
        BackgroundAccess.shared.transferStarted()
        Task { await pump() }
        return id
    }

    /*
     * As `upload`, for a file whose other copy goes once this answers: nil, and nothing queued, unless the file and its record are
     * both on the disk. `id`: the file's own, for one that comes again because its other copy didn't go (`holds`).
     */
    func adopt(_ file: Sent, id: UUID, folderId: String, in session: QueueSession) -> UUID? {
        guard session.keeps([file.url]) else { return nil }
        // Of a try that was cut short before its record was written.
        try? FileManager.default.removeItem(at: folder(id))
        func size(_ url: URL) -> Int64? { (try? FileManager.default.attributesOfItem(atPath: url.path)[.size]) as? Int64 }
        let whole = size(file.url), id = add(file, id: id, folderId: folderId, family: nil, half: nil, in: session)
        guard let whole, record(id)?.size == whole, save() else {
            records.removeAll { $0.id == id }
            endMark(id)
            try? FileManager.default.removeItem(at: folder(id))
            save()
            return nil
        }
        BackgroundAccess.shared.transferStarted()
        Task { await pump() }
        return id
    }

    func holds(_ id: UUID) -> Bool { record(id) != nil }
    @ObservationIgnored private var naming = NamePasses()

    /* Free names for files that go into `folder` one after another (`NamePasses`): what is on its way there, and what joins it until `endNaming`. */
    func beginNaming(into folder: String) -> FreeNames { naming.begin(in: folder, taken: coming(into: folder)) }
    func endNaming(_ names: FreeNames) { naming.end(names) }

    /* The names of files on their way into `folder` as new ones, which its list doesn't have yet. */
    func coming(into folder: String) -> [String] {
        records.filter { $0.kind == .upload && $0.folderId == folder && $0.replacingId == nil && $0.state != .done }.map(\.name)
    }

    private func add(_ file: Sent, id: UUID = UUID(), folderId: String, family: Record.Family?, half: PhotoHalf?, in session: QueueSession) -> UUID {
        var record = Record(id: id, kind: .upload, name: file.name, folderId: folderId, mime: file.mime, replacingId: file.replacing?.id)
        // Whose the files are, never whoever is signed in by now.
        record.owner = session.owner
        record.ownerPicked = true
        record.family = family
        record.half = half
        record.replacingVersionId = file.replacing?.node.currentVersion?.id
        let directory = folder(record.id)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let content = QueuedFile.url(in: directory)
        if (try? FileManager.default.moveItem(at: file.url, to: content)) == nil {
            try? FileManager.default.copyItem(at: file.url, to: content)
        }
        // A moved file keeps the class it was made with: the plaintext takes the queue folder's.
        Unbacked.protectFile(content)
        let mark = WriteMarks.begin(.uploadStart)
        uploadMarks[record.id] = mark
        records.append(record)
        naming.added(record.name, to: folderId)
        update(record.id) { $0.size = (try? FileManager.default.attributesOfItem(atPath: content.path)[.size] as? Int64) ?? nil }
        return record.id
    }

    /* The other half of a Live Photo, until it has landed. */
    private func otherHalf(of record: Record) -> Record? { LivePhoto.other(of: record, in: records) }

    /* Its folder's pending row was added (DriveStore.upload): marked on its `Upload start`. */
    func rowAdded(_ id: UUID) {
        if let mark = uploadMarks[id] { WriteMarks.event(.rowAdded, mark) }
    }

    /* Ends an upload's `Upload start`, whatever ended it: landed, failed, cancelled or dropped. */
    private func endMark(_ id: UUID) {
        if let mark = uploadMarks.removeValue(forKey: id) { WriteMarks.end(.uploadStart, mark) }
    }

    /* Queues a file to be kept downloaded; asking twice does not fetch it twice. `family`: the family folder it is in. */
    func keep(_ item: Opened, family: Record.Family? = nil, in session: QueueSession) {
        guard session.stands else { return }
        let at = Offline.KeptID(item, family: family?.groupId)
        guard !records.contains(where: { $0.keeps(at) && $0.state != .failed }) else { return }
        var record = Record(id: UUID(), kind: .keep, name: item.name, nodeId: item.id, size: item.size.map(Int64.init))
        record.owner = session.owner
        record.workspace = item.node.workspaceId
        record.from(family)
        removedKeeps.remove(at)
        records.append(record)
        save()
        BackgroundAccess.shared.transferStarted()
        Task { await pump() }
    }

    /*
     * Queues a kept folder's files, each fetched by iOS like a single keep, so the folder
     * finishes with the app closed; the panel shows them as one row named after the folder.
     * A file already on its way is not queued twice; one that failed before goes again.
     */
    func keep(_ files: [Opened], folder: String, named name: String, family: Record.Family? = nil, in session: QueueSession) {
        guard session.stands else { return }
        var added = false
        for item in files {
            let at = Offline.KeptID(item, family: family?.groupId)
            if records.contains(where: { $0.keeps(at) && $0.state != .failed && $0.state != .done }) { continue }
            records.removeAll { $0.keeps(at) && $0.state == .failed }
            var record = Record(id: UUID(), kind: .keep, name: item.name, nodeId: item.id, size: item.size.map(Int64.init))
            record.group = folder
            record.groupName = name
            record.owner = session.owner
            record.workspace = item.node.workspaceId
            record.from(family)
            records.append(record)
            added = true
        }
        guard added else { return }
        save()
        BackgroundAccess.shared.transferStarted()
        Task { await pump() }
    }

    /* Whether a kept folder still has files on their way. */
    func keepingFolder(_ folder: Offline.KeptID) -> Bool {
        records.contains { $0.comesWith(folder) && $0.state != .done && $0.state != .failed }
    }

    /*
     * A folder no longer kept: what was still coming for it stops. The records are taken off the
     * queue at once, so keeping the folder again straight after queues fresh ones instead of
     * finding the old ones and then losing them to this cancel.
     */
    func cancelFolder(_ folder: Offline.KeptID) { cancelKeeps { $0.comesWith(folder) } }

    /* The same for one file no longer kept. */
    func cancelKeep(_ file: Offline.KeptID) async {
        guard let cancelled = cancelKeeps({ $0.keeps(file) && $0.state != .failed }) else { return }
        removedKeeps.insert(file)
        await cancelled.value
    }

    @discardableResult
    private func cancelKeeps(_ which: (Record) -> Bool) -> Task<Void, Never>? {
        let gone = records.filter(which)
        guard !gone.isEmpty else { return nil }
        let ids = Set(gone.map(\.id))
        records.removeAll { ids.contains($0.id) }
        save()
        return Task {
            let names = Set(gone.map(\.id.uuidString))
            for task in await allTasks() where names.contains(where: { task.taskDescription?.hasPrefix($0) == true }) { task.cancel() }
            for record in gone { try? FileManager.default.removeItem(at: folder(record.id)) }
        }
    }

    /* Stops a transfer: its tasks go, an upload the server began is aborted, its files are removed. A Live Photo's halves stop together. */
    func cancel(_ id: UUID) async {
        // A keep has nothing at the server. Its record goes before anything is waited for: one being put together asks for it.
        if let record = record(id), record.kind == .keep {
            let cancelled = cancelKeeps { $0.id == id }
            inFlight[id] = nil
            endMark(id)
            await cancelled?.value
            await dropUnfinished([record])?.value
            return
        }
        // Off the disk in one write before anything is waited for: the app may end here, and half a Live Photo would go on alone.
        let gone = LivePhoto.takeOut(id, of: &records)
        guard !gone.isEmpty else { return }
        sayLeftVideos()
        await giveUp(gone)
    }

    /* What is left of uploads already off the queue. */
    private func giveUp(_ gone: [Record]) async {
        await LivePhoto.giveUp(gone, save: save, endHere: endHere, tellServer: tellServer)
    }

    private func endHere(_ record: Record) async {
        let id = record.id
        sealing.removeValue(forKey: id)?.cancel()
        inFlight[id] = nil
        endMark(id)
        try? FileManager.default.removeItem(at: folder(id))
        for task in await allTasks() where task.taskDescription?.hasPrefix(id.uuidString) == true { task.cancel() }
    }

    private func tellServer(_ record: Record) async {
        let id = record.id
        // Aborted only under the session of the account that began it; another account's session never names its upload.
        if let upload = record.familyUpload, TransferOwnership.of(record.owner, signedIn: AccountOwner.signedIn) == .run, let vault = currentVault(),
           let families = FamilySync.shared(for: vault) {
            // HushOSKit's discard: the server's half aborted, the folder (the plaintext included) removed.
            await FamilyUploads(vault: vault, families: families).discard(upload, in: folder(id))
        } else if let sealed = record.sealed, TransferOwnership.of(record.owner, signedIn: AccountOwner.signedIn) == .run, let vault = currentVault() {
            await vault.abortUpload(sealed)
        }
        // Again: a part may have been sealed into it meanwhile.
        try? FileManager.default.removeItem(at: folder(id))
    }

    /* What a stop left of keeps that were given up: the pieces put together so far, or a file no list names. One asked for again since keeps its own. */
    @discardableResult
    private func dropUnfinished(_ gone: [Record]) -> Task<Void, Never>? {
        let files = gone.filter { $0.state != .done }.compactMap(\.kept).filter { file in !records.contains { $0.state != .done && $0.kept == file } }
        guard !files.isEmpty else { return nil }
        return Task { await Offline.apart { for file in files { Offline.dropUnfinished(file) } } }
    }

    /* Takes a failed transfer off the panel, and the file it kept for a retry. */
    func dismiss(_ id: UUID) {
        // A kept folder's finished files go off the panel with its row.
        let ids = [id, record(id).flatMap(otherHalf)?.id]
        remove { ids.contains($0.id) && ($0.state == .failed || ($0.state == .done && $0.group != nil)) }
    }

    /* Clear finished: done rows only. A failed one keeps its file and its action until it is retried or removed. */
    func clearFinished() {
        remove { $0.state == .done }
    }

    private func remove(where which: (Record) -> Bool) {
        let gone = records.filter(which)
        guard !gone.isEmpty else { return }
        for record in gone { try? FileManager.default.removeItem(at: folder(record.id)) }
        records.removeAll(where: which)
        save()
        dropUnfinished(gone)
    }

    /* The session a drive on screen gives the queue its files in. */
    func queueSession(of owner: AccountOwner) -> QueueSession {
        let session = QueueSession.of(owner, after: queueSession)
        queueSession = session
        return session
    }

    /* Signing out: every transfer belongs to the account leaving, so all of them stop and their files go. */
    func cancelAll() async {
        // First: files still being copied out for an upload are its too, and none of them comes in any more.
        queueSession?.end()
        // What was said of one that stopped (DriveStore.sayStopped) goes with them.
        NoticeCenter.shared.clear()
        try? FileManager.default.removeItem(at: leftVideosFile)
        for id in records.map(\.id) { await cancel(id) }
        // Save to HushOS uploads not adopted yet: their parts stop too (their files go with the account's).
        connectShare()
        for task in await shareSession?.allTasks ?? [] { task.cancel() }
        vault = nil
        pause.end()
        await PhotoCarrier.shared.end()
        // What landed with no drive on screen names this account's files.
        landings.clear()
    }

    func fraction(of record: Record) -> Double {
        guard record.total > 0 else { return 0 }
        // In the file's own bytes when its size is known: parts of padding alone move nothing.
        if let size = record.size, size >= 0 {
            var pieces: [UInt64: Double] = [:]
            for (piece, moved) in inFlight[record.id] ?? [:] where piece >= 0 { pieces[UInt64(piece)] = moved }
            let landed = record.kind == .upload ? record.etags.keys.map { $0 - 1 } : Array(record.fetched)
            for piece in landed where piece >= 0 { pieces[UInt64(piece)] = 1 }
            return FileProgress.fraction(size: UInt64(size), pieces: pieces)
        }
        let moving = inFlight[record.id]?.values.reduce(0, +) ?? 0
        return min(1, (Double(record.landed) + moving) / Double(record.total))
    }

    // MARK: - The work the app does between the session's transfers

    /* What the server refused to finish while the app was locked: left as it is until the unlock. */
    private var refusedLocked: Set<UUID> = []

    /*
     * Seals or plans what waits, hands ready pieces to the session, and finishes
     * what has landed. Safe to call any time; one pass runs at a time.
     */
    func pump() async {
        if outdated != nil { pause.end(unlessOf: AccountOwner.signedIn) }
        guard outdated == nil else { return }
        // One pass at a time; a call during a pass asks for another after it, so a finish reported mid-pass is not left waiting.
        guard !pumping else { pumpAgain = true; return }
        pumping = true
        passBegan = Date()
        defer {
            pumping = false
            if pumpAgain { pumpAgain = false; Task { await pump() } }
        }
        guard let vault = currentVault() else { return }
        adoptHandoffs()
        dropOthers()
        // Locked, only what the session alone can do goes on; the rest waits as it is for the unlock, which looks again.
        let locked = (try? AppLock.shared.requireOpen()) == nil
        if !locked {
            refusedLocked = []
            await vault.buildCatalogue()
            await settleOwners(vault)
        }
        let running = Set(await allTasks().compactMap(\.taskDescription))
        for id in records.map(\.id) {
            takeLanded(id)
            // Its session ended during the pass: what waits is the next one's (UploadSetback.left).
            guard !vault.isOver else { pumpAgain = true; break }
            guard outdated == nil else { continue }
            guard let record = records.first(where: { $0.id == id }), runnable(record) else { continue }
            if locked, !record.goesOnLocked || refusedLocked.contains(id) { continue }
            var asked = false
            do {
                switch (record.kind, record.state) {
                case (.upload, .waiting):
                    guard NetworkWatch.shared.online, record.roomAt.map({ MakingRoom.isDue($0) }) != false else { continue }
                    if record.family != nil {
                        if pauses.holds(id) { continue }
                        sealFamily(record, vault)
                        continue
                    }
                    try await seal(record, vault)
                case (.keep, .waiting):
                    guard NetworkWatch.shared.online else { continue }
                    if let family = record.family {
                        keepFamily(family.groupId, vault)
                        continue
                    }
                    try await plan(record, vault)
                case (_, .sending):
                    // A family's keep gets its fresh address through its family; its other chunks go on meanwhile.
                    if record.kind == .keep, let family = record.family, !record.expired.isEmpty {
                        keepFamily(family.groupId, vault)
                    } else if NetworkWatch.shared.online {
                        try await refreshExpired(record, vault)
                    }
                    start(id, skipping: running)
                case (.upload, .finishing):
                    guard NetworkWatch.shared.online, let sealed = record.sealed else { continue }
                    if let half = record.half, !LivePhoto.mayFinish(half.part, other: otherHalf(of: record)?.queued.stage) { continue }
                    if record.family != nil {
                        if pauses.holds(id) { continue }
                        finishFamily(record, vault)
                        continue
                    }
                    guard let before = asking(id) else { continue }
                    asked = before
                    if locked {
                        do { try await vault.finishLocked(sealed, etags: record.etags) } catch {
                            // Refused the first time it was asked: it did not land, which is known after the unlock too.
                            if !before, UploadSetback.didNotLand(error) || refusedOutright(error) { update(id) { $0.asked = nil } }
                            // Out of reach: again shortly. A server that asks for a newer app holds the queue. Any other no is looked at
                            // once the app is open: only then can its folder be asked about.
                            if pause.failure(error, of: record.owner, signedIn: AccountOwner.signedIn) == .waits { TransferLive.shared.refresh(); continue }
                            if Resumable.retryable(error) { update(id) { $0.failures += 1 }; continue }
                            refusedLocked.insert(id)
                            continue
                        }
                        land(id, opened: false)
                        continue
                    }
                    _ = try await vault.finishUpload(sealed, etags: record.etags)
                    land(id)
                case (.keep, .finishing):
                    if let family = record.family {
                        keepFamily(family.groupId, vault)
                        continue
                    }
                    guard let plan = record.plan else { continue }
                    try await placed(record, vault)
                    listQueued()
                    try await vault.assembleKeep(plan, from: folder(id), folder: record.group) { [queued] in queued.withLock { $0.contains(id) } }
                    land(id)
                default:
                    continue
                }
            } catch is UploadLanded {
                // The server completed it; only its row didn't open in this process.
                land(id, opened: false)
            } catch {
                if vault.isOver { continue }
                if locked, LockedTransfers.waits(after: error) { refusedLocked.insert(id); continue }
                await refused(id, error, asked: asked, vault)
            }
        }
        save()
        scheduleRetry()
    }

    /*
     * The vault of whoever just signed in: what waited for them goes at once, as it does when the app comes on screen, which
     * a sign-in in the open app isn't. Another account's is dropped by the pass before anything is sent (`dropOthers`).
     */
    func signedIn(_ vault: Vault) {
        self.vault = vault
        Task { await look() }
    }

    /* On screen again, or given time by iOS: the server is asked again, whatever it said before. */
    func look() async {
        sayLeftVideos()
        pause.end()
        pauses.endAll()
        for id in records.filter({ $0.roomAt != nil }).map(\.id) { update(id) { $0.roomAt = .distantPast } }
        await pump()
    }

    /* Something could not start for a reason that passes (the server or its storage down): look again shortly, and for room when the server said. */
    private func scheduleRetry() {
        roomPass?.cancel()
        roomPass = MakingRoom.pause(until: records.filter { $0.state == .waiting }.compactMap(\.roomAt), began: passBegan).map { pause in
            Task {
                do { try await Task.sleep(for: .seconds(pause)) } catch { return }
                roomPass = nil
                await pump()
            }
        }
        if records.contains(where: { $0.waitsForPass && $0.failures > 0 }), !retryScheduled {
            retryScheduled = true
            Task {
                try? await Task.sleep(for: .seconds(30))
                retryScheduled = false
                await pump()
            }
        }
    }

    /*
     * Sealed from the plaintext copy. One a key change holds (`Vault.sealQueued`) stays waiting with its copy, its row saying so
     * (`keyChangeSince`), and a later pass looks again; the rest of the queue goes on meanwhile. So does one the server makes room
     * for (`roomAt`).
     */
    private func seal(_ record: Record, _ vault: Vault) async throws {
        try versionKept(record.id)
        let directory = folder(record.id)
        let content = QueuedFile.url(in: directory)
        let thumbnail = await QueuedFile.preview(of: content) { await Thumbnails.make(for: content, name: record.name, mime: record.mime) }
        // The next pass takes it, if it is still there.
        guard stillWaits(record.id, vault) else { pumpAgain = true; return }
        let look = try await WriteMarks.$upload.withValue(uploadMarks[record.id]) {
            try await vault.sealQueued(
                fileURL: content, name: record.name, mime: record.mime, in: record.folderId!, replacingId: record.replacingId,
                replacingVersionId: record.replacingVersionId, goesOver: { try await BackgroundTransfers.shared.goesOver($0, record.id) },
                thumbnail: thumbnail, half: record.half, into: directory, since: record.keyChangeSince, again: record.roomAt != nil
            )
        }
        // Cancelled, or stopped with its other half, while it was sealed.
        guard self.record(record.id)?.state == .waiting else {
            if case .sealed(let sealed) = look { await vault.abortUpload(sealed) }
            return
        }
        switch look {
        case .waits(let since):
            // Counted, so the next pass comes by itself (`scheduleRetry`). A wait that begins reaches the disk now: the rest of the
            // pass may be long, and the app ended in it would start the wait over.
            update(record.id) { $0.keyChangeSince = since; $0.roomAt = nil; $0.failures += 1 }
            if record.keyChangeSince != since { save() }
        case .makingRoom(let full):
            makesRoom(full, for: record.id)
        case .sealed(let sealed):
            // The looks of a wait are no failures of the parts, which have a limit of their own.
            update(record.id) { $0.sealed = sealed; $0.state = .sending; $0.keyChangeSince = nil; $0.roomAt = nil; $0.failures = 0 }
            save()
            start(record.id, skipping: [])
        }
    }

    /* The server answered, and it got past a key change if there was one: no failure, and neither wait has an end from here. */
    private func makesRoom(_ full: MakingRoom, for id: UUID) {
        let began = record(id)?.roomAt == nil
        update(id) { $0.roomAt = full.next(); $0.keyChangeSince = nil; $0.failures = 0 }
        if began { save() }
    }

    /* A video's picture can take half a minute. Asked after it: not cancelled, nor signed out or in again meanwhile. */
    private func stillWaits(_ id: UUID, _ vault: Vault) -> Bool {
        guard outdated == nil, let now = record(id), now.state == .waiting, runnable(now) else { return false }
        return currentVault() === vault
    }

    /*
     * The version of the file an upload that names none goes over, on disk with its record before anything of it is sent. One
     * that couldn't be written stays the upload's, and a Retry writes it before anything else (`versionKept`).
     */
    private func goesOver(_ version: String, _ id: UUID) throws {
        update(id) { $0.replacingVersionId = version }
        unkept.insert(id)
        if !save() { throw CocoaError(.fileWriteUnknown) }
        unkept.remove(id)
    }

    /* Before an upload is sealed: the version its record names and the disk doesn't is written, or nothing is sent. */
    private func versionKept(_ id: UUID) throws {
        if unkept.contains(id), let version = record(id)?.replacingVersionId { try goesOver(version, id) }
    }

    /*
     * Notes that the server is about to be asked to finish an upload, before it is: from then on only its answer says whether
     * the upload landed. Whether it had been asked already; nil when that couldn't be written down, and then it isn't asked.
     */
    private func asking(_ id: UUID) -> Bool? {
        guard let record = record(id), let upload = record.sealed?.uploadId else { return nil }
        if record.asked == upload { return true }
        update(id) { $0.asked = upload }
        guard save() else {
            update(id) { $0.asked = nil; $0.failures += 1 }
            return nil
        }
        return false
    }

    /* What a refusal means for a transfer (UploadSetback); one that isn't a sealed upload has nothing to begin again. */
    private func refused(_ id: UUID, _ error: Error, asked: Bool, _ vault: Vault) async {
        guard let record = record(id), let sealed = record.sealed else { return await end(id, error, vault) }
        let setback = await vault.setback(of: error, on: sealed, restarts: record.restarts ?? 0, asked: asked, in: folder(id))
        // Cancelled, or sealed again, meanwhile.
        guard let now = self.record(id), now.sealed?.uploadId == sealed.uploadId else { return }
        // Its session ended meanwhile, which says nothing of the upload: the record stays as the disk has it.
        if setback == .left { return }
        // Refused before anything was done, and now it waits, maybe for days: nothing had landed by then.
        if !asked, refusedOutright(error) { update(id) { $0.asked = nil } }
        switch setback {
        case .startAgain:
            await startAgain(now)
        case .wait where !Resumable.retryable(error):
            // Its answer came: nothing had landed by then.
            update(id) { $0.failures += 1; if !asked { $0.asked = nil } }
        case .landed where now.landed == now.total:
            update(id) { $0.state = .finishing; $0.failures += 1 }
        case .landed:
            land(id, opened: false)
        case .unsure:
            fail(id, UploadSetback.unsureWords)
        case .wait:
            fail(id, error)
        case .fail:
            await end(id, error, vault)
        case .left:
            break
        }
    }

    /* A refusal that ends an upload, by what became of its folder. Only while it is still what was refused once that is known. */
    private func end(_ id: UUID, _ error: Error, _ vault: Vault) async {
        let refused = record(id)
        let stopped = await intoFolder(error, id, vault)
        if vault.isOver { return }
        if let now = record(id), now.state != refused?.state || now.sealed?.uploadId != refused?.sealed?.uploadId { return }
        // Not in the family any more: its file goes with it, as in `endFamily`.
        if FamilyUploads.notInFamily(stopped) { try? FileManager.default.removeItem(at: folder(id)) }
        fail(id, stopped)
    }

    /* What stopped a new file: `error`, or that its folder is gone (Vault.intoFolder, a family's beside its own top folder). */
    private func intoFolder(_ error: Error, _ id: UUID, _ vault: Vault) async -> Error {
        guard let record = record(id), record.kind == .upload, record.replacingId == nil, let folder = record.folderId else { return error }
        // Whose file it is comes before where it could go instead (`settleOwners`).
        guard runnable(record), record.family != nil || record.ownerPicked == true else { return error }
        if record.family != nil {
            guard let upload = record.familyUpload, let families = FamilySync.shared(for: vault) else { return error }
            let stopped = await FamilyUploads(vault: vault, families: families).stopped(error, upload)
            // A family folder can't settle whose an older app's was: Files is not offered for it.
            return stopped is FolderGone && record.ownerPicked != true ? error : stopped
        }
        return await vault.intoFolder(error, folder)
    }

    /* Refused for the session or for the app's version, which the server looks at before anything else, or here, by a check of the family still running. */
    private func refusedOutright(_ error: Error) -> Bool { endsSession(error) || AppUpdate.needed(error) || (error as? GuardError) == .late }

    /* An upload the server closed before it landed, begun again from its file by the next pass. */
    private func startAgain(_ record: Record) async {
        let id = record.id
        update(id) {
            $0.state = .waiting; $0.sealed = nil; $0.asked = nil; $0.etags = [:]; $0.expired = []; $0.failures = 0; $0.restarts = (record.restarts ?? 0) + 1
        }
        inFlight[id] = nil
        QueuedFile.dropAttempt(in: folder(id), once: save)
        for task in await allTasks() where task.taskDescription?.hasPrefix(id.uuidString) == true { task.cancel() }
        pumpAgain = true
    }

    /*
     * A family folder's upload, sealed or finished off the pass, a couple at a time: every
     * decision (the family opened in this process, the key-change wait, what a completion's answer
     * means) is HushOSKit's `FamilyUploads`; this only applies its step to the record and the
     * session. A record cancelled meanwhile has its begun upload aborted.
     */
    private func sealFamily(_ record: Record, _ vault: Vault) {
        // A vault with no family sync is one a sign-in replaced: the record waits for the new session's.
        guard var upload = record.familyUpload, sealing[record.id] == nil, sealing.count < Self.sealingAtOnce,
              let families = FamilySync.shared(for: vault) else { return }
        let id = record.id
        do { try versionKept(id) } catch { return fail(id, error) }
        let directory = folder(id)
        sealing[id] = Task { @MainActor in
            defer { sealing[id] = nil }
            let content = FamilyUpload.content(in: directory), (name, mime) = (upload.name, upload.mime)
            let thumbnail = await QueuedFile.preview(of: content) { await Thumbnails.make(for: content, name: name, mime: mime) }
            guard !Task.isCancelled, stillWaits(id, vault) else {
                Task { await BackgroundTransfers.shared.pump() }
                return
            }
            let step = await WriteMarks.$upload.withValue(uploadMarks[id]) {
                await FamilyUploads(vault: vault, families: families)
                    .seal(&upload, in: directory, thumbnail: thumbnail, again: record.roomAt != nil, goesOver: { try await BackgroundTransfers.shared.goesOver($0, id) }) { began in
                        Task { @MainActor in
                            guard BackgroundTransfers.shared.record(id)?.keyChangeSince == nil else { return }
                            BackgroundTransfers.shared.update(id) { $0.keyChangeSince = began }
                            BackgroundTransfers.shared.save()
                        }
                    }
            }
            guard self.record(id)?.state == .waiting, !Task.isCancelled else {
                if let sealed = upload.sealed { await vault.abortUpload(sealed) }
                return
            }
            if case .left = step { return goOn() }
            apply(step, upload, to: id)
            // A slot is free: the next family upload waiting for one goes.
            Task { await BackgroundTransfers.shared.pump() }
        }
    }

    /* A family upload's completion, from the stored record (after a background launch too). */
    private func finishFamily(_ record: Record, _ vault: Vault) {
        guard var upload = record.familyUpload, sealing[record.id] == nil, let families = FamilySync.shared(for: vault) else { return }
        let id = record.id
        guard let asked = asking(id) else { return }
        let directory = folder(id)
        sealing[id] = Task { @MainActor in
            defer { sealing[id] = nil }
            let step = await FamilyUploads(vault: vault, families: families).finish(&upload, in: directory, asked: asked)
            guard self.record(id) != nil, !Task.isCancelled else { return }
            if case .left = step { return goOn() }
            // Its answer came: nothing had landed by then.
            switch step {
            case .retry(let error) where !asked && (!Resumable.retryable(error) || refusedOutright(error)) && !(error is UploadLanded): update(id) { $0.asked = nil }
            case .failed(let error) where !asked && refusedOutright(error): update(id) { $0.asked = nil }
            default: break
            }
            apply(step, upload, to: id)
        }
    }

    /* What a family upload's step means for its row and its parts. */
    /* A family's transfer whose session ended under it: looked at again from its record, once its turn here is over. */
    private func goOn() { Task { await pump() } }

    private func apply(_ step: FamilyUploadStep, _ upload: FamilyUpload, to id: UUID) {
        update(id) { $0.take(upload) }
        pauses.end(id)
        switch step {
        case .send:
            update(id) { $0.state = .sending; $0.expired = []; $0.roomAt = nil; $0.failures = 0 }
            save()
            start(id, skipping: [])
        case .makingRoom(let full):
            makesRoom(full, for: id)
            scheduleRetry()
        case .landed:
            land(id)
        case .landedUnopened:
            land(id, opened: false)
        case .reseal:
            // Sealed again from the kept file, waiting out a key change as before; none of the old parts goes (their
            // tasks are stopped, and a late callback names the old upload, so its ETag is dropped).
            update(id) { $0.state = .waiting; $0.expired = []; $0.failures = 0; $0.asked = nil }
            QueuedFile.dropAttempt(in: folder(id), once: save)
            Task {
                for task in await allTasks() where task.taskDescription?.hasPrefix(id.uuidString) == true { task.cancel() }
                await pump()
            }
        case .retry:
            // Nothing changed (no answer, or a landed version's name still to sign): the row stays as it is, looked at again shortly.
            pauses.begin(id)
            update(id) { $0.failures += 1 }
            save()
            scheduleRetry()
        case .failed(let error):
            fail(id, error)
            save()
        case .left:
            break
        }
    }

    /*
     * One family's kept files, one after another off the pass: every decision is HushOSKit's
     * `FamilyKeeps`; this only applies its step. The first that has to wait (the family can't be
     * checked now) stops the family's whole turn, so a folder of a hundred files asks once, not a
     * hundred times.
     */
    private func keepFamily(_ groupId: String, _ vault: Vault) {
        guard keepingFamilies[groupId] == nil, (familyWaits[groupId]?.until ?? .distantPast) <= Date(), NetworkWatch.shared.online,
              let families = FamilySync.shared(for: vault) else { return }
        keepingFamilies[groupId] = Task { @MainActor in
            defer { keepingFamilies[groupId] = nil }
            let keeps = FamilyKeeps(vault: vault, families: families)
            // Each once a turn in each state: a small file planned here may be ready to finish before the turn is over.
            var tried: [UUID: Record.State] = [:]
            @MainActor func due(_ record: Record) -> Bool {
                record.kind == .keep && record.family?.groupId == groupId && runnable(record)
                    && (record.state == .waiting || record.state == .finishing || (record.state == .sending && !record.expired.isEmpty))
            }
            while !Task.isCancelled, outdated == nil, let record = records.first(where: { due($0) && tried[$0.id] != $0.state }), let keep = record.familyKeep {
                let id = record.id
                tried[id] = record.state
                let held = Offline.isKept(keep.keptID)
                let step = record.state == .finishing ? await keeps.finish(keep, from: folder(id)) : await keeps.plan(keep)
                guard self.record(id) != nil else {
                    // Cancelled while its copy was being made: it stays on no list it wasn't on before.
                    if case .landed = step, !held || removedKeeps.contains(keep.keptID) { await Offline.apart { _ = Offline.forget(keep.keptID) } }
                    continue
                }
                switch step {
                case .fetch(let plan):
                    try? FileManager.default.createDirectory(at: folder(id), withIntermediateDirectories: true)
                    update(id) { $0.plan = plan; $0.state = .sending; $0.expired = []; $0.failures = 0 }
                    start(id, skipping: Set(await allTasks().compactMap(\.taskDescription)))
                case .landed:
                    land(id)
                case .ended:
                    removeKeeps([record])
                case .wait(let error):
                    // Only no answer is said as such: a family that can't be checked now just waits.
                    if FamilySync.transient(error) { update(id) { $0.failures += 1 } }
                    waitForFamily(groupId)
                    save()
                    return
                case .failed(let error):
                    fail(id, error)
                case .left:
                    return goOn()
                }
                familyWaits[groupId] = nil
                save()
            }
            // An address that ran out again meanwhile: not at once, and not left either.
            if records.contains(where: due) { waitForFamily(groupId) }
        }
    }

    /* Half a minute, doubling to ten: then the family's kept files are looked at again. */
    private func waitForFamily(_ groupId: String) {
        let attempts = (familyWaits[groupId]?.attempts ?? 0) + 1
        let pause = min(600, 30 * pow(2, Double(min(attempts - 1, 5))))
        familyWaits[groupId] = (attempts, Date().addingTimeInterval(pause))
        Task {
            try? await Task.sleep(for: .seconds(pause + 1))
            await pump()
        }
    }

    /* The family was just accepted on this phone: what waited for that goes now. */
    func familyAccepted(_ groupId: String) {
        familyWaits[groupId] = nil
        guard records.contains(where: { $0.kind == .keep && $0.family?.groupId == groupId && [.waiting, .finishing].contains($0.state) }) else { return }
        Task { await pump() }
    }

    /* Once the families' kept files under way have had their turn: what a background task waits for. */
    func familyKeepsSettled() async { for task in keepingFamilies.values { await task.value } }

    /* Keeps that are for nobody now, off the queue at once: their tasks stop and their chunks go. */
    private func removeKeeps(_ gone: [Record]) {
        guard !gone.isEmpty else { return }
        let ids = Set(gone.map(\.id))
        records.removeAll { ids.contains($0.id) }
        for id in ids {
            inFlight[id] = nil
            drop(id)
        }
        save()
    }

    /* A keep an earlier HushOS queued learns its file's drive before anything of it is put there: one that is given up then is cleared from there. */
    private func placed(_ record: Record, _ vault: Vault) async throws {
        guard record.workspace == nil, let nodeId = record.nodeId else { return }
        let workspace = try await vault.resolve(nodeId).node.workspaceId
        update(record.id) { $0.workspace = workspace }
        save()
    }

    private func plan(_ record: Record, _ vault: Vault) async throws {
        let item = try await vault.resolve(record.nodeId!)
        let plan = try await vault.planKeep(item)
        try? FileManager.default.createDirectory(at: folder(record.id), withIntermediateDirectories: true)
        update(record.id) { $0.plan = plan; $0.state = .sending }
        start(record.id, skipping: [])
    }

    private func refreshExpired(_ record: Record, _ vault: Vault) async throws {
        guard !record.expired.isEmpty else { return }
        if let kept = record.sealed {
            let sealed = try await vault.readdressed(kept, parts: Array(record.expired))
            update(record.id) { $0.sealed = sealed; $0.expired = [] }
        } else if var plan = record.plan {
            plan.url = try await vault.keepAddress(plan)
            update(record.id) { $0.plan = plan; $0.expired = [] }
        }
    }

    /* Hands every piece not landed and not already with the session to it; `after` holds a retry back. */
    private func start(_ id: UUID, skipping running: Set<String>, after delay: TimeInterval = 0) {
        guard outdated == nil, let record = records.first(where: { $0.id == id }), record.state == .sending, runnable(record) else { return }
        let directory = folder(id)
        for piece in 0 ..< record.total {
            // An upload's parts name the server's upload too: a part of an upload since sealed again is told apart.
            let description = Self.describe(id, piece, upload: record.sealed?.uploadId)
            if running.contains(description) || running.contains("\(id.uuidString)|\(piece)") { continue }
            let task: URLSessionTask
            if let sealed = record.sealed {
                let part = piece + 1
                guard record.etags[part] == nil, !record.expired.contains(part), let address = sealed.urls[part], let url = URL(string: address) else { continue }
                var request = URLRequest(url: url)
                request.httpMethod = "PUT"
                task = session.uploadTask(with: request, fromFile: directory.appendingPathComponent("part-\(part)"))
            } else if let plan = record.plan {
                guard !record.fetched.contains(piece), !record.expired.contains(piece), let url = URL(string: plan.url), let range = plan.ranges[piece] else { continue }
                var request = URLRequest(url: url)
                request.setValue("bytes=\(range[0])-\(range[1])", forHTTPHeaderField: "Range")
                task = session.downloadTask(with: request)
            } else { continue }
            task.taskDescription = description
            if delay > 0 { task.earliestBeginDate = Date().addingTimeInterval(delay) }
            task.resume()
        }
    }

    // MARK: - What the session reports (relayed to the main actor)

    fileprivate func sent(_ description: String, fraction: Double) {
        guard let (id, piece) = Self.parse(description) else { return }
        inFlight[id, default: [:]][piece] = fraction
        TransferLive.shared.refresh()
    }

    fileprivate func finished(_ description: String, status: Int, etag: String?, fetched: Bool, failed: Bool) {
        // A part of an upload Save to HushOS started, landing after the extension closed: take its note in first.
        if let (id, _) = Self.parse(description), !records.contains(where: { $0.id == id }) { adoptHandoffs(force: id) }
        guard let (id, piece) = Self.parse(description), let record = records.first(where: { $0.id == id }) else { return }
        inFlight[id]?[piece] = nil
        // Stopped meanwhile, by itself or with its other half: what is left of its tasks sends nothing again and says nothing more.
        guard record.state == .sending else { return }
        // A part of an upload this record no longer is (aborted and sealed again): its ETag belongs to no upload here.
        if let upload = Self.upload(in: description), upload != record.sealed?.uploadId { return }
        if record.kind == .upload {
            let part = piece + 1
            if !failed, (200 ..< 300).contains(status), let etag {
                try? FileManager.default.removeItem(at: folder(id).appendingPathComponent("part-\(part)"))
                update(id) { $0.etags[part] = etag; $0.failures = 0 }
            } else {
                retry(id, piece: part, status: status)
            }
        } else if fetched {
            update(id) { $0.fetched.insert(piece); $0.failures = 0 }
        } else {
            retry(id, piece: piece, status: status)
        }
        if let current = records.first(where: { $0.id == id }), current.landed == current.total, current.state == .sending {
            update(id) { $0.state = .finishing }
            Task { await pump() }
        }
        save()
    }

    /*
     * An expired address is signed again; anything else waits a growing while and goes again, up to a limit (QueuePause). The
     * store answers 404 to a part of an upload it let go of: asked for a new address, the server says whether it is closed.
     */
    private func retry(_ id: UUID, piece: Int, status: Int) {
        guard let record = record(id) else { return }
        switch pause.part(status: status, failures: record.failures + 1, looking: record.kind == .upload ? !record.expired.isEmpty : nil) {
        case .waits:
            break
        case .signAgain:
            update(id) { $0.expired.insert(piece) }
            Task { await pump() }
        case .joins:
            update(id) { $0.expired.insert(piece) }
        case .looks:
            update(id) { $0.expired.insert(piece); $0.failures += 1 }
            Task { await pump() }
        case .again(let delay):
            update(id) { $0.failures += 1 }
            start(id, skipping: [], after: delay)
        case .givesUp:
            fail(id, DriveAPIError.server(status, TransferWords.repeated))
        }
    }

    fileprivate func sessionEventsDone(_ identifier: String?) {
        guard let identifier else { return }
        eventsHandled.removeValue(forKey: identifier)?()
    }

    // MARK: - Save to HushOS

    /*
     * Uploads the share extension sealed and started (ShareHandoff): each joins the queue as
     * sending, with the parts the extension saw land, so the list, the Live Activity and the
     * finish are the app's as for any upload. `force`: iOS woke the app for a part of this one,
     * so the extension is gone even if it never released the note.
     */
    private func adoptHandoffs(force: UUID? = nil) {
        var notes = ShareHandoff.waiting()
        if let force, !notes.contains(where: { $0.id == force }),
           let data = try? Data(contentsOf: ShareHandoff.directory(force).appendingPathComponent("handoff.json")),
           let note = try? JSONDecoder().decode(ShareHandoff.self, from: data) {
            notes.append(note)
        }
        // Plaintext an extension killed mid-seal left with no note, which nothing would ever adopt or remove.
        ShareHandoff.sweepOrphans(keeping: Set(records.map(\.id)))
        var added = false
        // What goes once the records naming it are on disk (ShareHandoff.adopt): each note and the parts it brought.
        var taken: [UUID: (upload: String, parts: [Int])] = [:]
        let signedIn = AccountOwner.signedIn
        for note in notes {
            // Recorded before, and the app stopped before the note went: only the note goes now.
            if records.contains(where: { $0.id == note.id }) { taken[note.id] = (note.sealed.uploadId, []); continue }
            switch TransferOwnership.of(note.owner, signedIn: signedIn) {
            case .run:
                break
            case .wait:
                continue
            case .drop:
                // Sealed for another account's drive (or by a version that did not say whose): its parts stop and its files go.
                drop(note.id, share: true)
                continue
            }
            var record = Record(id: note.id, kind: .upload, name: note.name, folderId: note.folderId, mime: note.mime)
            record.owner = note.owner
            record.ownerPicked = true
            // A family folder's: the queue's family upload, finished (or sealed again from its kept plaintext) through FamilyUploads.
            record.family = note.family
            record.state = .sending
            record.sealed = note.sealed
            record.size = note.size
            // Only the parts of the upload the note names: a part of any other (aborted, sealed again) is none of its.
            record.etags = ShareHandoff.landedParts(note.id, upload: note.sealed.uploadId)
            if record.etags.count == note.sealed.partCount { record.state = .finishing }
            records.append(record)
            if let into = record.folderId { naming.added(record.name, to: into) }
            taken[note.id] = (note.sealed.uploadId, Array(record.etags.keys))
            added = true
        }
        guard !taken.isEmpty else { return }
        // Records first, then the notes: killed between, the upload is adopted again, never left with neither.
        ShareHandoff.adopt(taken) { save() }
        guard added else { return }
        if UIApplication.shared.applicationState == .active { BackgroundAccess.shared.transferStarted() }
        Task { await pump() }
    }

    /* Whether a record may run now: only its own account's, and only while that account is signed in. */
    private func runnable(_ record: Record) -> Bool {
        TransferOwnership.of(record.owner, signedIn: AccountOwner.signedIn) == .run
    }

    /*
     * Another account is signed in: what was queued for the one before (or by a version that
     * did not record whose) is dropped, never sealed, sent or finished under this session. Its
     * tasks stop and its files go; the server's half-begun upload is left for its own account's
     * sweep, since only that account's session may name it.
     */
    private func dropOthers() {
        let signedIn = AccountOwner.signedIn
        let gone = records.filter { TransferOwnership.of($0.owner, signedIn: signedIn) == .drop }
        guard !gone.isEmpty else { return }
        records.removeAll { record in gone.contains { $0.id == record.id } }
        for record in gone {
            inFlight[record.id] = nil
            endMark(record.id)
            drop(record.id)
        }
        save()
    }

    /*
     * Uploads an older app queued, whose `owner` may not be who picked the file (`Vault.ownsOlderUpload`): one that certainly
     * isn't this account's belongs to nobody here, and goes with its file. Without a certain answer the next pass asks again.
     * This version no longer served: the queue waits for the update, as for any transfer.
     */
    private func settleOwners(_ vault: Vault) async {
        let unsure = records.filter { $0.kind == .upload && $0.family == nil && $0.ownerPicked == nil && runnable($0) }
        guard !unsure.isEmpty else { return }
        for record in unsure {
            var owns: Bool?
            if let folder = record.folderId {
                do { owns = try await vault.ownsOlderUpload(named: record.name, into: folder) } catch {
                    if pause.failure(error, of: record.owner, signedIn: AccountOwner.signedIn) == .waits { TransferLive.shared.refresh(); break }
                }
            }
            guard let owns, let now = self.record(record.id), runnable(now) else { continue }
            if owns { update(record.id) { $0.ownerPicked = true }; continue }
            records.removeAll { $0.id == record.id }
            inFlight[record.id] = nil
            endMark(record.id)
            drop(record.id)
        }
        save()
    }

    /*
     * A transfer's tasks stopped and its folder removed, without a word to the server. `share`: a
     * Save to HushOS note, whose parts are on the extension's session (released or old enough
     * that the extension is gone, so the app may connect to it).
     */
    private func drop(_ id: UUID, share: Bool = false) {
        try? FileManager.default.removeItem(at: folder(id))
        if share { connectShare() }
        Task {
            for task in await allTasks() where task.taskDescription?.hasPrefix(id.uuidString) == true { task.cancel() }
        }
    }

    /* Parts the extension saw land after its upload was adopted (it may still be open). */
    private func takeLanded(_ id: UUID) {
        guard let record = record(id), record.kind == .upload, record.state == .sending, let upload = record.sealed?.uploadId else { return }
        // The record's own upload's parts only: one the extension saw land for an upload since sealed again is left unread.
        let landed = ShareHandoff.takeLanded(id, upload: upload)
        guard !landed.isEmpty else { return }
        update(id) { $0.etags.merge(landed) { old, _ in old } }
        if let current = self.record(id), current.landed == current.total { update(id) { $0.state = .finishing } }
    }

    private func allTasks() async -> [URLSessionTask] {
        await session.allTasks + (shareSession?.allTasks ?? [])
    }

    /* iOS woke the app for Save to HushOS's session: connect to it, so its delegate (the relay) takes the events. */
    func connectShare() {
        guard shareSession == nil else { return }
        let share = URLSessionConfiguration.background(withIdentifier: ShareHandoff.sessionIdentifier)
        share.sessionSendsLaunchEvents = true
        share.isDiscretionary = false
        share.sharedContainerIdentifier = SharedKeychain.accessGroup
        shareSession = URLSession(configuration: share, delegate: relay, delegateQueue: nil)
    }

    // MARK: - Bookkeeping

    /* `opened` false: completed, but its row didn't open in this process (UploadLanded). */
    private func land(_ id: UUID, opened: Bool = true) {
        update(id) { $0.state = .done }
        // Saved at once: a background launch is suspended soon after, and a record left `finishing` would be finished again.
        save()
        let landed = record(id)
        if let record = landed {
            // Counted before the end of the queue is told, which says it.
            if record.videoLeft == true { leftVideo(of: record.owner) }
            ended(record, reason: nil)
            // Files reads the feed itself once told: told here, so an upload finished in a background launch, before any
            // screen (and its sync) exists, still reaches the folder Files has open (a family folder's, in its family's location).
            if record.kind == .upload { FilesDomain.signalFor(folderId: record.folderId, familyGroup: record.family?.groupId) }
        }
        endMark(id)
        try? FileManager.default.removeItem(at: folder(id))
        if let landed, landed.kind == .upload {
            // Its owner travels with it: the drive told checks it against its own account.
            landings.land(.upload(landed.queued, opened: opened))
            // Its video goes next.
            if landed.half != nil { Task { await pump() } }
        } else {
            landings.land(.keep)
        }
        // Finished rows linger so the result is seen.
        Task {
            try? await Task.sleep(for: .seconds(4))
            records.removeAll { $0.id == id && $0.state == .done }
            save()
        }
    }

    private func fail(_ id: UUID, _ error: Error) {
        // Cancelled meanwhile: only its folder may be left.
        guard let failed = record(id) else { try? FileManager.default.removeItem(at: folder(id)); return }
        // This version is no longer served: it waits where it was for the updated app, as all of them do.
        if pause.failure(error, of: failed.owner, signedIn: AccountOwner.signedIn) == .waits {
            TransferLive.shared.refresh()
            return
        }
        // No network yet: stays where it was, for the next pass. So does a late 401 of a session no longer in use (the
        // same account signed in again), and a 401 that only suspended the session: the transfer is this account's, and the
        // next pass that has a session in use runs it.
        if Resumable.retryable(error) || (endsSession(error) && (SharedKeychain.sessionInUse.map { !endsSession(error, current: $0) } ?? true)) {
            // A look for a sending one's addresses that got no answer is no failure of its parts, which have a limit of their own.
            update(id) { $0.failures = $0.state == .sending ? max($0.failures, 1) : $0.failures + 1 }
            return
        }
        let other = otherHalf(of: failed)
        // The video alone can't be sent, ever: the picture goes without it, now or already.
        if let half = failed.half, half.part == .video, LivePhoto.isLost(error) {
            records.removeAll { $0.id == id }
            Task { await giveUp([failed]) }
            if let other { update(other.id) { $0.half = nil; $0.videoLeft = true } } else { leftVideo(of: failed.owner) }
            save()
            drained()
            pumpAgain = true
            Task { await pump() }
            return
        }
        stopped(id, error)
        if let other, other.state != .failed {
            stopped(other.id, error)
            Task { for task in await allTasks() where task.taskDescription?.hasPrefix(other.id.uuidString) == true { task.cancel() } }
        }
    }

    /*
     * A Live Photo is up without its video. Counted on disk, in the queue's own folder, which goes with the account, until
     * `sayLeftVideos` says it: once no other is on its way, of all of them at once, and only on screen.
     */
    func leftVideo(of owner: AccountOwner?) {
        let left = leftVideos.flatMap { $0.owner == owner ? $0.count : nil } ?? 0
        try? JSONEncoder().encode(LeftVideos(owner: owner, count: left + 1)).write(to: leftVideosFile, options: .atomic)
    }

    private struct LeftVideos: Codable { let owner: AccountOwner?, count: Int }
    private var leftVideosFile: URL { queue.appendingPathComponent("left-videos.json") }
    private var leftVideos: LeftVideos? { (try? Data(contentsOf: leftVideosFile)).flatMap { try? JSONDecoder().decode(LeftVideos.self, from: $0) } }

    func sayLeftVideos() {
        guard UIApplication.shared.applicationState == .active, !records.contains(where: { ($0.half != nil || $0.videoLeft == true) && $0.state != .done && $0.state != .failed }),
              let left = leftVideos, TransferOwnership.of(left.owner, signedIn: AccountOwner.signedIn) == .run else { return }
        try? FileManager.default.removeItem(at: leftVideosFile)
        NoticeCenter.shared.show(LivePhoto.withoutVideo(left.count), untilRead: true)
    }

    /* A transfer that ends here, said on its row. */
    private func stopped(_ id: UUID, _ error: Error) {
        let message = record(id)?.kind == .keep ? TransferWords.keepReason(error) : TransferWords.reason(error)
        // Another account may have signed in since (from the Files sheet, before the app followed it): nothing of this one's
        // is sent, or written down, under that one's session.
        // One an older version queued without an owner is the account's whose vault the queue held, when it held one.
        let owner = record(id)?.owner ?? self.vault.map { AccountOwner($0.api.session) }
        let vault = currentVault().flatMap { owner == nil || owner == AccountOwner($0.api.session) ? $0 : nil }
        if let sealed = records.first(where: { $0.id == id })?.sealed, let vault {
            Task { await vault.abortUpload(sealed) }
        }
        update(id) { $0.state = .failed; $0.message = message; $0.noRoom = message == TransferWords.noRoom }
        endMark(id)
        // A file of a kept folder: the rest of the folder stays kept; this one waits before it is tried again. So does a family's
        // file kept on its own, whose folder's feed would ask for its new version again at every look.
        if let record = record(id), let nodeId = record.nodeId {
            let at = record.familyKeep?.keptID ?? Offline.KeptID(id: nodeId, workspaceId: nil)
            if record.group != nil || (record.family != nil && Offline.isKept(at)), let vault {
                Task {
                    await Offline.apart { vault.recordKeepFailure(at, folder: record.group ?? "", reason: message, keep: record.familyKeep) }
                    if record.group != nil { landings.land(.keep) }
                }
            }
        }
        // An upload's file stays for a retry; the rest goes.
        QueuedFile.dropAttempt(in: folder(id), once: save)
        if let record = record(id) { ended(record, reason: message) }
    }

    /* Tells the notices how a transfer ended, and once nothing is left running, lets them speak. */
    private func ended(_ record: Record, reason: String?) {
        TransferNotices.shared.ended(.init(key: record.group ?? record.id.uuidString, name: record.groupName ?? record.name,
                                           upload: record.kind == .upload, reason: reason, folder: record.folderId,
                                           retryable: noticeRetries(record) ? [record.id] : []))
        drained()
    }

    private func drained() {
        sayLeftVideos()
        let running: Set<Record.State> = [.waiting, .sending, .finishing]
        if !records.contains(where: { running.contains($0.state) }) { Task { await TransferNotices.shared.queueDrained() } }
    }

    /* Whether a failed upload kept its file, so it can be sent again. */
    func canRetry(_ record: Record) -> Bool {
        record.kind == .upload && record.state == .failed && QueuedFile.isKept(in: folder(record.id))
    }

    /* Whether a notification's Retry can help: not for a file that's gone, an account out of room, a session that ended, or one the app puts in Files. */
    private func noticeRetries(_ record: Record) -> Bool {
        guard canRetry(record), let reason = record.message else { return false }
        return ![TransferWords.noRoom, TransferWords.signedOut, TransferWords.gone, FolderGone.words].contains(reason)
    }

    /* Retry on a notification, which may be older than the last failure: what stopped the upload since decides. */
    func retryFromNotice(_ id: UUID) {
        guard let record = record(id), noticeRetries(record) else { return }
        sendAgain(id)
    }

    /* Sends a failed upload again from the file it kept: sealed anew, since the server dropped the first attempt. */
    func retry(_ id: UUID) {
        guard let record = records.first(where: { $0.id == id }), canRetry(record) else { return }
        if record.message == FolderGone.words {
            Task { await retryInFiles(id) }
        } else {
            sendAgain(id)
        }
    }

    /* One whose folder is gone goes into your own files, under a name free there. Without an answer from there, under its own. */
    private func retryInFiles(_ id: UUID) async {
        guard let owned = record(id), runnable(owned), owned.ownerPicked == true else { return }
        guard let vault = currentVault(), let root = try? await vault.loadWorkspace().root?.id else {
            return NoticeCenter.shared.show("This didn’t finish. Try again.")
        }
        let there = ((try? await vault.children(of: root)) ?? []).map(\.name)
        // Nothing suspends from here on: two retried at once never settle on one name.
        guard let record = record(id), canRetry(record), runnable(record), record.message == FolderGone.words else { return }
        let video = record.half?.part == .video ? record : otherHalf(of: record), picture = video?.id == id ? otherHalf(of: record) : record
        let coming = records.filter { ![id, video?.id, picture?.id].contains($0.id) && $0.kind == .upload && $0.folderId == root && $0.replacingId == nil && $0.state != .done }.map(\.name)
        let taken = there + coming
        let halves = [picture, video].compactMap { $0 }
        for (half, goal) in zip(halves, FolderGone.inFiles(halves.map(\.goal), root: root, among: taken)) { update(half.id) { $0.goal = goal } }
        sendAgain(id)
    }

    /* A Live Photo's other half goes again with it. */
    private func sendAgain(_ id: UUID) {
        for id in [id, record(id).flatMap(otherHalf)?.id].compactMap({ $0 }) { begin(again: id) }
        save()
        Task { await pump() }
    }

    private func begin(again id: UUID) {
        pauses.end(id)
        update(id) {
            $0.state = .waiting; $0.sealed = nil; $0.etags = [:]; $0.expired = []; $0.failures = 0; $0.message = nil; $0.noRoom = nil; $0.keyChangeSince = nil; $0.roomAt = nil; $0.published = nil; $0.restarts = nil; $0.asked = nil
        }
    }

    private func update(_ id: UUID, _ change: (inout Record) -> Void) {
        guard let index = records.firstIndex(where: { $0.id == id }) else { return }
        change(&records[index])
    }

    private func record(_ id: UUID) -> Record? { records.first { $0.id == id } }

    /*
     * The queue's folder, made again marked whenever it is written to: sign-out removes it, and
     * a plain createDirectory with intermediates would bring it back without the mark.
     */
    private var queue: URL { Unbacked.folder(root) }

    /* Whether the records reached the disk. */
    @discardableResult
    private func save() -> Bool {
        listQueued()
        TransferLive.shared.refresh()
        guard let data = try? JSONEncoder().encode(records) else { return false }
        return (try? data.write(to: queue.appendingPathComponent("records.json"), options: .atomic)) != nil
    }

    private func listQueued() {
        let ids = Set(records.map(\.id))
        queued.withLock { $0 = ids }
    }

    private func folder(_ id: UUID) -> URL { queue.appendingPathComponent(id.uuidString, isDirectory: true) }

    /* The signed-in account's vault: one held for an account that is no longer signed in is let go. */
    private func currentVault() -> Vault? {
        // And one whose session ended (signed out or in since): what it would copy or clean up is the next session's.
        if let held = vault, held.api.session != SharedKeychain.sessionInUse || !held.copySession.stands || held.isOver { vault = nil }
        if vault == nil { vault = Vault.fromKeychain() }
        return vault
    }

    /* `<record>|<piece>`, and for an upload's part `|<server upload id>` after it (Save to HushOS's parts name only the first two). */
    nonisolated static func describe(_ id: UUID, _ piece: Int, upload: String?) -> String {
        upload.map { "\(id.uuidString)|\(piece)|\($0)" } ?? "\(id.uuidString)|\(piece)"
    }

    nonisolated static func parse(_ description: String) -> (UUID, Int)? {
        let parts = description.split(separator: "|")
        guard parts.count == 2 || parts.count == 3, let id = UUID(uuidString: String(parts[0])), let piece = Int(parts[1]) else { return nil }
        return (id, piece)
    }

    nonisolated static func upload(in description: String) -> String? {
        let parts = description.split(separator: "|")
        return parts.count == 3 ? String(parts[2]) : nil
    }

    /* The families something of this account's in the queue belongs to: a failed upload while it has its file, the others until they are done. */
    private var families: Set<String> {
        let ours = records.filter { $0.family != nil && $0.state != .done }
        guard !ours.isEmpty else { return [] }
        // Asked once: it reads the keychain.
        let signedIn = AccountOwner.signedIn
        return Set(ours.filter { TransferOwnership.of($0.owner, signedIn: signedIn) == .run && ($0.state != .failed || canRetry($0)) }.compactMap { $0.family?.groupId })
    }

    /*
     * This account is not in the family any more (its sync wiped it): every upload queued into the
     * family's folders fails at once, its tasks stopped and its folder, plaintext included, removed; one that failed
     * before and was kept for a Retry loses its file too.
     * The server's half is left: it refuses a member it no longer has, and its expiry releases it.
     * What was coming down to be kept from it just goes: the notice says what was kept went.
     */
    func endFamily(_ groupId: String) {
        removeKeeps(records.filter { $0.kind == .keep && $0.state != .done && $0.family?.groupId.lowercased() == groupId.lowercased() })
        familyWaits[groupId] = nil
        let theirs = records.filter { $0.kind == .upload && $0.family?.groupId.lowercased() == groupId.lowercased() }
        let kept = theirs.filter(canRetry)
        for record in kept {
            update(record.id) { $0.message = FamilyWords.notInFamily; $0.noRoom = nil; $0.sealed = nil; $0.etags = [:] }
            drop(record.id)
        }
        let gone = theirs.filter { [.waiting, .sending, .finishing].contains($0.state) }
        guard !(gone + kept).isEmpty else { return }
        for record in gone {
            sealing.removeValue(forKey: record.id)?.cancel()
            inFlight[record.id] = nil
            update(record.id) { $0.state = .failed; $0.message = FamilyWords.notInFamily; $0.noRoom = nil; $0.sealed = nil; $0.etags = [:] }
            endMark(record.id)
            drop(record.id)
            if let current = self.record(record.id) { ended(current, reason: FamilyWords.notInFamily) }
        }
        save()
    }
}

/*
 * The session's delegate. It runs on the session's queue; a fetched chunk must be
 * moved out of its temporary file before the callback returns, so that is done here,
 * and everything else is handed to the main actor.
 */
private final class SessionRelay: NSObject, URLSessionDataDelegate, URLSessionDownloadDelegate, @unchecked Sendable {
    weak var owner: BackgroundTransfers?
    var root: URL?
    private let lock = NSLock()
    private var moved: Set<String> = []

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
        guard let description = task.taskDescription, totalBytesExpectedToSend > 0 else { return }
        let fraction = Double(totalBytesSent) / Double(totalBytesExpectedToSend)
        Task { @MainActor in BackgroundTransfers.shared.sent(description, fraction: fraction) }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard let description = downloadTask.taskDescription, totalBytesExpectedToWrite > 0 else { return }
        let fraction = Double(totalBytesWritten) / Double(totalBytesExpectedToWrite)
        Task { @MainActor in BackgroundTransfers.shared.sent(description, fraction: fraction) }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard let description = downloadTask.taskDescription, let root, let (id, piece) = BackgroundTransfers.parse(description),
              let status = (downloadTask.response as? HTTPURLResponse)?.statusCode, status == 206 || status == 200 else { return }
        let target = root.appendingPathComponent(id.uuidString, isDirectory: true).appendingPathComponent("chunk-\(piece)")
        try? FileManager.default.removeItem(at: target)
        if (try? FileManager.default.moveItem(at: location, to: target)) != nil {
            lock.withLock { _ = moved.insert(description) }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let description = task.taskDescription else { return }
        let response = task.response as? HTTPURLResponse
        let status = response?.statusCode ?? 0
        let etag = response?.value(forHTTPHeaderField: "ETag")
        let fetched = lock.withLock { moved.remove(description) != nil }
        let failed = error != nil
        Task { @MainActor in
            BackgroundTransfers.shared.finished(description, status: status, etag: etag, fetched: fetched, failed: failed)
        }
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        let identifier = session.configuration.identifier
        Task { @MainActor in BackgroundTransfers.shared.sessionEventsDone(identifier) }
    }
}

/* The queue's record as HushOSKit's family upload, and back. */
extension BackgroundTransfers.Record: QueuedHalf {
    var hasLanded: Bool { state == .done }

    var familyUpload: FamilyUpload? {
        guard let family, let folderId else { return nil }
        return FamilyUpload(family: family, folderId: folderId, name: name, mime: mime, replacingId: replacingId, replacingVersionId: replacingVersionId,
                            sealed: sealed, etags: etags, keyChangeSince: keyChangeSince, published: published, restarts: restarts, half: half)
    }

    /* A family's keep, as HushOSKit decides about it. */
    var familyKeep: FamilyKeep? {
        guard kind == .keep, let family, let nodeId else { return nil }
        return FamilyKeep(family: family, nodeId: nodeId, folder: group, mark: keepMark ?? "", plan: plan)
    }

    /* The file a keep keeps, by its very place. One an earlier HushOS queued has no drive until it is looked up (`placed`). */
    var kept: Offline.KeptID? {
        if let familyKeep { return familyKeep.keptID }
        guard kind == .keep, let nodeId, let workspace else { return nil }
        return Offline.KeptID(id: nodeId, workspaceId: workspace)
    }

    /* Whether this is the keep of that very file. The queue's others are this account's own (a share's come down in the foreground). */
    func keeps(_ file: Offline.KeptID) -> Bool {
        kind == .keep && nodeId?.lowercased() == file.id && isOf(file)
    }

    /* Whether it comes down with that kept folder. */
    func comesWith(_ folder: Offline.KeptID) -> Bool { kind == .keep && group?.lowercased() == folder.id && isOf(folder) }

    private func isOf(_ at: Offline.KeptID) -> Bool {
        family?.groupId.lowercased() == at.groupId && (family == nil || family?.workspaceId.lowercased() == at.workspaceId)
    }

    mutating func from(_ family: Family?) {
        guard let family else { return }
        self.family = family
        keepMark = Offline.mark(family: family.groupId, workspace: family.workspaceId)
    }

    mutating func take(_ upload: FamilyUpload) {
        sealed = upload.sealed
        etags = upload.etags
        keyChangeSince = upload.keyChangeSince
        replacingVersionId = upload.replacingVersionId
        published = upload.published
        restarts = upload.restarts
    }
}
