import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * The background queue's decisions for a family folder's upload (FamilyUploads), against the stub
 * server: finished from the stored record in a fresh process, sealed again under the new keys
 * when a key change refused the completion in flight, landed exactly once when its row won't
 * open, and its folder removed when it lands or is discarded. The app only sends the parts; the
 * tests send them the same way (each part file PUT to its address).
 */
extension OnFakeDrive {
    @Suite struct FamilyQueueTests {
        /*
         * A new version of Recipes.txt is sealed and its parts sent; then the app is gone. A fresh
         * process (its own vault and ledger, nothing of the family open) finishes it from the stored
         * record: the version goes live once, the name is signed again under the file's key with the
         * new size, nothing is aborted, and the record's folder is gone. Fails if finishing doesn't
         * open the family first (the replacement's name can't be written without the ledger).
         */
        @Test func aReplacementFinishesFromTheStoredRecordAfterABackgroundRelaunch() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let first = try await family.phone(server)
            guard case .accepted = await first.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let recipes = try #require(try await first.vault.children(of: family.rootId).first { $0.id == family.fileId })
            let bytes = Data("Rye bread, the long way.".utf8)
            let directory = try queued(bytes)
            var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                      name: "Recipes.txt", mime: "text/plain", replacingId: recipes.id, replacingVersionId: nil)
            guard case .send = await queue(first).seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed"); return }
            try await send(&upload, from: directory, with: first.vault)
            let stored = try JSONEncoder().encode(upload)
            first.done()

            let later = try await family.phone(server, records: first.records)
            defer { later.done() }
            var restored = try JSONDecoder().decode(FamilyUpload.self, from: stored)
            server.clearRequests()
            guard case .landed = await queue(later).finish(&restored, in: directory, asked: false) else { Issue.record("not finished after the relaunch"); return }
            #expect(server.count("/api/drive/uploads/\(try #require(upload.sealed).uploadId)/complete", method: "POST") == 1)
            #expect(server.writes.filter { $0.hasSuffix("/abort") }.isEmpty)
            let renamed = try #require(server.sent("/api/drive/nodes/\(family.fileId)/metadata").first)
            let metadata = try metadataOpen(ctx: MetadataContext(workspaceId: family.workspaceId, nodeId: family.fileId, metadataVersion: 2), nodeKey: family.fileKey,
                                            envelope: try base64urlDecode(value: try #require(renamed["metadataEnvelope"] as? String)))
            #expect(metadata.size == UInt64(bytes.count))
            #expect(server.node(family.fileId)?.currentVersion != nil)
            #expect(!FileManager.default.fileExists(atPath: directory.path))
        }

        /*
         * The session ends while a family's upload is to be sealed, while a finished one is to be completed, and while a file is
         * to be kept. Each is left as it was for the same person's next session, which finishes the upload. Fails if a closed
         * vault judges any of them: the upload would be sealed again or given up with its only copy, the kept file dropped.
         */
        @Test func aSessionsEndLeavesTheQueueAsItWas() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let first = try await family.phone(server)
            guard case .accepted = await first.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let place = FamilyUpload.Family(groupId: family.groupId, workspaceId: family.workspaceId)
            let directory = try queued(Data("Rye bread, the long way.".utf8))
            var upload = FamilyUpload(family: place, folderId: family.rootId, name: "New.txt", mime: "text/plain", replacingId: nil, replacingVersionId: nil)
            guard case .send = await queue(first).seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed"); return }
            try await send(&upload, from: directory, with: first.vault)
            let waiting = try queued(Data("Later.".utf8))
            var later = FamilyUpload(family: place, folderId: family.rootId, name: "Later.txt", mime: "text/plain", replacingId: nil, replacingVersionId: nil)

            first.vault.close()
            guard case .left = await queue(first).finish(&upload, in: directory, asked: false) else { Issue.record("the completion was judged"); return }
            guard case .left = await queue(first).seal(&later, in: waiting, thumbnail: nil, goesOver: { _ in }) else { Issue.record("the seal was judged"); return }
            let keep = FamilyKeep(family: place, nodeId: family.fileId, folder: nil, mark: "")
            guard case .left = await FamilyKeeps(vault: first.vault, families: first.sync).plan(keep) else { Issue.record("the keep was judged"); return }
            #expect(upload.sealed != nil && upload.restarts == nil && QueuedFile.isKept(in: directory) && QueuedFile.isKept(in: waiting))
            first.done()

            let next = try await family.phone(server, records: first.records)
            defer { next.done() }
            guard case .landed = await queue(next).finish(&upload, in: directory, asked: false) else { Issue.record("not finished in the next session"); return }
        }

        /*
         * The parts of an upload into Docs are in flight when the family folder's key is replaced
         * and the walk re-keys Docs. The completion is refused (409 conflicted): the upload is
         * aborted, its parts and addresses dropped with only the plaintext kept, and sealed again
         * under Docs' new key once the family is checked; no part of the old upload is sent after
         * the refusal, and the file lands under the walked key. Fails if the refusal fails the upload.
         */
        @Test func aKeyChangeLandingMidFlightSealsAgainUnderTheNewKeyAndSendsNoOldPart() async throws {
            let family = try FamilyFixture()
            let rotation = try FamilyRotation(family)
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            server.put(family.docs)
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)
            let bytes = Data((0 ..< 5000).map { UInt8($0 % 200) })
            let directory = try queued(bytes)
            var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.docs.id,
                                      name: "ledger.csv", mime: "text/csv", replacingId: nil, replacingVersionId: nil)
            let uploads = queue(phone)
            guard case .send = await uploads.seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed"); return }
            let old = try #require(upload.sealed).uploadId
            try await send(&upload, from: directory, with: phone.vault)

            // The key change lands while the parts are in flight: roster 3, the top folder re-keyed, the walk through Docs.
            server.serve(chain: [family.r1, family.r2, rotation.r3])
            server.areaVersion = 2
            server.areaGrant = (3, rosterDigest(statement: rotation.r3.statement), rotation.grant)
            server.put(rotation.root, rotation.docsWalked)
            guard case .reseal = await uploads.finish(&upload, in: directory, asked: false) else { Issue.record("a refused completion wasn't sealed again"); return }
            #expect(server.requested("/api/drive/uploads/\(old)/abort", method: "POST"))
            #expect(upload.sealed == nil && upload.etags.isEmpty && upload.keyChangeSince != nil)
            // As the queue does once its record is saved.
            QueuedFile.dropAttempt(in: directory) { true }
            #expect(try FileManager.default.contentsOfDirectory(atPath: directory.path) == ["content"])
            let sentBefore = server.putLog.filter { $0.uploadId == old }.count

            guard case .send = await uploads.seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed again"); return }
            let fresh = try #require(upload.sealed)
            #expect(fresh.uploadId != old)
            let node = try #require(server.allBegins.last?.body["node"] as? [String: Any])
            #expect((node["parentKeyEpoch"] as? NSNumber)?.uint64Value == 9)
            _ = try nodeOpen(ctx: NodeKeyContext(workspaceId: family.workspaceId, nodeId: fresh.nodeId, parentId: family.docs.id, parentKeyEpoch: 9,
                                                 keyEpoch: try #require((node["keyEpoch"] as? NSNumber)?.uint64Value)),
                             parentKey: rotation.docsWalkedKey, keyEnvelope: try base64urlDecode(value: try #require(node["keyEnvelope"] as? String)))
            try await send(&upload, from: directory, with: phone.vault)
            guard case .landed = await uploads.finish(&upload, in: directory, asked: false) else { Issue.record("not landed"); return }
            #expect(server.putLog.filter { $0.uploadId == old }.count == sentBefore)
            #expect(server.node(fresh.nodeId)?.parentKeyEpoch == 9)
        }

        /*
         * A queued upload meets a check of its family that takes longer than the write's wait, as it is begun and again once its
         * parts are up: each time it stays in the queue with its file, nothing aborted, and it lands once the check has ended, from
         * the one upload. Fails if a check that is merely slow ends an upload for good.
         */
        @Test func aCheckLongerThanTheWaitLeavesTheUploadQueuedUntilItEnds() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)
            await phone.vault.setGuardWait(.milliseconds(50))
            let directory = try queued(Data("Rye bread, the long way.".utf8))
            var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                      name: "Rye.txt", mime: "text/plain", replacingId: nil, replacingVersionId: nil)
            let uploads = queue(phone)

            let first = await phone.vault.oweFamilyGuard(family.groupId)
            guard case .retry(GuardError.late) = await uploads.seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not kept for later"); return }
            #expect(server.allBegins.isEmpty)
            await phone.vault.familyGuardKept(first)
            guard case .send = await uploads.seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed"); return }
            try await send(&upload, from: directory, with: phone.vault)
            let id = try #require(upload.sealed).uploadId

            let second = await phone.vault.oweFamilyGuard(family.groupId)
            guard case .retry(GuardError.late) = await uploads.finish(&upload, in: directory, asked: false) else { Issue.record("its finish wasn't kept for later"); return }
            #expect(upload.sealed?.uploadId == id && !server.requested("/api/drive/uploads/\(id)/abort", method: "POST"))
            #expect(server.count("/api/drive/uploads/\(id)/complete", method: "POST") == 0)
            await phone.vault.familyGuardKept(second)
            guard case .landed = await uploads.finish(&upload, in: directory, asked: false) else { Issue.record("not landed"); return }
            #expect(server.allBegins.count == 1)
        }

        /*
         * The server completes the upload but its row won't open in the process finishing it (a
         * background launch): it has landed. Finished once, never aborted, never sealed or sent
         * again, and its folder removed. Fails if that is taken for a failure (the old path aborted
         * it and left a Retry that uploaded a duplicate).
         */
        @Test func aCompletedUploadWhoseRowWontOpenLandsExactlyOnce() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let first = try await family.phone(server)
            guard case .accepted = await first.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await first.vault.children(of: family.rootId)
            let directory = try queued(Data("receipt".utf8))
            var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                      name: "receipt.txt", mime: "text/plain", replacingId: nil, replacingVersionId: nil)
            guard case .send = await queue(first).seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed"); return }
            try await send(&upload, from: directory, with: first.vault)
            first.done()

            server.corruptCompletedNode = true
            let later = try await family.phone(server, records: first.records)
            defer { later.done() }
            server.clearRequests()
            // Landed, and said to be one whose row didn't open, so its folder's placeholder goes (PendingUploads).
            guard case .landedUnopened = await queue(later).finish(&upload, in: directory, asked: false) else { Issue.record("a landed upload wasn't taken as landed unopened"); return }
            let id = try #require(upload.sealed).uploadId
            #expect(server.count("/api/drive/uploads/\(id)/complete", method: "POST") == 1)
            #expect(!server.requested("/api/drive/uploads/\(id)/abort", method: "POST"))
            #expect(!server.requested("/api/drive/uploads", method: "POST"))
            #expect(server.allBegins.count == 1)
            #expect(!FileManager.default.fileExists(atPath: directory.path))
        }

        /*
         * The plaintext and the sealed parts live only in the record's folder, in the queue's own
         * folder (`Unbacked.transfers`), which is out of backups; a discarded (cancelled) upload is
         * aborted and its folder removed. Sign-out and another account's sign-in remove the whole
         * queue (AccountStoreTests). Fails if discarding leaves the plaintext or the server's half.
         * The protection class (`Unbacked.protection`) is not asserted: the simulator has no data
         * protection, and `attributesOfItem` answers no `.protectionKey` there.
         */
        @Test func aDiscardedUploadIsAbortedAndItsPlaintextRemoved() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)
            let directory = try queued(Data(repeating: 1, count: 3000))
            #expect(try directory.deletingLastPathComponent().resourceValues(forKeys: [.isExcludedFromBackupKey]).isExcludedFromBackup == true)
            var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                      name: "scan.pdf", mime: "application/pdf", replacingId: nil, replacingVersionId: nil)
            guard case .send = await queue(phone).seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed"); return }
            let names = Set(try FileManager.default.contentsOfDirectory(atPath: directory.path))
            #expect(names == Set(["content"] + (1 ... (upload.sealed?.partCount ?? 0)).map { "part-\($0)" }))

            await queue(phone).discard(upload, in: directory)
            #expect(server.requested("/api/drive/uploads/\(try #require(upload.sealed).uploadId)/abort", method: "POST"))
            #expect(!FileManager.default.fileExists(atPath: directory.path))
        }

        /*
         * A new version of Recipes.txt goes live, then re-signing its name record is refused (409
         * `stale`, a key change's walk reaching the file in between). It has landed: never aborted,
         * sealed or sent again, its plaintext gone, and the record kept (`published`) until the name is
         * repaired: the next pass signs it again with the new size, and it lands once. Fails if the
         * refusal after the completion is taken for a refusal in flight (the old path aborted a
         * finished upload, sealed it again, and failed it for good on the version that moved).
         */
        @Test func aReplacementWhoseNameIsRefusedAfterItWentLiveLandsAndItsNameIsRepaired() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let recipes = try #require(try await phone.vault.children(of: family.rootId).first { $0.id == family.fileId })
            let bytes = Data("Rye bread, the long way, with a second rise.".utf8)
            let directory = try queued(bytes)
            var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                      name: "Recipes.txt", mime: "text/plain", replacingId: recipes.id, replacingVersionId: recipes.node.currentVersion?.id)
            let uploads = queue(phone)
            guard case .send = await uploads.seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed"); return }
            try await send(&upload, from: directory, with: phone.vault)
            let sealed = try #require(upload.sealed)

            server.metadataAnswers = [(409, ["code": "stale", "message": "This item changed since you last saw it. Refresh and try again."])]
            guard case .retry = await uploads.finish(&upload, in: directory, asked: false) else { Issue.record("a version that went live wasn't kept to repair its name"); return }
            #expect(upload.published != nil && upload.sealed == sealed)
            #expect(server.node(family.fileId)?.currentVersion?.id == server.allBegins.last?.body["versionId"] as? String)
            #expect(!FileManager.default.fileExists(atPath: directory.path))

            guard case .landed = await uploads.finish(&upload, in: directory, asked: false) else { Issue.record("the name wasn't repaired"); return }
            #expect(server.count("/api/drive/uploads/\(sealed.uploadId)/complete", method: "POST") == 1)
            #expect(!server.requested("/api/drive/uploads/\(sealed.uploadId)/abort", method: "POST"))
            #expect(server.allBegins.count == 1)
            let renamed = try #require(server.sent("/api/drive/nodes/\(family.fileId)/metadata").last)
            let metadata = try metadataOpen(ctx: MetadataContext(workspaceId: family.workspaceId, nodeId: family.fileId,
                                                                 metadataVersion: try #require(server.node(family.fileId)?.metadataVersion)),
                                            nodeKey: family.fileKey, envelope: try base64urlDecode(value: try #require(renamed["metadataEnvelope"] as? String)))
            #expect(metadata.size == UInt64(bytes.count))
        }

        /*
         * The server stops serving this version of the app after the family was listed and before it is checked: sealing
         * and the name's repair both say so, and nothing is given up. Fails if the family's check hides which refusal it
         * was: the queue would fail the upload, or take a version whose name isn't signed yet for landed.
         */
        @Test func aFamilyCheckRefusedForTheAppsVersionSaysToUpdate() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let first = try await family.phone(server)
            guard case .accepted = await first.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await first.vault.children(of: family.rootId)
            let directory = try queued(Data("Rye bread.".utf8))
            var landed = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                      name: "Recipes.txt", mime: "text/plain", replacingId: family.fileId, replacingVersionId: nil)
            guard case .send = await queue(first).seal(&landed, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed"); return }
            try await send(&landed, from: directory, with: first.vault)
            server.metadataAnswers = [(409, ["code": "stale", "message": "This item changed since you last saw it."])]
            guard case .retry = await queue(first).finish(&landed, in: directory, asked: false), landed.published != nil else { Issue.record("its name was signed"); return }
            first.done()

            // The app opened anew: the families listed, none checked yet.
            let phone = try await family.phone(server, records: first.records)
            defer { phone.done() }
            _ = try await phone.sync.list()
            server.outdated = true
            let waiting = try queued(Data("minutes".utf8))
            var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                      name: "minutes.txt", mime: "text/plain", replacingId: nil, replacingVersionId: nil)
            guard case .failed(let sealing) = await queue(phone).seal(&upload, in: waiting, thumbnail: nil, goesOver: { _ in }) else { Issue.record("sealed all the same"); return }
            #expect(AppUpdate.needed(sealing))
            #expect(FileManager.default.fileExists(atPath: FamilyUpload.content(in: waiting).path))
            guard case .failed(let repairing) = await queue(phone).finish(&landed, in: directory, asked: false) else { Issue.record("taken for landed, its name never signed"); return }
            #expect(AppUpdate.needed(repairing))
        }

        /*
         * Another member saved a newer version of the file than the one the person chose to replace: nothing is sent,
         * whether or not the upload waited for a key change. Fails if it goes over their version.
         */
        @Test(arguments: [false, true]) func aNewerVersionThanTheChosenOneIsNeverReplaced(waited: Bool) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            let directory = try queued(Data("Rye bread.".utf8))
            var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                      name: "Recipes.txt", mime: "text/plain", replacingId: family.fileId, replacingVersionId: UUID().uuidString.lowercased())
            if waited { upload.keyChangeSince = Date() }
            guard case .failed(let error) = await queue(phone).seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("it went"); return }
            #expect(error.localizedDescription == KeyChangeWait.versionMoved)
            #expect(server.allBegins.isEmpty)
        }

        /*
         * Another member saves a newer version of the file as this phone looks its folder up: the version the first look found
         * is on the record before that, and the look the upload is sealed after refuses the newer one, on the first try. Fails
         * if a file looked up again is taken for the one to replace, whatever version it is at.
         */
        @Test func aNewerVersionSavedBetweenTheLooksOfTheFirstTryIsNeverReplaced() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let listed = try #require(server.node(family.fileId))
            let row = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(listed)) as? [String: Any])
            func at(_ version: String) throws -> NodeView {
                let made: [String: Any] = ["id": version, "objectId": UUID().uuidString.lowercased(), "contentKeyEnvelope": "AAAA", "status": "ready",
                                           "contentSuite": 3, "chunkCount": 1, "contentNonce": "AAAA"]
                return try JSONDecoder().decode(NodeView.self, from: JSONSerialization.data(withJSONObject: row.merging(["currentVersion": made]) { $1 }))
            }
            let was = UUID().uuidString.lowercased()
            server.put(try at(was))
            let newer = try at(UUID().uuidString.lowercased())
            // The upload's own first look, answered: the version is saved before its next.
            await phone.vault.listingPage { server.put(newer) }
            let directory = try queued(Data("Rye bread.".utf8))
            var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                      name: "Recipes.txt", mime: "text/plain", replacingId: family.fileId, replacingVersionId: nil)
            let kept = HookLog<String>()
            guard case .failed(let error) = await queue(phone).seal(&upload, in: directory, thumbnail: nil, goesOver: { kept.add($0) }) else { Issue.record("it went"); return }
            #expect(error.localizedDescription == KeyChangeWait.versionMoved)
            #expect(kept.all == [was] && upload.replacingVersionId == was)
            #expect(server.allBegins.isEmpty)
        }

        /*
         * A group manager paused this member's writes: the server answers 403 `forbidden`. The begin
         * and the completion each fail with the server's words, at once, never retried (an expired
         * part address shares the status, without a code); the plaintext stays for Retry. Fails if
         * the API's 403 is taken for an expired address (the upload retried every 30 s for ever).
         */
        @Test func aPausedMembersUploadFailsWithTheServersWordsAndIsNotRetried() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)
            let directory = try queued(Data("minutes".utf8))
            var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                      name: "minutes.txt", mime: "text/plain", replacingId: nil, replacingVersionId: nil)
            let uploads = queue(phone)
            let held: (Int, [String: Any]) = (403, ["code": "held", "message": "A group manager has paused changes to this folder."])

            server.beginAnswers = [held]
            guard case .failed(let refused) = await uploads.seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("a held begin wasn't a failure"); return }
            #expect(!Resumable.retryable(refused))
            #expect((refused as? LocalizedError)?.errorDescription == "A group manager has paused changes to this folder.")
            #expect(FileManager.default.fileExists(atPath: FamilyUpload.content(in: directory).path))

            guard case .send = await uploads.seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed"); return }
            try await send(&upload, from: directory, with: phone.vault)
            server.completeAnswers = [held]
            guard case .failed(let finished) = await uploads.finish(&upload, in: directory, asked: false) else { Issue.record("a held completion wasn't a failure"); return }
            #expect(!Resumable.retryable(finished))
            #expect(server.allBegins.count == 1)
            #expect(FileManager.default.fileExists(atPath: FamilyUpload.content(in: directory).path))
        }

        /*
         * Completions refused for reasons a key change isn't: a plain 409 `conflict` (the upload was
         * cancelled) and a 404 (it no longer exists) fail, with nothing sealed or begun again. Fails if
         * any 409 or a 404 is taken for a refusal in flight (a cancelled upload would come back).
         */
        @Test func aPlainConflictOrAMissingUploadFailsWithoutSealingAgain() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)
            let uploads = queue(phone)
            for answer: (Int, [String: Any]) in [(409, ["code": "conflict", "message": "This upload was cancelled."]),
                                                 (404, ["code": "not-found", "message": "This upload no longer exists."])] {
                let directory = try queued(Data("receipt \(answer.0)".utf8))
                var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                          name: "receipt-\(answer.0).txt", mime: "text/plain", replacingId: nil, replacingVersionId: nil)
                guard case .send = await uploads.seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed"); return }
                try await send(&upload, from: directory, with: phone.vault)
                let begun = server.allBegins.count
                server.completeAnswers = [answer]
                guard case .failed = await uploads.finish(&upload, in: directory, asked: false) else { Issue.record("a \(answer.0) wasn't a failure"); return }
                #expect(upload.sealed != nil && upload.keyChangeSince == nil)
                #expect(server.allBegins.count == begun)
            }
        }

        /*
         * Another page answers the completion (a Wi-Fi sign-in, with a 200), or nothing does: the upload waits for the
         * connection, says so, and lands when it goes on. Fails if it is taken for done, or ends as a failure.
         */
        @Test(arguments: ["<!doctype html><title>Sign in</title>", ""]) func aCompletionAnsweredByAnotherPageGoesOnByItself(answered: String) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)
            let directory = try queued(Data("boarding pass".utf8))
            var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                      name: "boarding.txt", mime: "text/plain", replacingId: nil, replacingVersionId: nil)
            let uploads = queue(phone)
            guard case .send = await uploads.seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed"); return }
            try await send(&upload, from: directory, with: phone.vault)
            server.lock.withLock { server.completePage = Data(answered.utf8) }
            guard case .retry(let waits) = await uploads.finish(&upload, in: directory, asked: false) else { Issue.record("doesn't wait"); return }
            #expect(waits.localizedDescription == AuthError.unreachable)
            #expect(FileManager.default.fileExists(atPath: FamilyUpload.content(in: directory).path))
            server.lock.withLock { server.completePage = nil }
            guard case .landed = await uploads.finish(&upload, in: directory, asked: false) else { Issue.record("not landed"); return }
            #expect(server.allBegins.count == 1)
        }

        /*
         * The app is killed after the server completed an upload but before the queue saved it: the
         * relaunch completes it again from the record it had. The server answers `completed` with the
         * node as it is; the upload lands, once, with one node and one begin. Fails if a second
         * completion is taken for anything but landed (a duplicate, or a failure on a file that's up).
         */
        @Test func completingTwiceLandsOnce() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)
            let directory = try queued(Data("boarding pass".utf8))
            var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                      name: "boarding.txt", mime: "text/plain", replacingId: nil, replacingVersionId: nil)
            let uploads = queue(phone)
            guard case .send = await uploads.seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed"); return }
            try await send(&upload, from: directory, with: phone.vault)
            var unsaved = upload
            guard case .landed = await uploads.finish(&upload, in: directory, asked: false) else { Issue.record("not landed"); return }
            guard case .landed = await uploads.finish(&unsaved, in: directory, asked: false) else { Issue.record("a second completion wasn't landed"); return }
            let sealed = try #require(upload.sealed)
            #expect(server.count("/api/drive/uploads/\(sealed.uploadId)/complete", method: "POST") == 2)
            #expect(!server.requested("/api/drive/uploads/\(sealed.uploadId)/abort", method: "POST"))
            #expect(server.allBegins.count == 1)
            #expect(server.node(sealed.nodeId)?.currentVersion != nil)
        }

        /*
         * This person was removed from the family while an upload waited: the background launch that
         * seals it finds them not in it (not-member), and the upload fails with its folder, plaintext
         * included, removed at once. (A process that already had the family open learns it from its
         * next sync, and the app ends the family's uploads then.) Fails if the plaintext of a family
         * one no longer belongs to stays on the phone for a Retry.
         */
        @Test func anUploadIntoAFamilyThePersonLeftFailsAndItsPlaintextGoes() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let first = try await family.phone(server)
            guard case .accepted = await first.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            first.done()
            let later = try await family.phone(server, records: first.records)
            defer { later.done() }
            let directory = try queued(Data("letter".utf8))
            var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                      name: "letter.txt", mime: "text/plain", replacingId: nil, replacingVersionId: nil)
            server.notMember = true
            guard case .failed(let error) = await queue(later).seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not failed"); return }
            #expect((error as? LocalizedError)?.errorDescription == "You’re not in this family any more.")
            #expect(!FileManager.default.fileExists(atPath: directory.path))
            #expect(server.allBegins.isEmpty)
        }

        /*
         * A new version of Recipes.txt is completed but the answer is lost (or the app died before it
         * saved), so the queue completes again later. In between, another member renamed the file, or
         * put a newer version on it. The repeat is answered `completed` with the node as it is now: the
         * upload has landed, and nothing is re-signed, so their name record and their version stay as
         * they are. Fails if the repeat re-signs the name from the sealed name (their rename overwritten,
         * or their version given this upload's size).
         */
        @Test func aRepeatedCompletionNeverOverwritesAnotherMembersRenameOrNewerVersion() async throws {
            for change in ["rename", "version"] {
                let family = try FamilyFixture()
                let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
                let phone = try await family.phone(server)
                defer { phone.done() }
                guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
                let recipes = try #require(try await phone.vault.children(of: family.rootId).first { $0.id == family.fileId })
                let directory = try queued(Data("Rye bread, the long way, \(change).".utf8))
                var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                          name: "Recipes.txt", mime: "text/plain", replacingId: recipes.id, replacingVersionId: recipes.node.currentVersion?.id)
                let uploads = queue(phone)
                guard case .send = await uploads.seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed"); return }
                try await send(&upload, from: directory, with: phone.vault)
                let sealed = try #require(upload.sealed)

                server.loseCompletions = 1
                guard case .retry = await uploads.finish(&upload, in: directory, asked: false) else { Issue.record("a lost answer wasn't looked at again"); return }
                let landed = try #require(server.node(family.fileId))
                #expect(landed.currentVersion?.id == sealed.landing?.versionId)
                let theirs: NodeView
                if change == "rename" {
                    let envelope = try metadataSeal(ctx: MetadataContext(workspaceId: family.workspaceId, nodeId: family.fileId, metadataVersion: landed.metadataVersion + 1),
                                                    nodeKey: family.fileKey, metadata: NodeMetadata(name: "Recipes (Ana).txt", mime: "text/plain", size: 3, modified: nil, attributes: [:]))
                    theirs = landed.with(metadataVersion: landed.metadataVersion + 1, metadataEnvelope: base64urlEncode(bytes: envelope))
                } else {
                    let ours = try #require(landed.currentVersion)
                    theirs = landed.with(version: VersionView(id: UUID().uuidString.lowercased(), objectId: UUID().uuidString.lowercased(),
                                                              contentKeyEnvelope: ours.contentKeyEnvelope, status: "ready", contentSuite: ours.contentSuite,
                                                              chunkCount: ours.chunkCount, contentNonce: ours.contentNonce, plaintextSize: nil,
                                                              ciphertextSize: ours.ciphertextSize, readyAt: "2026-10-19T10:05:00.000Z"))
                }
                server.put(theirs)

                // Answered with the node as another member left it: landed, whether or not that row opens here.
                guard await uploads.finish(&upload, in: directory, asked: false).isLanded else { Issue.record("the repeat (\(change)) wasn't landed"); return }
                #expect(server.sent("/api/drive/nodes/\(family.fileId)/metadata").isEmpty, "\(change): the name record was re-signed")
                #expect(server.node(family.fileId)?.metadataEnvelope == theirs.metadataEnvelope)
                #expect(server.node(family.fileId)?.metadataVersion == theirs.metadataVersion)
                #expect(server.node(family.fileId)?.currentVersion?.id == theirs.currentVersion?.id)
                #expect(server.count("/api/drive/uploads/\(sealed.uploadId)/complete", method: "POST") == 2)
                #expect(!server.requested("/api/drive/uploads/\(sealed.uploadId)/abort", method: "POST"))
                #expect(server.allBegins.count == 1)
            }
        }

        /*
         * The server has no room for a family's upload, and the next look finds some. Fails if the record counts that as a key change's
         * wait, if each look uses up a key number, or if a number is used again where it may not fit any more: the folder's key
         * changed, the family was let go of here, or the last ask got no answer and may have taken it.
         */
        @Test(arguments: ["nothing", "the key", "let go", "no answer"]) func aFamilysUploadWaitsForRoomWithOneKeyNumber(changed: String) async throws {
            let family = try FamilyFixture()
            let rotation = try FamilyRotation(family)
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            server.put(family.docs)
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)
            let directory = try queued(Data("letter".utf8)), uploads = queue(phone)
            var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.docs.id,
                                      name: "letter.txt", mime: "text/plain", replacingId: nil, replacingVersionId: nil)
            let full: (Int, [String: Any]) = (503, ["code": "unavailable", "message": "HushOS is making room.", "data": ["retryInSeconds": 60]])
            server.beginAnswers = [full, full]
            for again in [false, true] {
                guard case .makingRoom(let room) = await uploads.seal(&upload, in: directory, thumbnail: nil, again: again, goesOver: { _ in }) else { Issue.record("doesn't wait"); return }
                #expect(room.wait == 60 && upload.sealed == nil && upload.keyChangeSince == nil && QueuedFile.isKept(in: directory))
            }
            let epochs = "/api/drive/workspaces/\(family.workspaceId)/epochs"
            #expect(server.count(epochs, method: "POST") == 1)

            switch changed {
            case "the key":
                server.serve(chain: [family.r1, family.r2, rotation.r3])
                server.areaVersion = 2
                server.areaGrant = (3, rosterDigest(statement: rotation.r3.statement), rotation.grant)
                server.put(rotation.root, rotation.docsWalked)
                server.epochsPast(9)
            case "let go":
                _ = await phone.vault.forgetWorkspaces([family.workspaceId])
                await phone.sync.forgetSession(family.groupId)
            case "no answer":
                server.beginAnswers = [(500, ["message": "Busy."])]
                guard case .retry = await uploads.seal(&upload, in: directory, thumbnail: nil, again: true, goesOver: { _ in }) else { Issue.record("not looked at again"); return }
            default: break
            }
            guard case .send = await uploads.seal(&upload, in: directory, thumbnail: nil, again: true, goesOver: { _ in }) else { Issue.record("not sealed"); return }
            #expect(server.count(epochs, method: "POST") == (changed == "nothing" ? 1 : 2))
            let node = try #require(server.allBegins.last?.body["node"] as? [String: Any])
            #expect(server.allBegins.count == 1 && (node["parentKeyEpoch"] as? NSNumber)?.uint64Value == (changed == "the key" ? 9 : family.docs.keyEpoch))
        }

        /* Removed from the family while the server made room. Fails if the file is offered to it all the same. */
        @Test func nothingGoesIntoAFamilyLeftDuringTheWaitForRoom() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let directory = try queued(Data("letter".utf8)), uploads = queue(phone)
            var upload = FamilyUpload(family: .init(groupId: family.groupId, workspaceId: family.workspaceId), folderId: family.rootId,
                                      name: "letter.txt", mime: "text/plain", replacingId: nil, replacingVersionId: nil)
            server.beginAnswers = [(503, ["code": "unavailable", "message": "HushOS is making room.", "data": ["retryInSeconds": 60]])]
            guard case .makingRoom = await uploads.seal(&upload, in: directory, thumbnail: nil, goesOver: { _ in }) else { Issue.record("doesn't wait"); return }
            server.notMember = true
            let asked = server.count("/api/drive/uploads", method: "POST")
            guard case .failed = await uploads.seal(&upload, in: directory, thumbnail: nil, again: true, goesOver: { _ in }) else { Issue.record("not failed"); return }
            #expect(server.count("/api/drive/uploads", method: "POST") == asked)
        }

        /*
         * The list leaves the family out as a queued file is sealed for it, and as one already sent is finished. While the server
         * doesn't say this person isn't in it (it still serves the family, is busy, or refuses), the files stay: they wait or can be
         * retried, and go once the family is listed again (where it refuses, one already sent is the server's to complete, and not
         * asked about here). Once it does say so, both go, and what this phone holds of the family too. Fails if anything but the server's word ends them, or if they stay after it.
         */
        @Test func aFamilyTheListLeavesOutKeepsItsUploadsUntilTheServerSaysNotMember() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let first = try await family.phone(server)
            let place = FamilyUpload.Family(groupId: family.groupId, workspaceId: family.workspaceId)
            func new(_ name: String) -> FamilyUpload {
                FamilyUpload(family: place, folderId: family.rootId, name: name, mime: "text/plain", replacingId: nil, replacingVersionId: nil)
            }
            let sentAt = try queued(Data("Sent.".utf8)), waitingAt = try queued(Data("Waiting.".utf8))
            var sent = new("Sent.txt"), waiting = new("Waiting.txt")
            guard case .send = await queue(first).seal(&sent, in: sentAt, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed"); return }
            try await send(&sent, from: sentAt, with: first.vault)
            first.done()

            enum Said: CaseIterable { case served, busy, refused, notMember }
            for said in [Said.served, .busy, .refused, .notMember] {
                // Nothing of the family is open in this process, as after a background launch.
                let phone = try await family.phone(server, records: first.records)
                defer { phone.done() }
                server.listed = false
                server.notMember = said == .notMember
                server.lock.withLock {
                    server.rostersAnswer = switch said {
                    case .busy: (503, ["code": "unavailable", "message": "Not now."])
                    case .refused: (403, ["code": "not-today", "message": "Not today."])
                    default: nil
                    }
                }
                var steps = [await queue(phone).seal(&waiting, in: waitingAt, thumbnail: nil, goesOver: { _ in })]
                if said != .refused { steps.append(await queue(phone).finish(&sent, in: sentAt, asked: false)) }
                for step in steps {
                    switch (said, step) {
                    case (.served, .retry), (.busy, .retry): break
                    case (.refused, .failed(let error)): #expect(!FamilyUploads.notInFamily(error))
                    case (.notMember, .failed(let error)): #expect(FamilyUploads.notInFamily(error))
                    default: Issue.record("\(said): \(step)")
                    }
                }
                #expect(QueuedFile.isKept(in: waitingAt) == (said != .notMember) && QueuedFile.isKept(in: sentAt) == (said != .notMember), "\(said)")
                #expect((phone.records.read(userId: family.member.userId, groupId: family.groupId) == nil) == (said == .notMember), "\(said)")
                guard said == .refused else { continue }
                server.listed = true
                server.lock.withLock { server.rostersAnswer = nil }
                let again = try queued(Data("Waiting.".utf8))
                var upload = new("Again.txt")
                guard case .send = await queue(phone).seal(&upload, in: again, thumbnail: nil, goesOver: { _ in }) else { Issue.record("not sealed once listed again"); return }
            }
        }

        private func queue(_ phone: FamilyFixture.Phone) -> FamilyUploads {
            FamilyUploads(vault: phone.vault, families: phone.sync, pause: { _ in })
        }

        /* A queued record's folder, as the app makes it: in the queue's own folder, out of backups, the plaintext given the folder's class. */
        private func queued(_ bytes: Data) throws -> URL {
            let queue = Unbacked.folder(Unbacked.transfers)
            let directory = queue.appendingPathComponent(UUID().uuidString, isDirectory: true)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            let content = FamilyUpload.content(in: directory)
            try bytes.write(to: content)
            Unbacked.protectFile(content)
            return directory
        }

        /* What the background session does: each sealed part PUT to its address, its ETag kept. */
        private func send(_ upload: inout FamilyUpload, from directory: URL, with vault: Vault) async throws {
            let sealed = try #require(upload.sealed)
            for part in 1 ... sealed.partCount {
                let url = try #require(sealed.urls[part].flatMap(URL.init(string:)))
                upload.etags[part] = try await vault.api.putPart(url, data: try Data(contentsOf: directory.appendingPathComponent("part-\(part)")))
            }
        }
    }
}
