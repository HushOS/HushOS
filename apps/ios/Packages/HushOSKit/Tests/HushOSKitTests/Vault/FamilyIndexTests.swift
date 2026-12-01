import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Family folders in search and Recent (Vault+FamilyIndex) against the family stub, with real member
 * lists the core signs: the member's phone builds its own catalogue, then indexes the family folder
 * from its change feed through the area ledger. Each test names the defect it fails on.
 */
extension OnFakeDrive {
    @Suite struct FamilyIndexTests {
        /* The member's phone with a mirror of its own, the family accepted, the own catalogue built and the family folder indexed. */
        func indexed(_ family: FamilyFixture, _ server: FamilyServer) async throws -> FamilyFixture.Phone {
            let phone = try await family.phone(server)
            let file = FileManager.default.temporaryDirectory.appendingPathComponent("mirror-\(UUID().uuidString).sqlite")
            await phone.vault.useMirror(try #require(Mirror(url: file)), page: 50)
            guard case .accepted = await phone.sync.sync(family.summary) else {
                phone.done()
                throw FamilyFailure(message: "the family wasn't accepted")
            }
            await phone.vault.buildCatalogue()
            #expect(await phone.vault.catalogueState == .ready)
            await phone.vault.indexFamilyAreas([family.workspaceId])
            return phone
        }

        func server(_ family: FamilyFixture) throws -> FamilyServer {
            family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
        }

        /* The same row as changed at `iso` (and, when given, at that place in the feed's change order). */
        func changed(_ node: NodeView, at iso: String, seq: Int? = nil) throws -> NodeView {
            var json = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(node)) as? [String: Any])
            json["updatedAt"] = iso
            if let seq { json["changeSeq"] = seq }
            return try JSONDecoder().decode(NodeView.self, from: JSONSerialization.data(withJSONObject: json))
        }

        /* A file in the member's own drive, at its top, with a version, changed at `iso`. */
        func ownFile(_ family: FamilyFixture, name: String, at iso: String, seq: Int? = nil) throws -> NodeView {
            let id = try newId(kind: .node, scopeId: family.personal).id
            let node = try FamilyFixture.node(id: id, in: family.personal, parent: family.personalRoot.id, parentKey: family.personalRootKey,
                                              key: try randomBytes(length: 32), kind: .file, name: name, writer: family.member)
            return try changed(node.with(version: family.photo.currentVersion), at: iso, seq: seq)
        }

        /*
         * The creator's file in the family folder is found by its name, from the family folder's index, beside the own
         * drive's files. Fails if search looks through the own catalogue alone.
         */
        @Test func aFamilyFileIsFoundBySearchByItsName() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            server.put(try ownFile(family, name: "Lease.pdf", at: "2026-11-01T10:00:00.000Z"))
            let phone = try await indexed(family, server)
            defer { phone.done() }

            let pool = await phone.vault.searchable()
            let hits = SearchHits.of(pool, query: "recipes")
            #expect(hits.map(\.name) == ["Recipes.txt"])
            #expect(hits.first?.node.workspaceId.lowercased() == family.workspaceId.lowercased())
            // The own drive is still searched, and a family folder's top is a place, not a result.
            #expect(SearchHits.of(pool, query: "lease").map(\.name) == ["Lease.pdf"])
            #expect(SearchHits.of(pool, query: "photos").isEmpty)
        }

        /*
         * A family file uploaded after an own one comes first in Recent, and both are listed: one walk over both trees.
         * Fails if Recent reads the own catalogue alone, or puts the family's rows after the own ones whatever their time.
         */
        @Test func recentListsAFamilyFileUploadedAfterAnOwnOneFirst() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            server.put(try ownFile(family, name: "Lease.pdf", at: "2026-11-01T10:00:00.000Z"))
            server.put(try changed(family.photo, at: "2026-11-02T10:00:00.000Z"))
            let phone = try await indexed(family, server)
            defer { phone.done() }

            let rows = try #require(await phone.vault.catalogueRecents()).rows
            #expect(rows.map(\.name) == ["Beach.jpg", "Lease.pdf"])

            // Then the own file changes again: it goes back ahead of the family's.
            // Last in the feed's change order: the stub pages its feed by position.
            server.put(try ownFile(family, name: "Budget.xlsx", at: "2026-11-03T10:00:00.000Z", seq: 50))
            _ = try await phone.vault.sync()
            await phone.vault.indexFamilyAreas([family.workspaceId])
            #expect(try #require(await phone.vault.catalogueRecents()).rows.map(\.name) == ["Budget.xlsx", "Beach.jpg", "Lease.pdf"])
        }

        /*
         * A hit two folders down in the family folder, in folders no screen ever listed, opens in its family folder: its
         * folder is the family folder's (listed there, holding the hit), and its row says so ("In Lindqvist family › Photos
         * › Docs › 2026"). Fails if a family hit's folder is looked for in the own drive, or the row names no family.
         */
        @Test func aHitOpensInItsFamilyFolder() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            let yearKey = try randomBytes(length: 32)
            let year = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: family.docs.id,
                                              parentKey: family.docsKey, key: yearKey, kind: .folder, name: "2026", writer: family.creator, parentKeyEpoch: 2)
            let tax = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: year.id,
                                             parentKey: yearKey, key: try randomBytes(length: 32), kind: .file, name: "Tax return.pdf", writer: family.creator)
            server.put(family.docs, year, tax)
            let phone = try await indexed(family, server)
            defer { phone.done() }

            let hit = try #require(SearchHits.of(await phone.vault.searchable(), query: "tax").first)
            #expect(hit.id == tax.id)
            let folder = try #require(hit.node.parentId)
            // The folder a pushed screen lists for the hit, by its id alone: the family folder's, never the own drive's.
            #expect(try await phone.vault.workspaceId(of: folder).lowercased() == family.workspaceId.lowercased())
            #expect(try await phone.vault.children(of: folder).map(\.id) == [tax.id])

            // Where the row says it is: the family, its folder, and the folders below it.
            let vault = phone.vault
            var names: [String: String] = [:]
            var parents: [String: String] = [:]
            for item in await vault.familyIndexed() {
                names[item.id] = item.name
                parents[item.id] = item.node.parentId
            }
            let line = HitPlace.line(of: hit, ownRoot: family.personalRoot.id, name: { names[$0] }, parent: { parents[$0] },
                                     familyRoot: { $0 == family.rootId ? ("Photos", "Lindqvist family") : nil })
            #expect(line == "In Lindqvist family › Photos › Docs › 2026")
        }
    }
}
