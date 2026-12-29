import Foundation
import Testing
@testable import HushOSKit

extension Vault {
    /* As a key change on this phone leaves it: the rows gone, to be read again. */
    func dropRow(_ ref: NodeRef) { opened[ref] = nil }
    /* Its last chunk was read, and its sizes hold. */
    func proved(_ file: WaitingFile) { sentProven.insert(file.id) }
}

/*
 * A file that came through a link and is in the drive already isn't added again, though the server lists it again
 * (docs/editable-links-design.md 17): somebody may have moved it since to where fewer people see it.
 */
extension OnFakeDrive {
    @Suite struct TakenInOnceTests {
        private let index = FamilyIndexTests()

        /* The server lists the object of `node` as a file that waits. */
        private func again(_ node: NodeView) throws -> WaitingFile {
            let json: [String: Any] = ["id": UUID().uuidString.lowercased(), "linkId": UUID().uuidString.lowercased(), "objectId": try #require(node.currentVersion?.objectId),
                                       "keyEnvelope": "", "body": "", "contentSuite": 2, "chunkCount": 1, "contentNonce": "", "ciphertextSize": "1", "url": "https://store.test/x"]
            let file = try JSONDecoder().decode(WaitingPage.File.self, from: JSONSerialization.data(withJSONObject: json))
            return WaitingFile(file: file, workspaceId: node.workspaceId.lowercased(), opened: .damaged)
        }

        /* A new one, whose sizes hold. */
        func sent(in workspaceId: String, as node: String? = nil) throws -> WaitingFile {
            let made = try newId(kind: .node, scopeId: workspaceId.lowercased())
            let json: [String: Any] = ["id": UUID().uuidString.lowercased(), "linkId": UUID().uuidString.lowercased(), "objectId": UUID().uuidString.lowercased(), "keyEnvelope": "",
                                       "body": "", "contentSuite": 2, "chunkCount": 1, "contentNonce": "", "ciphertextSize": "17", "url": "https://store.test/x"]
            let said = WaitingFile.Said(details: DropDetails(name: "Lease.pdf", mime: nil, modified: nil, from: "Erik"),
                                        content: ContentKey(key: try randomBytes(length: 32), plaintextSize: 1, thumbnailBytes: 0),
                                        node: NewId(id: node ?? made.id, seed: made.seed), version: try newId(kind: .version, scopeId: workspaceId.lowercased()))
            return WaitingFile(file: try JSONDecoder().decode(WaitingPage.File.self, from: JSONSerialization.data(withJSONObject: json)),
                               workspaceId: workspaceId.lowercased(), opened: .said(said))
        }

        func folder(_ name: String, _ family: FamilyFixture) throws -> NodeView {
            try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.personal).id, in: family.personal, parent: family.personalRoot.id,
                                   parentKey: family.personalRootKey, key: try randomBytes(length: 32), kind: .folder, name: name, writer: family.member)
        }

        /* Another device added it a moment ago. Fails if this phone goes by what it knew before. */
        @Test func oneAnotherDeviceAddedSince() async throws {
            let family = try FamilyFixture()
            let server = try index.server(family)
            let phone = try await index.indexed(family, server)
            defer { phone.done() }
            let added = try index.ownFile(family, name: "Lease.pdf", at: "2026-11-01T10:00:00.000Z", seq: 50)
            server.put(added)
            #expect(try await phone.vault.takeIn([(try again(added), "Lease.pdf")], into: family.personalRoot, audience: []) {} == [.done(added: false)])
        }

        /* Fails if an own row that was dropped to be read again is taken for one the drive doesn't have. */
        @Test func oneWhoseOwnRowWasDropped() async throws {
            let family = try FamilyFixture()
            let server = try index.server(family)
            let held = try index.ownFile(family, name: "Lease.pdf", at: "2026-11-01T10:00:00.000Z")
            server.put(held)
            let phone = try await index.indexed(family, server)
            defer { phone.done() }
            await phone.vault.dropRow(held.ref)
            #expect(try await phone.vault.takeIn([(try again(held), "Lease.pdf")], into: family.personalRoot, audience: []) {} == [.done(added: false)])
        }

        /* The same in a family's folder, whose feed brings only what is new. */
        @Test func oneWhoseFamilyRowWasDropped() async throws {
            let family = try FamilyFixture()
            let server = try index.server(family)
            server.put(family.photo)
            let phone = try await index.indexed(family, server)
            defer { phone.done() }
            #expect(await phone.vault.familyIndexed().contains { $0.id == family.photo.id })
            await phone.vault.dropRow(family.photo.ref)
            #expect(try await phone.vault.takeIn([(try again(family.photo), "Beach.jpg")], into: family.root, audience: []) {} == [.done(added: false)])
        }

        /*
         * The answer was lost. Sent again it is the same request, so that nothing is added twice; once another folder was chosen it
         * asks for that one. Fails if a retry goes on asking for the folder it was sent to first.
         */
        @Test func aLostOneGoesToTheFolderChosenLast() async throws {
            let family = try FamilyFixture()
            let server = try index.server(family)
            let (inbox, taxes) = (try folder("Inbox", family), try folder("Taxes", family))
            server.put(inbox, taxes)
            let phone = try await index.indexed(family, server)
            defer { phone.done() }
            server.keptRoute = { _, rest, _, _ in rest == ["add-links", "waiting", "take-in"] ? (500, ["message": "The answer was lost"]) : nil }
            let file = try sent(in: family.personal)
            await phone.vault.proved(file)
            for into in [inbox, inbox, taxes] {
                await #expect(throws: (any Error).self) { _ = try await phone.vault.takeIn([(file, "Lease.pdf")], into: into, audience: []) {} }
            }
            let asked = server.lock.withLock { server.bodies.filter { $0.path.hasSuffix("/take-in") } }
                .compactMap { ($0.body["files"] as? [[String: Any]])?.first?["node"] as? [String: Any] }
            let (ids, parents) = (asked.compactMap { $0["id"] as? String }, asked.compactMap { $0["parentId"] as? String })
            #expect(parents == [inbox.id, inbox.id, taxes.id])
            try #require(ids.count == 3)
            #expect(ids[0] == ids[1])
        }

        /*
         * Another device took it in under the same id, and its contents were changed since, so that nothing here says it is the
         * same file. Fails if the key made for it here takes that file's own key's place, or takes it along when it goes.
         */
        @Test func oneTakenInElsewhereKeepsItsOwnKey() async throws {
            let family = try FamilyFixture()
            let server = try index.server(family)
            server.put(family.photo)
            let phone = try await index.indexed(family, server)
            defer { phone.done() }
            let (photo, row) = (family.photo, try Self.wire(family.photo))
            #expect(await phone.vault.familyIndexed().contains { $0.id == photo.id })
            let file = try sent(in: family.workspaceId, as: photo.id)
            await phone.vault.proved(file)
            let own = try #require(await phone.vault.areaLedger.nodeKey(workspaceId: family.workspaceId, nodeId: photo.id))
            for (status, answer) in [(409, ["code": "stale", "message": "This changed meanwhile."]), (200, Self.taken(file, row))] as [(Int, [String: Any])] {
                server.keptRoute = { _, rest, _, _ in rest.last == "take-in" ? (status, answer) : nil }
                let done = try? await phone.vault.takeIn([(file, "Lease.pdf")], into: family.root, audience: []) {}
                let expected: [Vault.TakenIn]? = status == 200 ? [.done(added: false)] : nil
                #expect(done == expected)
                let held = await phone.vault.areaLedger.nodeKey(workspaceId: family.workspaceId, nodeId: photo.id)
                #expect(held?.key == own.key && held?.epoch == own.epoch)
            }
        }

        /* Fails if a file taken in here has no key in the folder's ledger, and so can't be changed here. */
        @Test func oneTakenInHereCanBeChangedAtOnce() async throws {
            let family = try FamilyFixture()
            let server = try index.server(family)
            let phone = try await index.indexed(family, server)
            defer { phone.done() }
            let (file, row) = (try sent(in: family.workspaceId), try Self.wire(family.file))
            await phone.vault.proved(file)
            server.keptRoute = { _, rest, body, _ in rest.last == "take-in" ? Self.takenAsSent(file, row, body) : nil }
            let said = try #require(file.said)
            #expect(try await phone.vault.takeIn([(file, "Lease.pdf")], into: family.root, audience: []) {} == [.done(added: true)])
            #expect(try await phone.vault.areaLedger.writableNodeKey(workspaceId: family.workspaceId, nodeId: said.node.id) != nil)
        }

        /*
         * The family's folder is let go of while the file is on its way, its ledger still holding the folder's keys (the family
         * no longer lists it): by this vault, whether or not the disk takes the count, or by Files in a process of its own, as the
         * mirror counts it, also where that opened only since. Or nothing can say whether it was. The file is in, and nothing of
         * it is here. Fails if the answer opens or keeps anything.
         */
        @Test(arguments: LetGo.allCases) func oneWhoseFolderWasLetGoOfMeanwhileIsNotKept(letGo: LetGo) async throws {
            let family = try FamilyFixture()
            let server = try index.server(family)
            let mirror = FamilyIndexTests.mirrorFile()
            let phone = try await index.indexed(family, server, file: mirror)
            defer { phone.done() }
            let (file, row) = (try sent(in: family.workspaceId), try Self.wire(family.file))
            await phone.vault.proved(file)
            server.keptRoute = { _, rest, body, _ in rest.last == "take-in" ? Self.takenAsSent(file, row, body) : nil }
            let (vault, folder, index) = (phone.vault, family.workspaceId, self.index)
            switch letGo {
            case .elsewhereSinceOpened: await vault.mirrorDidNotOpen { Mirror(url: mirror) }
            case .unreadable: await vault.mirrorDidNotOpen { nil }
            default: break
            }
            let done = try await vault.takeIn([(file, "Lease.pdf")], into: family.root, audience: []) {
                switch letGo {
                case .here: _ = await vault.forgetWorkspaces([folder])
                case .hereNotNoted:
                    try index.sql("CREATE TRIGGER stuck BEFORE INSERT ON documents WHEN NEW.key LIKE 'let-goes:%' BEGIN SELECT RAISE(ABORT, 'stuck'); END", on: mirror)
                    let before = try #require(Mirror(url: mirror)).letGoes(of: folder)
                    _ = await vault.forgetWorkspaces([folder])
                    #expect(try #require(Mirror(url: mirror)).letGoes(of: folder) == before, "the disk took it: not the case tested")
                case .elsewhere, .elsewhereSinceOpened: #expect(try #require(Mirror(url: mirror)).letGo(of: [folder]))
                case .unreadable: break
                }
            }
            #expect(done == [.done(added: true)])
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: try #require(file.said).node.id)
            #expect(await vault.trustedRow(ref) == nil)
            #expect(await vault.nodeKey(ref.nodeId) == nil)
            #expect(await vault.areaLedger.nodeKey(workspaceId: ref.workspaceId, nodeId: ref.nodeId) == nil)
        }

        enum LetGo: CaseIterable { case here, hereNotNoted, elsewhere, elsewhereSinceOpened, unreadable }

        /* Nobody let go of the folder, and the mirror opened only since. Fails if an answer isn't kept there until the next launch. */
        @Test func oneIsKeptWhereTheMirrorOpenedSince() async throws {
            let family = try FamilyFixture()
            let server = try index.server(family)
            let mirror = FamilyIndexTests.mirrorFile()
            let phone = try await index.indexed(family, server, file: mirror)
            defer { phone.done() }
            let (file, row) = (try sent(in: family.workspaceId), try Self.wire(family.file))
            await phone.vault.proved(file)
            server.keptRoute = { _, rest, body, _ in rest.last == "take-in" ? Self.takenAsSent(file, row, body) : nil }
            await phone.vault.mirrorDidNotOpen { Mirror(url: mirror) }
            #expect(try await phone.vault.takeIn([(file, "Lease.pdf")], into: family.root, audience: []) {} == [.done(added: true)])
            #expect(await phone.vault.trustedRow(NodeRef(workspaceId: family.workspaceId, nodeId: try #require(file.said).node.id)) != nil)
        }

        /*
         * The same for any other write: a rename's answer. Fails if a family write's answer is kept without asking whether its
         * folder still stands as when the write began.
         */
        @Test func aRenameWhoseFolderWasLetGoOfMeanwhileIsNotKept() async throws {
            let family = try FamilyFixture()
            let server = try index.server(family)
            let phone = try await index.indexed(family, server)
            defer { phone.done() }
            let (vault, ref) = (phone.vault, family.file.ref)
            #expect(await vault.trustedRow(ref) != nil)
            await vault.setBeforeGate { _ = await vault.forgetWorkspaces([$0]) }
            _ = try await vault.rename(ref.nodeId, to: "Renamed.txt")
            #expect(await vault.trustedRow(ref) == nil)
            #expect(await vault.nodeKey(ref.nodeId) == nil)
        }

        /*
         * An upload finished by a later launch has no key of its own, so its row is opened from the server's answer. Fails if
         * that opens anything of a folder another process let go of while the answer was on its way.
         */
        @Test func anUploadWhoseFolderWasLetGoOfMeanwhileIsNotKept() async throws {
            let family = try FamilyFixture()
            let server = try index.server(family)
            let mirror = FamilyIndexTests.mirrorFile()
            let (before, phone) = (try await index.indexed(family, server), try await index.indexed(family, server, file: mirror))
            defer { before.done(); phone.done() }
            let vault = phone.vault
            let sealed = try await before.vault.sealUpload(fileURL: try temporaryFile("note.txt", Data("note".utf8)), name: "note.txt", mime: "text/plain", in: family.rootId,
                                                           replacing: nil, thumbnail: nil, into: try temporaryFolder())
            server.holdsReply = { $0.url?.path.hasSuffix("/complete") == true }
            async let finished = vault.finishUpload(sealed, etags: Dictionary(uniqueKeysWithValues: (1 ... sealed.partCount).map { ($0, "\"part\"") }))
            #expect(await server.arrived())
            #expect(try #require(Mirror(url: mirror)).letGo(of: [family.workspaceId]))
            #expect(await vault.trustedRow(family.root.ref) != nil, "the folder isn't open: it would fail before the row is opened")
            server.heldRelease.signal()
            // It is at the server: landed, never a failed one.
            do { _ = try await finished; Issue.record("the row was handed back") } catch { #expect(error is UploadLanded) }
            #expect(await vault.trustedRow(NodeRef(workspaceId: family.workspaceId, nodeId: sealed.nodeId)) == nil)
            #expect(await vault.areaLedger.nodeKey(workspaceId: family.workspaceId, nodeId: sealed.nodeId) == nil)
        }

        /*
         * A folder let go of while a write runs is opened again by the family's check that write asks for. Fails if the check is
         * held to what the write began with: the folder would stay shut.
         */
        @Test func aCheckInsideAWriteOpensTheFolderAgain() async throws {
            let family = try FamilyFixture()
            let server = try index.server(family)
            let phone = try await index.indexed(family, server)
            defer { phone.done() }
            try await WriteIntent.$entry.withValue(WriteEntry()) {
                _ = try await phone.vault.familyTarget(family.workspaceId)
                await phone.vault.forgetWorkspaces([family.workspaceId])
                guard case .accepted(let view) = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
                #expect(view.areas.first?.openable == true)
            }
            #expect(await phone.vault.trustedRow(family.root.ref) != nil)
        }

        /* As the server answers for one it published just as it was sent. */
        private static func takenAsSent(_ file: WaitingFile, _ row: [String: Any], _ body: [String: Any]) -> (Int, Any)? {
            guard let sent = (body["files"] as? [[String: Any]])?.first?["node"] as? [String: Any] else { return nil }
            var node = row
            node["metadataVersion"] = 1
            node["currentVersion"] = nil
            for name in ["id", "parentId", "parentKeyEpoch", "keyEpoch", "keyEnvelope", "metadataEnvelope"] { node[name] = sent[name] }
            return (200, taken(file, node))
        }

        private static func wire(_ node: NodeView) throws -> [String: Any] {
            try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(node)) as? [String: Any])
        }
        private static func taken(_ file: WaitingFile, _ node: [String: Any]) -> [String: Any] {
            ["results": [["id": file.file.id, "status": "taken", "node": node]]]
        }

        /*
         * Asked for one folder, the server answers with another this phone can open too. Fails if that one is taken for it: the
         * files would go there, to whoever can open it.
         */
        @Test func anotherFolderThanTheOneAskedForIsNone() async throws {
            let family = try FamilyFixture()
            let server = try index.server(family)
            let (inbox, taxes) = (try folder("Inbox", family), try folder("Taxes", family))
            server.put(inbox, taxes)
            let phone = try await index.indexed(family, server)
            defer { phone.done() }
            #expect(try await phone.vault.folderForSent(taxes.id, in: family.personal).folder.id == taxes.id)
            server.keptRoute = { [unowned server] _, rest, _, _ in rest == ["nodes", taxes.id, "children"] ? server.listing(inbox.id, in: family.personal) : nil }
            await #expect(throws: DriveAPIError.self) { _ = try await phone.vault.folderForSent(taxes.id, in: family.personal) }
        }

        /*
         * Another folder is chosen while the request waits for a family's guard to be stored, the last thing anything waits for
         * before it goes. Fails if where it goes, or whether it may be deleted, was asked before that wait only.
         */
        @Test(.timeLimit(.minutes(1))) func whatIsSaidWhileTheRequestWaitsCounts() async throws {
            let family = try FamilyFixture()
            let server = try index.server(family)
            let inbox = try folder("Inbox", family)
            server.put(inbox)
            let phone = try await index.indexed(family, server)
            defer { phone.done() }
            let vault = phone.vault, meant = Meant()
            let still: @Sendable () async throws -> Void = { if !meant.still { throw DriveAPIError.stale("This changed meanwhile. Try again.") } }
            func asked() -> Int { server.lock.withLock { server.bodies.filter { $0.path.contains("/add-links/") }.count } }

            let mine = try sent(in: family.personal), theirs = try sent(in: family.workspaceId)
            await vault.proved(mine)
            await vault.setBeforeGate { _ in meant.still = false }
            await #expect(throws: (any Error).self) { _ = try await vault.takeIn([(mine, "Lease.pdf")], into: inbox, audience: [], beforeSend: still) }
            meant.still = true
            await vault.setBeforeGate { [groupId = family.groupId] _ in
                let debt = await vault.oweFamilyGuard(groupId)
                Task {
                    try await Task.sleep(for: .milliseconds(100))
                    meant.still = false
                    await vault.familyGuardKept(debt)
                }
            }
            await #expect(throws: (any Error).self) { try await vault.deleteWaiting(theirs, beforeSend: still) }
            #expect(asked() == 0)
            // With nothing said meanwhile both are asked for.
            meant.still = true
            await vault.setBeforeGate(nil)
            _ = try? await vault.takeIn([(mine, "Lease.pdf")], into: inbox, audience: [], beforeSend: still)
            try? await vault.deleteWaiting(theirs, beforeSend: still)
            #expect(asked() == 2)
        }

        private final class Meant: @unchecked Sendable {
            private let lock = NSLock()
            private var value = true
            var still: Bool {
                get { lock.withLock { value } }
                set { lock.withLock { value = newValue } }
            }
        }
    }
}
