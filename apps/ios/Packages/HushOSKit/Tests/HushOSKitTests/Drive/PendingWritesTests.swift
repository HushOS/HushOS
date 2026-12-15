import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * A new folder and an upload start without waiting on what they needn't: no key epoch asked for in the own drive, a
 * family folder's drawn a few at a time, the folder's row drawn before the server answers, an upload's from its queueing,
 * and a landed upload listing only its own folder again. Each fails on its defect.
 */
extension OnFakeDrive {
    @Suite struct PendingWritesTests {
        /* Requests counted from the transport's thread. */
        final class Count: @unchecked Sendable {
            private let lock = NSLock()
            private var n = 0
            func add() { lock.withLock { n += 1 } }
            var value: Int { lock.withLock { n } }
        }

        func ownVault(_ server: FakeDrive) async throws -> Vault {
            FakeDrive.current = server
            let vault = Vault(api: DriveAPI(session: server.session, configuration: FakeDrive.configuration), session: server.session)
            await vault.adopt(workspace: WorkspaceView(workspaceId: server.workspace, changeSeq: nil, grant: nil, root: server.nodes[server.root]),
                              key: server.workspaceKey)
            await vault.adopt(identity: server.identity)
            await vault.adopt(signers: try server.ownerTrusts())
            return vault
        }

        /*
         * The own drive is personal: the server takes epoch 1 there without a draw (and hands out 1 when asked), so a new
         * folder and a new file go with no request for one, made at 1, their keys wrapped under that context. Fails if
         * either asks (an extra round trip before every create), or seals under an epoch it didn't send.
         */
        @Test func aPersonalFolderAndUploadAskForNoEpoch() async throws {
            let server = try FakeDrive()
            let vault = try await ownVault(server)
            let asks = Count()
            server.intercept = { _, parts, _ in
                if parts.last == "epochs" { asks.add() }
                return nil
            }
            _ = try await vault.listChildren(of: server.root)

            let made = try await vault.createFolder(in: server.root, name: "Trips")
            let folder = try #require(server.locked { server.nodes[made.id] })
            #expect(folder.keyEpoch == 1)
            let rootKey = try #require(await vault.nodeKey(server.root))
            let rootEpoch = try #require(server.locked { server.nodes[server.root] }).keyEpoch
            let opened = try nodeOpen(ctx: NodeKeyContext(workspaceId: server.workspace, nodeId: made.id, parentId: server.root, parentKeyEpoch: rootEpoch, keyEpoch: 1),
                                      parentKey: rootKey, keyEnvelope: try base64urlDecode(value: folder.keyEnvelope))
            #expect(opened == (await vault.nodeKey(made.id)))

            let file = AppGroup.temporary.appendingPathComponent("pending-writes-\(UUID().uuidString).txt")
            try Data("hello".utf8).write(to: file)
            defer { try? FileManager.default.removeItem(at: file) }
            let uploaded = try await vault.upload(fileURL: file, name: "a.txt", mime: "text/plain", in: made.id, replacing: nil)
            #expect(server.locked { server.nodes[uploaded.id] }?.keyEpoch == 1)
            #expect(asks.value == 0)
        }

        /*
         * A family folder holds a new node to epochs its counter reached, and a key change another device starts draws its
         * target above them: so each new folder there allocates its own epoch right before it is made, never one drawn ahead,
         * and seals under the epoch it was handed. Fails if a family create skips the allocation, reuses an earlier one, or
         * takes the own drive's epoch 1.
         */
        @Test func aFamilyFolderAllocatesItsEpochForEachCreate() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)

            let trips = try await phone.vault.createFolder(in: family.rootId, name: "Trips")
            let plans = try await phone.vault.createFolder(in: family.rootId, name: "Plans")
            let draws = server.sent("/api/drive/workspaces/\(family.workspaceId)/epochs")
            #expect(draws.count == 2)
            #expect(draws.allSatisfy { ($0["count"] as? NSNumber)?.intValue == 1 })
            let sent = server.sent("/api/drive/folders").compactMap { ($0["folders"] as? [[String: Any]])?.first }
            #expect(sent.count == 2)
            var epochs: [UInt64] = []
            for (made, folder) in zip([trips, plans], sent) {
                let keyEpoch = try #require((folder["keyEpoch"] as? NSNumber)?.uint64Value)
                epochs.append(keyEpoch)
                let opened = try nodeOpen(ctx: NodeKeyContext(workspaceId: family.workspaceId, nodeId: made.id, parentId: family.rootId, parentKeyEpoch: 1, keyEpoch: keyEpoch),
                                          parentKey: family.rootKey, keyEnvelope: try base64urlDecode(value: try #require(folder["keyEnvelope"] as? String)))
                #expect(opened.count == 32)
            }
            #expect(Set(epochs).count == 2)
            #expect(!epochs.contains(1))
        }

        /*
         * The new folder's row is on screen from before its creation is sent until after the server answered, and goes when
         * the server refuses it, with the refusal handed back to be said; nothing is filed. Fails if the row waits for the
         * answer, or outlives a failure.
         */
        @MainActor @Test func aPendingFolderIsShownBeforeTheAnswerAndGoesOnFailure() async throws {
            let server = try FakeDrive()
            let vault = try await ownVault(server)
            _ = try await vault.listChildren(of: server.root)
            let pending = PendingFolders()
            let asked = Count()
            server.intercept = { method, parts, _ in
                guard method == "POST", parts.last == "folders" else { return nil }
                asked.add()
                return (500, ["message": "Down for a moment."])
            }
            var before: [String] = []
            var answered: [String] = []
            var filed: [Opened] = []
            await #expect(throws: (any Error).self) {
                _ = try await pending.create(named: "Trips", in: server.root, filed: { filed.append($0) }) {
                    before = pending.rows(in: server.root).map(\.name)
                    do {
                        return try await vault.createFolder(in: server.root, name: "Trips")
                    } catch {
                        // The server has answered (refused): the row stood through the whole request.
                        answered = pending.rows(in: server.root).map(\.name)
                        throw error
                    }
                }
            }
            #expect(asked.value == 1)
            #expect(before == ["Trips"])
            #expect(answered == ["Trips"])
            #expect(pending.rows.isEmpty)
            #expect(filed.isEmpty)

            // Answered: the real row is filed while the pending one still stands (nothing blinks), then it goes.
            server.intercept = nil
            var standing: [String] = []
            let made = try await pending.create(named: "Plans", in: server.root, filed: { _ in standing = pending.rows.map(\.name) }) {
                try await vault.createFolder(in: server.root, name: "Plans")
            }
            #expect(standing == ["Plans"])
            #expect(pending.rows.isEmpty)
            #expect(made.name == "Plans")
        }
    }
}

/*
 * Files on their way as their folder draws them (PendingUploads), and what a landing lists again.
 */
@MainActor @Suite struct PendingUploadRowsTests {
    func row(_ id: String, in folder: String = "f") -> Opened {
        Opened(node: NodeView(id: id, workspaceId: "w", parentId: folder, kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "",
                              metadataVersion: 1, metadataEnvelope: "", currentVersion: nil, trashedAt: nil, changeSeq: 1,
                              createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:00:00.000Z"),
               metadata: NodeMetadata(name: "a.jpg", mime: nil, size: nil, modified: nil, attributes: [:]), nodeKey: nil)
    }

    /*
     * Queued, it is in its folder by the name picked and nowhere else; a failure, or a cancel (off the queue without
     * landing), takes it off. Fails if a queued file waits to land before it shows, or a failed one stays.
     */
    @Test func aQueuedUploadIsAPendingRowInItsFolderAtOnce() {
        let pending = PendingUploads()
        let (a, b) = (UUID(), UUID())
        pending.queued(a, name: "a.jpg", in: "F")
        pending.queued(b, name: "b.jpg", in: "other")
        let waiting = [QueuedUpload(id: a, stage: .waiting), QueuedUpload(id: b, stage: .waiting)]
        #expect(pending.rows(in: "f", queue: waiting).map(\.name) == ["a.jpg"])
        #expect(pending.rows(in: "f", queue: waiting).first?.kind == .file)
        #expect(pending.rows(in: "other", queue: waiting).map(\.name) == ["b.jpg"])
        #expect(pending.rows(in: "f", queue: [QueuedUpload(id: a, stage: .failed)]).isEmpty)
        #expect(pending.rows(in: "f", queue: []).isEmpty)
    }

    /*
     * Landed, it stays drawn after the transfer panel lets its row go, until its folder lists the node; from then on it is
     * never drawn again, even with its finished record still queued and the file moved or trashed away. Fails on a gap
     * before the real row, or a placeholder that comes back.
     */
    @Test func aPendingUploadGivesWayOnlyToItsRealRowAndNeverReturns() {
        let pending = PendingUploads()
        let id = UUID()
        let node = UUID().uuidString.lowercased()
        pending.queued(id, name: "a.jpg", in: "f")
        pending.landed(id, as: node)
        #expect(pending.rows(in: "f", queue: []).map(\.name) == ["a.jpg"])
        pending.retire { $0 == "f" ? [row("other")] : nil }
        #expect(pending.rows(in: "f", queue: []).count == 1)
        pending.retire { $0 == "f" ? [row(node.uppercased())] : nil }
        #expect(pending.rows(in: "f", queue: []).isEmpty)
        #expect(!pending.awaitingRows)
        // Moved away since, its done record still on the panel: nothing comes back.
        pending.retire { _ in [] }
        #expect(pending.rows(in: "f", queue: [QueuedUpload(id: id, stage: .done)]).isEmpty)
    }

    /*
     * An upload that lands lists its own folder again, on screen or with its first listing under way, and none of the others;
     * a keep, all of them. Fails if one file relists every folder, or a folder still loading misses it.
     */
    @Test func aLandedUploadListsOnlyItsFolderAgain() {
        let listed = ["root", "F", "photos"]
        let upload = { (folder: String) in Landing.upload(id: UUID(), folderId: folder, nodeId: "n") }
        #expect(upload("f").folders(listed: listed, loading: []) == ["F"])
        #expect(upload("new").folders(listed: listed, loading: ["NEW"]) == ["NEW"])
        #expect(upload("closed").folders(listed: listed, loading: ["new"]).isEmpty)
        #expect(Set(Landing.keep.folders(listed: listed, loading: ["new"])) == Set(listed + ["new"]))
    }
}
