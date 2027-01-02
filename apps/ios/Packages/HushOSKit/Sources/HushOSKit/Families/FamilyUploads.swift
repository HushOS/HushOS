import Foundation
import HushOSCore

/*
 * An upload into a family folder as the background queue keeps it (docs/groups-mobile-plan.md,
 * iOS 2), and every decision about it, so the app keeps only the URLSession wiring: seal it (the
 * family opened in this process first, the key-change wait while sealing), finish it from the
 * stored record after a background relaunch, and decide what a completion's answer means:
 *
 * - landed: the server completed it (also when its row doesn't open here, `UploadLanded`: never
 *   sent again, never aborted, so never a duplicate). A new version whose name record was refused
 *   after it went live keeps its record, `published`, until the name is repaired (`Vault.repairLanded`,
 *   retried while a key change or no answer stands in the way, for half an hour of key changes) or
 *   someone else changed the file since: it is never sealed or sent again;
 * - re-seal: a key change reached the folder or the file while the parts were in flight, so the
 *   server refused the completion (409 `conflict` with `conflicted`, `rotating`, a late `stale`)
 *   or the ledger refused the replacement's name (KEY_CHANGE_PENDING): the upload is aborted, its
 *   parts and their addresses dropped, and it is sealed again from the kept plaintext under the
 *   keys it finds, waiting as before. The web re-attaches the bytes with the content key its
 *   worker still holds; the phone keeps no key between sealing and finishing, so it uploads again;
 * - sealed again too when the server closed the upload before it landed (`UploadSetback`);
 * - retry: no answer, or a busy server: nothing changes, the queue looks again;
 * - failed: anything else, said in the person's words by the app: a group manager's pause (403
 *   `forbidden`), a refusal, a node gone. The plaintext stays for Retry until the row is dismissed,
 *   except when this person is no longer in the family: then the upload is aborted and its folder
 *   removed at once.
 *
 * The record's folder (`directory`) holds the plaintext (`content`) until the upload lands and
 * the sealed parts (`part-N`) while they are sent: it is removed when the upload lands or is
 * discarded, and with the account's data on sign-out and on another account's sign-in
 * (`AccountStore.accountFiles` holds `transfers`). It lives in the queue's folder, made by
 * `Unbacked.folder`: out of backups, under `Unbacked.protection`.
 */
public struct FamilyUpload: Codable, Sendable, Equatable {
    public struct Family: Codable, Sendable, Equatable {
        public let groupId: String
        public let workspaceId: String
        public init(groupId: String, workspaceId: String) {
            self.groupId = groupId
            self.workspaceId = workspaceId
        }
    }

    public let family: Family
    public let folderId: String
    public let name: String
    public let mime: String?
    public let replacingId: String?
    /*
     * The version a replacement goes over: as queued, or the one the first look found (`seal`), kept for good from then on.
     * Someone else's newer one is never overwritten.
     */
    public var replacingVersionId: String?
    /* Once sealed: the server's upload and its part addresses; the parts sent so far. */
    public var sealed: Vault.SealedUpload?
    public var etags: [Int: String] = [:]
    /* Since when it has waited out a key change (kept across launches, for the half hour). */
    public var keyChangeSince: Date?
    /* A new version that went live but whose name record still carries the old size: what to repair it against. */
    public var published: Vault.Published?
    /* How often it was begun again because the server closed it (UploadSetback.limit). */
    public var restarts: Int?
    /* Which half of a Live Photo it is. */
    public var half: PhotoHalf?

    public init(family: Family, folderId: String, name: String, mime: String?, replacingId: String?, replacingVersionId: String?,
                sealed: Vault.SealedUpload? = nil, etags: [Int: String] = [:], keyChangeSince: Date? = nil, published: Vault.Published? = nil,
                restarts: Int? = nil, half: PhotoHalf? = nil) {
        self.family = family
        self.folderId = folderId
        self.name = name
        self.mime = mime
        self.replacingId = replacingId
        self.replacingVersionId = replacingVersionId
        self.sealed = sealed
        self.etags = etags
        self.keyChangeSince = keyChangeSince
        self.published = published
        self.restarts = restarts
        self.half = half
    }

    public static func content(in directory: URL) -> URL { QueuedFile.url(in: directory) }
}

public enum FamilyUploadStep: Sendable {
    /* Sealed: the parts in `sealed` are to be sent. */
    case send
    case landed
    /* Completed on the server, but its row doesn't open in this process (`UploadLanded`): nothing of it to show here. */
    case landedUnopened
    /* Aborted after a key change reached it in flight, or closed by the server: to be sealed again (its `sealed` and `etags` are cleared). What it left goes once that is saved (`QueuedFile`). */
    case reseal
    /* No answer or a busy server: nothing changed. */
    case retry(Error)
    /* The server makes room for it: looked at again when it says, `again`, without an end. */
    case makingRoom(MakingRoom)
    case failed(Error)
    /* The session ended under it (UploadSetback.left): its record stays as it was. */
    case left

    /* Completed on the server, whether its row opens here or not. */
    public var isLanded: Bool {
        switch self {
        case .landed, .landedUnopened: true
        default: false
        }
    }
}

public struct FamilyUploads: Sendable {
    let vault: Vault
    let families: FamilySync
    /* Between looks while waiting out a key change; the app sleeps, tests don't. */
    let pause: @Sendable (Int) async throws -> Void
    let now: @Sendable () -> Date

    public init(vault: Vault, families: FamilySync,
                pause: @escaping @Sendable (Int) async throws -> Void = { try await Task.sleep(for: .seconds(KeyChangeWait.delay($0))) },
                now: @escaping @Sendable () -> Date = { Date() }) {
        self.vault = vault
        self.families = families
        self.pause = pause
        self.now = now
    }

    /*
     * The family open in this process's ledger and the folder listed in its own workspace: what
     * sealing and finishing need after a background launch, when nothing of the family is open.
     */
    func open(_ upload: FamilyUpload, recheck: Bool = false) async throws {
        try await families.ensureOpen(upload.family.groupId)
        if recheck { await families.recheck(upload.family.workspaceId) }
        await vault.hint(workspace: upload.family.workspaceId, for: upload.folderId)
        _ = try await vault.listChildren(of: upload.folderId, in: upload.family.workspaceId)
    }

    /*
     * Seals the upload from `directory`'s plaintext, waiting out a key change the folder hasn't
     * reached (KeyChangeWait); `waiting` hears when the wait begins, for the row. An upload sealed
     * again after a refused completion checks its family first: the key change that refused it
     * came with a member list this process hasn't accepted yet. `goesOver` keeps the version a replacement that names none goes
     * over on its record, before anything is sent (it throws when it can't). `again`: looked at before, and the server made room
     * since, maybe for hours: the family is checked first too.
     */
    public func seal(_ upload: inout FamilyUpload, in directory: URL, thumbnail: Data?, again: Bool = false, goesOver: @Sendable (String) async throws -> Void,
                     waiting: @escaping @Sendable (Date) -> Void = { _ in }) async -> FamilyUploadStep {
        let began = KeyChangeWait.Began(upload.keyChangeSince)
        do {
            // The folder looked up under the keys the family's member list gives now; a key change this process hasn't
            // followed yet (a folder served under a key it doesn't hold) is the same wait as sealing's.
            var attempt = 0
            while true {
                do {
                    try await open(upload, recheck: again || upload.keyChangeSince != nil || attempt > 0)
                    break
                } catch where KeyChangeWait.meets(error, waited: true) {
                    let start = began.value ?? now()
                    began.set(start)
                    waiting(start)
                    upload.keyChangeSince = start
                    if now().timeIntervalSince(start) >= KeyChangeWait.giveUp { throw DriveAPIError.server(409, KeyChangeWait.gaveUp) }
                    attempt += 1
                    try await pause(attempt)
                }
            }
            var replacing: Opened?
            if let replacingId = upload.replacingId {
                replacing = try await vault.resolve(replacingId)
                let found = replacing?.node.currentVersion?.id
                if let expected = upload.replacingVersionId {
                    if found != expected { throw DriveAPIError.server(409, KeyChangeWait.versionMoved) }
                } else if let found {
                    upload.replacingVersionId = found
                    try await goesOver(found)
                }
            }
            let policy = KeyChangeWait.Policy(since: upload.keyChangeSince, pause: pause, waiting: { date in
                began.set(date)
                waiting(date)
            }, now: now)
            let sealed = try await vault.sealUpload(fileURL: FamilyUpload.content(in: directory), name: upload.name, mime: upload.mime,
                                                    in: upload.folderId, replacing: replacing, thumbnail: thumbnail, half: upload.half, into: directory, again: again, waiting: policy)
            upload.sealed = sealed
            upload.etags = [:]
            upload.keyChangeSince = nil
            return .send
        } catch let full as MakingRoom {
            // It got past the key change, if there was one.
            upload.keyChangeSince = nil
            return .makingRoom(full)
        } catch {
            if vault.isOver { return .left }
            // A wait for a connection keeps the key change's half hour where it was: a blip doesn't restart it.
            upload.keyChangeSince = began.value
            let stopped = await intoFolder(error, upload)
            if vault.isOver { return .left }
            if Resumable.retryable(stopped) { return .retry(stopped) }
            if Self.notInFamily(stopped) { remove(directory) }
            return .failed(stopped)
        }
    }

    /*
     * Finishes the upload once every part landed (`upload.etags`), from the stored record in any process. `asked`: it was
     * asked for before (UploadSetback).
     */
    public func finish(_ upload: inout FamilyUpload, in directory: URL, asked: Bool) async -> FamilyUploadStep {
        guard let sealed = upload.sealed else { return .reseal }
        if let published = upload.published { return await repair(&upload, sealed, published, in: directory) }
        do {
            // Opened first so the row can be shown and a replacement's name written; when it can't be (a key change reached
            // the folder meanwhile), the server decides: it completes, or refuses a node the change moved (conflicted).
            do { try await open(upload) } catch where Resumable.retryable(error) || Self.notInFamily(error) { throw error } catch {}
            _ = try await vault.finishUpload(sealed, etags: upload.etags)
            remove(directory)
            return .landed
        } catch let landed as UploadLanded {
            // Live on the server: the plaintext and the parts go, and nothing is aborted or sent again.
            remove(directory)
            guard let published = landed.published else { return .landedUnopened }
            upload.published = published
            upload.keyChangeSince = upload.keyChangeSince ?? now()
            return .retry(landed)
        } catch {
            if vault.isOver { return .left }
            if Self.notInFamily(error) {
                await discard(upload, in: directory)
                return .failed(error)
            }
            let rekeyed = Self.refusedInFlight(error)
            switch await vault.setback(of: error, on: sealed, rekeyed: rekeyed, restarts: upload.restarts ?? 0, asked: asked, in: directory, now: now()) {
            case .startAgain:
                // Sealed under the keys a change replaced, or for an upload that is closed: none of the parts is sent again.
                upload.sealed = nil
                upload.etags = [:]
                if rekeyed { upload.keyChangeSince = upload.keyChangeSince ?? now() } else { upload.restarts = (upload.restarts ?? 0) + 1 }
                return .reseal
            case .wait: return .retry(error)
            case .landed: return .retry(UploadLanded())
            case .unsure: return .failed(UploadSetback.unsureWords)
            case .fail:
                let stopped = await intoFolder(error, upload)
                return vault.isOver ? .left : .failed(stopped)
            case .left: return .left
            }
        }
    }

    /*
     * As `intoFolder`, for an upload whose parts are on their way: nothing of its family may be open in this process yet. What
     * its check says comes first: the family is gone (`notInFamily`), or this version is no longer served.
     */
    public func stopped(_ error: Error, _ upload: FamilyUpload) async -> Error {
        guard upload.replacingId == nil, Vault.asksFolder(error) else { return error }
        do { try await families.ensureOpen(upload.family.groupId) } catch where Self.notInFamily(error) || AppUpdate.needed(error) { return error } catch {}
        return await intoFolder(error, upload)
    }

    /* What stopped a new file: `error`, or that its folder is gone (Vault.intoFolder). */
    private func intoFolder(_ error: Error, _ upload: FamilyUpload) async -> Error {
        guard upload.replacingId == nil, let root = await families.topFolder(of: upload.family.workspaceId) else { return error }
        return await vault.intoFolder(error, upload.folderId, in: upload.family.workspaceId, root: root)
    }

    /* Stops the upload: the server's half is aborted (only the session's own account may name it) and its folder goes. */
    public func discard(_ upload: FamilyUpload, in directory: URL) async {
        if let sealed = upload.sealed { await vault.abortUpload(sealed) }
        remove(directory)
    }

    /*
     * A live version's name record sealed again with its size (`Vault.repairLanded`). Retried while a
     * key change or no answer stands in the way; after half an hour of key changes, or any other
     * refusal, it has landed with the name record it had (the version itself is the new bytes).
     */
    private func repair(_ upload: inout FamilyUpload, _ sealed: Vault.SealedUpload, _ published: Vault.Published, in directory: URL) async -> FamilyUploadStep {
        remove(directory)
        do {
            try await open(upload, recheck: true)
            try await vault.repairLanded(sealed, published: published)
            return .landed
        } catch {
            if vault.isOver { return .left }
            if Resumable.retryable(error) { return .retry(error) }
            // The app is no longer served: its record is signed again once updated.
            if AppUpdate.needed(error) { return .failed(error) }
            let since = upload.keyChangeSince ?? now()
            if KeyChangeWait.meets(error, waited: true), now().timeIntervalSince(since) < KeyChangeWait.giveUp { return .retry(error) }
            return .landed
        }
    }

    /* The server said this person isn't in the family any more, never a list that only leaves it out (`listedNow`): its uploads end. */
    public static func notInFamily(_ error: Error) -> Bool { (error as? FamilyFailure) == .notInFamily }

    /* A completion a key change refused while the parts were in flight. */
    static func refusedInFlight(_ error: Error) -> Bool {
        if case DriveAPIError.conflicted = error { return true }
        return KeyChangeWait.meets(error, waited: true)
    }

    private func remove(_ directory: URL) { try? FileManager.default.removeItem(at: directory) }
}
