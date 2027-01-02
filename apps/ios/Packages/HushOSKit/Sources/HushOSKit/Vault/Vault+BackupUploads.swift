import Foundation
import HushOSCore

/*
 * Photos on their way to HushOS (docs/photos-design.md 3.3 and 3.9), in three steps: begun many at once, each one's bytes sealed
 * for the system to send, and finished many at once. Only through the batch routes: they alone hold an upload to who the person
 * agreed may open the folder, as it begins and in the moment it would show, and keep one that was refused instead of throwing it
 * away. A server that doesn't know them gets nothing (`BackupStop.server`), never the same files by the single routes.
 *
 * Every photo goes up as a new file. Nothing here can replace, move or delete one.
 */

/*
 * One photo to send. `fingerprint`: what the caller found its bytes to be. With others it isn't sent (`BackupStop.again`).
 * `half`: which one of a Live Photo it is; its sealed value says so. `large`: it is sent by `sealLarge`, which compares every part,
 * so it isn't read whole as it is begun. `modified`: what it is dated, where its file lies in the phone's library.
 *
 * `source`: of a copy only that is `nameless`.
 */
struct BackupFile: Sendable {
    let source: Vault.PlainSource
    let name: String
    let mime: String?
    var thumbnail: Data? = nil
    var fingerprint: String? = nil
    var half: PhotoHalf? = nil
    var modified: Date? = nil
    var large = false
}

/*
 * A photo the server holds room for: what sends and finishes it, also in another process. `sealed`: its own key and its name,
 * which only this account opens (`waitingPhotoSeal`): what makes a file of the same bytes if the folder's keys change while it
 * waits. `seed`: of `nodeId`, once it was given new keys, so that a second try is for the same file.
 */
struct BackupUpload: Codable, Sendable, Equatable {
    let id: String
    let space: String
    let folder: String
    var nodeId: String
    var seed: String? = nil
    let versionId: String
    let sealed: Data
    let partCount: Int
    /* Presigned addresses by part number; fetched fresh when they expire. */
    var urls: [Int: String]
    let expiresAt: Date?

    var copy: PhotoCopy { PhotoCopy(id: nodeId, versionId: versionId) }
}

enum BackupBegun: Sendable {
    /* Its bytes are sealed now (`sealBackup`), or it is let go of (`dropBackup`). The key is in memory alone. */
    struct Ready: Sendable {
        let upload: BackupUpload
        /* The hash its bytes have to have as they are sent; nil where nobody could read them ahead. */
        let fingerprint: String?
        fileprivate let file: BackupFile
        fileprivate let content: Content
        fileprivate let chunks: (count: UInt64, bytes: UInt64)
    }
    case ready(Ready)
    case stopped(BackupStop)
}

/*
 * A request that begins photos, as it goes out, for the case that no answer comes (`Vault.dropAsked`). `files`: as they were
 * asked for, as JSON.
 */
struct UnheardBegin: Codable, Sendable {
    let id: String
    let space: String
    let folder: String
    let files: Data
    /* When it last went out. */
    fileprivate(set) var at: Date

    /* As long as the server keeps room for one that gets no bytes (packages/drive/src/server.ts, QUEUED_UPLOAD_TTL_HOURS). */
    static let kept: TimeInterval = 60 * 3600
    /* For so long after that it may still be under way at the server, and begin what nobody finds there yet: far longer than one takes. */
    static let underWay: TimeInterval = 15 * 60

    fileprivate init(_ files: [[String: Any]], in folder: String, of space: String) throws {
        (id, self.space, self.folder, at) = (UUID().uuidString, space, folder, Date())
        self.files = try JSONSerialization.data(withJSONObject: files)
    }
    fileprivate var each: [(file: [String: Any], asked: UploadAsked)]? {
        guard let all = try? JSONSerialization.jsonObject(with: files) as? [[String: Any]] else { return nil }
        let each = all.compactMap { file -> (file: [String: Any], asked: UploadAsked)? in
            guard let version = file["versionId"] as? String, let node = (file["node"] as? [String: Any])?["id"] as? String, let chunks = file["chunkCount"] as? Int else { return nil }
            return (file, UploadAsked(versionId: version, nodeId: node, chunkCount: UInt64(chunks)))
        }
        return each.count == all.count ? each : nil
    }
}

/* Where such a request is noted (`PhotoList.asks`): `asked` before it goes out, or it doesn't, and `answered` once every one of its files was. */
struct BackupNotes: Sendable {
    let asked: @Sendable (UnheardBegin) throws -> Void
    let answered: @Sendable (String) throws -> Void
}

/* One whose parts are all at the server, and how the store called each, in order. */
struct BackupSent: Codable, Sendable, Equatable {
    var upload: BackupUpload
    let etags: [String]
}

enum BackupEnd: Equatable, Sendable {
    case landed(PhotoCopy)
    /*
     * `kept`: it waits at the server whole, and `finishBackup` is asked again once `why` is over. Else it was let go of, and goes
     * from its beginning if it goes at all.
     */
    case stopped(BackupRefused)
}

extension Vault {
    private struct Sealing {
        let nodeId: String
        let versionId: String
        let input: [String: Any]
        let content: Content
        let chunks: (count: UInt64, bytes: UInt64)
        let fingerprint: String?
        let kept: Data
    }

    /*
     * Begins the first of `files` in one folder, as many as one request takes, and answers for each of those in order: what it
     * begins is in the caller's hands before anything more is asked for. `audience`: who may open the folder as the person agreed
     * to it (`BackupDecision.go`). What is `ready` goes on the caller's list before its bytes are sealed: nothing else knows of it.
     * So where some were begun they are answered whatever stopped the others, also a cancelled task or a lock, and it is the
     * caller's next step that is stopped. `asking`: the word on them (`BackupMay`), right before each request. `notes`: the request
     * is on it before it goes out, or it doesn't.
     */
    func beginBackup(in place: BackupPlace, audience: [String], _ files: [BackupFile], notes: BackupNotes, asking: @Sendable () throws -> Void) async throws -> [BackupBegun] {
        let some = Array(files.prefix(Int(backupBatch(parts: files.map { _ in 1 }))))
        if some.isEmpty { return [] }
        // Read whole for their hashes, before the write's turn is taken. Not one that can't go up: that is hours of reading.
        var read: [PhotoSaid?] = []
        for file in some {
            try BackupTurn.current?.mayWork()
            read.append(Self.goesUp(file) ? try await photoRead(of: file.source, name: file.name, mime: file.mime, hash: file.large ? file.fingerprint : nil) : nil)
        }
        var begun: [BackupBegun?] = read.map { $0 == nil ? .stopped(.tooLarge) : nil }
        if !begun.contains(where: { $0 == nil }) { return begun.compactMap(\.self) }
        do {
            try await writing { try await beginSome(some, read, in: place, digest: uploadAudienceDigest(audience: audience), notes, asking, &begun) }
        } catch {
            let some = begun.contains { if case .ready? = $0 { true } else { false } }
            if !some, let stop = error as? NotAgreed { throw stop.why }
            let why = try some ? (try? stopsAll(error)) ?? .later : stopsAll(error)
            return begun.map { $0 ?? .stopped(why) }
        }
        return begun.map { $0 ?? .stopped(.later) }
    }

    private static func goesUp(_ file: BackupFile) -> Bool {
        // One that can't be looked at says why as it is sealed.
        guard let size = try? file.source.facts().size else { return true }
        return (try? contentLayout(suite: contentSuite(), plaintextSize: size, thumbnailBytes: UInt32(file.thumbnail?.count ?? 0))).map { backupTakes(parts: $0.chunkCount) } ?? false
    }

    /* Each answer goes into `begun` as it comes, so none that holds room is lost to what fails after it. */
    private func beginSome(_ files: [BackupFile], _ read: [PhotoSaid?], in place: BackupPlace, digest: String, _ notes: BackupNotes, _ asking: @Sendable () throws -> Void, _ begun: inout [BackupBegun?]) async throws {
        let space = place.space.lowercased()
        let family = try await backupTarget(space)
        guard let parent = opened[NodeRef(workspaceId: space, nodeId: place.folder)] else {
            try standing()
            begun = begun.map { $0 ?? .stopped(.keys) }
            return
        }
        var sealed: [Sealing?] = files.map { _ in nil }
        var taken: Set<String> = []
        // A family key made for one the server never took goes from the ledger again.
        defer { if family { for case let one? in sealed where !taken.contains(one.nodeId) { areaLedger.forgetNodeKey(workspaceId: space, nodeId: one.nodeId) } } }
        let from = family ? try await api.allocateEpochs(workspaceId: space, count: files.count).from : nil
        var failure: (any Error)?
        for at in files.indices {
            guard let photo = read[at] else { continue }
            try BackupTurn.current?.mayWork()
            do {
                sealed[at] = try await sealPhoto(files[at], photo, under: parent, keyEpoch: from.map { $0 + UInt64(at) } ?? 1, family: family)
            } catch is SourceChanged {
                begun[at] = .stopped(.again)
            } catch let error where !ErrorWords.isCancellation(error) && !endsSession(error) && !Self.endsPhotoLook(error) {
                failure = error
            }
        }
        var asked = files.indices.filter { sealed[$0] != nil }
        // None can: that is no photo's doing.
        if let failure, asked.isEmpty { throw failure }
        if failure != nil { for at in files.indices where sealed[at] == nil && begun[at] == nil { begun[at] = .stopped(.later) } }
        // For `dropAsked`, where no answer comes.
        var note = try UnheardBegin(asked.compactMap { sealed[$0]?.input }, in: parent.id, of: space)
        var tries = 0, unsure = false
        while !asked.isEmpty {
            let now = asked.compactMap { sealed[$0] }
            let request = try api.beginBatchRequest(workspaceId: space, folderId: parent.id, audience: digest, files: now.map(\.input))
            let these = now.map { UploadAsked(versionId: $0.versionId, nodeId: $0.nodeId, chunkCount: $0.chunks.count) }
            let answers = try await untilAnswered {
                try await sendingIntoFamily(space)
                do { try asking() } catch { throw NotAgreed(why: error) }
                note.at = Date()
                try notes.asked(note)
                return try await api.beginUploads(request, these)
            }
            tries += 1
            var again: [Int] = []
            for ((at, one), answer) in zip(zip(asked, now), answers) {
                switch answer {
                // The store failed for it. It goes as it was sealed: under new ids the server might hold room for both.
                case .refused("unavailable", _, _) where tries < 3: again.append(at)
                case .refused(let code, _, _): (begun[at], unsure) = (.stopped(backupNotBegun(code: code)), unsure || code == "unavailable")
                case .landed, .unclear: (begun[at], unsure) = (.stopped(.later), true)
                case .begun(_, _, _, open: false): begun[at] = .stopped(.again)
                case .begun(let id, let urls, let expiresAt, open: true):
                    taken.insert(one.nodeId)
                    let upload = BackupUpload(id: id, space: space, folder: parent.id, nodeId: one.nodeId, versionId: one.versionId, sealed: one.kept,
                                              partCount: Int(one.chunks.count), urls: urls, expiresAt: expiresAt)
                    begun[at] = .ready(BackupBegun.Ready(upload: upload, fingerprint: one.fingerprint, file: files[at], content: one.content, chunks: one.chunks))
                }
            }
            asked = again
            if !asked.isEmpty { try await backupPause(Resumable.delay(attempt: tries)) }
        }
        if !unsure { try? notes.answered(note.id) }
    }

    /*
     * Lets go of what the server began of a request whose answer nobody has, `known` being the uploads the caller has on its list.
     * The very same request goes out again, but for an audience the folder can't have: the server then names those it holds, and
     * begins none of the others (packages/drive/src/server.ts, beginUploads). None of them is ever sent a byte: that takes the key
     * it was sealed under, which was in memory alone. True: nothing of it is held any more. False: some may be, also because the
     * first one may still be under way: of what that hasn't begun yet the server knows nothing. Nil: nobody answered, or nobody
     * may ask now.
     */
    func dropAsked(_ asked: UnheardBegin, but known: Set<String>, now: Date = Date()) async -> Bool? {
        guard now.timeIntervalSince(asked.at) < UnheardBegin.kept, let each = asked.each, !each.isEmpty else { return true }
        let answers: [UploadSaid]
        do {
            let nobody = uploadAudienceDigest(audience: [UUID().uuidString.lowercased()])
            let request = try api.beginBatchRequest(workspaceId: asked.space, folderId: asked.folder, audience: nobody, files: each.map(\.file))
            answers = try await untilAnswered {
                try BackupTurn.current?.mayWork()
                return try await api.beginUploads(request, each.map(\.asked))
            }
        } catch let refused as BatchRefused {
            // Its folder is in the Trash, which it may come back from; and a server that takes no batches holds none.
            return refused.why == .server
        } catch { return nil }
        let underWay = now.timeIntervalSince(asked.at) < UnheardBegin.underWay
        var over = true
        for answer in answers {
            switch answer {
            case .begun(let id, _, _, open: true):
                if !known.contains(id), await api.abortUploadFate(uploadId: id, workspaceId: asked.space).unsettled { over = false }
            case .unclear, .refused("unavailable", _, _): over = false
            case .refused where underWay: over = false
            case .begun, .landed, .refused: break
            }
        }
        return over
    }

    /*
     * Whether it goes into a family's folder; the own drive is the only other place there is. Any other is one this vault knows
     * no family of, or not yet: written to as if it were the own, its photo would lie there under a key nobody else has.
     */
    private func backupTarget(_ space: String) async throws -> Bool {
        // Its keys change: the ledger says so in words of its own.
        do { if try await familyTarget(space) { return true } } catch is CoreError { throw FamilyWriteError.notOpen }
        guard try await loadWorkspace().workspaceId.lowercased() == space else { throw FamilyWriteError.notOpen }
        return false
    }

    private func sealPhoto(_ file: BackupFile, _ photo: PhotoSaid, under parent: Opened, keyEpoch: UInt64, family: Bool) async throws -> Sealing {
        if let its = file.fingerprint, let read = photo.fingerprint, its != read { throw SourceChanged() }
        let space = parent.node.workspaceId
        let (node, version, object) = (try mint(.node, in: space), try mint(.version, in: space), try mint(.object, in: space))
        let facts = try file.source.facts()
        let thumbnailBytes = UInt32(file.thumbnail?.count ?? 0)
        let content = Content(workspaceId: space, objectId: object.id, suite: contentSuite(), key: try randomBytes(length: 32), nonce: try randomBytes(length: 16),
                              plaintextSize: facts.size, thumbnailBytes: thumbnailBytes)
        let metadata = NodeMetadata(name: try checkName(name: file.name), mime: file.mime, size: facts.size, modified: ISO8601DateFormatter().string(from: file.modified ?? facts.modified),
                                    attributes: [photoAttribute(): try photoValue(photo.as(file.half), contentKey: content.key, workspaceId: space, objectId: object.id)])
        let whole = WaitingPhoto(content: content, metadata: metadata)
        let kept = try waitingPhotoSeal(accountKey: try unlockAccount(), at: waitingPlace(space, version.id), photo: whole)
        let layout = try contentLayout(suite: content.suite, plaintextSize: facts.size, thumbnailBytes: thumbnailBytes)
        var input = try await sealFile(whole, as: node, versionId: version.id, under: parent, keyEpoch: keyEpoch, family: family)
        var wire = input["node"] as? [String: Any] ?? [:]
        wire["existing"] = false
        input.merge(["node": wire, "versionId": version.id, "versionIdSeed": version.seed, "objectId": object.id, "objectIdSeed": object.seed,
                     "contentNonce": base64urlEncode(bytes: content.nonce), "contentSuite": Int(content.suite), "chunkCount": Int(layout.chunkCount),
                     "ciphertextSize": String(layout.ciphertextSize)]) { $1 }
        return Sealing(nodeId: node.id, versionId: version.id, input: input, content: content, chunks: (layout.chunkCount, layout.chunkBytes), fingerprint: file.fingerprint ?? photo.fingerprint, kept: kept)
    }

    private func waitingPlace(_ space: String, _ versionId: String) -> WaitingPlace { WaitingPlace(userId: session.userId, workspaceId: space, versionId: versionId) }

    /* What makes `node`, a file in `parent`, of a photo's bytes: its key, its record and the version's, each signed. */
    private func sealFile(_ photo: WaitingPhoto, as node: NewId, versionId: String, under parent: Opened, keyEpoch: UInt64, family: Bool) async throws -> [String: Any] {
        let space = parent.node.workspaceId, content = photo.content
        let (key, wrapped) = try await newKey(node.id, under: parent, keyEpoch: keyEpoch, family: family)
        do {
            let named = try metadataSeal(ctx: MetadataContext(workspaceId: space, nodeId: node.id, metadataVersion: 1), nodeKey: key, metadata: photo.metadata)
            let sealed = try versionSeal(ctx: VersionContext(workspaceId: space, nodeId: node.id, versionId: versionId, objectId: content.objectId),
                                         nodeKey: key, contentKey: content.key, plaintextSize: content.plaintextSize, thumbnailBytes: content.thumbnailBytes)
            return [
                "node": ["id": node.id, "idSeed": node.seed, "keyEpoch": keyEpoch, "parentKeyEpoch": parent.node.keyEpoch,
                         "keyEnvelope": base64urlEncode(bytes: wrapped), "metadataEnvelope": base64urlEncode(bytes: named),
                         "metadataSignature": try await signMetadata(workspaceId: space, nodeId: node.id, kind: .file, version: 1, envelope: named, signing: .own)] as [String: Any],
                "contentKeyEnvelope": base64urlEncode(bytes: sealed.envelope), "keyId": base64urlEncode(bytes: try historyKeyId(key: key)),
                "versionSignature": try await signVersion(workspaceId: space, nodeId: node.id, versionId: versionId, objectId: content.objectId, suite: content.suite,
                                                          envelope: sealed.envelope, signing: .own),
            ]
        } catch {
            if family { areaLedger.forgetNodeKey(workspaceId: space, nodeId: node.id) }
            throw error
        }
    }

    /*
     * Seals one's bytes into `directory`, a `part-N` each, and answers with every part's address. Whatever stops it, the caller
     * lets go of the upload (`dropBackup`): also a photo that changed since it was begun (SourceChanged). `asking`: the word on it
     * (`BackupMay`), before its bytes are read and again before they are sealed.
     */
    func sealBackup(_ photo: BackupBegun.Ready, into directory: URL, asking: @Sendable () throws -> Void) async throws -> BackupUpload {
        try standing()
        var upload = photo.upload
        upload.urls = try await sealParts(of: photo.file.source, fingerprint: photo.fingerprint, as: photo.content, chunks: photo.chunks, thumbnail: photo.file.thumbnail,
                                          into: directory, uploadId: upload.id, urls: upload.urls, asking: asking)
        // A long video takes its time, and the server isn't asked for a thing: the session may have ended meanwhile.
        try standing()
        return upload
    }

    /*
     * What the caller keeps of a large video that was begun, for `sealLarge`. `hashes`: of each part, as they were read with its
     * fingerprint.
     */
    func largeParts(of photo: BackupBegun.Ready, _ hashes: Data) throws -> Data {
        let key = try unlockAccount(), at = waitingPlace(photo.upload.space, photo.upload.versionId)
        return try LargeBackup(photo: waitingPhotoOpen(accountKey: key, at: at, sealed: photo.upload.sealed), hashes: hashes, thumbnail: photo.file.thumbnail).kept(accountKey: key, at: at)
    }

    /* What a large video's bytes are, as its own record has it; nil where that doesn't open any more. */
    func largeFingerprint(_ upload: BackupUpload) -> String? {
        guard let key = try? unlockAccount(), let whole = try? waitingPhotoOpen(accountKey: key, at: waitingPlace(upload.space, upload.versionId), sealed: upload.sealed) else { return nil }
        return ownPhoto(of: whole)?.fingerprint
    }

    /*
     * Seals the next `count` parts of a large video that aren't at the server (`LargeWaiting.next`) into `directory`, a `part-N` each, and answers their addresses.
     * None but the very bytes it was found to have: others are SourceChanged, and nothing of them is sealed. `read`: hands over
     * those of them that aren't behind its last byte. The server is asked first: that gives the upload more time. Only its own word
     * that it has it no longer is UploadOver. `asking`: the word on it (`BackupMay`), before each part is sealed.
     */
    func sealLarge(_ upload: BackupUpload, _ its: LargeWaiting, _ count: Int, of size: UInt64, into directory: URL, asking: @escaping @Sendable () throws -> Void,
                   read: ([Int], @escaping @Sendable (Int, Data) throws -> Void) async throws -> Void) async throws -> [Int: String] {
        try standing()
        let key = try unlockAccount()
        guard let video = try? LargeBackup.open(accountKey: key, at: waitingPlace(upload.space, upload.versionId), photo: upload.sealed, parts: its.parts) else { throw UploadOver() }
        let parts = its.next(count), asked = Set(parts)
        var urls: [Int: String] = [:]
        while let from = parts.first(where: { urls[$0] == nil }) {
            // Those that follow without a gap, as many as one answer names.
            let most = (1 ..< 64).first { !asked.contains(from + $0) } ?? 64
            let more: PartUrls
            do { more = try await api.partUrls(uploadId: upload.id, workspaceId: upload.space, from: from, count: most, certain: true) } catch DriveAPIError.notFound { throw UploadOver() }
            // Just those that were asked for, or it is no answer.
            guard more.parts.map(\.partNumber).sorted() == Array(from ..< from + most) else { throw DriveAPIError.transport(DriveAPIError.noReply) }
            for part in more.parts { urls[part.partNumber] = part.url }
        }
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let seal: @Sendable (Int, Data) throws -> Void = { index, bytes in
            try asking()
            guard let sealed = try video.part(index: UInt64(index), plaintext: bytes) else { throw SourceChanged() }
            try sealed.write(to: directory.appendingPathComponent("part-\(index + 1)"), options: .atomic)
        }
        // What is behind its last byte only hides how long it is.
        let own = Int((size + PhotoParts.bytes - 1) / PhotoParts.bytes)
        try await read(parts.map { $0 - 1 }.filter { $0 < own }, seal)
        for index in parts.map({ $0 - 1 }) where index >= own { try seal(index, Data()) }
        try standing()
        return urls
    }

    /* What the files of these are named, as far as they open here. */
    func backupNames(of uploads: [BackupUpload]) -> [String] {
        guard !uploads.isEmpty, let key = try? unlockAccount() else { return [] }
        return uploads.compactMap { try? waitingPhotoOpen(accountKey: key, at: waitingPlace($0.space, $0.versionId), sealed: $0.sealed).metadata.name }
    }

    /*
     * Lets go of one, at any time before it lands, and answers whether it is: with no answer it may still hold room, so it stays
     * on the caller's list and is let go of again. So it is where the caller's task was cancelled, or its pass may not work any more
     * (`BackupTurn.mayWork`): then the server isn't asked.
     */
    @discardableResult
    func dropBackup(_ upload: BackupUpload) async -> Bool {
        if isFamilyWorkspace(upload.space) { areaLedger.forgetNodeKey(workspaceId: upload.space, nodeId: upload.nodeId) }
        return await !api.abortUploadFate(uploadId: upload.id, workspaceId: upload.space).unsettled
    }

    /*
     * Makes files of these, all of one drive, and answers for each, in order, and at once (`ended`). `audience`: as the person
     * agreed to it now, which may be more than as they were begun. Asked before every request that makes files of any, also one
     * that is repeated: what it throws ends this, with nothing more asked for. `refused` is asked at the same moment, of the very
     * uploads of that request: those that can't be files now, by their ids, and why. `asking`, after both, for they wait for the
     * server: whether any may become a file at all (`BackupMay`). One whose folder changed its keys meanwhile is
     * given new ones, by `attach-batch`, and no byte of it is sent again; that needs the folder as it is now, so the drive is
     * brought up to date before. `keep`: takes the place of what the caller's list has of that upload before it is asked, since
     * with no answer the file may be there.
     *
     * What lands isn't filed here: the drive's own feed brings it, as it does on the person's other devices.
     */
    func finishBackup(_ photos: [BackupSent], audience: @Sendable () async throws -> [String], refused: @Sendable ([BackupSent]) async throws -> [String: BackupRefused] = { _ in [:] },
                      asking: @Sendable () throws -> Void, ended: @Sendable (BackupSent, BackupEnd) async throws -> Void = { _, _ in }, keep: @Sendable (BackupSent) async throws -> Void) async throws -> [BackupEnd] {
        func gate(_ some: [BackupSent]) async throws -> Gate {
            do {
                let its = Gate(audience: uploadAudienceDigest(audience: try await audience()), refused: try await refused(some))
                try asking()
                return its
            } catch { throw NotAgreed(why: error) }
        }
        var ends: [BackupEnd] = []
        while ends.count < photos.count {
            let left = photos[ends.count...]
            let some = Array(left.prefix(Int(backupBatch(parts: left.map { UInt64($0.etags.count) }))))
            var came = try await finishSome(some, gate: gate)
            let held = some.indices.filter { if case .stopped(let refused) = came[$0] { refused.why == .newKeys } else { false } }
            // One the server didn't let go of stays with the caller: it is refused and let go of again the next time.
            func settle(_ one: BackupSent, _ end: BackupEnd) async throws -> BackupEnd {
                var end = end
                if case .stopped(let refused) = end, !refused.kept, await !dropBackup(one.upload) { end = .stopped(BackupRefused(why: refused.why, kept: true)) }
                try await ended(one, end)
                return end
            }
            // The caller knows of those that are there before the next request is asked for.
            for at in some.indices where !held.contains(at) { came[at] = try await settle(some[at], came[at]) }
            if !held.isEmpty {
                for (at, end) in zip(held, try await rekeySome(held.map { some[$0] }, gate: gate, keep: keep)) { came[at] = try await settle(some[at], end) }
            }
            ends += came
        }
        return ends
    }

    /* The caller doesn't let the photos become files any more. */
    private struct NotAgreed: Error { let why: any Error }
    /* What the caller says right before a request that makes files. */
    private struct Gate {
        let audience: String
        let refused: [String: BackupRefused]
    }
    private typealias Answered = (refused: [String: BackupRefused], said: [String: UploadSaid])

    private func finishSome(_ photos: [BackupSent], gate: ([BackupSent]) async throws -> Gate) async throws -> [BackupEnd] {
        let space = photos[0].upload.space
        do {
            let answers: Answered = try await writing {
                _ = try await backupTarget(space)
                return try await untilAnswered {
                    try await sendingIntoFamily(space)
                    let now = try await gate(photos)
                    let goes = photos.filter { now.refused[$0.upload.id] == nil }
                    let said = try await goes.isEmpty ? [] : api.completeUploads(workspaceId: space, audience: now.audience, uploads: goes.map { ($0.upload.id, $0.etags) })
                    return (now.refused, Dictionary(uniqueKeysWithValues: zip(goes.map(\.upload.id), said)))
                }
            }
            return photos.map { photo in ended(photo.upload, answers) { code, conflicted, _ in backupNotLanded(code: code, conflicted: conflicted) } }
        } catch let stop as NotAgreed {
            throw stop.why
        } catch {
            // Every byte is there, so none is given up for an answer that didn't come, or for a drive that can't be written to now.
            let why = try stopsAll(error)
            return photos.map { _ in .stopped(BackupRefused(why: why, kept: why != .folderGone)) }
        }
    }

    private func ended(_ upload: BackupUpload, _ answers: Answered, refused: (String, Bool, Bool) -> BackupRefused) -> BackupEnd {
        if let its = answers.refused[upload.id] { return .stopped(its) }
        return answers.said[upload.id].map { ended(upload, $0, refused: refused) } ?? .stopped(BackupRefused(why: .later, kept: true))
    }

    /* What the server's answer makes of one whose bytes are all there. */
    private func ended(_ upload: BackupUpload, _ answer: UploadSaid, refused: (String, Bool, Bool) -> BackupRefused) -> BackupEnd {
        switch answer {
        case .refused(let code, let conflicted, let finishing): .stopped(refused(code, conflicted, finishing))
        case .landed(let node, let published) where Self.isThere(upload, node, published): .landed(upload.copy)
        default: .stopped(BackupRefused(why: .later, kept: true))
        }
    }

    /*
     * Whether the server's word is about this photo: it names the file made here. One made just now is there, with these bytes;
     * one that was made before may have been changed or deleted since.
     */
    private static func isThere(_ upload: BackupUpload, _ node: NodeView?, _ published: Bool) -> Bool {
        guard let node else { return !published }
        return node.id.lowercased() == upload.nodeId.lowercased() && node.workspaceId.lowercased() == upload.space
            && (!published || node.currentVersion?.id.lowercased() == upload.versionId.lowercased())
    }

    /* Of the photos the server holds for new keys: each as a new file in its folder as that is now, of the bytes that are there. */
    private func rekeySome(_ photos: [BackupSent], gate: ([BackupSent]) async throws -> Gate, keep: @Sendable (BackupSent) async throws -> Void) async throws -> [BackupEnd] {
        let space = photos[0].upload.space
        var ends: [BackupEnd?] = photos.map { _ in nil }
        var asked: [(at: Int, upload: BackupUpload)] = []
        do {
            try await writing {
                let family = try await backupTarget(space)
                let from = family ? try await api.allocateEpochs(workspaceId: space, count: photos.count).from : nil
                var attaches: [[String: Any]] = []
                for (at, photo) in photos.enumerated() {
                    var made: NewId?
                    do {
                        guard let parent = opened[NodeRef(workspaceId: space, nodeId: photo.upload.folder)] else {
                            try standing()
                            ends[at] = .stopped(BackupRefused(why: .keys, kept: true))
                            continue
                        }
                        // The account's key changed since, and this was under the old one: nothing opens it, so the photo goes from its beginning.
                        let key = try unlockAccount()
                        guard let whole = try? waitingPhotoOpen(accountKey: key, at: waitingPlace(space, photo.upload.versionId), sealed: photo.upload.sealed)
                        else { ends[at] = .stopped(BackupRefused(why: .again, kept: false)); continue }
                        let node = try photo.upload.seed.map { NewId(id: photo.upload.nodeId, seed: $0) } ?? mint(.node, in: space)
                        made = node
                        var attach = try await sealFile(whole, as: node, versionId: photo.upload.versionId, under: parent, keyEpoch: from.map { $0 + UInt64(at) } ?? 1, family: family)
                        var wire = attach["node"] as? [String: Any] ?? [:]
                        wire["parentId"] = parent.id
                        (attach["node"], attach["mode"]) = (wire, "sibling")
                        var now = photo
                        (now.upload.nodeId, now.upload.seed) = (node.id, node.seed)
                        // On the list before it is asked: with no answer, the file may be there under this id.
                        try await keep(now)
                        if family, photo.upload.nodeId != node.id { areaLedger.forgetNodeKey(workspaceId: space, nodeId: photo.upload.nodeId) }
                        asked.append((at, now.upload))
                        attaches.append(attach)
                    } catch {
                        // Its folder can't be written to now, or the caller's list can't take it: the others go on. It waits as it was.
                        if family, let made { areaLedger.forgetNodeKey(workspaceId: space, nodeId: made.id) }
                        ends[at] = .stopped(BackupRefused(why: try stopsAll(error), kept: true))
                    }
                }
                if asked.isEmpty { return }
                let answers: Answered = try await untilAnswered {
                    try await sendingIntoFamily(space)
                    let now = try await gate(asked.map { photos[$0.at] })
                    let goes = zip(asked, attaches).map { ($0.upload.id, $1) }.filter { now.refused[$0.0] == nil }, ids = goes.map(\.0)
                    let said = try await goes.isEmpty ? [] : api.attachUploads(api.attachBatchRequest(workspaceId: space, audience: now.audience, uploads: goes), ids)
                    return (now.refused, Dictionary(uniqueKeysWithValues: zip(ids, said)))
                }
                for one in asked { ends[one.at] = ended(one.upload, answers) { backupNotRekeyed(code: $0, conflicted: $1, finishing: $2) } }
            }
        } catch let stop as NotAgreed {
            throw stop.why
        } catch {
            let why = try stopsAll(error)
            ends = ends.map { $0 ?? .stopped(BackupRefused(why: why, kept: why != .folderGone)) }
        }
        // A key made for a file that will never be goes from the ledger again.
        if isFamilyWorkspace(space) {
            for one in asked { if case .stopped(let refused) = ends[one.at], !refused.kept { areaLedger.forgetNodeKey(workspaceId: space, nodeId: one.upload.nodeId) } }
        }
        return ends.map { $0 ?? .stopped(BackupRefused(why: .later, kept: true)) }
    }

    /* What the server said of a batch as a whole. Of any other request the same words are about something else. */
    private struct BatchRefused: Error { let why: BackupStop }

    /* Sent again as it was while no answer comes: the server answers a repeated batch with what became of the first. */
    private func untilAnswered<T>(_ ask: () async throws -> T) async throws -> T {
        var tries = 0
        while true {
            do { return try await ask() } catch {
                switch error {
                // The server's own word, as the batch requests read it (`certain`).
                case DriveAPIError.notFound: throw BatchRefused(why: .folderGone)
                case DriveAPIError.server(501, _): throw BatchRefused(why: .server)
                default: break
                }
                tries += 1
                guard tries < 3, Self.noAnswer(error) else { throw error }
                try await backupPause(Resumable.delay(attempt: tries))
            }
        }
    }

    private static func noAnswer(_ error: any Error) -> Bool {
        switch error {
        case DriveAPIError.transport: true
        case DriveAPIError.server(let status, _): status == 429 || (status >= 500 && status != 501)
        default: false
        }
    }

    /*
     * Why none of a batch goes on: the whole request was refused, or never answered. Its code isn't read as one file's: too many
     * requests this minute comes with one that means something else there. Thrown on where no photo gets any further: the session
     * is over, or the app has to be updated.
     */
    private func stopsAll(_ error: any Error) throws -> BackupStop {
        // Once the session is over nothing opens here any more, which is no photo's and no folder's doing.
        try standing()
        if ErrorWords.isCancellation(error) || endsSession(error) || Self.endsPhotoLook(error) { throw error }
        switch error {
        case let refused as BatchRefused: return refused.why
        case DriveAPIError.held: return .paused
        // The family's keys change, or it isn't open here yet.
        case is FamilyFailure, FamilyWriteError.notOpen: return .keys
        default: return .later
        }
    }
}
