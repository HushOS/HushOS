import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * A family folder's tag list (docs/folder-capabilities.md, Tags): one list per family folder, shared with the
 * family, sealed under the folder's area key, read and written through the area ledger and the family's write
 * gate. Against the stub of the group and Drive routes, with member lists and keys the core makes. Each fails on
 * its defect: a list sealed under the personal key (another member can't read it), a write a read-only folder
 * sends, a list that stops opening after a key change, or one under a replaced key taken as current.
 */
extension OnFakeDrive {
    @Suite struct FamilyTagsTests {
        private static let kind = "tags"

        /* A tag list as another member's client writes it: sealed under the area key `key` at `version`. */
        private func sealed(_ json: String, _ family: FamilyFixture, key: Data, version: Int) throws -> Data {
            try documentSeal(ctx: DocumentContext(workspaceId: family.workspaceId, kind: Self.kind, version: UInt64(version)), workspaceKey: key, json: json)
        }

        /* The list as the server holds it, opened as another member's client opens it, under `key`. */
        private func stored(_ server: FamilyServer, _ family: FamilyFixture, key: Data) throws -> TagRegistry {
            let held = try #require(server.document(family.workspaceId, Self.kind))
            let json = try documentOpen(ctx: DocumentContext(workspaceId: family.workspaceId, kind: Self.kind, version: UInt64(held.version)),
                                        workspaceKey: key, envelope: try base64urlDecode(value: held.envelope))
            return try TagRegistry(json: Data(json.utf8))
        }

        private func list(_ tags: [(id: String, name: String)], items: [String: [String]]) -> String {
            let entries = tags.map { "{\"id\":\"\($0.id)\",\"name\":\"\($0.name)\",\"colour\":\"#70adfb\"}" }.joined(separator: ",")
            let members = items.map { "\"\($0.key)\":[\($0.value.map { "\"\($0)\"" }.joined(separator: ","))]" }.joined(separator: ",")
            return "{\"version\":2,\"tags\":[\(entries)],\"items\":{\(members)}}"
        }

        /*
         * The creator tags the family's file (their client seals the folder's list under its area key); the member's
         * phone reads that tag on the file. The member then adds a tag while the creator saves another first: the
         * member's save is stale, reads the creator's list again and keeps both, and the list it writes opens under
         * the area key, as the creator's client opens it, and never under the member's own key. My files' list is
         * left alone. Fails if the phone reads or writes a family folder's list with the personal key, writes it into
         * My files' list, or drops another member's tag on a stale save.
         */
        @Test func aTagOneMemberAddsIsReadByAnotherAndTheirsSurvivesASaveRace() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let beach = UUID().uuidString.lowercased()
            server.storeDocument(family.workspaceId, Self.kind, version: 1,
                                 envelope: try sealed(list([(beach, "Beach")], items: [beach: [family.fileId]]), family, key: family.areaKey, version: 1))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }

            let read = try await phone.vault.tags(in: family.workspaceId)
            #expect(read.version == 1)
            #expect(read.registry.tags(of: family.fileId).map(\.name) == ["Beach"])

            // The creator adds "Summer" while the member's save is on its way.
            let summer = UUID().uuidString.lowercased()
            let creatorsList = list([(beach, "Beach"), (summer, "Summer")], items: [beach: [family.fileId], summer: [family.fileId]])
            let creatorsEnvelope = try sealed(creatorsList, family, key: family.areaKey, version: 2)
            server.beforeDocumentPut = { server.storeDocument(family.workspaceId, Self.kind, version: 2, envelope: creatorsEnvelope) }
            let fileId = family.fileId
            _ = try await phone.vault.saveTags(in: family.workspaceId) { registry in
                let recipes = try registry.add(name: "Recipes")
                try registry.assign(fileId, tagIds: registry.tags(of: fileId).map(\.id) + [recipes.id])
            }

            let written = try #require(server.document(family.workspaceId, Self.kind))
            #expect(written.version == 3)
            let theirs = try stored(server, family, key: family.areaKey)
            #expect(Set(theirs.tags(of: family.fileId).map(\.name)) == ["Beach", "Summer", "Recipes"])
            #expect(throws: (any Error).self) {
                _ = try documentOpen(ctx: DocumentContext(workspaceId: family.workspaceId, kind: Self.kind, version: 3), workspaceKey: family.personalKey,
                                     envelope: try base64urlDecode(value: written.envelope))
            }
            #expect(server.document(family.personal, Self.kind) == nil)
        }

        /*
         * The server serves the folder's top folder under a key its member list never committed to: the folder is read
         * only on this phone. Its tags still read, but a tag write is refused before anything is asked of the server,
         * not even the list read again. Fails if a tag save skips the family's write gate (the server's own check would
         * still refuse it, but the request, and the seal under an unchecked key, would have gone).
         */
        @Test func aReadOnlyFamilyFolderRefusesATagWriteBeforeAnyRequest() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let beach = UUID().uuidString.lowercased()
            server.storeDocument(family.workspaceId, Self.kind, version: 1,
                                 envelope: try sealed(list([(beach, "Beach")], items: [beach: [family.fileId]]), family, key: family.areaKey, version: 1))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)

            let planted = try FamilyFixture.node(id: family.rootId, in: family.workspaceId, parent: nil, parentKey: family.areaKey, key: try randomBytes(length: 32),
                                                 kind: .folder, name: "Photos", writer: family.creator, keyEpoch: 9)
            server.put(planted)
            guard case .accepted(let view) = await phone.sync.sync(family.summary) else { Issue.record("not accepted again"); return }
            #expect(view.areas.first?.write == .readOnly)

            server.clearRequests()
            let before = server.traffic.count
            await #expect(throws: (any Error).self) {
                _ = try await phone.vault.saveTags(in: family.workspaceId) { registry in _ = try registry.add(name: "Recipes") }
            }
            #expect(server.traffic.count == before)
            #expect(server.document(family.workspaceId, Self.kind)?.version == 1)
        }

        /*
         * A key change (a removal re-keys the folder at area version 2) seals the folder's list again under the new key
         * with the member list. After the member's phone checks the family again the list opens under the new key, a
         * save seals it under the new key, and a list the server serves under the replaced key (what a removed member
         * could have written) is refused, not read. Fails if the phone opens the list under any key it holds rather than
         * the folder's current one, or seals under the old one.
         */
        @Test func afterAKeyChangeTheResealedListOpensAndOneUnderTheOldKeyIsRefused() async throws {
            let family = try FamilyFixture()
            let rotation = try FamilyRotation(family)
            let server = family.server(chain: [family.r1, family.r2, rotation.r3], pin: try family.pin(through: [family.r1, family.r2]))
            server.areaVersion = 2
            server.areaGrant = (3, rosterDigest(statement: rotation.r3.statement), rotation.grant)
            server.put(rotation.root)
            let beach = UUID().uuidString.lowercased()
            let original = list([(beach, "Beach")], items: [beach: [family.fileId]])
            // Version 1 under the old key, then the key change's re-seal one version up under the new one.
            server.storeDocument(family.workspaceId, Self.kind, version: 2, envelope: try sealed(original, family, key: rotation.areaKey, version: 2))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted(let view) = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(view.areas.first?.write == .writable)

            #expect(try await phone.vault.tags(in: family.workspaceId).registry.tags.map(\.name) == ["Beach"])
            _ = try await phone.vault.saveTags(in: family.workspaceId) { registry in _ = try registry.add(name: "Recipes") }
            #expect(try stored(server, family, key: rotation.areaKey).tags.map(\.name) == ["Beach", "Recipes"])
            #expect(throws: (any Error).self) { _ = try stored(server, family, key: family.areaKey) }

            // The server hands back a list under the replaced key: refused, never shown as the family's.
            server.storeDocument(family.workspaceId, Self.kind, version: 4, envelope: try sealed(original, family, key: family.areaKey, version: 4))
            await #expect(throws: (any Error).self) { _ = try await phone.vault.tags(in: family.workspaceId) }
        }

        /*
         * The key change lands while the member's phone still holds the old key: its save is stale (the re-seal moved
         * the list a version up), the list read again doesn't open under the key it holds, so the phone checks the
         * family again (the new key) and saves once more, under the new key, keeping the re-sealed tag. Fails if a save
         * that met a key change fails instead of waiting it out, or lands under the replaced key.
         */
        @Test func aSaveThatMeetsAKeyChangeChecksTheFamilyAgainAndSavesUnderTheNewKey() async throws {
            let family = try FamilyFixture()
            let rotation = try FamilyRotation(family)
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let beach = UUID().uuidString.lowercased()
            let original = list([(beach, "Beach")], items: [beach: [family.fileId]])
            server.storeDocument(family.workspaceId, Self.kind, version: 1, envelope: try sealed(original, family, key: family.areaKey, version: 1))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(try await phone.vault.tags(in: family.workspaceId).registry.tags.map(\.name) == ["Beach"])

            // A manager removes someone meanwhile: the member list, the folder's key and the list move on together.
            let resealed = try sealed(original, family, key: rotation.areaKey, version: 2)
            server.beforeDocumentPut = {
                server.serve(chain: [family.r1, family.r2, rotation.r3])
                server.areaVersion = 2
                server.areaGrant = (3, rosterDigest(statement: rotation.r3.statement), rotation.grant)
                server.put(rotation.root)
                server.storeDocument(family.workspaceId, Self.kind, version: 2, envelope: resealed)
            }
            _ = try await phone.vault.saveTags(in: family.workspaceId) { registry in _ = try registry.add(name: "Recipes") }

            #expect(server.document(family.workspaceId, Self.kind)?.version == 3)
            #expect(try stored(server, family, key: rotation.areaKey).tags.map(\.name) == ["Beach", "Recipes"])
        }

        /*
         * The folder had no tag list when a removal changed its key: nothing was re-sealed, so the list's version is
         * still 0. The member's phone still holds only the old key and makes the first list: the server refuses it
         * (sealed under a key version that isn't the folder's current one, 409 key-changed), the phone checks the
         * family again and makes it once more, under the new key. Fails if the phone sends no key version, or doesn't
         * wait out the refusal: the list would be lost, or (on a server that took it) unreadable to the family.
         */
        @Test func aFirstListUnderAReplacedKeyIsRefusedThenMadeUnderTheNewKey() async throws {
            let family = try FamilyFixture()
            let rotation = try FamilyRotation(family)
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(try await phone.vault.tags(in: family.workspaceId).version == 0)

            server.beforeDocumentPut = {
                server.serve(chain: [family.r1, family.r2, rotation.r3])
                server.areaVersion = 2
                server.areaGrant = (3, rosterDigest(statement: rotation.r3.statement), rotation.grant)
                server.put(rotation.root)
            }
            _ = try await phone.vault.saveTags(in: family.workspaceId) { registry in _ = try registry.add(name: "Recipes") }

            let refused = server.traffic.filter { $0.method == "PUT" && $0.url.contains("/documents/") }
            #expect(refused.count == 2)
            #expect(server.document(family.workspaceId, Self.kind)?.version == 1)
            #expect(try stored(server, family, key: rotation.areaKey).tags.map(\.name) == ["Recipes"])
        }

        /*
         * A tag on three files beside each other in the family's top folder. One was trashed on another device (its row
         * came back with trashedAt); the other two were dropped to be read again. Looking the tag up lists their folder
         * once, not once per file, and leaves the trashed one out. Fails if a trashed row counts, or if each file under
         * the same folder lists it again.
         */
        @Test func aTagsFilesListTheirFolderOnceAndLeaveATrashedOneOut() async throws {
            let family = try FamilyFixture()
            let second = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: family.rootId,
                                                parentKey: family.rootKey, key: try randomBytes(length: 32), kind: .file, name: "Menu.txt", writer: family.creator)
            let third = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: family.rootId,
                                               parentKey: family.rootKey, key: try randomBytes(length: 32), kind: .file, name: "Old.txt", writer: family.creator)
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            server.put(second, third)
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(try await phone.vault.children(of: family.rootId, in: family.workspaceId).count == 3)

            // The row as the feed brings it back from another device's trash: the same record, with trashedAt.
            var fields = try #require(try JSONSerialization.jsonObject(with: try JSONEncoder().encode(third)) as? [String: Any])
            fields["trashedAt"] = "2026-12-01T09:00:00.000Z"
            let trashed = try JSONDecoder().decode(NodeView.self, from: try JSONSerialization.data(withJSONObject: fields))
            #expect(trashed.trashedAt != nil)
            server.put(trashed)
            await phone.vault.forget(third.id)
            _ = try await phone.vault.open(trashed)
            await phone.vault.forget(family.fileId)
            await phone.vault.forget(second.id)

            let before = server.traffic.count
            let found = await phone.vault.familyItems([family.fileId, second.id, third.id], in: family.workspaceId, rootId: family.rootId)
            #expect(Set(found.map(\.id)) == [family.fileId, second.id])
            let listings = server.traffic.dropFirst(before).filter { $0.method == "GET" && $0.url.contains("/children") }
            #expect(listings.count == 1)
        }

        /*
         * My files' list is on its way when the account signs out (its session ended, then the mirror emptied): it isn't kept.
         * Fails if the sealed list is back on a phone the account left.
         */
        @Test func aListThatLandsAfterASignOutIsNotKept() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let (file, account) = (CatalogueFeedTests.newMirror(), CopyEpoch())
            let phone = try await family.phone(server, account: account)
            defer { phone.done() }
            let vault = phone.vault
            await vault.useMirror(try #require(Mirror(url: file)), page: 2)
            _ = try await vault.saveTags { registry in _ = try registry.add(name: "Beach") }
            _ = try await vault.tags()
            let mirror = try #require(Mirror(url: file))
            #expect(mirror.document("tags:\(family.personal)") != nil)

            server.lock.withLock { server.holds = { $0.httpMethod == "GET" && $0.url?.path.hasSuffix("/documents/tags") == true } }
            let late = Task { try await vault.tags() }
            #expect(await server.arrived())
            TemporaryCopies.endAccount(account)
            mirror.wipe()
            server.heldRelease.signal()
            _ = await late.result
            #expect(mirror.document("tags:\(family.personal)") == nil)
        }

        /* My files' list and a family folder's are two lists: the same name in each is two tags, and a save to one leaves the other. */
        @Test func myFilesAndAFamilyFolderKeepSeparateLists() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }

            let mine = try await phone.vault.saveTags { registry in _ = try registry.add(name: "Beach") }.registry
            let theirs = try await phone.vault.saveTags(in: family.workspaceId) { registry in _ = try registry.add(name: "Beach") }.registry
            #expect(mine.tags.count == 1 && theirs.tags.count == 1)
            #expect(mine.tags.first?.id != theirs.tags.first?.id)
            #expect(try await phone.vault.tags().registry.tags.map(\.id) == mine.tags.map(\.id))
            #expect(try await phone.vault.tags(in: family.workspaceId).registry.tags.map(\.id) == theirs.tags.map(\.id))
            // My files' list is under the personal key, as before.
            let personal = try #require(server.document(family.personal, Self.kind))
            _ = try documentOpen(ctx: DocumentContext(workspaceId: family.personal, kind: Self.kind, version: UInt64(personal.version)),
                                 workspaceKey: family.personalKey, envelope: try base64urlDecode(value: personal.envelope))
        }
    }
}
