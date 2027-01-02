import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * A family folder's Trash through the vault, against the family stub with real member lists the core signs: what is listed,
 * and where a restore and a delete forever go. Deleting is for good and for everyone in the family, so each test names the
 * wrong target, the missing gate or the stale state it fails on.
 */
extension OnFakeDrive {
    @Suite struct FamilyTrashTests {
        /* The member's phone with the family accepted; "Docs" (with "Tax.txt" in it), Recipes.txt and Beach.jpg trashed, newest last. */
        private struct Bench {
            let family: FamilyFixture
            let server: FamilyServer
            let phone: FamilyFixture.Phone
            let tax: NodeView
            let taxKey: Data
            var vault: Vault { phone.vault }
        }

        private func bench(guards: FamilyGuardStore? = nil, _ family: FamilyFixture? = nil) async throws -> Bench {
            let family = try family ?? FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let taxKey = try randomBytes(length: 32)
            let tax = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: family.docs.id,
                                             parentKey: family.docsKey, key: taxKey, kind: .file, name: "Tax.txt", writer: family.creator, keyEpoch: 4, parentKeyEpoch: 2)
                .with(trashedAt: "2026-12-01T08:00:00.000Z")
            server.put(tax, family.docs.with(trashedAt: "2026-12-01T09:00:00.000Z"), family.file.with(trashedAt: "2026-12-01T10:00:00.000Z"),
                       family.photo.with(trashedAt: "2026-12-01T11:00:00.000Z"))
            let phone = try await family.phone(server, guards: guards)
            guard case .accepted = await phone.sync.sync(family.summary) else { throw FamilyFailure(message: "the family wasn't accepted") }
            return Bench(family: family, server: server, phone: phone, tax: tax, taxKey: taxKey)
        }

        /*
         * Every page, newest first, opened by the folder's ledger, with the folders above each and whether one of them is in
         * the Trash too. Fails if the second page is left out, or a row is listed without the folder it was in.
         */
        @Test(.timeLimit(.minutes(2))) func everyPageIsListedWithTheFoldersAboveEachRow() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let list = try await b.vault.trashList(inFamily: b.family.workspaceId)
            #expect(list.rows.map(\.item.name) == ["Beach.jpg", "Recipes.txt", "Docs", "Tax.txt"])
            #expect(list.rows.map(\.parentTrashed) == [false, false, false, true])
            #expect(list.rows.last?.above.map(\.name) == ["Docs", "Photos"])
            #expect(!list.unopened && list.unread.isEmpty)
        }

        /* The server says which rows this person may delete; one from before the rule says nothing, and lets every member. */
        @Test(.timeLimit(.minutes(2))) func eachRowSaysWhetherItIsTheirsToDelete() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            #expect(try await b.vault.trashList(inFamily: b.family.workspaceId).rows.allSatisfy(\.mayDelete))
            b.server.trashMayDelete = [b.family.fileId: false, b.tax.id: true]
            let list = try await b.vault.trashList(inFamily: b.family.workspaceId)
            #expect(list.rows.filter { !$0.mayDelete }.map(\.item.name) == ["Recipes.txt"])
        }

        /*
         * A row whose key doesn't open here is missing, and said to be. Fails if it is left out in silence: a Trash holding
         * only that would read as empty.
         */
        @Test(.timeLimit(.minutes(2))) func aRowThatDoesntOpenIsSaidToBeMissing() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let wrong = try FamilyFixture.node(id: b.family.fileId, in: b.family.workspaceId, parent: b.family.rootId, parentKey: try randomBytes(length: 32),
                                               key: try randomBytes(length: 32), kind: .file, name: "Recipes.txt", writer: b.family.creator)
            b.server.put(wrong.with(trashedAt: "2026-12-01T10:00:00.000Z"))
            let list = try await b.vault.trashList(inFamily: b.family.workspaceId)
            #expect(list.unread == [UnreadTrash(id: b.family.fileId, above: [b.family.rootId])])
            #expect(!list.unopened, "one unreadable row was taken for a whole folder that didn't open")
            #expect(!list.rows.contains { $0.item.id == b.family.fileId })
            #expect(list.rows.count == 3)
        }

        /*
         * Delete forever names the family's workspace, and the own Trash's row under another id stays. Fails if it is sent to
         * this account's own drive, as the personal purge always was.
         */
        @Test(.timeLimit(.minutes(2))) func aDeleteForeverGoesToTheFamilysWorkspace() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let row = try #require(try await b.vault.trashList(inFamily: b.family.workspaceId).rows.first { $0.item.id == b.family.fileId })
            b.server.clearRequests()
            try await b.vault.purge(row.item, from: .family(b.family.groupId), allowed: { true })
            #expect(b.server.sent("/api/drive/nodes/\(b.family.fileId)", method: "DELETE").map { $0["workspaceId"] as? String } == [b.family.workspaceId])
            #expect(b.server.node(b.family.fileId) == nil)
            #expect(b.server.node(b.family.photo.id) != nil)
            #expect(try await b.vault.trashList(inFamily: b.family.workspaceId).rows.count == 3)
        }

        /*
         * Its folder in the Trash too: the file comes back in the family folder's own top folder, its key wrapped under that
         * folder's key. Fails if it is wrapped under this account's top folder, whose key no one else in the family has.
         */
        @Test(.timeLimit(.minutes(2))) func anItemWhoseFolderIsTrashedComesBackAtTheFamilyFoldersTop() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let row = try #require(try await b.vault.trashList(inFamily: b.family.workspaceId).rows.first { $0.item.id == b.tax.id })
            let back = try await b.vault.restore(row.item, parentTrashed: true, top: b.family.rootId)
            #expect(back.node.parentId == b.family.rootId && back.node.trashedAt == nil)
            let to = try #require(b.server.sent("/api/drive/nodes/\(b.tax.id)/restore").first?["toRoot"] as? [String: Any])
            let key = try nodeOpen(ctx: NodeKeyContext(workspaceId: b.family.workspaceId, nodeId: b.tax.id, parentId: b.family.rootId, parentKeyEpoch: 1, keyEpoch: 4),
                                   parentKey: b.family.rootKey, keyEnvelope: try base64urlDecode(value: try #require(to["keyEnvelope"] as? String)))
            #expect(key == b.taxKey)
            // Named by the file's own epoch, not the top folder's: what the server checks the wrapped key by.
            #expect((to["keyEpoch"] as? NSNumber)?.uint64Value == 4)
            // Without the folder it would go to, nothing is guessed.
            b.server.clearRequests()
            await #expect(throws: FamilyWriteError.unavailable) { _ = try await b.vault.restore(row.item, parentTrashed: true) }
            #expect(b.server.writes.isEmpty)
        }

        /*
         * A key change that hasn't reached the top folder, as the server knows it: said plainly, and the item stays in the
         * Trash for another try. Fails if the server's sentence about rotated keys reaches the person, or the row is let go.
         */
        @Test(.timeLimit(.minutes(2))) func aTopFolderWaitingForAKeyChangeSaysToWait() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let row = try #require(try await b.vault.trashList(inFamily: b.family.workspaceId).rows.first { $0.item.id == b.tax.id })
            b.server.lock.withLock { b.server.rotatingRestores = 1 }
            do {
                _ = try await b.vault.restore(row.item, parentTrashed: true, top: b.family.rootId)
                Issue.record("a restore under a folder the key change hasn't reached went through")
            } catch {
                #expect(TrashWords.problem(error) == "This folder is being updated. Try again in a moment.")
            }
            #expect(try await b.vault.trashList(inFamily: b.family.workspaceId).rows.contains { $0.item.id == b.tax.id })
            _ = try await b.vault.restore(row.item, parentTrashed: true, top: b.family.rootId)
            #expect(b.server.node(b.tax.id)?.trashedAt == nil)
        }

        /*
         * The same key change as this phone's own ledger knows it: "Trips" is still under the previous top folder key, so a file
         * trashed from it isn't wrapped again before the walk reached it, and nothing is sent. Fails if a key the removed
         * member holds is wrapped under the family's new one.
         */
        @Test(.timeLimit(.minutes(2))) func anItemTheKeyChangeHasntReachedIsNotWrappedUnderTheNewTop() async throws {
            let family = try FamilyFixture()
            let rotation = try FamilyRotation(family)
            let server = family.server(chain: [family.r1, family.r2, rotation.r3], pin: try family.pin(through: [family.r1, family.r2]))
            server.areaVersion = 2
            server.areaGrant = (3, rosterDigest(statement: rotation.r3.statement), rotation.grant)
            server.put(rotation.root, rotation.trips.with(trashedAt: "2026-12-01T09:00:00.000Z"), rotation.tripsFile.with(trashedAt: "2026-12-01T10:00:00.000Z"))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let rows = try await phone.vault.trashList(inFamily: family.workspaceId).rows
            let row = try #require(rows.first { $0.item.id == rotation.tripsFile.id })
            server.clearRequests()
            do {
                _ = try await phone.vault.restore(row.item, parentTrashed: true, top: family.rootId)
                Issue.record("an item the key change hasn't reached was wrapped under the new top folder")
            } catch {
                #expect(FamilyWords.error(error) == "This folder is being updated. Try again in a moment.")
            }
            #expect(server.writes.isEmpty)
            // Where it was, no key moves: its folder comes back, then the file in it.
            let trips = try #require(rows.first { $0.item.id == rotation.tripsId })
            _ = try await phone.vault.restore(trips.item, parentTrashed: false)
            _ = try await phone.vault.restore(row.item, parentTrashed: false)
            #expect(server.node(rotation.tripsFile.id)?.parentId == rotation.tripsId && server.node(rotation.tripsFile.id)?.trashedAt == nil)
        }

        /*
         * The folder stops being writable on this phone while its Trash is on screen (its top folder served under a key the
         * member list never committed to). Fails if a row's earlier offer is enough: the server would delete it.
         */
        @Test(.timeLimit(.minutes(2))) func aFolderThisPhoneMayNoLongerWriteKeepsItsTrash() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let rows = try await b.vault.trashList(inFamily: b.family.workspaceId).rows
            let file = try #require(rows.first { $0.item.id == b.family.fileId }), tax = try #require(rows.first { $0.item.id == b.tax.id })
            b.server.put(try FamilyFixture.node(id: b.family.rootId, in: b.family.workspaceId, parent: nil, parentKey: b.family.areaKey, key: try randomBytes(length: 32),
                                                kind: .folder, name: "Photos", writer: b.family.creator, keyEpoch: 9))
            _ = await b.phone.sync.sync(b.family.summary)
            b.server.clearRequests()
            await #expect(throws: (any Error).self) { try await b.vault.purge(file.item, from: .family(b.family.groupId), allowed: { true }) }
            await #expect(throws: (any Error).self) { _ = try await b.vault.restore(file.item, parentTrashed: false) }
            await #expect(throws: (any Error).self) { _ = try await b.vault.restore(tax.item, parentTrashed: true, top: b.family.rootId) }
            #expect(b.server.writes.isEmpty, "a write reached a folder this phone may not change: \(b.server.writes)")
            #expect(b.server.node(b.family.fileId) != nil)
        }

        /*
         * Deleting waits for the family's guard, as every write into it does (docs/optional-verification.md 2.8). Fails if a
         * delete forever checks only the ledger.
         */
        @Test(.timeLimit(.minutes(2))) func aDeleteForeverWhileTheGuardIsNotStoredIsRefused() async throws {
            let family = try FamilyFixture()
            let writes = GuardSwitch()
            let b = try await bench(guards: familyGuards(family.member, writes: writes), family)
            defer { b.phone.done() }
            let row = try #require(try await b.vault.trashList(inFamily: family.workspaceId).rows.first { $0.item.id == family.fileId })
            b.server.serve(chain: [family.r1, family.r2, family.r3])
            writes.writable = false
            _ = await b.phone.sync.sync(family.summary)
            b.server.clearRequests()
            await #expect(throws: (any Error).self) { try await b.vault.purge(row.item, from: .family(b.family.groupId), allowed: { true }) }
            #expect(b.server.writes.isEmpty)
        }

        /*
         * Removed from the family: its Trash isn't read any more, a page that answers after the removal opens nothing, and a
         * row still held by a screen deletes nothing. Fails if a late answer puts the family's names back on this phone.
         */
        @Test(.timeLimit(.minutes(2))) func afterLeavingTheFamilyNothingOfItsTrashIsReadOrDeleted() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let row = try #require(try await b.vault.trashList(inFamily: b.family.workspaceId).rows.first { $0.item.id == b.family.fileId })
            // The read is out when the server says this account isn't in the family.
            b.server.lock.withLock { b.server.holds = { $0.url?.path.hasSuffix("/trash") == true && $0.httpMethod == "GET" } }
            let (vault, workspace) = (b.vault, b.family.workspaceId)
            let late = Task { try await vault.trashList(inFamily: workspace) }
            #expect(await b.server.arrived())
            b.server.lock.withLock { b.server.notMember = true }
            #expect(await b.phone.sync.sync(b.family.summary) == .wiped)
            b.server.heldRelease.signal()
            await #expect(throws: FamilyWriteError.notOpen) { _ = try await late.value }
            #expect(await vault.item(b.family.photo.ref) == nil, "a late page put a family's row back")
            b.server.clearRequests()
            await #expect(throws: (any Error).self) { try await vault.purge(row.item, from: .family(b.family.groupId), allowed: { true }) }
            await #expect(throws: (any Error).self) { _ = try await vault.trashList(inFamily: workspace) }
            #expect(b.server.writes.isEmpty)
        }

        /*
         * The server lists the family's file among this account's own Trash, and it opens here. Fails if My files' Trash shows
         * it (its Delete All would delete it for everyone in the family), or if a write confirmed in My files' reaches it.
         */
        @Test(.timeLimit(.minutes(2))) func myFilesTrashNeverReachesAFamilysFile() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let row = try #require(try await b.vault.trashList(inFamily: b.family.workspaceId).rows.first { $0.item.id == b.family.fileId })
            let mine = try FamilyFixture.node(id: try newId(kind: .node, scopeId: b.family.personal).id, in: b.family.personal, parent: b.family.personalRoot.id,
                                              parentKey: b.family.personalRootKey, key: try randomBytes(length: 32), kind: .file, name: "Receipt.txt", writer: b.family.member)
            b.server.put(mine.with(trashedAt: "2026-12-01T12:00:00.000Z"))
            b.server.lock.withLock { b.server.trashAlsoLists = b.family.workspaceId }
            #expect(try await b.vault.trashList().rows.map(\.item.name) == ["Receipt.txt"])
            b.server.clearRequests()
            await #expect(throws: (any Error).self) { try await b.vault.purge(row.item, from: .mine, allowed: { true }) }
            await #expect(throws: (any Error).self) { _ = try await b.vault.restore(row.item, parentTrashed: false, from: .mine) }
            // Nor a family's Trash another family's, nor this account's own.
            await #expect(throws: (any Error).self) { try await b.vault.purge(row.item, from: .family(UUID().uuidString), allowed: { true }) }
            let own = try #require(try await b.vault.trashList().rows.first)
            await #expect(throws: (any Error).self) { try await b.vault.purge(own.item, from: .family(b.family.groupId), allowed: { true }) }
            #expect(b.server.writes.isEmpty, "a write left for another Trash's item: \(b.server.writes)")
            #expect(b.server.node(b.family.fileId) != nil)
        }

        /*
         * The family's check stops answering while a restore lists its top folder: the ledger still says writable, the screens
         * no longer do. Fails if what the screens know is asked only before the request began.
         */
        @Test(.timeLimit(.minutes(2))) func whatTheScreensKnowIsAskedAgainAsTheWriteGoes() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let rows = try await b.vault.trashList(inFamily: b.family.workspaceId).rows
            let tax = try #require(rows.first { $0.item.id == b.tax.id })
            b.server.clearRequests()
            let (server, rootId, place) = (b.server, b.family.rootId, TrashPlace.family(b.family.groupId))
            let allowed: @Sendable () async -> Bool = { !server.requested("/api/drive/nodes/\(rootId)/children") }
            #expect(await allowed())
            await #expect(throws: FamilyWriteError.notOpen) {
                _ = try await b.vault.restore(tax.item, parentTrashed: true, top: rootId, from: place, allowed: allowed)
            }
            await #expect(throws: FamilyWriteError.notOpen) { try await b.vault.purge(tax.item, from: place, allowed: { false }) }
            #expect(b.server.writes.isEmpty, "a write went through a family check that got no answer: \(b.server.writes)")
        }

        /*
         * The check stops answering while the request waits at the vault's final gate, after everything the write did to
         * prepare: the last moment before it goes. Fails if leave is asked for before that gate and not in it, for a
         * delete, a restore where it was, one to the top, My files' Trash emptied by the server, versions, or a clean-up.
         */
        @Test(.timeLimit(.minutes(2))) func leaveTakenBackAtTheFinalGateSendsNothing() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let rows = try await b.vault.trashList(inFamily: b.family.workspaceId).rows
            let file = try #require(rows.first { $0.item.id == b.family.fileId }), tax = try #require(rows.first { $0.item.id == b.tax.id })
            let (vault, rootId, place) = (b.vault, b.family.rootId, TrashPlace.family(b.family.groupId))
            let leave = Leave()
            let allowed: @Sendable () async -> Bool = { leave.given }
            await vault.setBeforeGate { _ in leave.given = false }
            b.server.clearRequests()
            await #expect(throws: FamilyWriteError.notOpen) { try await vault.purge(file.item, from: place, allowed: allowed) }
            leave.given = true
            await #expect(throws: FamilyWriteError.notOpen) { _ = try await vault.restore(file.item, parentTrashed: false, from: place, allowed: allowed) }
            leave.given = true
            await #expect(throws: FamilyWriteError.notOpen) { _ = try await vault.restore(tax.item, parentTrashed: true, top: rootId, from: place, allowed: allowed) }
            leave.given = true
            await #expect(throws: FamilyWriteError.notOpen) { _ = try await vault.emptyTrash(.of(nil), allowed: allowed) }
            // Versions go for good too: one, all of a file's, and every file's.
            let photo = b.family.photo.ref, item = try #require(rows.first { $0.item.id == photo.nodeId }?.item)
            let older = FamilyWriteTests.listed(try #require(b.family.photo.currentVersion))
            leave.given = true
            await #expect(throws: FamilyWriteError.notOpen) { try await vault.discardVersion(older, of: item, allowed: allowed) }
            leave.given = true
            await #expect(throws: FamilyWriteError.notOpen) {
                try await vault.discardHistory(of: item, beneath: older.id, versionChanges: 1, versions: 2, allowed: allowed)
            }
            leave.given = true
            await #expect(throws: FamilyWriteError.notOpen) { _ = try await vault.discardEarlierVersions(upTo: nil, allowed: allowed) }
            leave.given = true
            let made = [file.item.id: MadeAndTrashed(made: try nothingMade(), trashedAt: "then")]
            await #expect(throws: FamilyWriteError.notOpen) { _ = try await vault.purge([file.item.id], as: made, in: b.family.workspaceId, while: { leave.given }) }
            #expect(b.server.writes.isEmpty, "a write went after leave was taken back: \(b.server.writes)")
            // The same requests with leave still given go.
            await vault.setBeforeGate(nil)
            leave.given = true
            _ = try await vault.restore(tax.item, parentTrashed: true, top: rootId, from: place, allowed: allowed)
            try await vault.purge(file.item, from: place, allowed: allowed)
            #expect(b.server.writes.count == 2)
        }

        private final class Leave: @unchecked Sendable {
            private let lock = NSLock()
            private var value = true
            var given: Bool {
                get { lock.withLock { value } }
                set { lock.withLock { value = newValue } }
            }
        }

        /*
         * The server puts a folder of this account's own drive above a family file. Fails if it is opened and taken for the
         * file's parent: the row would say it was in it, and deleting that folder would count the file as gone too.
         */
        @Test(.timeLimit(.minutes(2))) func aFolderOfAnotherDriveIsNoParentInTheFamilysTrash() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let own = try FamilyFixture.node(id: try newId(kind: .node, scopeId: b.family.personal).id, in: b.family.personal, parent: b.family.personalRoot.id,
                                             parentKey: b.family.personalRootKey, key: try randomBytes(length: 32), kind: .folder, name: "Private", writer: b.family.member)
            b.server.put(own)
            // This account's top folder is open here, so the folder under it would open too.
            _ = try await b.vault.children(of: b.family.personalRoot.id)
            #expect(try await b.vault.trashList(inFamily: b.family.workspaceId).rows.contains { $0.item.id == b.family.fileId })
            b.server.lock.withLock { b.server.trashAlsoAbove[b.family.fileId] = own }
            let list = try await b.vault.trashList(inFamily: b.family.workspaceId)
            #expect(!list.rows.contains { $0.item.id == b.family.fileId || $0.above.contains { $0.id == own.id } })
            #expect(list.unread == [UnreadTrash(id: b.family.fileId, above: [b.family.rootId])])
            #expect(list.rows.count == 3)
        }

        /*
         * Something else in the top folder doesn't open on this phone (a key it can't follow). Fails if a restore there opens
         * every item in it, and so can't put back one that has nothing to do with it.
         */
        @Test(.timeLimit(.minutes(2))) func aRestoreToTheTopOpensOnlyThatFolder() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let tax = try #require(try await b.vault.trashList(inFamily: b.family.workspaceId).rows.first { $0.item.id == b.tax.id })
            b.server.put(try FamilyFixture.node(id: try newId(kind: .node, scopeId: b.family.workspaceId).id, in: b.family.workspaceId, parent: b.family.rootId,
                                                parentKey: try randomBytes(length: 32), key: try randomBytes(length: 32), kind: .file, name: "Odd.txt", writer: b.family.creator))
            _ = try await b.vault.restore(tax.item, parentTrashed: true, top: b.family.rootId, from: .family(b.family.groupId))
            #expect(b.server.node(b.tax.id)?.parentId == b.family.rootId)
        }

        /*
         * The gate the screens ask, over the family's real states. Fails if a family whose check got no answer (its rows still
         * shown) is taken for one this phone may write in, or a row for another Trash's.
         */
        @Test(.timeLimit(.minutes(2))) func aFamilyThatGivesNoAnswerTakesNoWrite() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let row = try #require(try await b.vault.trashList(inFamily: b.family.workspaceId).rows.first)
            let (group, place, own) = (b.family.groupId, TrashPlace.family(b.family.groupId), b.family.personal)
            let accepted = await b.phone.sync.sync(b.family.summary)
            let silent = FamilyState.failed(FamilyWords.noAnswer, .noAnswer)
            #expect(FamilyListings().admits(FamilyListings().mark(group), state: silent), "its rows stay on screen")
            #expect(TrashGate.mayWrite(row.item, in: place, group: group, own: own, state: accepted))
            #expect(!TrashGate.mayWrite(row.item, in: place, group: group, own: own, state: silent))
            #expect(!TrashGate.mayWrite(row.item, in: place, group: group, own: own, state: nil))
            #expect(!TrashGate.mayWrite(row.item, in: .mine, group: group, own: own, state: accepted))
            // Nor before this account's own workspace is known.
            #expect(!TrashGate.mayWrite(row.item, in: .mine, group: group, own: nil, state: accepted))
            #expect(!TrashGate.mayWrite(row.item, in: .family(UUID().uuidString), group: group, own: own, state: accepted))
            // A share's row: no family's, and not this account's drive either.
            #expect(!TrashGate.mayWrite(row.item, in: .mine, group: nil, own: own, state: nil))
        }

        /*
         * A row of someone else's drive (a share's) is never deleted forever from here, whatever list it came in. Fails if
         * anything not a family's is taken for this account's own.
         */
        @Test(.timeLimit(.minutes(2))) func aRowOfAnotherDriveIsNeverDeletedForever() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let theirs = NodeView(id: b.family.fileId, workspaceId: UUID().uuidString.lowercased(), parentId: "x", kind: "file", keyEpoch: 1, parentKeyEpoch: 1,
                                  keyEnvelope: "", metadataVersion: 1, metadataEnvelope: "", currentVersion: nil, trashedAt: "2026-12-01T10:00:00.000Z",
                                  changeSeq: 1, createdAt: nil, updatedAt: nil)
            let row = Opened(node: theirs, metadata: NodeMetadata(name: "Theirs", mime: nil, size: 1, modified: nil, attributes: [:]), nodeKey: nil)
            b.server.clearRequests()
            await #expect(throws: (any Error).self) { try await b.vault.purge(row, from: .mine, allowed: { true }) }
            #expect(b.server.writes.isEmpty)
        }
    }
}
