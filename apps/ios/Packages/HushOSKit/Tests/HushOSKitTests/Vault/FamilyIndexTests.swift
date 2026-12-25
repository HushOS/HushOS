import Foundation
import HushOSCore
import SQLite3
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
        func indexed(_ family: FamilyFixture, _ server: FamilyServer, file: URL = mirrorFile()) async throws -> FamilyFixture.Phone {
            // The crate takes a cursor for a change sequence, as the server's is.
            server.lock.withLock { server.rotations.feedBySequence = true }
            let phone = try await family.phone(server)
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

        static func mirrorFile() -> URL { FileManager.default.temporaryDirectory.appendingPathComponent("mirror-\(UUID().uuidString).sqlite") }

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

        /* A row as a changed or damaged client left it: newer, and its record doesn't open. */
        func unreadable(_ node: NodeView, parentId: String? = nil) -> NodeView {
            node.with(parentId: parentId, metadataVersion: node.metadataVersion + 1, metadataEnvelope: base64urlEncode(bytes: Data(repeating: 1, count: 60)))
        }

        /*
         * The photo's row is replaced by one that doesn't open here: what is held is its old name, in its old folder, so it is
         * neither found nor in Recent, and the poll says it changed. A folder that doesn't open hides only itself: what is in
         * it is still found. Fails if the old row goes on answering for the new one.
         */
        @Test func aHitWhoseReplacementDoesntOpenIsNotAnswered() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            server.lock.withLock { server.rotations.feedBySequence = true }
            let plan = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: family.docs.id,
                                              parentKey: family.docsKey, key: try randomBytes(length: 32), kind: .file, name: "Plan.txt", writer: family.creator, parentKeyEpoch: 2)
                .with(version: family.photo.currentVersion)
            server.put(family.photo, family.docs, plan)
            let phone = try await indexed(family, server)
            defer { phone.done() }
            let vault = phone.vault
            #expect(SearchHits.of(await vault.searchable(), query: "beach").map(\.id) == [family.photo.id])

            server.put(unreadable(try #require(server.node(family.photo.id))).with().with())
            server.put(unreadable(try #require(server.node(family.docs.id))).with().with().with())
            let touched = await vault.indexFamilyAreas([family.workspaceId])
            #expect(touched.isSuperset(of: [family.photo.id, family.docs.id]))
            let pool = await vault.searchable()
            #expect(SearchHits.of(pool, query: "beach").isEmpty && !pool.contains { $0.id == family.docs.id })
            #expect(SearchHits.of(pool, query: "plan").map(\.id) == [plan.id])
            let rows = try #require(await vault.catalogueRecents()).latest
            #expect(!rows.contains { $0.id == family.photo.id } && rows.contains { $0.id == plan.id })
        }

        /*
         * The feed starts over (the server dropped what the cursor knew) while the photo changes past where the refill ends: the
         * refill doesn't name it, and it is not gone. One the refill leaves out that last changed before its end is. Fails if
         * whatever a refill doesn't name is taken for deleted (a photo just renamed leaves search, Recent and Info).
         */
        @Test func aRowChangedPastARefillsEndIsNotTakenForGone() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            server.lock.withLock { server.rotations.feedBySequence = true }
            server.put(family.photo)
            let phone = try await indexed(family, server)
            defer { phone.done() }
            let vault = phone.vault
            // Renamed here as the refill goes: held at its new change number, which the refill's last page stands before.
            var renamed = try #require(server.node(family.photo.id))
            while (renamed.changeSeq ?? 0) < 40 { renamed = renamed.with() }
            try await vault.open(renamed)
            server.lock.withLock {
                server.rotations.resync = true
                server.rotations.unlisted = [family.photo.id, family.fileId]
            }
            let touched = await vault.indexFamilyAreas([family.workspaceId])
            #expect(touched.contains(family.fileId.lowercased()) && !touched.contains(family.photo.id.lowercased()))
            let pool = await vault.searchable()
            #expect(SearchHits.of(pool, query: "beach").map(\.id) == [family.photo.id])
            #expect(SearchHits.of(pool, query: "recipes").isEmpty)
            #expect(await vault.item(family.photo.ref) != nil)

            // Deleted since, and its deletion dropped before this phone asked again: the next refill, past it, doesn't name it either.
            server.lock.withLock {
                server.tree[family.photo.id] = nil
                server.rotations.resync = true
            }
            server.put(try changed(family.docs, at: "2026-11-02T10:00:00.000Z", seq: 60))
            #expect(await vault.indexFamilyAreas([family.workspaceId]).contains(family.photo.id.lowercased()))
            #expect(SearchHits.of(await vault.searchable(), query: "beach").isEmpty)
        }

        /*
         * A poll that changed nothing says so, and one that did says what, once, whoever pulled it: a kept copy's own look at the
         * feed takes the change in before the poll does. Fails if an idle poll names rows (Recent and search rebuilt every
         * few seconds for nothing), or if what the keep's look pulled is never told (Recent keeps the old row).
         */
        @Test func aPollThatChangedNothingNamesNothingAndAKeepsPullIsStillTold() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            server.lock.withLock { server.rotations.feedBySequence = true }
            server.put(family.photo)
            let phone = try await indexed(family, server)
            defer { phone.done() }
            let vault = phone.vault
            #expect(await vault.indexFamilyAreas([family.workspaceId]).isEmpty)
            server.put(try changed(family.photo, at: "2026-11-02T10:00:00.000Z", seq: 60))
            try await vault.pullFamily(family.workspaceId)
            #expect(await vault.indexFamilyAreas([family.workspaceId]) == [family.photo.id.lowercased()])
            #expect(await vault.indexFamilyAreas([family.workspaceId]).isEmpty)
        }

        /*
         * A slow poll reads the photo's live row; it is deleted before that is answered, and a kept copy's look asks meanwhile. The
         * look waits its turn and hears of the deletion after the slow answer was filed. Fails if the two run through each
         * other (the look refused as busy, or the deleted photo back in search and Recent, its tombstone passed by).
         */
        @Test func aSlowFeedReadNeverBringsADeletedFileBack() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            server.lock.withLock { server.rotations.feedBySequence = true }
            let phone = try await indexed(family, server)
            defer { phone.done() }
            let vault = phone.vault
            var photo = family.photo
            while (photo.changeSeq ?? 0) < 20 { photo = photo.with() }
            server.put(photo)
            // The next feed request is answered as things stand when it arrives, and held on its way back.
            server.lock.withLock { server.holdsReply = { $0.url?.path.hasSuffix("/changes") == true } }
            let poll = Task { await vault.indexFamilyAreas([family.workspaceId]) }
            #expect(await server.arrived())
            server.lock.withLock {
                server.tree[photo.id] = nil
                server.rotations.tombstones = [(photo.id, 21)]
            }
            let look = Task { try await vault.pullFamily(family.workspaceId) }
            server.heldRelease.signal()
            _ = await poll.value
            try await look.value
            #expect(SearchHits.of(await vault.searchable(), query: "beach").isEmpty)
        }

        /* The cursors a family folder's changes were asked from. */
        final class Asked: @unchecked Sendable {
            private let lock = NSLock()
            private var asked: [Int] = []
            var all: [Int] { lock.withLock { asked } }
            func note(_ request: URLRequest, of workspaceId: String) {
                guard let url = request.url, url.path.lowercased().hasSuffix("/\(workspaceId.lowercased())/changes"),
                      let since = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "since" })?.value.flatMap({ Int($0) }) else { return }
                lock.withLock { asked.append(since) }
            }
        }

        /*
         * The app starts again after the creator added a photo: the family folder is asked only for what changed since, and
         * the file read in the launch before is found as the new one is. The own drive's build leaves the folder's rows where
         * they are. Fails if a launch reads the whole folder again, or keeps no rows.
         */
        @Test func aLaterLaunchAsksOnlyForWhatChanged() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            let file = Self.mirrorFile()
            try await indexed(family, server, file: file).done()
            var photo = family.photo
            while (photo.changeSeq ?? 0) < 20 { photo = photo.with() }
            server.put(photo)
            let asked = Asked()
            server.lock.withLock { server.holds = { asked.note($0, of: family.workspaceId); return false } }
            let phone = try await indexed(family, server, file: file)
            defer { phone.done() }
            #expect(asked.all.count == 1 && asked.all.allSatisfy { $0 > 0 }, "\(asked.all)")
            let pool = await phone.vault.searchable()
            #expect(SearchHits.of(pool, query: "beach").map(\.id) == [photo.id])
            #expect(SearchHits.of(pool, query: "recipes").map(\.name) == ["Recipes.txt"])
        }

        /*
         * The app starts again and the family folder's feed doesn't answer: nothing of what this phone kept is opened or
         * found. Meanwhile the creator deleted the file, and once the feed answers it isn't found either. Fails if a row of an
         * earlier launch is shown before the server said what became of it.
         */
        @Test func whatWasKeptIsNotFoundBeforeTheFeedAnswered() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            let file = Self.mirrorFile()
            try await indexed(family, server, file: file).done()
            server.lock.withLock {
                server.tree[family.fileId] = nil
                server.rotations.tombstones = [(family.fileId, 21)]
            }
            let phone = try await family.phone(server)
            defer { phone.done() }
            await phone.vault.useMirror(try #require(Mirror(url: file)), page: 50)
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("the family wasn't accepted"); return }
            server.lock.withLock { server.rotations.feedFails = true }
            #expect(await phone.vault.indexFamilyAreas([family.workspaceId]).isEmpty)
            #expect(await phone.vault.familyIndexed().isEmpty)
            #expect(await phone.vault.trustedRow(NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)) == nil, "opened from the kept copy")
            server.lock.withLock { server.rotations.feedFails = false }
            _ = await phone.vault.indexFamilyAreas([family.workspaceId])
            #expect(await phone.vault.familyIndexed().map(\.id) == [family.rootId])
        }

        /*
         * The mark that lets the next launch draw a folder before it asks: set by the check that read the folder to its end, taken
         * away by a page read while the family's latest check wasn't accepted, and set again by the next accepted one. Fails if
         * what came under no accepted check may be drawn.
         */
        @Test func onlyAnAcceptedCheckMarksWhatItRead() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            let file = Self.mirrorFile()
            let phone = try await indexed(family, server, file: file)
            defer { phone.done() }
            let (mirror, folder) = (try #require(Mirror(url: file)), family.workspaceId.lowercased())
            #expect(mirror.confirmed(folder))
            server.lock.withLock { server.rostersFail = true }
            _ = await phone.sync.sync(family.summary)
            var photo = family.photo
            while (photo.changeSeq ?? 0) < 20 { photo = photo.with() }
            server.put(photo)
            _ = await phone.vault.indexFamilyAreas([family.workspaceId])
            #expect(!mirror.confirmed(folder), "marked though no check was accepted")
            server.lock.withLock { server.rostersFail = false }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("the family wasn't accepted"); return }
            _ = await phone.vault.indexFamilyAreas([family.workspaceId])
            #expect(mirror.confirmed(folder))
        }

        /*
         * A family only refused (its list is split or older than this phone knows) keeps its sealed rows for the day it is accepted
         * again; one this account is no longer in, or a folder the family no longer has, leaves none. Fails if a refusal costs the
         * whole folder again, or a removal leaves its rows on the phone.
         */
        @Test func aRefusalKeepsTheRowsAndARemovalLeavesNone() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            let file = Self.mirrorFile()
            let phone = try await indexed(family, server, file: file)
            defer { phone.done() }
            let (mirror, folder) = (try #require(Mirror(url: file)), family.workspaceId.lowercased())
            #expect(mirror.confirmed(folder))
            await phone.sync.refuse(family.groupId)
            #expect(await phone.vault.familyIndexed().isEmpty)
            #expect(mirror.workspaces().contains(folder) && !mirror.confirmed(folder))
            server.lock.withLock { (server.notMember, server.listed) = (true, false) }
            _ = await phone.sync.sync(family.summary)
            #expect(!mirror.workspaces().contains(folder))
        }

        /*
         * The folder is let go of by another process (the Files extension finds this account no longer in the family) while its
         * feed is being answered here. Fails if the page on its way brings the folder's rows back after they were deleted.
         */
        @Test func aFolderAnotherProcessLetGoOfIsNotWrittenBack() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            let file = Self.mirrorFile()
            let folder = family.workspaceId.lowercased()
            let asked = Asked()
            server.lock.withLock {
                server.holds = {
                    let before = asked.all.count
                    asked.note($0, of: folder)
                    if asked.all.count > before { _ = Mirror(url: file)?.letGo(of: [folder]) }
                    return false
                }
            }
            let phone = try await indexed(family, server, file: file)
            defer { phone.done() }
            #expect(!asked.all.isEmpty)
            let kept = try #require(Mirror(url: file))
            #expect(!kept.workspaces().contains(folder))
            #expect(await phone.vault.familyIndexed().isEmpty)
        }

        /* A statement on the mirror's file, as another process writes to it. */
        func sql(_ statement: String, on file: URL) throws {
            var other: OpaquePointer?
            try #require(sqlite3_open(file.path, &other) == SQLITE_OK)
            defer { sqlite3_close(other) }
            sqlite3_busy_timeout(other, 2000)
            try #require(sqlite3_exec(other, statement, nil, nil, nil) == SQLITE_OK)
        }

        func gone(_ standing: KeptStanding) -> Bool { if case .gone = standing { true } else { false } }
        func unknown(_ standing: KeptStanding) -> Bool { if case .unknown = standing { true } else { false } }

        /*
         * A page that says a file was deleted, but contradicts itself, so none of it is taken: the file is still there. Fails if a
         * kept copy may go on the word of a page that was refused, now or at the next look.
         */
        @Test func aDeletionOnARefusedPageDeletesNothing() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            let phone = try await indexed(family, server)
            defer { phone.done() }
            let file = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            server.lock.withLock { (server.rotations.refusedDeletion, server.rotations.feedPagesLeft) = (family.fileId, 0) }
            _ = await phone.vault.indexFamilyAreas([family.workspaceId])
            #expect(await !gone(phone.vault.keptStanding(file)))
            server.lock.withLock { server.rotations.feedPagesLeft = nil }
            _ = await phone.vault.indexFamilyAreas([family.workspaceId])
            guard case .live = await phone.vault.keptStanding(file) else { Issue.record("the file isn't there any more"); return }
        }

        /*
         * A file was deleted, and the page after the one that says so contradicts itself: nothing is decided until the list was read to
         * its end, and then it is gone. Fails if it is gone halfway, or if what the first page said is forgotten.
         */
        @Test func aDeletionCountsOnceTheListWasReadToItsEnd() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            server.put(family.photo)
            let phone = try await indexed(family, server)
            defer { phone.done() }
            let file = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            let photo = try changed(family.photo, at: "2026-11-02T10:00:00.000Z", seq: 60)
            server.lock.withLock {
                server.tree[family.fileId] = nil
                server.tree[photo.id] = photo
                server.rotations.tombstones = [(family.fileId, 50)]
                (server.rotations.changesPage, server.rotations.feedPagesLeft) = (1, 1)
            }
            _ = await phone.vault.indexFamilyAreas([family.workspaceId])
            guard case .live = await phone.vault.keptStanding(file) else { Issue.record("gone halfway"); return }
            server.lock.withLock { server.rotations.feedPagesLeft = nil }
            _ = await phone.vault.indexFamilyAreas([family.workspaceId])
            #expect(await gone(phone.vault.keptStanding(file)))
        }

        /*
         * This account was taken out of the family, and the disk refuses to delete the folder's rows just then: what names the folder
         * stays, so the next check deletes them. Fails if the record goes first and the rows stay on the phone for good.
         */
        @Test func rowsTheDiskKeptAreDeletedByTheNextCheck() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            let file = Self.mirrorFile()
            let phone = try await indexed(family, server, file: file)
            defer { phone.done() }
            let (mirror, folder) = (try #require(Mirror(url: file)), family.workspaceId.lowercased())
            try sql("CREATE TRIGGER stuck BEFORE DELETE ON feed_rows BEGIN SELECT RAISE(ABORT, 'stuck'); END", on: file)
            server.lock.withLock { (server.notMember, server.listed) = (true, false) }
            _ = await phone.sync.sync(family.summary)
            #expect(await phone.vault.familyIndexed().isEmpty, "answered meanwhile")
            #expect(mirror.workspaces().contains(folder))
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId) != nil, "nothing names the rows any more")
            try sql("DROP TRIGGER stuck", on: file)
            _ = await phone.sync.sync(family.summary)
            #expect(!mirror.workspaces().contains(folder))
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId) == nil)
        }

        /*
         * This account was taken out of the family while the mirror's file, filled by an earlier launch, couldn't be opened: what
         * names the folder stays until the file opened and was cleared. Fails if a mirror that didn't open counts as an empty one.
         */
        @Test func rowsInAMirrorThatDidNotOpenAreDeletedOnceItDoes() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            let file = Self.mirrorFile()
            let phone = try await indexed(family, server, file: file)
            defer { phone.done() }
            let (mirror, folder) = (try #require(Mirror(url: file)), family.workspaceId.lowercased())
            await phone.vault.mirrorDidNotOpen { nil }
            server.lock.withLock { (server.notMember, server.listed) = (true, false) }
            _ = await phone.sync.sync(family.summary)
            #expect(mirror.workspaces().contains(folder))
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId) != nil, "nothing names the rows any more")
            await phone.vault.mirrorDidNotOpen { Mirror(url: file) }
            _ = await phone.sync.sync(family.summary)
            #expect(!mirror.workspaces().contains(folder))
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId) == nil)
        }

        /*
         * The mirror didn't open at the start, so the family folder is read into memory, and a photo's note opens it after all.
         * Fails if the folder is read from the file from then on, which has none of it.
         */
        @Test func aFolderReadIntoMemoryStaysThereOnceTheMirrorOpens() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            server.lock.withLock { server.rotations.feedBySequence = true }
            let file = AppGroup.temporary.appendingPathComponent("mirror-\(UUID().uuidString).sqlite")
            let phone = try await family.phone(server)
            defer { phone.done() }
            await phone.vault.mirrorDidNotOpen { Mirror(url: file) }
            guard case .accepted = await phone.sync.sync(family.summary) else { throw FamilyFailure(message: "the family wasn't accepted") }
            await phone.vault.indexFamilyAreas([family.workspaceId])
            try await phone.vault.change(owedPhotos: { $0 })
            #expect(await phone.vault.mirrorFile != nil)
            server.put(try changed(family.photo, at: "2026-11-02T10:00:00.000Z", seq: 50))
            await phone.vault.indexFamilyAreas([family.workspaceId])
            #expect(Set(await phone.vault.familyIndexed().map(\.name)).isSuperset(of: ["Recipes.txt", "Beach.jpg"]))
            #expect(try #require(Mirror(url: file)).workspaces().isEmpty)
        }

        /*
         * The family is refused and the disk won't note it just then: the copy keeps its mark, and a page another process asked for
         * before may still land. The next check, even one without an answer, notes it, and the sealed rows stay. Fails if a refusal
         * that wasn't written is forgotten, or if trying again deletes the rows.
         */
        @Test func aRefusalTheDiskDidNotTakeIsNotedByTheNextCheck() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            let file = Self.mirrorFile()
            let phone = try await indexed(family, server, file: file)
            defer { phone.done() }
            let (mirror, folder) = (try #require(Mirror(url: file)), family.workspaceId.lowercased())
            let asked = mirror.letGoes(of: folder)
            try sql("CREATE TRIGGER stuck BEFORE INSERT ON documents WHEN NEW.key LIKE 'let-goes:%' BEGIN SELECT RAISE(ABORT, 'stuck'); END", on: file)
            await phone.sync.refuse(family.groupId)
            #expect(mirror.confirmed(folder) && mirror.letGoes(of: folder) == asked, "the disk took it: not the case tested")
            try sql("DROP TRIGGER stuck", on: file)
            server.lock.withLock { server.rostersFail = true }
            _ = await phone.sync.sync(family.summary)
            #expect(!mirror.confirmed(folder) && mirror.letGoes(of: folder) != asked)
            #expect(mirror.workspaces().contains(folder))
        }

        enum Refused: CaseIterable { case before, whileAsked, whileChecked, beforeNoAnswer, unread }

        /*
         * The Files extension hears the family refused: between two pulls of the app, while the app asks for changes and there are
         * none, while the app's own check is on its way, or before one that gets no answer (`unread`: with no index made since).
         * Fails if the app goes on finding the folder's files, or marks them for the next launch, before a check of its own that
         * began later was accepted.
         */
        @Test(arguments: Refused.allCases) func aFamilyAnotherProcessRefusedIsClosedUntilTheNextCheck(refused: Refused) async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            let file = Self.mirrorFile()
            let phone = try await indexed(family, server, file: file)
            defer { phone.done() }
            let (vault, folder) = (phone.vault, family.workspaceId.lowercased())
            let mirror = try #require(Mirror(url: file))
            #expect(mirror.confirmed(folder))
            #expect(await !vault.familyIndexed().isEmpty)
            let asked = Asked()
            server.lock.withLock {
                server.holds = {
                    asked.note($0, of: folder)
                    let now = switch refused {
                    case .before, .beforeNoAnswer, .unread: false
                    case .whileAsked: asked.all.count == 1
                    case .whileChecked: $0.url?.path.contains("/rosters") == true
                    }
                    if now { _ = Mirror(url: file)?.letGo(of: [folder], rows: false) }
                    return false
                }
            }
            if refused == .before { mirror.letGo(of: [folder], rows: false) }
            if refused == .whileChecked { _ = await phone.sync.sync(family.summary) }
            if refused == .beforeNoAnswer || refused == .unread {
                if refused == .unread { await vault.indexFamilyAreas([]) }
                mirror.letGo(of: [folder], rows: false)
                server.lock.withLock { server.rostersFail = true }
                guard case .failed = await phone.sync.sync(family.summary) else { Issue.record("the check was answered: not the case tested"); return }
                #expect(vault.areaLedger.isArea(workspaceId: folder), "the folder's keys went: not the case tested")
            }
            #expect(await vault.indexFamilyAreas([folder]).contains(family.fileId.lowercased()) || refused == .unread, "nobody is told")
            for _ in 0 ..< 2 {
                #expect(await vault.familyIndexed().isEmpty)
                #expect(!mirror.confirmed(folder))
                _ = await vault.indexFamilyAreas([folder])
            }
            server.lock.withLock { (server.holds, server.rostersFail) = (nil, false) }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("the family wasn't accepted"); return }
            _ = await vault.indexFamilyAreas([folder])
            #expect(SearchHits.of(await vault.searchable(), query: "recipes").map(\.id) == [family.fileId])
            #expect(mirror.confirmed(folder))
        }

        /*
         * Nobody refused the family; a check only got no answer. Its files stay found, and what the feed brings next is opened under
         * the last accepted check, by the index there was or by one made since. Fails if a lost answer closes a family folder.
         */
        @Test(arguments: [false, true]) func aCheckWithoutAnAnswerClosesNothing(indexedAgain: Bool) async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            let phone = try await indexed(family, server, file: Self.mirrorFile())
            defer { phone.done() }
            let (vault, folder) = (phone.vault, family.workspaceId.lowercased())
            server.lock.withLock { server.rostersFail = true }
            guard case .failed = await phone.sync.sync(family.summary) else { Issue.record("the check was answered: not the case tested"); return }
            #expect(SearchHits.of(await vault.searchable(), query: "recipes").map(\.id) == [family.fileId], "the lost answer closed it")
            let tax = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: family.docs.id,
                                             parentKey: family.docsKey, key: try randomBytes(length: 32), kind: .file, name: "Tax return.pdf",
                                             writer: family.creator, parentKeyEpoch: 2)
            // Past the place in the feed the first pull read to.
            for var node in [family.docs, tax] {
                while (node.changeSeq ?? 0) < 20 { node = node.with() }
                server.put(node)
            }
            if indexedAgain { await vault.indexFamilyAreas([]) }
            _ = await vault.indexFamilyAreas([folder])
            let pool = await vault.searchable()
            #expect(SearchHits.of(pool, query: "recipes").map(\.id) == [family.fileId], "the next pull closed it")
            #expect(SearchHits.of(pool, query: "tax").map(\.id) == [tax.id], "what came since wasn't opened")
        }

        enum Listed: CaseIterable { case before, after }

        /*
         * A listing had the file in the Trash. It was put back since, into a folder the feed doesn't bring, so the index never opens it,
         * whether the listing's answer came before the first reading or after. Fails if a kept copy goes on the listing's word.
         */
        @Test(arguments: Listed.allCases) func aRowOnlyAListingOpenedIsNotJudgedByHowItWas(listed: Listed) async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            let plan = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: family.docs.id,
                                              parentKey: family.docsKey, key: try randomBytes(length: 32), kind: .file, name: "Plan.txt", writer: family.creator, parentKeyEpoch: 2)
            server.put(family.docs, try changed(plan, at: "2026-11-02T10:00:00.000Z", seq: 60))
            server.lock.withLock {
                server.rotations.feedBySequence = true
                server.rotations.unlisted = [family.docs.id]
            }
            let phone = try await family.phone(server)
            defer { phone.done() }
            let vault = phone.vault
            await vault.useMirror(try #require(Mirror(url: Self.mirrorFile())), page: 50)
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("the family wasn't accepted"); return }
            if listed == .after { await vault.indexFamilyAreas([family.workspaceId]) }
            try await vault.open(family.docs)
            try await vault.open(try trashed(plan))
            if listed == .before { await vault.indexFamilyAreas([family.workspaceId]) }
            #expect(await vault.trustedRow(plan.ref)?.node.trashedAt != nil, "the listing's row isn't held: not the case tested")
            #expect(await unknown(vault.keptStanding(plan.ref)))
            #expect(await vault.unplaced(plan.ref))
        }

        /*
         * A listing had a file that the folder's whole feed, read for the first time after, doesn't name: only the server's word for that
         * file says what became of it. Fails if the listing's row goes on answering for it.
         */
        @Test func aRowTheFirstReadingLeavesOutIsAskedAbout() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            server.lock.withLock { server.rotations.feedBySequence = true }
            let phone = try await family.phone(server)
            defer { phone.done() }
            let vault = phone.vault
            await vault.useMirror(try #require(Mirror(url: Self.mirrorFile())), page: 50)
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("the family wasn't accepted"); return }
            try await vault.open(family.root)
            try await vault.open(try #require(server.node(family.fileId)))
            server.lock.withLock { server.tree[family.fileId] = nil }
            server.put(try changed(family.photo, at: "2026-11-02T10:00:00.000Z", seq: 60))
            await vault.indexFamilyAreas([family.workspaceId])
            guard case .unnamed = await vault.keptStanding(NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)) else {
                Issue.record("judged by the listing's row"); return
            }
        }

        /*
         * A key change made on this phone drops the rows it holds, to be read again; nothing changed in the family folder, so its feed
         * brings nothing. Fails if the folder's files are never found again in this run.
         */
        @Test func rowsAKeyChangeDroppedAreOpenedAgain() async throws {
            let family = try FamilyFixture()
            let server = try server(family)
            let phone = try await indexed(family, server)
            defer { phone.done() }
            await phone.vault.dropAllRows(in: family.workspaceId)
            #expect(SearchHits.of(await phone.vault.searchable(), query: "recipes").isEmpty)
            #expect(await phone.vault.indexFamilyAreas([family.workspaceId]).contains(family.fileId.lowercased()))
            #expect(SearchHits.of(await phone.vault.searchable(), query: "recipes").map(\.id) == [family.fileId])
            #expect(await phone.vault.indexFamilyAreas([family.workspaceId]).isEmpty, "told again for nothing")
        }

        /* The row in the Trash. */
        func trashed(_ node: NodeView) throws -> NodeView {
            var json = try #require(try JSONSerialization.jsonObject(with: JSONEncoder().encode(node)) as? [String: Any])
            json["trashedAt"] = "2026-11-01T10:00:00.000Z"
            return try JSONDecoder().decode(NodeView.self, from: JSONSerialization.data(withJSONObject: json))
        }
    }
}
