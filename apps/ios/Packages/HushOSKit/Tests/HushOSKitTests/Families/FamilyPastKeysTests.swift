import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Earlier versions of a family's file through a key change of this phone's, and what a manager's phone puts right of its past keys
 * after somebody else's (Vault+Replaced), with the real core.
 */
extension OnFakeDrive {
    @Suite struct FamilyPastKeysTests {
        struct Bench {
            let under: ReplacedFamilyTests.Bench
            let past = PastShelf()
            var family: FamilyFixture { under.family }
            var server: FamilyServer { under.server }
            var ref: NodeRef { NodeRef(workspaceId: family.workspaceId, nodeId: family.photo.id) }
        }
        private let kit = ReplacedFamilyTests()

        private func keyId(_ key: Data) -> String { base64urlEncode(bytes: try! historyKeyId(key: key)) }

        /* The photo with its first version under a key by name, and the server serving its history. */
        private func bench() async throws -> Bench {
            let b = Bench(under: try await kit.bench())
            let (server, past, route) = (b.server, b.past, b.server.keptRoute)
            try server.lock.withLock {
                server.rotations.past = past
                // A restore reads it before it is given up.
                server.rotations.feedBySequence = true
                b.under.shelf.past = past
                past.names[b.family.photo.currentVersion!.id] = PastShelf.Name(keyId: keyId(try #require(server.keyOf(b.family.photo.id))), epoch: b.family.photo.keyEpoch)
            }
            server.keptRoute = { [unowned server] method, rest, sent, query in
                if method == "GET", rest.count == 3, rest[0] == "nodes", rest[2] == "history" {
                    return server.lock.withLock {
                        guard let node = server.tree[rest[1]] else { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
                        let page = try? past.page(node, after: query.first { $0.name == "after" }?.value, listsOnce: query.contains { $0.name == "lists" && $0.value == "once" }) { try JSONSerialization.jsonObject(with: JSONEncoder().encode($0)) }
                        return page.map { (200, $0) } ?? (500, ["message": "Unreadable"])
                    }
                }
                return route?(method, rest, sent, query)
            }
            return b
        }

        /* The creator's device saves a new version of the photo: its content key, and the version before it. */
        private func save(_ b: Bench) throws -> VersionView {
            try b.server.lock.withLock {
                let (id, ws) = (b.family.photo.id, b.family.workspaceId)
                let (node, key) = (try #require(b.server.tree[id]), try #require(b.server.keyOf(id)))
                let old = try #require(node.currentVersion)
                let (versionId, objectId) = (UUID().uuidString.lowercased(), UUID().uuidString.lowercased())
                let sealed = try versionSeal(ctx: VersionContext(workspaceId: ws, nodeId: id, versionId: versionId, objectId: objectId), nodeKey: key,
                                             contentKey: try randomBytes(length: 32), plaintextSize: 11, thumbnailBytes: 0)
                let signature = try versionSign(
                    signingSeed: b.family.creator.keys.signingSeed,
                    statement: VersionStatement(workspaceId: ws, nodeId: id, versionId: versionId, objectId: objectId, contentSuite: old.contentSuite), contentKeyEnvelope: sealed.envelope)
                let version = VersionView(id: versionId, objectId: objectId, contentKeyEnvelope: base64urlEncode(bytes: sealed.envelope), status: "ready", contentSuite: old.contentSuite,
                                          chunkCount: 1, contentNonce: old.contentNonce, plaintextSize: nil, ciphertextSize: nil, readyAt: nil,
                                          signer: Signer(id: b.family.creator.userId), signature: base64urlEncode(bytes: signature))
                b.past.earlier[id, default: []].insert(old, at: 0)
                b.past.names[versionId] = PastShelf.Name(keyId: keyId(key), epoch: node.keyEpoch)
                try b.server.change(id) { $0["currentVersion"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(version)) }
                return old
            }
        }

        /* This account's phone, just opened: it holds no key but those the server's rows open. */
        private func fresh(_ b: Bench) async throws -> (phone: FamilyFixture.Phone, file: Opened) {
            let phone = try await b.family.phone(b.server)
            guard case .accepted = await phone.sync.sync(b.family.summary) else { throw FamilyFailure(message: "not accepted") }
            _ = try await phone.vault.children(of: b.family.rootId)
            _ = try await phone.vault.children(of: b.family.docs.id)
            return (phone, try #require(await phone.vault.item(b.ref)))
        }

        /* The first version opens to its own content key on a phone that never had its key, and how it reads there. */
        private func firstReads(_ b: Bench, _ old: VersionView, _ content: Data) async throws -> VersionRead {
            let (phone, file) = try await fresh(b)
            defer { phone.done() }
            let listed = try #require(try await phone.vault.versions(of: b.ref).first { $0.id == old.id })
            #expect(try await phone.vault.openVersion(file, version: listed).content.key == content)
            return try #require(try await phone.vault.read([listed], of: file).first)
        }

        private func content(_ b: Bench) throws -> Data {
            try b.server.lock.withLock {
                let (id, version) = (b.family.photo.id, try #require(b.server.tree[b.family.photo.id]?.currentVersion))
                return try versionOpen(ctx: VersionContext(workspaceId: b.family.workspaceId, nodeId: id, versionId: version.id, objectId: version.objectId), suite: version.contentSuite,
                                       nodeKey: try #require(b.server.keyOf(id)), envelope: try base64urlDecode(value: version.contentKeyEnvelope), rowSize: nil).key
            }
        }

        /*
         * Fails if the walk sends no past keys, doesn't say who may close one, or if a reader asks the version's own signature alone.
         */
        @Test func anEarlierVersionReadsAfterAKeyChange() async throws {
            let b = try await bench()
            let content = try content(b)
            let old = try save(b)
            let (phone, _) = try await fresh(b)
            defer { phone.done() }
            try b.server.replaceKeys(target: 100)
            let target = try await FamilyWalkTests.dueWalk(phone, b.family)
            #expect(try await phone.sync.walk(b.family.groupId, target) == .walked())
            #expect(b.past.rings.count == 1)
            let read = try await firstReads(b, old, content)
            #expect(read.listed == .listed && read.confirmed && read.restoreAs == .verified)
        }

        /*
         * While a tool saves the file, a member's move gives it another key at the same epoch, so the row that answers the save isn't
         * the key's this phone has. Fails if a restore goes by that key: the version it makes would open for nobody.
         */
        @Test func aRestoreNeverGoesUnderAKeyTheRowDoesntHold() async throws {
            let b = try await bench()
            try photoInDocs(b)
            let old = try save(b)
            let (server, family, id) = (b.server, b.family, b.family.photo.id)
            let (phone, file) = try await fresh(b)
            defer { phone.done() }
            let other = try randomBytes(length: 32)
            let (moved, sent) = (Flag(), Flag())
            let route = server.keptRoute
            server.keptRoute = { [unowned server] method, rest, body, query in
                if rest.last == "restore" { sent.set = true }
                if rest.last == "complete", !moved.set {
                    moved.set = true
                    server.lock.withLock {
                        let wrap = try! nodeWrap(ctx: NodeKeyContext(workspaceId: family.workspaceId, nodeId: id, parentId: family.docs.id, parentKeyEpoch: family.docs.keyEpoch,
                                                                     keyEpoch: server.tree[id]!.keyEpoch), parentKey: family.docsKey, nodeKey: other)
                        server.change(id) { $0["keyEnvelope"] = base64urlEncode(bytes: wrap) }
                    }
                }
                return route?(method, rest, body, query)
            }
            _ = try await phone.vault.uploadResult(Data("saved".utf8), name: file.name, mime: nil, in: family.docs.id, replacing: file, startedFrom: file.node.currentVersion?.id,
                                                   signing: (.own, .own))
            #expect(moved.set)
            let from = try #require(try await phone.vault.versions(of: b.ref).first { $0.id == old.id })
            #expect(await phone.vault.item(b.ref)?.node.keyEnvelope == server.lock.withLock { server.tree[id]?.keyEnvelope })
            do {
                _ = try await phone.vault.restoreVersion(from, of: b.ref)
                Issue.record("restored under a key the row doesn't hold")
            } catch DriveAPIError.stale {}
            #expect(!sent.set)
        }

        /*
         * Somebody's batch ended a key without its entry, under a list nobody signed: a manager's phone puts the key in, signs a list of
         * what it found, says so, and has nothing left to compare. Fails if what is served of the past doesn't reach the comparison, if
         * the change goes out without it, or if the confirm doesn't say that past keys were compared.
         */
        @Test func aListNobodySignedIsMadeAgainByAManagersPhone() async throws {
            let b = try await bench()
            let id = b.family.photo.id
            let content = try content(b)
            let old = try save(b)
            let ended = try ended(b)
            let restored = await kit.look(b.under)
            #expect(restored.map(\.ref.nodeId) == [id] && b.under.shelf.isEmpty)
            #expect(b.under.shelf.asked("change").count == 1)
            let entry = try #require(b.past.entries[id]?.first)
            #expect(entry.keyId == ended && entry.envelope != nil && entry.signer == b.family.member.userId)
            let read = try await firstReads(b, old, content)
            #expect(read.listed == .listed && read.confirmed)
            #expect(await kit.look(b.under).isEmpty && b.under.shelf.asked("change").count == 1)
        }

        /* `who`'s batch ended the photo's key without its entry, under a list nobody signed: that key. */
        @discardableResult
        private func ended(_ b: Bench, by who: FamilyPerson? = nil) throws -> String {
            let id = b.family.photo.id
            let ended = keyId(try #require(b.server.lock.withLock { b.server.keyOf(id) }))
            try kit.batch(b.under, id, by: who)
            try b.server.lock.withLock {
                b.past.closedUnsigned(try #require(b.server.tree[id]), ended, by: (who ?? b.family.creator).userId, now: keyId(try #require(b.server.keyOf(id))))
            }
            return ended
        }

        /* The photo in a folder of the family's folder, with the key it had. */
        private func photoInDocs(_ b: Bench) throws {
            let (family, server) = (b.family, b.server)
            try server.lock.withLock {
                let photo = try #require(server.tree[family.photo.id])
                let envelope = try nodeWrap(ctx: NodeKeyContext(workspaceId: family.workspaceId, nodeId: photo.id, parentId: family.docs.id, parentKeyEpoch: family.docs.keyEpoch,
                                                                keyEpoch: photo.keyEpoch), parentKey: family.docsKey, nodeKey: try #require(server.keyOf(photo.id)))
                server.change(photo.id) { ($0["parentId"], $0["parentKeyEpoch"], $0["keyEnvelope"]) = (family.docs.id, family.docs.keyEpoch, base64urlEncode(bytes: envelope)) }
            }
        }

        private func accept(_ b: Bench, _ phone: FamilyFixture.Phone) async throws {
            guard case .accepted = await phone.sync.sync(b.family.summary) else { throw FamilyFailure(message: "not accepted") }
        }

        /*
         * An earlier version nothing opens: a member's phone sends the file with it, is refused, and leaves it to a manager's, whose
         * phone ends the change with the version taken along. Fails if the member is told to update the app, or if nobody is asked to look.
         */
        @Test func whatAMembersPhoneCantOpenIsLeftToAManagers() async throws {
            let b = try await bench()
            let id = b.family.photo.id
            let old = try save(b)
            let noise = base64urlEncode(bytes: try randomBytes(length: 84))
            b.server.lock.withLock {
                b.past.names[old.id] = nil
                b.past.earlier[id]![0] = VersionView(id: old.id, objectId: old.objectId, contentKeyEnvelope: noise, status: old.status, contentSuite: old.contentSuite,
                                                     chunkCount: old.chunkCount, contentNonce: old.contentNonce, plaintextSize: nil, ciphertextSize: nil, readyAt: nil,
                                                     signer: old.signer, signature: old.signature)
                b.server.rotations.holder = false
            }
            b.under.kept.notManager.set(true)
            let (member, _) = try await fresh(b)
            defer { member.done() }
            try b.server.replaceKeys()
            let target = try await FamilyWalkTests.dueWalk(member, b.family)
            do {
                _ = try await member.sync.walk(b.family.groupId, target)
                Issue.record("the change ended without a manager")
            } catch let stopped as WalkStopped { #expect(stopped != .outdated) }
            #expect(b.server.lock.withLock { b.server.rotations.batches.contains { $0.contains(id) } && b.server.rotations.looks > 0 && b.server.rotations.freezes.isEmpty })
            #expect(b.past.rings.isEmpty && member.vault.areaLedger.rotateDropAll(workspaceId: b.family.workspaceId) == 0)
            b.under.kept.notManager.set(false)
            b.server.lock.withLock { b.server.rotations.holder = true }
            let (manager, _) = try await fresh(b)
            defer { manager.done() }
            #expect(try await manager.sync.walk(b.family.groupId, target) == .walked())
            #expect(b.past.earlier[id]?.first?.unopened == true && b.server.node(id)?.keyEpoch == 100)
        }

        /* What was sent of a past nobody can read as one: the file waits, with the key it had. Fails if it is sent without its past. */
        @Test func aPastThatCantBeReadKeepsTheFileWaiting() async throws {
            let b = try await bench()
            let (id, had) = (b.family.photo.id, b.family.photo.keyEpoch)
            let old = try save(b)
            b.past.names[old.id] = PastShelf.Name(keyId: "x", epoch: had)
            let (phone, _) = try await fresh(b)
            defer { phone.done() }
            try b.server.replaceKeys()
            let target = try await FamilyWalkTests.dueWalk(phone, b.family)
            await #expect(throws: (any Error).self) { _ = try await phone.sync.walk(b.family.groupId, target) }
            let batches = b.server.lock.withLock { b.server.rotations.batches }
            #expect(b.server.node(id)?.keyEpoch == had && !batches.isEmpty && !batches.contains { $0.contains(id) })
        }

        /*
         * The server doesn't take the list made anew, with the file as it was: its keys change without it, and what waits is there for the
         * next look. Fails if the same is sent again and again.
         */
        @Test func aListThatIsntTakenHoldsNoChangeUp() async throws {
            let b = try await bench()
            let id = b.family.photo.id
            _ = try save(b)
            try ended(b)
            let had = b.server.node(id)?.keyEpoch
            b.server.lock.withLock { b.server.rotations.refusesBack = "stale" }
            #expect(await kit.look(b.under).isEmpty)
            #expect(b.server.lock.withLock { b.server.rotations.refusedBack } == 1)
            #expect(b.server.node(id)?.keyEpoch != had && !b.under.shelf.isEmpty)
            b.server.lock.withLock { b.server.rotations.refusesBack = nil }
            #expect(await kit.look(b.under).map(\.ref.nodeId) == [id] && b.under.shelf.isEmpty)
        }

        /*
         * In the change that runs, a member's device gave the folder a key that opens for nobody and the file one under it, and ended the
         * file's own: the file gets another from the key it had then, and that key ends anew, under this phone's list. Fails if the
         * change doesn't say that it goes from before: the list of that batch would stay.
         */
        @Test func aFileGivenAnotherKeyEndsTheOneBeforeAnew() async throws {
            let b = try await bench()
            let (family, server, id) = (b.family, b.server, b.family.photo.id)
            try photoInDocs(b)
            let content = try content(b)
            let old = try save(b)
            let ended = keyId(try #require(server.lock.withLock { server.keyOf(id) }))
            let (phone, _) = try await fresh(b)
            defer { phone.done() }
            try server.replaceKeys()
            // The other file there wasn't reached by that device: what says that the folder's key opens for nobody.
            for item in [family.docs.id, id] { server.rekeyedElsewhere(family.rootId, item, member: true) }
            let dead = base64urlEncode(bytes: try randomBytes(length: 72))
            try server.lock.withLock {
                b.past.closedUnsigned(try #require(server.tree[id]), ended, by: family.creator.userId, now: keyId(try #require(server.keyOf(id))))
                server.change(family.docs.id) { $0["keyEnvelope"] = dead }
            }
            let target = try await FamilyWalkTests.dueWalk(phone, family)
            #expect(try await phone.sync.walk(family.groupId, target) == .walked())
            #expect(server.lock.withLock { server.rotations.freezes.isEmpty })
            #expect(b.past.rings.last?["fromBefore"] as? Bool == true)
            #expect(b.past.entries[id]?.first { $0.keyId == ended }?.signer == family.member.userId)
            let read = try await firstReads(b, old, content)
            #expect(read.listed == .listed && read.confirmed)
        }

        /*
         * A version an earlier change sealed again, whose key has ended since: its record is checked at the epoch it was sealed at. Fails
         * if that epoch isn't passed on: the version's writer would be lost.
         */
        @Test func aVersionSealedAgainBeforeItsKeyEndedKeepsItsWriter() async throws {
            let b = try await bench()
            let id = b.family.photo.id
            let content = try content(b)
            // Another key was put in the place of the file's own: this phone gives it a new one, on a server that keeps no past keys yet.
            b.server.lock.withLock { b.server.rotations.past = nil }
            try b.under.kept.moved(b.under.moves, id, under: nil)
            // The second finds nothing left to compare, and says so.
            for _ in 0 ..< 2 { _ = await b.under.kept.look(b.under.moves) }
            #expect(b.under.moves.shelf.isEmpty && b.server.node(id)?.currentVersion?.rekey != nil)
            try b.server.lock.withLock {
                b.server.rotations.past = b.past
                b.past.names[b.family.photo.currentVersion!.id] = PastShelf.Name(keyId: keyId(try #require(b.server.keyOf(id))), epoch: try #require(b.server.tree[id]).keyEpoch)
            }
            let old = try save(b)
            let (phone, _) = try await fresh(b)
            defer { phone.done() }
            try b.server.replaceKeys(target: 400)
            let target = try await FamilyWalkTests.dueWalk(phone, b.family)
            #expect(try await phone.sync.walk(b.family.groupId, target) == .walked())
            let read = try await firstReads(b, old, content)
            #expect(read.listed == .listed && read.confirmed && read.restoreAs == .verified)
        }

        /*
         * What the versions list shows of a family's file: each version judged as its key's list has it. Fails if one that was sealed
         * again after its key ended passes for its writer's.
         */
        @Test func aVersionThatIsntOnItsListCouldntBeChecked() async throws {
            let b = try await bench()
            let old = try save(b)
            let ended = try #require(b.server.lock.withLock { b.server.keyOf(b.family.photo.id) })
            let (phone, _) = try await fresh(b)
            defer { phone.done() }
            try b.server.replaceKeys(target: 100)
            let target = try await FamilyWalkTests.dueWalk(phone, b.family)
            #expect(try await phone.sync.walk(b.family.groupId, target) == .walked())
            func marks() async throws -> [String?] {
                let (reader, _) = try await fresh(b)
                defer { reader.done() }
                let shown = try await reader.vault.shownVersions(of: b.ref)
                #expect(shown.sizes.count == 2)
                return await reader.sync.verdicts(of: shown.versions, in: shown.item.node, groupId: b.family.groupId).map { $0.mark?.label }
            }
            #expect(try await marks() == [nil, nil])
            // One read before the file's key was known says nothing, whoever signed it.
            let (early, _) = try await fresh(b)
            defer { early.done() }
            var before = try await early.vault.shownVersions(of: b.ref)
            for at in before.versions.indices { before.versions[at].unsure = true }
            #expect(await early.sync.verdicts(of: before.versions, in: before.item.node, groupId: b.family.groupId).allSatisfy { $0.mark?.label == FamilyVerdict.unchecked.mark?.label })
            let at = VersionContext(workspaceId: b.family.workspaceId, nodeId: b.family.photo.id, versionId: old.id, objectId: old.objectId)
            let content = try versionOpen(ctx: at, suite: old.contentSuite, nodeKey: ended, envelope: try base64urlDecode(value: old.contentKeyEnvelope), rowSize: nil)
            let again = try versionReseal(ctx: at, suite: old.contentSuite, nodeKey: ended, content: content)
            let signature = try versionSign(signingSeed: b.family.creator.keys.signingSeed, statement: VersionStatement(
                workspaceId: b.family.workspaceId, nodeId: b.family.photo.id, versionId: old.id, objectId: old.objectId, contentSuite: old.contentSuite), contentKeyEnvelope: again)
            b.server.lock.withLock {
                b.past.earlier[b.family.photo.id] = [VersionView(
                    id: old.id, objectId: old.objectId, contentKeyEnvelope: base64urlEncode(bytes: again), status: old.status, contentSuite: old.contentSuite,
                    chunkCount: old.chunkCount, contentNonce: old.contentNonce, plaintextSize: nil, ciphertextSize: nil, readyAt: nil,
                    signer: Signer(id: b.family.creator.userId), signature: base64urlEncode(bytes: signature))]
            }
            #expect(try await marks() == [nil, "Couldn’t check"])
        }

        /*
         * A list that can't be read, said to be by somebody whose keys this phone wasn't told: no word of theirs would make it one.
         * Fails if a version under it waits for them, as one whose list can be read does.
         */
        @Test func aListThatCantBeReadWaitsForNobody() async throws {
            let b = try await bench()
            let old = try save(b)
            let (phone, _) = try await fresh(b)
            defer { phone.done() }
            try b.server.replaceKeys(target: 100)
            let target = try await FamilyWalkTests.dueWalk(phone, b.family)
            #expect(try await phone.sync.walk(b.family.groupId, target) == .walked())
            let ada = try await onLargeStack { try FamilyPerson() }
            try b.server.creatorLetsIn(ada, email: "ada@example.com", name: "Ada Holt")
            b.server.lock.withLock {
                b.server.memberRow = { served in if (served["userId"] as? String)?.lowercased() == ada.userId { served["identity"] = nil } }
                b.past.entries[b.family.photo.id]![0].signer = ada.userId
            }
            let (reader, file) = try await fresh(b)
            defer { reader.done() }
            let served = try #require(try await reader.vault.versions(of: b.ref).first { $0.id == old.id })
            let waits = try #require(try await reader.vault.read([served], of: file).first)
            #expect(waits.listed == .unchecked && waits.restoreAs == nil)
            var row = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(served)) as? [String: Any])
            var closed = try #require(row["pastKey"] as? [String: Any])
            closed["listed"] = "%"
            row["pastKey"] = closed
            let garbled = try JSONDecoder().decode(VersionListView.self, from: JSONSerialization.data(withJSONObject: row))
            let read = try #require(try await reader.vault.read([garbled], of: file).first)
            #expect(read.listed == .unlisted && read.restoreAs == .resealed)
        }

        /*
         * A key closed by somebody whose keys this phone wasn't told: the member list names them, and what the server says of who they are
         * has no keys. Nothing is written, restored, or asked for again until they are known; then their list is judged. Fails if they are
         * taken for nobody, if the look runs again and again meanwhile, or if knowing them doesn't bring it back.
         */
        @Test func aKeyClosedBySomebodyNotKnownYetWaitsForThem() async throws {
            let b = try await bench()
            let id = b.family.photo.id
            let old = try save(b)
            let ada = try await onLargeStack { try FamilyPerson() }
            try b.server.creatorLetsIn(ada, email: "ada@example.com", name: "Ada Holt")
            try ended(b, by: ada)
            b.server.lock.withLock { b.server.memberRow = { served in if (served["userId"] as? String)?.lowercased() == ada.userId { served["identity"] = nil } } }
            try await accept(b, b.under.phone)
            #expect(await kit.look(b.under).isEmpty)
            #expect(b.under.shelf.asked("page").count == 1)
            #expect(await kit.look(b.under).isEmpty)
            #expect(b.under.shelf.asked("page").count == 1 && b.under.shelf.asked("change").isEmpty && !b.under.shelf.isEmpty)
            let (reader, file) = try await fresh(b)
            defer { reader.done() }
            let from = try #require(try await reader.vault.versions(of: b.ref).first { $0.id == old.id })
            #expect(try await reader.vault.read([from], of: file).first?.restoreAs == nil)
            do {
                _ = try await reader.vault.restoreVersion(from, of: b.ref)
                Issue.record("restored without knowing who wrote it")
            } catch DriveAPIError.server(503, VersionWords.unsure) {}

            b.server.lock.withLock { b.server.memberRow = nil }
            try await accept(b, b.under.phone)
            #expect(await kit.look(b.under).map(\.ref.nodeId) == [id] && b.under.shelf.isEmpty)
        }

        /*
         * Somebody is let in while this phone's walk runs, and has closed a key of a file still to come: the walk goes by the member list
         * as it is at that batch. Fails if who may close a key is said once for the whole walk: the key would go on without its entry.
         */
        @Test func aWalkGoesByWhoIsAMemberWhenItGetsThere() async throws {
            let b = try await bench()
            let (family, server, id) = (b.family, b.server, b.family.photo.id)
            try photoInDocs(b)
            let ended = keyId(try #require(server.lock.withLock { server.keyOf(id) }))
            // Another key was put in the place of the file's own, and it was saved since: what is kept has the one that ended.
            let other = try randomBytes(length: 32)
            try b.under.kept.moved(b.under.moves, id, under: other)
            try b.under.kept.renamed(b.under.moves, id, to: "Beach.jpg", under: other)
            _ = try save(b)
            let ada = try await onLargeStack { try FamilyPerson() }
            try server.lock.withLock { b.past.closedUnsigned(try #require(server.tree[id]), ended, by: ada.userId, now: keyId(try #require(server.keyOf(id)))) }
            let (phone, _) = try await fresh(b)
            defer { phone.done() }
            try server.replaceKeys()
            let target = try await FamilyWalkTests.dueWalk(phone, family)
            server.lock.withLock { (server.rotations.rotationBatch, server.rotations.holdSendWith) = (1, family.docs.id) }
            async let end = phone.sync.walk(family.groupId, target)
            let rotations = server.rotations
            let arrived = await withCheckedContinuation { done in
                Thread.detachNewThread { done.resume(returning: rotations.arrived.wait(timeout: .now() + 30) == .success) }
            }
            #expect(arrived && !server.lock.withLock { server.rotations.batches.contains { $0.contains(id) } })
            try server.creatorLetsIn(ada, email: "ada@example.com", name: "Ada Holt")
            try await accept(b, phone)
            rotations.release.signal()
            #expect(try await end == .walked())
            #expect(b.past.entries[id]?.first { $0.keyId == ended }?.envelope != nil)
        }
    }
}
