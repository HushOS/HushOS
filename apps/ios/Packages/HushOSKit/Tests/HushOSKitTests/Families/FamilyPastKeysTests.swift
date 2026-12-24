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
                b.under.shelf.past = past
                past.names[b.family.photo.currentVersion!.id] = PastShelf.Name(keyId: keyId(try #require(server.keyOf(b.family.photo.id))), epoch: b.family.photo.keyEpoch)
            }
            server.keptRoute = { [unowned server] method, rest, sent, query in
                if method == "GET", rest.count == 3, rest[0] == "nodes", rest[2] == "history" {
                    return server.lock.withLock {
                        guard let node = server.tree[rest[1]] else { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
                        let page = try? past.page(node, after: query.first { $0.name == "after" }?.value) { try JSONSerialization.jsonObject(with: JSONEncoder().encode($0)) }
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
         * Somebody's batch ended a key without its entry, under a list nobody signed: a manager's phone puts the key in, signs a list of
         * what it found, says so, and has nothing left to compare. Fails if what is served of the past doesn't reach the comparison, if
         * the change goes out without it, or if the confirm doesn't say that past keys were compared.
         */
        @Test func aListNobodySignedIsMadeAgainByAManagersPhone() async throws {
            let b = try await bench()
            let id = b.family.photo.id
            let content = try content(b)
            let old = try save(b)
            let ended = keyId(try #require(b.server.lock.withLock { b.server.keyOf(id) }))
            try kit.batch(b.under, id)
            try b.server.lock.withLock {
                b.past.closedUnsigned(try #require(b.server.tree[id]), ended, by: b.family.creator.userId, now: keyId(try #require(b.server.keyOf(id))))
            }
            let restored = await kit.look(b.under)
            #expect(restored.map(\.ref.nodeId) == [id] && b.under.shelf.isEmpty)
            #expect(b.under.shelf.asked("change").count == 1)
            let entry = try #require(b.past.entries[id]?.first)
            #expect(entry.keyId == ended && entry.envelope != nil && entry.signer == b.family.member.userId)
            let read = try await firstReads(b, old, content)
            #expect(read.listed == .listed && read.confirmed)
            #expect(await kit.look(b.under).isEmpty && b.under.shelf.asked("change").count == 1)
        }
    }
}
