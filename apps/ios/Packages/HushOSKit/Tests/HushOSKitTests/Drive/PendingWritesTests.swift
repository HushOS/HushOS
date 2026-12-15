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
         * A family folder holds a new node to epochs its counter reached, so they are drawn, but a few at once: two new
         * folders take one draw between them, each its own epoch from it, each key wrapped under that epoch. Fails if
         * every create draws again, or two nodes are handed the same epoch.
         */
        @Test func aFamilyFolderDrawsItsEpochsAFewAtATime() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)

            let trips = try await phone.vault.createFolder(in: family.rootId, name: "Trips")
            let plans = try await phone.vault.createFolder(in: family.rootId, name: "Plans")
            let draws = server.sent("/api/drive/workspaces/\(family.workspaceId)/epochs")
            #expect(draws.count == 1)
            #expect((draws.first?["count"] as? NSNumber)?.intValue == EpochPools.size)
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
        }

        /*
         * A pooled epoch at or below one the folder already carries may have been drawn before a key change's target: it is
         * never handed out, and the pool is drawn again. Fails if a stale epoch is handed out.
         */
        @Test func aPooledEpochNoFresherThanTheFolderIsNotHandedOut() {
            var pools = EpochPools()
            pools.keep("W", from: 5, to: 8)
            #expect(pools.take("w", above: 4) == 5)
            #expect(pools.take("w", above: 6) == 7)
            #expect(pools.take("w", above: 9) == nil)
            #expect(!pools.holds("w"))
            pools.keep("w", from: 10, to: 10)
            #expect(pools.take("w", above: 0) == 10)
            #expect(pools.take("w", above: 0) == nil)
        }

        /*
         * The new folder's row is on screen while its creation is at the server, and goes when the server refuses it, with
         * the refusal handed back to be said; nothing is filed. Fails if the row waits for the answer, or outlives a failure.
         */
        @MainActor @Test func aPendingFolderIsShownBeforeTheAnswerAndGoesOnFailure() async throws {
            let server = try FakeDrive()
            let vault = try await ownVault(server)
            _ = try await vault.listChildren(of: server.root)
            let pending = PendingFolders()
            final class Seen: @unchecked Sendable { var names: [String]? }
            let seen = Seen()
            server.intercept = { method, parts, _ in
                guard method == "POST", parts.last == "folders" else { return nil }
                seen.names = DispatchQueue.main.sync { MainActor.assumeIsolated { pending.rows(in: server.root).map(\.name) } }
                return (500, ["message": "Down for a moment."])
            }
            var filed: [Opened] = []
            await #expect(throws: (any Error).self) {
                _ = try await pending.create(named: "Trips", in: server.root, filed: { filed.append($0) }) {
                    try await vault.createFolder(in: server.root, name: "Trips")
                }
            }
            #expect(seen.names == ["Trips"])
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
 * The queue's uploads as their folder shows them before they land, and what a landing lists again.
 */
@Suite struct PendingUploadRowsTests {
    let folder = "f"
    func queued(_ name: String, in folderId: String? = "f", replacing: Bool = false, _ stage: QueuedUpload.Stage = .waiting, node: String? = nil) -> QueuedUpload {
        QueuedUpload(id: UUID(), name: name, folderId: folderId, replacing: replacing, stage: stage, nodeId: node)
    }

    /*
     * Queued and not yet sealed, it is in its folder's list by the name picked, and nowhere else; a replacement adds no row
     * (the file's own stands), and a failure leaves the list. Fails if a queued file waits to land before it shows.
     */
    @Test func aQueuedUploadIsAPendingRowInItsFolderAtOnce() {
        let queue = [queued("a.jpg"), queued("b.jpg", in: "other"), queued("c.jpg", replacing: true), queued("d.jpg", .failed)]
        let rows = PendingRow.uploads(queue, in: "F", listed: [])
        #expect(rows.map(\.name) == ["a.jpg"])
        #expect(rows.first?.kind == .file)
        #expect(PendingRow.uploads(queue, in: "other", listed: []).map(\.name) == ["b.jpg"])
    }

    /* Sealed and on its way it stays; once its folder lists the node, the real row has taken its place. Fails on a gap or a double. */
    @Test func aPendingUploadGivesWayOnlyToItsRealRow() throws {
        let node = UUID().uuidString.lowercased()
        let sending = queued("a.jpg", .sending, node: node)
        #expect(PendingRow.uploads([sending], in: folder, listed: []).count == 1)
        let landed = queued("a.jpg", .done, node: node)
        #expect(PendingRow.uploads([landed], in: folder, listed: []).count == 1)
        let row = Opened(node: NodeView(id: node.uppercased(), workspaceId: "w", parentId: folder, kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "",
                                        metadataVersion: 1, metadataEnvelope: "", currentVersion: nil, trashedAt: nil, changeSeq: 1,
                                        createdAt: "2026-12-16T00:00:00.000Z", updatedAt: "2026-12-16T00:00:00.000Z"),
                         metadata: NodeMetadata(name: "a.jpg", mime: nil, size: nil, modified: nil, attributes: [:]), nodeKey: nil)
        #expect(PendingRow.uploads([landed], in: folder, listed: [row]).isEmpty)
    }

    /* An upload that lands lists its own folder again, none of the others open; a keep, all of them. Fails if one file relists every folder. */
    @Test func aLandedUploadListsOnlyItsFolderAgain() {
        let loaded = ["root", "F", "photos"]
        #expect(Landing.upload(folderId: "f").folders(among: loaded) == ["F"])
        #expect(Landing.upload(folderId: "closed").folders(among: loaded).isEmpty)
        #expect(Set(Landing.keep.folders(among: loaded)) == Set(loaded))
    }
}
