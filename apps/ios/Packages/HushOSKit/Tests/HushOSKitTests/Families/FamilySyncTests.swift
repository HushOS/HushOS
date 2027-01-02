import CryptoKit
import Foundation
import HushOSCore
import os
import Synchronization
import Testing
@testable import HushOSKit

/*
 * A family synced on the phone against a stub of the group routes, with real member lists the
 * core signs and accepts (docs/groups-mobile-plan.md, iOS 1): a served chain short of the device
 * record is refused, a fork shows the warning and leaves nothing open, a not-member answer wipes
 * what the phone kept but keeps the settings pin, and a late acceptance never writes an older
 * record over a newer one. Each fails if its guard in FamilySync or FamilyRecords is removed.
 */
extension OnFakeDrive {
    @Suite struct FamilySyncTests {
        @Test func aMembersFolderOpensAndItsCreatorsFileIsVerifiedByTheFamily() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }

            guard case .accepted(let view) = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(view.rosterVersion == 2)
            #expect(view.members.map(\.userId).sorted() == [family.creator.userId, family.member.userId].sorted())
            let area = try #require(view.areas.first)
            #expect(area.name == "Photos" && area.openable && area.write == .writable)
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId)?.rosterVersion == 2)

            let children = try await phone.vault.children(of: family.rootId)
            #expect(children.map(\.name) == ["Recipes.txt"])
            let verdict = await phone.sync.verdict(of: try #require(children.first).node, groupId: family.groupId)
            // The member never compared the creator's words: the family's member list vouches for them.
            #expect(verdict.mark == nil)
            #expect(verdict.verifiedBy == "Verified by Lindqvist family")
        }

        /*
         * The record is at roster 3 and the settings pin only at 2 (an older save from another
         * device). The server serves roster 2 as the head again: from version 1 the record's own
         * pin must still be a mark, so it is a rollback, and nothing opens.
         */
        @Test func aChainShortOfTheDeviceRecordIsRefusedAndTheFamilyCouldntBeChecked() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2, family.r3], pin: try family.pin(through: [family.r1, family.r2]))
            let first = try await family.phone(server)
            guard case .accepted = await first.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(first.records.read(userId: family.member.userId, groupId: family.groupId)?.rosterVersion == 3)
            first.done()

            // Later, a fresh start of the app: the settings pin is back at roster 2, and the server serves only that far.
            try server.storeSettings(pin: try family.pin(through: [family.r1, family.r2]))
            server.serve(chain: [family.r1, family.r2], ignoringAfter: true)
            server.clearRequests()
            let later = try await family.phone(server, records: first.records)
            defer { later.done() }
            guard case .failed = await later.sync.sync(family.summary) else { Issue.record("a rollback below the record was accepted"); return }
            #expect(!server.requested("/api/drive/spaces"))
            #expect(!later.vault.areaLedger.isArea(workspaceId: family.workspaceId))
            #expect(later.records.read(userId: family.member.userId, groupId: family.groupId)?.rosterVersion == 3)
        }

        /*
         * The server replays older settings (a rollback) after the family was accepted: the sync is
         * refused before the core is asked, and the core stops opening the family too, so neither a
         * listing nor a queued upload goes through the chain the earlier sync committed. Fails if a
         * refusal only clears the app's own rows.
         */
        @Test func aSettingsRollbackStopsTheCoreOpeningTheFamily() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(try await phone.vault.children(of: family.rootId).map(\.name) == ["Recipes.txt"])
            // Another device saves; this phone reads it, then the server serves the copy from before.
            let older = server.settingsSnapshot()
            try server.editSettings { _ in }
            let clock = OnFakeDrive.SettingsReuseTests.Clock()
            await phone.vault.useSettingsClock { clock.instant }
            // Each sync past the window one settings read serves (Vault.settingsToLook), so each reads them afresh.
            clock.pass(Vault.settingsReuse)
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("the newer settings weren't read"); return }
            older()
            clock.pass(Vault.settingsReuse)
            guard case .failed(_, .refusal) = await phone.sync.sync(family.summary) else {
                Issue.record("a settings rollback wasn't refused")
                return
            }
            do {
                _ = try await phone.vault.children(of: family.rootId)
                Issue.record("the refused family's folder was listed again")
            } catch {}
            #expect(await phone.vault.item(family.fileId) == nil)
            // The upload queue opens the family for its write, then writes: neither goes.
            server.clearRequests()
            let source = try temporaryFile("note.txt", Data("x".utf8))
            await #expect(throws: (any Error).self) { try await phone.sync.ensureOpen(family.groupId) }
            await #expect(throws: (any Error).self) {
                _ = try await phone.vault.upload(fileURL: source, name: "note.txt", mime: "text/plain", in: family.rootId, replacing: nil)
            }
            #expect(server.writes.isEmpty)
        }

        /*
         * Photo backup is stopped as its look at the family waits for other work on it, and then in the middle of one. Fails if the
         * server is asked anything more for a pass that is over, or if a check that it began fails with it: that is what the screens
         * and the Files app hear of the family.
         */
        @Test func aStoppedPassLeavesTheFamilyAsItIs() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            let said = Mutex(0), (gate, open) = AsyncStream<Void>.makeStream(), (begun, begins) = AsyncStream<Void>.makeStream()
            let sync = phone.sync, id = family.groupId
            sync.onReleases { _ in said.withLock { $0 += 1 } }
            _ = try await sync.list()
            let other = Task {
                await sync.exclusive(id) {
                    begins.finish()
                    for await _ in gate {}
                }
            }
            for await _ in begun {}
            server.clearRequests()
            func looks(_ turn: BackupTurn) -> Task<Void, any Error> {
                Task { try await BackupTurn.$current.withValue(turn) { try await sync.ensureOpen(id) } }
            }
            let first = BackupTurn(), waits = looks(first)
            try await Task.sleep(for: .milliseconds(100))
            first.stops()
            open.finish()
            await #expect(throws: (any Error).self) { try await waits.value }
            await other.value
            #expect(server.lock.withLock { server.requests.isEmpty })

            server.lock.withLock { server.holds = { $0.url?.path.hasSuffix("/rosters") == true } }
            let second = BackupTurn(), goes = looks(second)
            #expect(await server.arrived())
            second.stops()
            server.heldRelease.signal()
            try await goes.value
            #expect(phone.vault.areaLedger.isArea(workspaceId: family.workspaceId) && said.withLock { $0 } == 0)

            // A pass that is over as it asks for the list: an open editor of the family goes on saving.
            #expect(sync.lastCheckAccepted(id))
            await #expect(throws: (any Error).self) { try await BackupTurn.$current.withValue(second) { _ = try await sync.list() } }
            #expect(sync.lastCheckAccepted(id))
        }

        /*
         * The member list names the member's own drive as a family folder as well. Route 25 and the
         * folder ids decide what is the family's: the own drive is never handed to the screens as a
         * family folder, never saved in the device record, and a refusal of the family lets go of
         * its folder only. Fails if a roster's word alone makes a folder the family's.
         */
        @Test func aRosterNamingThePersonalDriveLeavesItPersonal() async throws {
            let family = try FamilyFixture(namingPersonal: true)
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            // Accepted, its folders not opened yet (route 25 fails): the record names none of what the roster alone says.
            server.spacesFail = true
            _ = await phone.sync.sync(family.summary)
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId)?.areas.contains(family.personal) == false,
                    "the device record saved the own drive on a roster's word")
            server.spacesFail = false
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(await phone.sync.familyAreas()[family.personal] == nil, "the own drive was handed to the screens as a family folder")
            #expect(!(await phone.vault.isFamilyWorkspace(family.personal)))
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId)?.areas == [family.workspaceId])
            #expect(await phone.sync.knownAreas(family.groupId) == [family.workspaceId])
            // Refused (a fork after roster 3): the family's folder goes, the own drive stays out of it.
            server.serve(chain: [family.r1, family.r2, family.r3])
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("roster 3 not accepted"); return }
            server.serve(chain: [family.r1, family.r2, family.r3Fork, family.r4Fork])
            guard case .fork = await phone.sync.sync(family.summary) else { Issue.record("no warning"); return }
            #expect(await phone.sync.familyAreas()[family.personal] == nil)
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId)?.areas == [family.workspaceId])
        }

        /*
         * This phone holds a record of another family whose saved folders name this family's folder
         * (its member list listed it). Refusing or wiping that other family leaves this family's rows,
         * keys and opened copies alone. Fails if a saved record lets one family clear another's.
         */
        @Test func lettingGoOfAnotherFamilyLeavesThisFamilysFolder() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId)?.areas == [family.workspaceId])
            _ = try await phone.vault.children(of: family.rootId)
            let folder = try #require(TemporaryCopies.openedFolder(itemId: family.fileId, version: "v1", familyWorkspace: family.workspaceId, in: phone.temporary))
            let copy = folder.appendingPathComponent("Recipes.txt")
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try Data("Pancakes".utf8).write(to: copy)
            let other = try newId(kind: .group, scopeId: family.creator.userId).id
            try phone.records.put(userId: family.member.userId, groupId: other, FamilyRecords.Row(envelope: "e30", rosterVersion: 1, areas: [family.workspaceId], areasProven: true))
            await phone.sync.refuse(other)
            try? await phone.sync.wipe(other)
            #expect(FileManager.default.fileExists(atPath: copy.path), "the other family's cleanup deleted this family's copy")
            #expect(await phone.vault.item(family.rootId) != nil, "the other family's cleanup dropped this family's rows")
            #expect(try await phone.vault.children(of: family.rootId).map(\.name) == ["Recipes.txt"])
        }

        /*
         * A family file was opened, then its folder deleted elsewhere while the app was closed. After
         * the relaunch the sync finds the folder gone: its copy goes then, before the record lets go of
         * it, and a later removal leaves no copy anywhere. Fails if a relaunch's acceptance replaces
         * the record's folders (nothing is proven yet), or a folder leaves the record before its copies.
         */
        @Test func aFolderDeletedWhileTheAppWasClosedLeavesNoCopy() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let first = try await family.phone(server)
            guard case .accepted = await first.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await first.vault.children(of: family.rootId)
            let folder = try #require(TemporaryCopies.openedFolder(itemId: family.fileId, version: "v1", familyWorkspace: family.workspaceId, in: first.temporary))
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let copy = folder.appendingPathComponent("Recipes.txt")
            try Data("Pancakes".utf8).write(to: copy)
            first.done()

            // Deleted elsewhere while the app was closed; relaunched over the same records, guard and temporary folder.
            server.areaListed = false
            let later = try await family.phone(server, records: first.records, guards: first.guards)
            defer { later.done() }
            guard case .accepted = await later.sync.sync(family.summary) else { Issue.record("not accepted after the relaunch"); return }
            #expect(!FileManager.default.fileExists(atPath: copy.path), "the deleted folder's copy outlived it")
            #expect(later.records.read(userId: family.member.userId, groupId: family.groupId)?.areas == [])
            server.notMember = true
            #expect(await later.sync.sync(family.summary) == .wiped)
            #expect(!FileManager.default.fileExists(atPath: folder.path))
        }

        /* A decrypted copy of `itemId` in a family folder's copies under `temporary`, as an earlier open left it. */
        private func copy(_ itemId: String, in workspaceId: String, under temporary: URL) throws -> URL {
            let folder = try #require(TemporaryCopies.openedFolder(itemId: itemId, version: "v1", familyWorkspace: workspaceId, in: temporary))
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let file = folder.appendingPathComponent("copy.txt")
            try Data("plaintext".utf8).write(to: file)
            return file
        }

        /*
         * Copies are swept by what families hold, not by what a record remembers: one in a folder no
         * family holds goes when the families start and after every sync that finds a folder set,
         * while an accepted family's own copy stays; after a not-member nothing of it stays. Fails
         * if a copy outlives the families when no record names its folder.
         */
        @Test func copiesOfFoldersNoFamilyHoldsAreSweptAndAnAcceptedFamilysStay() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let guards = familyGuards(family.member)
            let temporary = guards.folder.deletingLastPathComponent().appendingPathComponent(guards.folder.lastPathComponent + "-tmp", isDirectory: true)
            // Left by an earlier run, in a folder nothing remembers.
            let leftover = try copy(family.fileId, in: UUID().uuidString.lowercased(), under: temporary)
            let phone = try await family.phone(server, guards: guards)
            defer { phone.done() }
            #expect(!FileManager.default.fileExists(atPath: leftover.path), "a copy no family holds outlived the start")
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)
            let own = try copy(family.fileId, in: family.workspaceId, under: temporary)
            let stray = try copy(family.fileId, in: UUID().uuidString.lowercased(), under: temporary)
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted again"); return }
            #expect(FileManager.default.fileExists(atPath: own.path), "the accepted family's copy was swept")
            #expect(!FileManager.default.fileExists(atPath: stray.path), "a copy no family holds outlived a sync")
            let another = try copy(family.fileId, in: UUID().uuidString.lowercased(), under: temporary)
            server.notMember = true
            #expect(await phone.sync.sync(family.summary) == .wiped)
            #expect(!FileManager.default.fileExists(atPath: own.path))
            #expect(!FileManager.default.fileExists(atPath: another.path))
        }

        /* An ended session's sweep deletes nothing: the copies there now may be the next session's. */
        @Test func anEndedSessionSweepsNothing() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let account = CopyEpoch()
            let phone = try await family.phone(server, account: account)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            TemporaryCopies.endAccount(account)
            let next = try copy(family.fileId, in: UUID().uuidString.lowercased(), under: phone.temporary)
            await phone.sync.sweepCopies()
            await phone.sync.refuse(family.groupId)
            #expect(FileManager.default.fileExists(atPath: next.path), "an ended session swept the next one's copy")
        }

        /*
         * A sync of the last session answers not-member after the account signed in again (its session
         * ended; its task can't be cancelled). Its wipe deletes nothing the new session wrote: not the
         * copy it opened, not the record it saved. Fails if an ended session's cleanup reaches the
         * shared paths.
         */
        @Test func aClosedSessionsLateWipeDeletesNothingTheNewSessionWrote() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let account = CopyEpoch()
            let old = try await family.phone(server, account: account)
            defer { old.done() }
            guard case .accepted = await old.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            // Signed out, then in again: a new vault and sync over the same records, guard and temporary folder.
            TemporaryCopies.endAccount(account)
            let now = try await family.phone(server, records: old.records, guards: old.guards, account: account)
            guard case .accepted = await now.sync.sync(family.summary) else { Issue.record("not accepted again"); return }
            _ = try await now.vault.children(of: family.rootId)
            let folder = try #require(TemporaryCopies.openedFolder(itemId: family.fileId, version: "v1", familyWorkspace: family.workspaceId, in: now.temporary))
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let copy = folder.appendingPathComponent("Recipes.txt")
            try Data("Pancakes".utf8).write(to: copy)
            // The old session's late not-member, wiped by its own sync.
            try? await old.sync.wipe(family.groupId)
            #expect(FileManager.default.fileExists(atPath: copy.path), "the old session's wipe deleted the new session's copy")
            #expect(now.records.read(userId: family.member.userId, groupId: family.groupId) != nil, "the old session's wipe deleted the new session's record")
            #expect(await now.vault.item(family.rootId) != nil)
            // Nor does it write one.
            let row = FamilyRecords.Row(envelope: "e30", rosterVersion: 99, areas: [])
            let oldRecords = await old.sync.records
            #expect(throws: (any Error).self) { try oldRecords.put(userId: family.member.userId, groupId: family.groupId, row) }
            #expect(now.records.read(userId: family.member.userId, groupId: family.groupId)?.rosterVersion == 2)
        }

        /*
         * The creator is pinned first-seen and this phone's contact guard took their keys, the ones
         * the member list serves. Another device then saves the creator first-seen with other keys
         * (Continue over a change there); this phone's guard still holds the member list's. Judging
         * goes by the pins the guard allows, so the creator's files read as they did, never "Keys
         * don't match". Fails if a judgement takes the settings' pins over the guard's.
         */
        @Test func aPinAnotherDeviceChangedNeverJudgesAgainstThisPhonesGuard() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            func firstSeen(_ keys: IdentityKeys) throws -> ContactPin {
                let served = ServedKeys(keyVersion: keys.keyVersion, encryptionPublicKey: keys.encryptionPublicKey, signingPublicKey: keys.signingPublicKey,
                                        mlDsaPublicKey: keys.mlDsaPublicKey!, kemPublicKey: keys.kemPublicKey!)
                return ContactPin(userId: family.creator.userId, email: "sam@example.com", name: "Sam", keys: try pinOfServed(served: served, verified: false),
                                  pinnedAt: "2026-10-28T00:00:00.000Z", firstSeen: "family")
            }
            try server.editSettings { $0.setPin(try firstSeen(family.creator.keys)) }
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            // This phone's guard takes the creator's keys on first use.
            #expect(try await phone.vault.effectivePins().contains { $0.userId == family.creator.userId })
            let before = try #require(await phone.sync.verdicts(of: [family.file], groupId: family.groupId).first)
            #expect(before.mark?.label != "Keys don’t match")

            // Another device's save: the creator first-seen under other keys. This phone's guard is untouched.
            let other = try FamilyPerson()
            try server.editSettings { $0.setPin(try firstSeen(other.keys)) }
            await phone.vault.forgetSigners()
            // Read again (the settings come with the guard's view), so the settings' pin is the other device's now.
            _ = try await phone.vault.effectivePins()
            #expect(await phone.vault.knownPins()[family.creator.userId]?.signingPublicKey == other.keys.signingPublicKey)
            let after = try #require(await phone.sync.verdicts(of: [family.file], groupId: family.groupId).first)
            #expect(after.mark?.label != "Keys don’t match", "the creator's file was judged against keys this phone's guard never accepted")
            #expect(after == before)
        }

        /*
         * A family opened on this phone, then the server shows another history from version 3:
         * the hard warning, and what was opened of its folders is gone, so nothing in them opens.
         */
        @Test func aForkShowsTheWarningAndOpensNothing() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2, family.r3], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)

            // The continuation names a head this device never saw; from version 1 it branches at 3.
            server.serve(chain: [family.r1, family.r2, family.r3Fork, family.r4Fork])
            server.clearRequests()
            guard case .fork(let fork) = await phone.sync.sync(family.summary) else { Issue.record("no warning"); return }
            #expect(fork.memberList && fork.version == 3)
            #expect(Set(fork.sides.flatMap(\.from)).contains("what the server shows now"))
            #expect(!server.requested("/api/drive/spaces"))
            #expect(await phone.vault.item(family.rootId) == nil)
            #expect(await phone.vault.item(family.fileId) == nil)
            // The core holds the family's keys back after the fork: the listing, asked in the family's workspace, is refused
            // there, not by the app.
            do {
                _ = try await phone.vault.children(of: family.rootId, in: family.workspaceId)
                Issue.record("a forked family's folder listed")
            } catch {
                #expect(FamilyWords.error(error) == FamilyWords.openAgain)
            }
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId)?.rosterVersion == 3)
        }

        /*
         * The grant opened the folder's current key, so the ledger wrapped it as this account's
         * self-grant and the phone stored it (route 23). Later the creator's account is gone (route 6
         * serves no identity for the granter): a fresh start opens the folder from the self-grant,
         * and stores nothing again. Fails without the self-grant opener or without storing it.
         */
        @Test func aFolderWhoseGranterIsGoneOpensFromTheSelfGrantThisPhoneStored() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let route23 = "/api/groups/\(family.groupId)/areas/\(family.workspaceId)/self-grant"
            let first = try await family.phone(server)
            guard case .accepted = await first.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(server.count(route23, method: "PUT") == 1)
            let stored = try #require(server.selfGrant)
            #expect((stored["workspaceId"] as? String) == family.workspaceId && (stored["keyVersion"] as? NSNumber)?.intValue == 1)
            first.done()

            server.granterGone = true
            server.clearRequests()
            let later = try await family.phone(server, records: first.records)
            defer { later.done() }
            guard case .accepted(let view) = await later.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let area = try #require(view.areas.first)
            #expect(area.name == "Photos" && area.openable)
            #expect(try await later.vault.children(of: family.rootId).map(\.name) == ["Recipes.txt"])
            #expect(!server.requested(route23, method: "PUT"))
        }

        /*
         * A grant envelope and a granter key that don't decode (a server's junk) are no reason to stop:
         * the stored self-grant still opens the folder, as on the web. Fails if a decode error aborts
         * the folder before the ledger is asked.
         */
        @Test func aGrantThatDoesNotDecodeStillLetsTheSelfGrantOpenTheFolder() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let first = try await family.phone(server)
            guard case .accepted = await first.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(server.selfGrant != nil)
            first.done()

            server.malformedGrant = true
            let later = try await family.phone(server, records: first.records)
            defer { later.done() }
            guard case .accepted(let view) = await later.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let area = try #require(view.areas.first)
            #expect(area.name == "Photos" && area.openable)
        }

        /* The break-check's other half: with the granter gone and no self-grant stored, nothing of the folder opens. */
        @Test func aFolderWhoseGranterIsGoneAndNoSelfGrantDoesNotOpen() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            server.granterGone = true
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted(let view) = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let area = try #require(view.areas.first)
            #expect(area.name == nil && !area.openable && area.write == .readOnly)
            #expect(server.selfGrant == nil)
        }

        private static let version = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d"

        /* What editors of `ref` had unsaved, to its picture and its text, kept as they keep it (`asked`: as they opened). Whether it was. */
        @discardableResult
        private func keep(_ family: FamilyFixture, _ phone: FamilyFixture.Phone, _ ref: NodeRef, asked: DraftGeneration? = nil) async throws -> Bool {
            let asked = asked ?? phone.drafts.generation
            let (key, place) = (try await phone.vault.unlockAccount(), DraftPlace(userId: family.member.userId, workspaceId: ref.workspaceId, nodeId: ref.nodeId))
            let work = PictureWork(base: Self.version, source: Self.version, parent: nil, saved: ImageEdit([]), changes: ImageEdit([.rotate(turns: 1)]), known: [:], photo: "a.jpg", apart: false)
            let typed = Draft(frame: DraftFrame(baseVersionId: Self.version, format: TextFormat(encoding: .utf8, lineEnding: .lf, mixed: false), savedAt: UInt64(Date().timeIntervalSince1970 * 1000)),
                              text: "mine", selection: DraftSelection(from: 0, to: 0), sourceVersionId: Self.version)
            let picture = phone.drafts.write(work, of: Data("picture".utf8), at: place, key: key, asked: asked)
            let text = phone.drafts.write(typed, at: place, key: key, asked: asked)
            #expect(picture == text)
            return text
        }

        /* How much of it is on the phone: the picture's, the text's. */
        private func held(_ phone: FamilyFixture.Phone, _ ref: NodeRef) async -> Int {
            let picture = await phone.vault.holdsDraft(at: ref, picture: true, store: phone.drafts)
            let text = await phone.vault.holdsDraft(at: ref, picture: false, store: phone.drafts)
            return (picture ? 1 : 0) + (text ? 1 : 0)
        }

        /* What the screens do with an editor of `ref` opened when `opened` families had ended: one waiting to come back, one still loading, and an open one. */
        @MainActor private func screens(_ vault: Vault, _ ref: NodeRef, opened: Int = 0) -> (waits: Bool, open: EditAccess) {
            let at = KeptEditor(ref: ref, image: true, unsaved: true, offered: false, grant: nil, ends: opened)
            let ended = { (editor: KeptEditor) in vault.familyEnded(editor.ref.workspaceId, since: editor.ends) }
            var (waiting, loading) = (KeptEditor?.some(at), KeptEditor?.none)
            KeptEditor.follow(&waiting, ended: ended)
            KeptEditor.left(&loading, at, ended: ended)
            return (waiting == at && loading == at, .family(removed: ended(at), write: nil))
        }

        /* Counts what a phone does, from whatever thread it does it on. */
        private final class Tally: Sendable {
            private let state = OSAllocatedUnfairLock(initialState: [String]())
            func add(_ name: String) { state.withLock { $0.append(name) } }
            var names: [String] { state.withLock { $0 } }
        }

        /*
         * The server says not-member with no editor of the family open and nothing on the screens that names its files. Fails if what was
         * unsaved in its folders stays, on the phone where nothing would delete it any more; if the account's own goes; if the screens
         * aren't told; if an editor that was open writes it again; if one stays because they were let in again before the screens looked; or
         * if somebody invited back can't edit there again.
         */
        @Test func aFamilysEndTakesWhatIsUnsavedInItsFolders() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let id = "5f0c1d2e-3a4b-4c5d-9e6f-7a8b9c0d1e2f"
            let (theirs, own) = (NodeRef(workspaceId: family.workspaceId, nodeId: id), NodeRef(workspaceId: family.personal, nodeId: id))
            let opened = phone.drafts.generation
            for ref in [theirs, own] { #expect(try await keep(family, phone, ref)) }
            let told = Tally()
            phone.vault.familyEnds.listen { told.add("ended") }
            server.notMember = true
            #expect(await phone.sync.sync(family.summary) == .wiped)
            #expect(await held(phone, theirs) == 0)
            #expect(await held(phone, own) == 2)
            #expect(told.names == ["ended"] && phone.vault.familyEnded(family.workspaceId.uppercased(), since: 0) && !phone.vault.familyEnded(family.personal, since: 0))
            #expect(try await !keep(family, phone, theirs, asked: opened))
            server.notMember = false
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted again"); return }
            let (before, after) = (await screens(phone.vault, theirs), await screens(phone.vault, theirs, opened: phone.vault.familyEnds.count))
            #expect(!before.waits && before.open == .lost)
            #expect(after.waits && after.open == .uncertain)
            #expect(try await keep(family, phone, theirs, asked: phone.drafts.generation))
            #expect(await held(phone, theirs) == 2)
        }

        /*
         * What a version before 2.0.0 left straight in the store, of a file this phone lists: known by the rows open in this process, or
         * only by the change feed's on the disk. Fails if the family ends with it left, or if its rows are forgotten before it is looked for.
         */
        @Test(arguments: [true, false]) func aFamilysEndTakesWhatAnEarlierVersionKept(listed: Bool) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            server.lock.withLock { server.rotations.feedBySequence = true }
            var phone = try await family.phone(server)
            defer { phone.done() }
            let file = FileManager.default.temporaryDirectory.appendingPathComponent("mirror-\(UUID().uuidString).sqlite")
            if !listed { await phone.vault.useMirror(try #require(Mirror(url: file)), page: 50) }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            if listed { _ = try await phone.vault.children(of: family.rootId) } else {
                await phone.vault.buildCatalogue()
                await phone.vault.indexFamilyAreas([family.workspaceId])
                // As the app's next start finds it: nothing of the folder was opened yet.
                phone = try await family.phone(server, records: phone.records, guards: phone.guards)
                await phone.vault.useMirror(try #require(Mirror(url: file)), page: 50)
            }
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            try await keep(family, phone, ref)
            let spot = try phone.drafts.spot(DraftPlace(userId: family.member.userId, workspaceId: ref.workspaceId, nodeId: ref.nodeId), key: try await phone.vault.unlockAccount())
            let (from, slot) = (spot.now.deletingLastPathComponent(), spot.now.lastPathComponent)
            for name in try FileManager.default.contentsOfDirectory(atPath: from.path) where name.hasPrefix(slot) {
                try FileManager.default.moveItem(at: from.appendingPathComponent(name), to: phone.drafts.folder.appendingPathComponent(name))
            }
            #expect(await held(phone, ref) == 2)
            server.notMember = true
            #expect(await phone.sync.sync(family.summary) == .wiped)
            #expect(await held(phone, ref) == 0)
            #expect(phone.drafts.names().isEmpty)
        }

        enum Unsettled: CaseIterable { case tooMany, busy, noAnswer, aPage, signedOut, outdated, notServed, unknownCode, refusedList, unreadableRecord, brokenRecord }

        /*
         * The first check after the lock fails for now, the member list is refused, which may be this version's fault or the server's, or this
         * phone's own record can't be read: the unsaved changes stay, an open editor only stops saving, and once the family is accepted they
         * are still there. Fails if a check that settled nothing so much as asks for somebody's work to be deleted.
         */
        @Test(arguments: Unsettled.allCases) func aFamilyThatCantBeCheckedKeepsWhatIsUnsaved(_ answer: Unsettled) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let first = try await family.phone(server)
            guard case .accepted = await first.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            first.done()
            let phone = try await family.phone(server, records: first.records, guards: first.guards)
            defer { phone.done() }
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            try await keep(family, phone, ref)
            let steps = Tally()
            await phone.sync.stop { steps.add($0) }
            let record = phone.records.folder.appendingPathComponent("\(family.member.userId.lowercased())_\(family.groupId).json")
            #expect(FileManager.default.fileExists(atPath: record.path))
            switch answer {
            case .tooMany: (server.rostersFail, server.rostersFailStatus) = (true, 429)
            case .busy: (server.rostersFail, server.rostersFailStatus) = (true, 503)
            case .noAnswer: (server.rostersFail, server.rostersFailStatus) = (true, 0)
            case .aPage: server.rostersAnswer = (200, Data("<html>Sign in to the Wi-Fi</html>".utf8))
            case .signedOut: server.unauthorized = true
            case .outdated: server.rostersAnswer = Self.outdated
            case .notServed: server.rostersAnswer = Self.notServed
            case .unknownCode: server.rostersAnswer = (403, ["code": "not-today", "message": "Not today."])
            case .refusedList: server.serve(chain: [family.r1, family.r3], ignoringAfter: true)
            case .unreadableRecord:
                try JSONEncoder().encode(FamilyRecords.Row(envelope: "AAAA", rosterVersion: 2, areas: [family.workspaceId], areasProven: true)).write(to: record)
            case .brokenRecord: try Data("{".utf8).write(to: record)
            }
            let found = await phone.sync.syncRevised(family.summary)
            let ofTheRecord = answer == .unreadableRecord || answer == .brokenRecord
            let cause: FamilySync.FailureCause = switch answer {
            case .tooMany, .busy, .noAnswer, .aPage: .noAnswer
            case .signedOut: .session
            case .outdated: .outdated
            default: .refusal
            }
            if !ofTheRecord { #expect(found.cause == cause, "\(found.state)") }
            // Only no answer leaves it on screen, and only an answer about the family takes its location from Files.
            #expect(found.state.unanswered == (cause == .noAnswer) || ofTheRecord)
            #expect(FamilyReleases.letsGo(found.state) != (cause == .noAnswer) || ofTheRecord)
            #expect(found.letsFilesGo == (cause == .refusal) || ofTheRecord)
            if answer == .outdated { #expect(FamilySync.checkProblem(found.state) == AppUpdate.words) }
            if answer == .notServed { #expect(FamilySync.checkProblem(found.state) == "Families aren’t available on this server.") }
            #expect(steps.names.isEmpty && !phone.vault.familyEnded(family.workspaceId, since: 0))
            let shown = await screens(phone.vault, ref)
            #expect(shown.waits && shown.open == .uncertain)
            #expect(await held(phone, ref) == 2)
            // A session that ended stays over: they sign in again.
            if answer == .signedOut { return }
            (server.rostersFail, server.rostersAnswer) = (false, nil)
            server.serve(chain: [family.r1, family.r2])
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted again"); return }
            #expect(await held(phone, ref) == 2)
        }

        static var outdated: (Int, Any) { (426, ["code": "unsupported", "message": "Update ios to version 9.0.0 or later to keep using Drive."]) }
        static var notServed: (Int, Any) { (501, ["code": "unsupported", "message": "This server does not offer groups yet."]) }

        /*
         * An upload waiting for its family, whose check or whose list gets no answer, waits for one as for a connection; refused, it
         * stops in the family's words, and an app too old waits for the update. A refused list says nothing of the family, so it waits
         * for one that comes, but for a server without families. Fails if a busy server or a refused list ends an upload, or if a
         * refusal of the family is taken for the network and asked again for good.
         */
        @Test(arguments: [true, false]) func anUploadWaitsForAnAnswerAndStopsAtARefusal(theList: Bool) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            if !theList { _ = try await phone.sync.list() }
            func ended(_ answer: (Int, Any)) async -> (any Error)? {
                server.lock.withLock { if theList { server.groupsAnswer = answer } else { server.rostersAnswer = answer } }
                do { try await phone.sync.ensureOpen(family.groupId); return nil } catch { return error }
            }
            for status in [0, 408, 429, 503] {
                let error = try #require(await ended((status, ["code": "unavailable", "message": "Not now."])))
                #expect(Resumable.retryable(error), "\(status): \(error)")
            }
            for refusal in [Self.notServed, (403, ["code": "not-today", "message": "Not today."])] {
                let error = try #require(await ended(refusal))
                #expect(Resumable.retryable(error) == (theList && refusal.0 == 403) && !FamilyUploads.notInFamily(error), "\(refusal.0): \(error)")
            }
            #expect(AppUpdate.needed(try #require(await ended(Self.outdated))))
            server.lock.withLock { (server.groupsAnswer, server.rostersAnswer) = (nil, nil) }
            #expect(await ended((200, [:])) != nil)
            server.lock.withLock { (server.groupsAnswer, server.rostersAnswer) = (nil, nil) }
            try await phone.sync.ensureOpen(family.groupId)
        }

        /*
         * The account's settings, which a check reads the family's mark from, get no answer: that says as little as a member list
         * that didn't come. Fails if a busy server there closes a family, or if a refusal there leaves it open.
         */
        @Test func settingsWithoutAnAnswerDecideNothing() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            let clock = OnFakeDrive.SettingsReuseTests.Clock()
            await phone.vault.useSettingsClock { clock.instant }
            for (answer, cause) in [((503, ["message": "Unavailable."]), .noAnswer), ((429, ["message": "Wait."]), .noAnswer), ((403, Data("<html>".utf8)), .noAnswer),
                                    ((200, Data("<html>".utf8)), .noAnswer), ((403, ["message": "Not now."]), .refusal)] as [((Int, Any), FamilySync.FailureCause)] {
                server.settingsAnswer = nil
                clock.pass(Vault.settingsReuse)
                guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
                server.settingsAnswer = answer
                clock.pass(Vault.settingsReuse)
                #expect(await phone.sync.syncRevised(family.summary).cause == cause, "\(answer)")
                // What was opened before opens on, but for a refusal.
                let listed = (try? await phone.vault.children(of: family.rootId))?.map(\.name)
                #expect(listed == (cause == .noAnswer ? ["Recipes.txt"] : nil), "\(answer)")
                #expect(phone.sync.releases.take().isEmpty == (cause == .noAnswer), "\(answer)")
            }
        }

        /*
         * A family folder's own listing gets no answer, a busy server's or a page's: what its screen has stays. A refusal of the
         * folder in HushOS's words closes it, and it alone, until a listing comes: no answer after it opens nothing. Fails if a
         * page, or a busy server, is taken for the folder's end, if a 403 or 404 leaves it open, or if a no answer opens it again.
         */
        @Test func aFoldersListingWithoutAnAnswerIsNoRefusal() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let page = Data("<html>Sign in to the Wi-Fi</html>".utf8)
            func coded(_ code: String) -> [String: Any] { ["code": code, "message": "Not now."] }
            for (answer, quiet) in [((429, coded("rate-limited")), true), ((503, coded("unavailable")), true), ((403, page), true), ((404, page), true),
                                    ((426, page), true), ((403, ["message": "Access denied"]), true), ((404, ["code": "blocked"]), true),
                                    ((403, coded("forbidden")), false), ((404, coded("not-found")), false), ((403, coded("not-today")), false),
                                    ((426, coded("unsupported")), false), ((501, coded("unsupported")), false)] as [((Int, Any), Bool)] {
                var refused = RefusedFolders()
                func listing(_ answer: (Int, Any)) async throws -> Error {
                    server.keptRoute = { _, rest, _, _ in rest.last == "children" ? answer : nil }
                    do { _ = try await phone.vault.children(of: family.rootId) } catch { return error }
                    Issue.record("\(answer) listed it")
                    throw CancellationError()
                }
                let error = try await listing(answer)
                #expect(FamilySync.transient(error) == quiet, "\(answer): \(error)")
                #expect(refused.closes(family.rootId, after: error) == !quiet, "\(answer)")
                for silent in [(404, page), (503, coded("unavailable"))] as [(Int, Any)] {
                    #expect(refused.closes(family.rootId.uppercased(), after: try await listing(silent)) == !quiet, "\(answer), then \(silent)")
                    #expect(!refused.closes("another", after: try await listing(silent)), "\(answer), then \(silent)")
                }
                refused.listed(family.rootId)
                #expect(!refused.closes(family.rootId, after: try await listing((503, coded("unavailable")))), "\(answer), then a listing")
            }
            server.keptRoute = nil
            #expect(try await phone.vault.children(of: family.rootId).map(\.name) == ["Recipes.txt"])
        }

        /*
         * The families' list refused, in HushOS's words or as something this app can't place, closes the family on screen and lets go
         * of nothing; no answer, a page in front of the server's included, leaves it. The next good list opens it again. Fails if a
         * refused list leaves a family open, if a page closes it, if either costs the phone its keys or its place in Files, or if a
         * server that had families is never asked again; or if a check of one family alone may open it while the list is refused.
         */
        @Test func aRefusedListClosesWhatIsShownAndAGoodOneOpensIt() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            let open = await phone.sync.sync(family.summary)
            guard case .accepted = open else { Issue.record("\(open)"); return }
            _ = phone.sync.releases.take()
            func met(_ answer: (Int, Any), _ states: [String: FamilyState]) async throws -> FamilyListFailure {
                server.lock.withLock { server.groupsAnswer = answer }
                defer { server.lock.withLock { server.groupsAnswer = nil } }
                do { _ = try await phone.sync.listReconciling() } catch { return FamilyListFailure(error, served: true, states: states) }
                Issue.record("\(answer) was taken for a list")
                throw CancellationError()
            }
            let page = Data("<html>Sign in to the Wi-Fi</html>".utf8)
            let shown = [family.groupId: open]
            let standing = phone.sync.standing
            for answer in [(0, [:]), (429, ["code": "rate-limited", "message": "Wait."]), (503, ["code": "unavailable", "message": "Not now."]),
                           (404, ["message": "Not found."]), (403, ["code": "blocked"]), (404, page), (403, page), (426, page), (200, page)] as [(Int, Any)] {
                let failure = try await met(answer, shown)
                #expect(failure.closed.isEmpty && !failure.unserved, "\(answer)")
                #expect(standing.listRefusal == nil && !standing.holds(open), "\(answer)")
            }
            for (answer, words) in [(Self.notServed, "Families aren’t available on this server."), (Self.outdated, AppUpdate.words),
                                    ((403, ["code": "not-today", "message": "Not today."]), "Something went wrong. Try again in a moment."),
                                    ((200, ["families": 1]), "Something went wrong. Try again.")] as [((Int, Any), String)] {
                let failure = try await met(answer, shown)
                let closed = try #require(failure.closed[family.groupId], "\(answer) left it open")
                #expect(FamilyReleases.letsGo(closed) && FamilySync.checkProblem(closed) == words, "\(answer): \(closed)")
                #expect(failure.unserved == (answer.0 == 501))
                #expect(FamilyListFailure.asksAgain(served: false, states: failure.closed))
                // No answer after it opens nothing; what a check accepts does.
                #expect(FamilyReleases.staysClosed(closed, after: .failed(FamilyWords.noAnswer, .noAnswer)) && !FamilyReleases.staysClosed(closed, after: open))
                #expect(!FamilyReleases.staysClosed(open, after: .failed(FamilyWords.noAnswer, .noAnswer)))
                // A check of the family alone doesn't, until a list comes; no answer about the list is none that came. An end always lands.
                _ = try await met((503, ["code": "unavailable", "message": "Not now."]), failure.closed)
                #expect(standing.listRefusal != nil && standing.holds(open) && standing.holds(.failed(FamilyWords.noAnswer, .noAnswer)), "\(answer)")
                #expect(!standing.holds(.wiped) && !standing.holds(closed), "\(answer)")
                _ = try await phone.sync.list()
                #expect(standing.listRefusal == nil && !standing.holds(open), "\(answer)")
            }
            // Its keys, its record and its place in Files are as they were, and the next list's check opens it.
            #expect(try await phone.vault.children(of: family.rootId).map(\.name) == ["Recipes.txt"] && phone.sync.releases.take().isEmpty)
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId) != nil)
            #expect(try await phone.sync.listReconciling().listed.map(\.id) == [family.groupId])
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not opened again"); return }
            // One that already ended says so still; and a server from before families, or without them, isn't asked for good.
            let gone = try await met(Self.notServed, [family.groupId: .wiped])
            #expect(gone.closed.isEmpty)
            let old = FamilyListFailure(GroupsAPIError(status: 404, code: nil, message: ""), served: nil, states: [:])
            #expect(old.unserved && !FamilyListFailure.asksAgain(served: false, states: [:]))
        }

        /*
         * A list asked for earlier ends refused, or without an answer, after a later one came. Fails if it is taken for the server's
         * newest word, so that the families close or an open editor stops saving; or if a refusal asked for later is no word either, so
         * that whatever an earlier one ends with opens them again.
         */
        @Test func anEarlierListRefusedLateClosesNothing() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let refusal: (Int, Any) = (403, ["code": "not-today", "message": "Not today."])
            for answer in [refusal, (503, ["code": "unavailable", "message": "Not now."])] as [(Int, Any)] {
                server.lock.withLock {
                    server.groupsAnswer = answer
                    server.holdsReply = { $0.url?.path.hasSuffix("/groups") == true }
                }
                let earlier = Task { try await phone.sync.list().map(\.id) }
                #expect(await server.arrived())
                server.lock.withLock { server.groupsAnswer = nil }
                #expect(try await phone.sync.list().map(\.id) == [family.groupId])
                server.heldRelease.signal()
                #expect(try await earlier.value == [family.groupId], "\(answer)")
                #expect(phone.sync.lastCheckAccepted(family.groupId), "\(answer)")
            }
            for (earliest, between) in [(nil, false), ((503, ["code": "unavailable", "message": "Not now."]), true), (refusal, true)] as [((Int, Any)?, Bool)] {
                server.lock.withLock {
                    server.groupsAnswer = earliest
                    server.holdsReply = { $0.url?.path.hasSuffix("/groups") == true }
                }
                let first = Task { try await phone.sync.list().map(\.id) }
                #expect(await server.arrived())
                server.lock.withLock { server.groupsAnswer = nil }
                if between { #expect(try await phone.sync.list().map(\.id) == [family.groupId]) }
                server.lock.withLock { server.groupsAnswer = refusal }
                await #expect(throws: (any Error).self) { _ = try await phone.sync.list() }
                #expect(!phone.sync.lastCheckAccepted(family.groupId))
                // No check of it alone opens it while that stands.
                guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
                #expect(!phone.sync.lastCheckAccepted(family.groupId))
                server.heldRelease.signal()
                let end = await first.result
                #expect(!phone.sync.lastCheckAccepted(family.groupId))
                #expect(throws: GroupsAPIError.self, "\(String(describing: earliest))") { try end.get() }
            }
        }

        /*
         * The families' list is refused to the background pass, and then one comes, while a check of the family is out. Fails if an
         * editor's save or another change goes on by the check from before; if that one, ending now, counts as one since; if the family
         * isn't said to be due one, so that nobody asks; or if the next one doesn't open it. And before it all: a first check that
         * opened the folders and then got no answer lets nothing go either.
         */
        @Test func aWriteGoesAgainOnceTheFamilyWasCheckedSinceTheRefusal() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            let (sync, standing, id) = (phone.sync, phone.sync.standing, family.groupId)
            server.keptRoute = { method, rest, _, _ in method == "PUT" && rest == ["settings"] ? (503, ["message": "Not now."]) : nil }
            #expect(await sync.syncRevised(family.summary).cause == .noAnswer)
            #expect(await phone.vault.item(NodeRef(workspaceId: family.workspaceId, nodeId: family.rootId)) != nil, "its folders are open")
            await #expect(throws: GuardError.late) { _ = try await phone.vault.createFolder(in: family.rootId, name: "Trips") }
            server.keptRoute = nil
            guard case .accepted = await sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)
            server.lock.withLock { server.holdsReply = { $0.url?.path.hasSuffix("/rosters") == true } }
            let out = Task { await sync.sync(family.summary) }
            #expect(await server.arrived())
            server.lock.withLock { server.groupsAnswer = (403, ["code": "not-today", "message": "Not today."]) }
            await #expect(throws: GroupsAPIError.self) { _ = try await sync.list() }
            for comes in [false, true] {
                if comes {
                    server.lock.withLock { server.groupsAnswer = nil }
                    _ = try await sync.list()
                }
                #expect(!sync.lastCheckAccepted(id) && standing.due == comes)
                await #expect(throws: GuardError.late) { _ = try await phone.vault.createFolder(in: family.rootId, name: "Trips") }
            }
            server.heldRelease.signal()
            guard case .accepted = await out.value else { Issue.record("not accepted"); return }
            #expect(!sync.lastCheckAccepted(id) && standing.due, "a check begun before the refusal")
            guard case .accepted = await sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(sync.lastCheckAccepted(id) && !standing.due)
            _ = try await phone.vault.createFolder(in: family.rootId, name: "Trips")
            // A queued upload has the family checked itself, and a check that gets no answer isn't asked for again on every look.
            server.lock.withLock { server.groupsAnswer = (403, ["code": "not-today", "message": "Not today."]) }
            await #expect(throws: GroupsAPIError.self) { _ = try await sync.list() }
            server.lock.withLock { server.groupsAnswer = nil }
            _ = try await sync.list()
            (server.rostersFail, server.rostersFailStatus) = (true, 503)
            await sync.recheck(family.workspaceId)
            #expect(!sync.lastCheckAccepted(id) && !standing.due)
            server.rostersFail = false
            try await sync.ensureOpen(id)
            #expect(sync.lastCheckAccepted(id))
            // Checked while the list is refused, which then gets no answer: the one that comes after that opens nothing by itself.
            server.lock.withLock { server.groupsAnswer = (403, ["code": "not-today", "message": "Not today."]) }
            await #expect(throws: GroupsAPIError.self) { _ = try await sync.list() }
            guard case .accepted = await sync.sync(family.summary) else { Issue.record("not accepted"); return }
            server.lock.withLock { server.groupsAnswer = (503, ["code": "unavailable", "message": "Not now."]) }
            await #expect(throws: GroupsAPIError.self) { _ = try await sync.list() }
            server.lock.withLock { server.groupsAnswer = nil }
            _ = try await sync.list()
            #expect(!sync.lastCheckAccepted(id))
        }

        /*
         * A family open here, then a refused list, then one that leaves the family out though the server still serves it, before a queued
         * upload runs. Fails if the upload takes the list's word for the family's end, which takes its file away, or doesn't go once
         * the list names the family again. The family's own not-member is an end.
         */
        @Test func aListWithoutTheFamilyAfterARefusedOneEndsNoUpload() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            server.lock.withLock { server.groupsAnswer = (403, ["code": "not-today", "message": "Not today."]) }
            await #expect(throws: GroupsAPIError.self) { _ = try await phone.sync.list() }
            func stopped() async -> (any Error)? { do { try await phone.sync.ensureOpen(family.groupId); return nil } catch { return error } }
            server.lock.withLock { server.groupsAnswer = (200, ["groups": [Any]()]) }
            let error = try #require(await stopped())
            #expect(Resumable.retryable(error) && !FamilyUploads.notInFamily(error), "\(error)")
            server.lock.withLock { server.groupsAnswer = nil }
            #expect(await stopped() == nil)
            server.lock.withLock { (server.groupsAnswer, server.rostersAnswer) = ((403, ["code": "not-today", "message": "Not today."]), (404, ["code": "not-member", "message": "You’re not in this family."])) }
            await #expect(throws: GroupsAPIError.self) { _ = try await phone.sync.list() }
            server.lock.withLock { server.groupsAnswer = (200, ["groups": [Any]()]) }
            #expect(FamilyUploads.notInFamily(try #require(await stopped())))
        }

        /* The list refused to whoever asked: the screens hear of it once, with why. Fails if they don't, or close again and again what the next list opened. */
        @Test func aRefusalIsHeardOnceWhoeverAsked() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            let (sync, standing) = (phone.sync, phone.sync.standing)
            guard case .accepted = await sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(standing.refusal(after: 0) == nil)
            let heard = OSAllocatedUnfairLock(initialState: 0)
            standing.listen { heard.withLock { $0 += 1 } }
            server.lock.withLock { server.groupsAnswer = (403, ["code": "not-today", "message": "Not today."]) }
            await #expect(throws: GroupsAPIError.self) { _ = try await sync.list() }
            let met = try #require(standing.refusal(after: 0))
            #expect(heard.withLock { $0 } > 0 && (met.why as? GroupsAPIError)?.status == 403)
            #expect(standing.refusal(after: met.refusals) == nil, "closed by it already")
            server.lock.withLock { server.groupsAnswer = nil }
            _ = try await sync.list()
            #expect(standing.refusal(after: 0) == nil, "a list came")
        }

        /*
         * The list leaves the family out, the server refuses the family itself, and meanwhile somebody else's list is refused. Fails if
         * the upload takes the family's refusal for the list's, and waits for ever.
         */
        @Test func aRefusalOfTheFamilyIsntTheLists() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            let (sync, standing) = (phone.sync, phone.sync.standing)
            server.lock.withLock {
                server.groupsAnswer = (200, ["groups": [Any]()])
                server.rostersAnswer = (403, ["code": "not-today", "message": "Not today."])
            }
            server.onRosters = { standing.listRefused(GroupsAPIError(status: 403, code: "not-today", message: "Not today.")) }
            do { try await sync.ensureOpen(family.groupId); Issue.record("opened") } catch { #expect(!Resumable.retryable(error), "\(error)") }
        }

        /*
         * A family is closed while its check is out, and asked about again before that ends. Fails if no check follows, so that it stays
         * closed, or if one follows where nothing closed it or nobody asked.
         */
        @Test func aFamilyClosedDuringItsCheckIsCheckedAgain() {
            let closed = FamilyState.failed("Not today.", .refusal)
            var checks = FamilyChecks()
            func check(_ id: String, asked: FamilyState??, left: FamilyState?) -> Bool {
                let first = checks.begins(id, shown: nil)
                let second = asked.map { checks.begins(id, shown: $0) } ?? false
                #expect(first && !second && checks.contains(id))
                let again = checks.ends(id, shown: left)
                #expect(!checks.contains(id))
                return again
            }
            let outcomes = [check("a", asked: .some(closed), left: closed),
                            // That one asked for nothing more, and another family's neither.
                            check("a", asked: nil, left: closed), check("b", asked: nil, left: closed),
                            // Not closed as it was asked about, or not any more.
                            check("a", asked: .some(nil), left: closed), check("a", asked: .some(closed), left: .wiped)]
            #expect(outcomes == [true, false, false, false, false])
        }

        /*
         * The family's first check after the lock finds a fork, before any screen knows which folders are its own; or the server says
         * not-member and the wipe can't finish. Fails if the changes stay, to come back in a family that ended; or if a refused list
         * later is taken for another end.
         */
        @Test(arguments: [true, false]) func aFamilyThatEndedTakesWhatIsUnsaved(fork: Bool) async throws {
            let family = try FamilyFixture()
            let writes = GuardSwitch()
            let chain = fork ? [family.r1, family.r2, family.r3] : [family.r1, family.r2]
            let server = family.server(chain: chain, pin: try family.pin(through: [family.r1, family.r2]))
            var phone = try await family.phone(server, guards: familyGuards(family.member, writes: writes))
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            if fork {
                phone = try await family.phone(server, records: phone.records, guards: phone.guards)
                server.serve(chain: [family.r1, family.r2, family.r3Fork, family.r4Fork])
            } else {
                server.serve(chain: [family.r1, family.r2, family.r3])
                writes.writable = false
                server.notMember = true
            }
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            try await keep(family, phone, ref)
            let found = await phone.sync.syncRevised(family.summary)
            if fork { guard case .fork = found.state else { Issue.record("\(found.state)"); return } } else {
                guard case .failed = found.state else { Issue.record("\(found.state)"); return }
                #expect(found.cause == .removal && found.letsFilesGo)
            }
            let shown = await screens(phone.vault, ref)
            #expect(!shown.waits && shown.open == .lost)
            #expect(await held(phone, ref) == 0)
            guard fork else { return }
            let steps = Tally()
            await phone.sync.stop { steps.add($0) }
            await phone.sync.refuse(family.groupId)
            #expect(steps.names.isEmpty)
        }

        /*
         * HushOS is stopped before one step of a family's end, and starts again over the same disk. Fails if the family's record goes before
         * what it names, so that nothing finds the rest any more: the next check has to finish the end.
         */
        @Test(arguments: ["end", "drafts"].map { ($0, true) } + ["end", "drafts", "note", "core", "folders", "kept", "calls", "record"].map { ($0, false) })
        func aStopAnywhereInAnEndIsFinishedByTheNextCheck(at: String, fork: Bool) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2, family.r3], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            try await keep(family, phone, ref)
            let (steps, userId) = (Tally(), family.member.userId)
            await phone.sync.stop { name in
                steps.add(name)
                if name == at { await withUnsafeContinuation { (_: UnsafeContinuation<Void, Never>) in } }
            }
            if fork { server.serve(chain: [family.r1, family.r2, family.r3Fork, family.r4Fork]) } else { server.notMember = true }
            Task { [sync = phone.sync, summary = family.summary] in _ = await sync.sync(summary) }
            for _ in 0..<1000 where !steps.names.contains(at) { try await Task.sleep(for: .milliseconds(10)) }
            #expect(steps.names.contains(at))
            #expect(phone.records.read(userId: userId, groupId: family.groupId) != nil)
            #expect(await held(phone, ref) == (at == "end" || at == "drafts" ? 2 : 0))
            let next = try await family.phone(server, records: phone.records, guards: phone.guards)
            defer { next.done() }
            let state = await next.sync.sync(family.summary)
            if fork { guard case .fork = state else { Issue.record("\(state)"); return } } else { #expect(state == .wiped) }
            #expect(await held(next, ref) == 0)
            #expect(next.vault.familyEnded(family.workspaceId, since: 0))
            #expect((next.records.read(userId: userId, groupId: family.groupId) != nil) == fork)
        }

        /*
         * The disk refuses to let what is unsaved go, or HushOS is stopped before it did, and by the next check the person was let in again.
         * Fails if the family opens with it still there; if nothing remembers it over a restart; or if what they write after it goes too.
         */
        @Test(arguments: [true, false]) func anEndIsFinishedThoughTheyWereLetInAgain(stopped: Bool) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            try await keep(family, phone, ref)
            let folder = phone.drafts.folder.appendingPathComponent(try #require(phone.drafts.names().first)).deletingLastPathComponent().path
            server.notMember = true
            if stopped {
                let steps = Tally()
                await phone.sync.stop { name in
                    steps.add(name)
                    if name == "drafts" { await withUnsafeContinuation { (_: UnsafeContinuation<Void, Never>) in } }
                }
                Task { [sync = phone.sync, summary = family.summary] in _ = await sync.sync(summary) }
                for _ in 0..<1000 where !steps.names.contains("drafts") { try await Task.sleep(for: .milliseconds(10)) }
            }
            try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: folder)
            if !stopped { guard case .failed = await phone.sync.sync(family.summary) else { Issue.record("done"); return } }
            server.notMember = false
            let next = try await family.phone(server, records: phone.records, guards: phone.guards)
            defer { next.done() }
            guard case .failed = await next.sync.sync(family.summary) else { Issue.record("opened over what is left"); return }
            #expect(await held(next, ref) == 2)
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder)
            guard case .accepted = await next.sync.sync(family.summary) else { Issue.record("not accepted again"); return }
            #expect(await held(next, ref) == 0)
            #expect(try await keep(family, next, ref))
            guard case .accepted = await next.sync.sync(family.summary) else { Issue.record("not accepted a third time"); return }
            #expect(await held(next, ref) == 2)
        }

        /*
         * This phone can't say whether the family ended before: the note of an end is there and isn't given, or nothing of its records
         * can be reached. The server, asked, says they are in the family, or that they aren't. Fails if anything is deleted on no
         * answer, if the family opens before there is one, or if the server's own word deletes nothing.
         */
        @Test(arguments: ["the note", "the records"], [false, true]) func whatThePhoneCantSayIsNoEnd(way: String, ended: Bool) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            try await keep(family, phone, ref)
            if way == "the note" { phone.records.noteEnd(userId: family.member.userId, groupId: family.groupId, [family.workspaceId]) }
            let shut = way == "the note" ? try note(phone) : phone.records.folder.path
            let steps = Tally()
            await phone.sync.stop { steps.add($0) }
            try may(0, shut)
            defer { try? may(0o700, shut) }
            server.notMember = ended
            let state = await phone.sync.sync(family.summary)
            #expect(await held(phone, ref) == (ended ? 0 : 2))
            try may(0o700, shut)
            guard case .failed(_, let cause) = state else { Issue.record("opened"); return }
            #expect((cause == .removal) == ended && steps.names.contains("end") == ended)
            #expect(!phone.sync.lastCheckAccepted(family.groupId))
            server.notMember = false
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted again"); return }
            // The note reads now, and is an end; the records name none.
            #expect(await held(phone, ref) == (way == "the records" && !ended ? 2 : 0))
        }

        /*
         * The note of an end can't be read, and the server, asked once, says they aren't in the family. Fails if a join or a list leaves
         * what is unsaved in the family's folders for another answer.
         */
        @Test(arguments: [true, false]) func theFirstNotMemberIsActedOnByWhoeverAsked(joining: Bool) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            try await keep(family, phone, ref)
            phone.records.noteEnd(userId: family.member.userId, groupId: family.groupId, [family.workspaceId])
            let shut = try note(phone)
            try may(0, shut)
            defer { try? may(0o600, shut) }
            server.notMember = true
            server.listed = joining
            server.clearRequests()
            if joining { _ = try? await phone.sync.joinStatus(family.groupId) } else { _ = try await phone.sync.listReconciling() }
            #expect(await held(phone, ref) == 0)
            #expect(server.count("/api/groups/\(family.groupId)/rosters") == 1, "its first answer was no answer")
            #expect(!phone.sync.lastCheckAccepted(family.groupId))
        }

        /*
         * The member list names a folder that was never proven the family's: a share from somebody else, say, with somebody's work in it.
         * An end was noted before and can't be read, says nothing, or knows no folder, and the server says they are in the family. Fails
         * if the list's word deletes that work, or if a note that says nothing shuts the family for ever.
         */
        @Test(arguments: ["can't be read", "nothing", "no folder"]) func aFolderOnlyTheMemberListNamesIsNotTheFamilysToClear(says: String) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            server.areaListed = false
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            try await keep(family, phone, ref)
            let before = await held(phone, ref)
            #expect(before > 0)
            phone.records.noteEnd(userId: family.member.userId, groupId: family.groupId, [])
            let note = try note(phone)
            if says == "nothing" { try Data("{".utf8).write(to: URL(fileURLWithPath: note)) }
            if says == "can't be read" { try may(0, note) }
            let state = await phone.sync.sync(family.summary)
            #expect(await held(phone, ref) == before)
            if says == "can't be read" {
                guard case .failed = state else { Issue.record("\(state)"); return }
                try may(0o600, note)
                guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted later"); return }
            } else { guard case .accepted = state else { Issue.record("\(state)"); return } }
            #expect(await held(phone, ref) == before && !FileManager.default.fileExists(atPath: note))
        }

        private func may(_ mode: Int, _ path: String) throws { try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: path) }

        private func note(_ phone: FamilyFixture.Phone) throws -> String {
            let names = try FileManager.default.contentsOfDirectory(atPath: phone.records.folder.path)
            return phone.records.folder.appendingPathComponent(try #require(names.first { $0.hasSuffix(".end") })).path
        }

        /*
         * The Files extension finds the family's end while this check waits for an answer the server gave before it. Fails if that answer is
         * taken: the record it deleted would be back, and the family open.
         */
        @Test(arguments: [true, false]) func anAnswerOlderThanAnEndElsewhereIsAskedForAgain(letIn: Bool) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let (key, asks) = (try await phone.vault.unlockAccount(), Tally())
            server.afterRosters = { [drafts = phone.drafts, records = phone.records, member = family.member.userId, area = family.workspaceId, group = family.groupId] in
                #expect(DraftStore(folder: drafts.folder).removeWorkspace(area, userId: member, files: { [] }, key: key))
                records.delete(userId: member, groupId: group)
                if !letIn { server.notMember = true }
            }
            server.onRosters = { asks.add("rosters") }
            let state = await phone.sync.sync(family.summary)
            // Not-member is counted by what comes of it below: the stub gives that answer before it counts.
            #expect(asks.names.count > 1 || !letIn)
            if letIn { guard case .accepted = state else { Issue.record("\(state)"); return } } else { #expect(state == .wiped) }
            #expect((phone.records.read(userId: family.member.userId, groupId: family.groupId) != nil) == letIn)
        }

        /*
         * The Files extension finds the family's end while this check waits for its answer, and can't delete what is unsaved, or is stopped
         * before it did; the server says they are in it again. Fails if the family opens over what is left, or if the next check takes what
         * was written since.
         */
        @Test(arguments: [true, false]) func anEndLeftUnfinishedWhileACheckAsksIsFinishedFirst(stuck: Bool) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            try await keep(family, phone, ref)
            let folder = phone.drafts.folder.appendingPathComponent(try #require(phone.drafts.names().first)).deletingLastPathComponent().path
            server.afterRosters = { [records = phone.records, member = family.member.userId, area = family.workspaceId, group = family.groupId] in
                records.noteEnd(userId: member, groupId: group, [area])
                if stuck { try? FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: folder) }
            }
            let state = await phone.sync.sync(family.summary)
            if stuck {
                guard case .failed = state else { Issue.record("opened over what is left"); return }
                #expect(await held(phone, ref) == 2)
                try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder)
                guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted again"); return }
            } else { guard case .accepted = state else { Issue.record("\(state)"); return } }
            #expect(await held(phone, ref) == 0)
            #expect(try await keep(family, phone, ref))
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted a third time"); return }
            #expect(await held(phone, ref) == 2)
        }

        /*
         * The phone deletes nothing of what is unsaved and won't write that it is still to go either. Fails if the next check doesn't
         * finish it while the server still says they aren't in the family, or if anything is deleted once it says they are: nothing here
         * says more.
         */
        @Test(arguments: [false, true]) func anEndThePhoneCantNoteGoesByTheServersNextWord(letIn: Bool) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            try await keep(family, phone, ref)
            let folder = phone.drafts.folder.appendingPathComponent(try #require(phone.drafts.names().first)).deletingLastPathComponent().path
            server.notMember = true
            try may(0o500, folder)
            try may(0o500, phone.records.folder.path)
            guard case .failed = await phone.sync.sync(family.summary) else { Issue.record("done"); return }
            try may(0o700, phone.records.folder.path)
            try may(0o700, folder)
            #expect(try !FileManager.default.contentsOfDirectory(atPath: phone.records.folder.path).contains { $0.hasSuffix(".end") })
            server.notMember = !letIn
            let state = await phone.sync.sync(family.summary)
            if letIn { guard case .accepted = state else { Issue.record("\(state)"); return } } else { #expect(state == .wiped) }
            #expect(await held(phone, ref) == (letIn ? 2 : 0))
        }

        /*
         * This process can't finish an end, whether the phone took its note or not. The Files extension does, and they are let in again and
         * write there. Fails if this process still goes by the end it met: what they wrote since would go.
         */
        @Test(arguments: [true, false]) func anEndAnotherProcessFinishedTakesNothingNewer(noted: Bool) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            try await keep(family, phone, ref)
            let folder = phone.drafts.folder.appendingPathComponent(try #require(phone.drafts.names().first)).deletingLastPathComponent().path
            func may(_ mode: Int, _ path: String) throws { try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: path) }
            server.notMember = true
            try may(0o500, folder)
            if !noted { try may(0o500, phone.records.folder.path) }
            guard case .failed = await phone.sync.sync(family.summary) else { Issue.record("done"); return }
            try may(0o700, phone.records.folder.path)
            #expect(try FileManager.default.contentsOfDirectory(atPath: phone.records.folder.path).contains { $0.hasSuffix(".end") } == noted)
            try may(0o700, folder)
            let other = try await family.phone(server, records: phone.records, guards: phone.guards, account: CopyEpoch())
            #expect(await other.sync.sync(family.summary) == .wiped)
            server.notMember = false
            guard case .accepted = await other.sync.sync(family.summary) else { Issue.record("not accepted there"); return }
            #expect(await held(other, ref) == 0)
            #expect(try await keep(family, other, ref))
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted here"); return }
            #expect(await held(phone, ref) == 2)
        }

        /*
         * Somebody signs out, or the app locks, once an end is finished and before the screens are told. Fails if whoever signs in next is
         * told of it, or if an editor that waits to open again after the lock never hears.
         */
        @Test(arguments: [true, false]) func anEndIsToldToItsOwnSessionOnly(locked: Bool) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let account = CopyEpoch()
            let phone = try await family.phone(server, account: account)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let steps = Tally()
            await phone.sync.stop { name in
                steps.add(name)
                if name == "told" { TemporaryCopies.endAccount(account, locked: locked) }
            }
            server.notMember = true
            _ = await phone.sync.sync(family.summary)
            #expect(steps.names.contains("told") && phone.vault.familyEnded(family.workspaceId, since: 0) == locked)
        }

        /*
         * An end isn't finished, HushOS starts again, and the server gives a check no answer for the account's keys, or the join screen none
         * for the families. Fails if what is unsaved waits for that answer: deleting it needs none.
         */
        @Test(arguments: [false, true]) func anEndIsFinishedWithNoAnswer(joining: Bool) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            try await keep(family, phone, ref)
            phone.records.noteEnd(userId: family.member.userId, groupId: family.groupId, [family.workspaceId])
            let next = try await family.phone(server, records: phone.records, guards: phone.guards)
            defer { next.done() }
            await next.vault.forgetIdentity()
            server.lock.withLock { if joining { server.groupsFail = true } else { server.identityAnswer = (503, ["message": "No."]) } }
            if joining { await #expect(throws: (any Error).self) { _ = try await next.sync.joinStatus(family.groupId) } } else {
                guard case .failed = await next.sync.sync(family.summary) else { Issue.record("answered"); return }
            }
            #expect(await held(next, ref) == 0 && next.vault.familyEnded(family.workspaceId, since: 0))
        }

        /*
         * A save waits out a key change and has the family checked itself, which gets no answer: no screen shows that check. Fails if the
         * save goes on by the acceptance before it, or if nobody hears that the family no longer stands.
         */
        @Test func aCheckASaveAskedForItselfCounts() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            func goes() -> Bool { EditAccess.familyWhileSaving(removed: false, accepted: phone.sync.lastCheckAccepted(family.groupId), write: .writable) == .allowed }
            #expect(!goes())
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(goes())
            let told = Tally()
            phone.sync.standing.listen { told.add("moved") }
            (server.rostersFail, server.rostersFailStatus) = (true, 503)
            await phone.sync.recheck(family.workspaceId)
            #expect(!goes() && told.names == ["moved"])
            server.rostersFail = false
            await phone.sync.recheck(family.workspaceId)
            #expect(goes() && told.names.count == 2)
        }

        /*
         * The list says accepted, not let in yet, and this phone has nothing of the family. The server still serves its member list, or gives
         * no answer: it waits. Its not-member is an end. Fails if somebody turned down waits for good, or a busy server ends it.
         */
        @Test func somebodyTurnedDownWhileWaitingWaitsNoMore() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            let s = family.summary
            let waiting = GroupSummary(id: s.id, kind: s.kind, name: s.name, roles: [], state: "accepted", rosterVersion: s.rosterVersion, groupKeyVersion: s.groupKeyVersion)
            #expect(await phone.sync.sync(waiting) == .waiting)
            for status in [429, 503, 0] {
                (server.rostersFail, server.rostersFailStatus) = (true, status)
                #expect(await phone.sync.sync(waiting) == .waiting)
            }
            server.rostersFail = false
            server.notMember = true
            #expect(await phone.sync.sync(waiting) == .wiped)
        }

        /* The same look answers that the session ended. Fails if the app never hears it, and goes on as signed in. */
        @Test func aSessionThatEndedWhileWaitingIsHandedOn() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            let s = family.summary
            let waiting = GroupSummary(id: s.id, kind: s.kind, name: s.name, roles: [], state: "accepted", rosterVersion: s.rosterVersion, groupKeyVersion: s.groupKeyVersion)
            #expect(await phone.sync.sync(waiting) == .waiting)
            #expect(await phone.sync.takeEnded() == nil)
            server.unauthorized = true
            _ = await phone.sync.sync(waiting)
            #expect(await phone.sync.takeEnded().map { endsSession($0) } == true)
        }

        /* Only 404 `not-member` wipes: the record, the ledger's keys and the opened folders go; the settings pin stays. */
        @Test func aNotMemberAnswerWipesWhatThePhoneKeptButKeepsTheSettingsPin() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)
            let pinBefore = try #require(try server.storedPin(family))

            server.notMember = true
            server.clearRequests()
            #expect(await phone.sync.sync(family.summary) == .wiped)
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId) == nil)
            #expect(!phone.vault.areaLedger.isArea(workspaceId: family.workspaceId))
            #expect(await phone.vault.item(family.rootId) == nil)
            #expect(try server.storedPin(family) == pinBefore)
            #expect(!server.requested("/api/auth/settings", method: "PUT"))
        }

        /*
         * Removed on another device: route 2 stops listing the family, and asked about it, the server
         * says not-member. The phone drops it then, without a relaunch: the device record, the
         * ledger's keys and the folders opened here go, and it is named as removed. Fails if a family
         * route 2 no longer lists is never asked about.
         */
        @Test func aFamilyNoLongerListedAndNotMemberIsWiped() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            _ = try await phone.vault.children(of: family.rootId)

            server.listed = false
            server.notMember = true
            let (listed, removed, failed) = try await phone.sync.listReconciling()
            #expect(failed.isEmpty)
            #expect(listed.isEmpty)
            #expect(removed == [family.groupId])
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId) == nil)
            #expect(!phone.vault.areaLedger.isArea(workspaceId: family.workspaceId))
            #expect(await phone.vault.item(family.rootId) == nil)
            // Asked once: the next pass doesn't ask again.
            server.clearRequests()
            #expect(try await phone.sync.listReconciling().removed.isEmpty)
            #expect(!server.requested("/api/groups/\(family.groupId)/rosters"))
        }

        /*
         * An upload asks about a family the list leaves out, and before the server's no reaches the phone the family is checked again and
         * lets them in. Fails unless that no is over and done with before the check: what the check brings stays.
         */
        @Test func anAnswerFromBeforeTheyWereLetInAgainEndsNothing() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            server.listed = false
            server.notMember = true
            server.lock.withLock { server.holdsReply = { $0.url?.path.hasSuffix("/rosters") == true } }
            let asked = Task { try await phone.sync.ensureOpen(family.groupId) }
            #expect(await server.arrived())
            server.listed = true
            server.notMember = false
            let checked = Tally()
            let back = Task {
                guard case .accepted = await phone.sync.sync(family.summary) else { return }
                _ = try? await self.keep(family, phone, ref)
                checked.add("in")
            }
            // Long enough for a check that waits for nobody.
            for _ in 0..<200 where checked.names.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
            server.heldRelease.signal()
            await #expect(throws: FamilyFailure.self) { try await asked.value }
            await back.value
            #expect(checked.names == ["in"])
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId) != nil)
            #expect(await held(phone, ref) == 2)
        }

        /*
         * The share sheet finds the end of a family first, and the app's queue still has a failed upload into it. Fails unless the app,
         * started later, asks about it too, and goes by the answer.
         */
        @Test func aFamilyOnlyTheQueueKnowsIsAskedAbout() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let sheet = try await family.phone(server)
            guard case .accepted = await sheet.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            sheet.done()
            let again = try await family.phone(server, records: sheet.records, guards: sheet.guards)
            server.listed = false
            server.notMember = true
            await #expect(throws: FamilyFailure.self) { try await again.sync.ensureOpen(family.groupId) }
            #expect(again.records.known(userId: family.member.userId).isEmpty)
            again.done()

            let app = try await family.phone(server, records: sheet.records, guards: sheet.guards, queued: { [family.groupId.uppercased()] })
            defer { app.done() }
            server.notMember = false
            #expect(try await app.sync.listReconciling().removed.isEmpty)
            #expect(await app.sync.unsettled([]) == [family.groupId])
            server.notMember = true
            #expect(try await app.sync.listReconciling().removed == [family.groupId])
        }

        /*
         * The family's record can't be opened and goes, HushOS starts again, and then the family ends. Fails unless the end finds what
         * is unsaved in its folders, which knows only its folder.
         */
        @Test func whatIsUnsavedIsFoundThoughTheRecordWentFirst() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            try await keep(family, phone, ref)
            try await phone.sync.dropUnreadableRecord(family.groupId)
            let next = try await family.phone(server, records: phone.records, guards: phone.guards)
            defer { next.done() }
            server.listed = false
            #expect(try await next.sync.listReconciling().removed.isEmpty)
            #expect(await held(next, ref) == 2)
            server.notMember = true
            #expect(try await next.sync.listReconciling().removed == [family.groupId])
            #expect(await held(next, ref) == 0)
            #expect(await next.sync.unsettled([]).isEmpty)
        }

        enum Later: CaseIterable { case leftOut, save, letIn, stillUnreadable, neverWritten }

        /*
         * The family ends while the note of its folders, the one thing that still names them, can't be read (or nothing can be written
         * either): found by a list, or by a save on its way in. Then the server's list leaves the family out for good, or they are let in
         * again, the note readable by then or not. Fails if the end counts as finished, if it isn't asked about again, if the family opens
         * while an end is noted and not finished, or if anything is deleted for an end nothing says any more.
         */
        @Test(arguments: Later.allCases) func anEndThatCantReadEverythingIsFinishedLater(then: Later) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let ref = NodeRef(workspaceId: family.workspaceId, nodeId: family.fileId)
            try await keep(family, phone, ref)
            try await phone.sync.dropUnreadableRecord(family.groupId)
            let next = try await family.phone(server, records: phone.records, guards: phone.guards)
            defer { next.done() }
            let folder = phone.records.folder
            func may(_ mode: Int, _ path: String) throws { try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: path) }
            func notes(_ kinds: String...) throws -> [String] { try FileManager.default.contentsOfDirectory(atPath: folder.path).filter { name in kinds.contains { name.hasSuffix($0) } } }
            let areas = folder.appendingPathComponent(try #require(notes(".areas").first)).path
            try may(0, areas)
            if then == .neverWritten { try may(0o500, folder.path) }
            server.listed = false
            server.notMember = true
            if then == .save {
                await #expect(throws: FamilyFailure.self) { try await next.sync.ensureOpen(family.groupId) }
            } else {
                #expect(try await next.sync.listReconciling().failed.keys.sorted() == [family.groupId])
            }
            try may(0o700, folder.path)
            #expect(await held(next, ref) == 2)
            #expect(try notes(".end").isEmpty == (then == .neverWritten))
            if then != .stillUnreadable { try may(0o600, areas) }
            if then == .leftOut || then == .save {
                #expect(try await next.sync.listReconciling().removed == [family.groupId])
                #expect(await next.sync.unsettled([]).isEmpty)
            } else {
                server.notMember = false
                server.listed = true
                if then == .stillUnreadable {
                    if case .accepted = await next.sync.sync(family.summary) { Issue.record("accepted"); return }
                    #expect(await held(next, ref) == 2)
                    try may(0o600, areas)
                }
                guard case .accepted = await next.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            }
            #expect(await held(next, ref) == (then == .neverWritten ? 2 : 0))
            #expect(try notes(".end", ".areas").isEmpty == (then != .neverWritten))
        }

        /*
         * Route 25 names one of this account's own folders as the family area's top folder: refused
         * as the family's Couldn't check, never opened through the personal key path, and nothing
         * personal becomes a family folder. Fails if the root is opened by its own workspace's path.
         */
        @Test func aRootFromAnotherWorkspaceIsRefusedAndNothingPersonalBecomesAFamilyFolder() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            server.servedRootId = family.personalRoot.id
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted(let view) = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let area = try #require(view.areas.first)
            #expect(area.root == nil, "a personal folder was handed out as the family's top folder")
            #expect(area.name == nil && !area.openable)
            #expect(area.line == "Couldn’t check this folder’s keys")
            #expect(!(await phone.vault.isFamilyWorkspace(family.personal)))
            #expect(await phone.sync.familyAreas()[family.personal.lowercased()] == nil)
        }

        /* Route 25 names a file inside the area, not its top folder: refused the same way. */
        @Test func aRootThatIsNotTheAreasTopFolderIsRefused() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            server.servedRootId = family.fileId
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted(let view) = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let area = try #require(view.areas.first)
            #expect(area.root == nil && !area.openable)
        }

        /*
         * Route 25 names a folder inside the area whose key this phone already holds (listed after an
         * earlier sync): it opens, but it isn't the area's top, so it is refused all the same. Fails if
         * only the opening decides what the top folder is.
         */
        @Test func aFolderInsideTheAreaIsNotItsTopFolder() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            server.put(family.docs)
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(try await phone.vault.children(of: family.rootId).contains { $0.id == family.docs.id })

            server.servedRootId = family.docs.id
            guard case .accepted(let view) = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(view.areas.first?.root == nil)
        }

        /* Only a folder of the area's own workspace, at its top, is the area's top folder. */
        @Test func anAreasTopFolderIsAFolderAtTheTopOfItsOwnWorkspace() async throws {
            let family = try FamilyFixture()
            #expect(FamilySync.isAreaRoot(family.root, of: family.workspaceId))
            #expect(!FamilySync.isAreaRoot(family.root, of: family.personal))
            #expect(!FamilySync.isAreaRoot(family.personalRoot, of: family.workspaceId))
            #expect(!FamilySync.isAreaRoot(family.docs, of: family.workspaceId))
            #expect(!FamilySync.isAreaRoot(family.file, of: family.workspaceId))
            // A file at the area's top is no top folder either.
            let topFile = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: nil,
                                                 parentKey: family.areaKey, key: try randomBytes(length: 32), kind: .file, name: "Loose.txt", writer: family.creator)
            #expect(!FamilySync.isAreaRoot(topFile, of: family.workspaceId))
        }

        /* The ledger's own path refuses a node of any workspace not known as a family folder, before it touches a cache. */
        @Test func aFamilyListingNeverOpensAPersonalNode() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            await #expect(throws: (any Error).self) { _ = try await phone.vault.openListed(family.personalRoot) }
            // The family's own top folder still opens through it.
            #expect(try await phone.vault.openListed(family.root).name == "Photos")
        }

        /*
         * A listing of the family folder was waiting on the server when the family's check found it
         * shown differently: the core committed the newer member list, then the settings pin (saved
         * meanwhile from another device) named another history, so the core still holds the keys it
         * just took. The listing then resumes: it keeps neither rows nor keys, and asking for the file
         * afterwards is refused rather than answered from the cache. Fails if an open puts back what
         * a fork's forget cleared.
         */
        @Test func anOpenThatResumesAfterAForkKeepsNothingAndResolveRefuses() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }

            server.serve(chain: [family.r1, family.r2, family.r3])
            let other = try family.pin(through: [family.r1, family.r2, family.r3Fork])
            server.afterRosters = { try? server.storeSettings(pin: other) }
            let (sync, summary) = (phone.sync, family.summary)
            let found = FoundState()
            await phone.vault.listingPage {
                guard found.value == nil else { return }
                found.value = await sync.sync(summary)
            }
            await #expect(throws: (any Error).self) { _ = try await phone.vault.listChildren(of: family.rootId) }
            await phone.vault.listingPage(nil)
            guard case .fork? = found.value else { Issue.record("no fork in between: \(String(describing: found.value))"); return }
            #expect(await phone.vault.item(family.fileId) == nil, "the opened row came back after the fork")
            #expect(await phone.vault.nodeKey(family.fileId) == nil)
            await #expect(throws: (any Error).self) { _ = try await phone.vault.resolve(family.fileId) }
        }

        /*
         * Removed between route 5 and route 3: the member list still served, then route 3 says
         * not-member. The family is wiped as any not-member answer wipes it, never kept accepted with
         * its keys and rows until the next sync. Fails if route 3's answer is swallowed.
         */
        @Test func routeThreeNotMemberWipes() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            server.detailNotMember = true
            #expect(await phone.sync.sync(family.summary) == .wiped)
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId) == nil)
        }

        /* A 401 there ends the session as any other request's does: handed to the app, not said as "couldn't check" only. */
        @Test func aSessionThatEndedDuringASyncIsHandedOn() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            #expect(await phone.sync.takeEnded() == nil)
            server.unauthorized = true
            if case .accepted = await phone.sync.sync(family.summary) { Issue.record("accepted under an ended session") }
            let ended = await phone.sync.takeEnded()
            #expect(ended.map { endsSession($0) } == true)
            #expect(await phone.sync.takeEnded() == nil, "handed on twice")
        }

        /* A plaintext copy opened before: in its place, a file in it. */
        func copy(_ phone: FamilyFixture.Phone, item: String, family: String?) throws -> URL {
            let folder = try #require(TemporaryCopies.openedFolder(itemId: item, version: "v1", familyWorkspace: family, in: phone.temporary))
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let file = folder.appendingPathComponent("Recipes.txt")
            try Data("pancakes".utf8).write(to: file)
            return file
        }

        /*
         * A family file opened in an earlier session (this one never listed it) leaves its plaintext
         * copy on the phone. The server says not-member: the copy goes, found by the device record's
         * folders, not by what this session listed; a personal copy stays. Fails if the wipe misses
         * copies it didn't list, or takes personal ones.
         */
        @Test func aNotMemberWipeDeletesFamilyCopiesFromAnEarlierSessionOnly() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let first = try await family.phone(server)
            guard case .accepted = await first.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let familyCopy = try copy(first, item: family.fileId, family: family.workspaceId)
            let personalCopy = try copy(first, item: family.personalRoot.id, family: nil)
            first.done()

            // A relaunch: a new session that hasn't listed anything of the family.
            server.notMember = true
            let later = try await family.phone(server, records: first.records, guards: first.guards)
            defer { later.done() }
            #expect(await later.sync.sync(family.summary) == .wiped)
            #expect(!FileManager.default.fileExists(atPath: familyCopy.path), "a family copy outlived the removal")
            #expect(FileManager.default.fileExists(atPath: personalCopy.path))
        }

        /*
         * The same when the wipe has to wait for the guard (it can't be stored): nothing of the
         * family stays open here, its copies included, though its device record does.
         */
        @Test func aWipeThatWaitsForTheGuardStillDeletesTheCopies() async throws {
            let family = try FamilyFixture()
            let writes = GuardSwitch()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server, guards: familyGuards(family.member, writes: writes))
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let familyCopy = try copy(phone, item: family.fileId, family: family.workspaceId)
            server.serve(chain: [family.r1, family.r2, family.r3])
            writes.writable = false
            server.notMember = true
            _ = await phone.sync.sync(family.summary)
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId) != nil)
            #expect(!FileManager.default.fileExists(atPath: familyCopy.path))
        }

        /* A family copy goes only under a family folder id that is one: never somewhere a forget can't find. */
        @Test func aFamilyCopyNeedsAWorkspaceIdThatIsAUUID() async throws {
            let temporary = FileManager.default.temporaryDirectory.appendingPathComponent("copies-\(UUID().uuidString)")
            #expect(TemporaryCopies.openedFolder(itemId: "a", version: "v", familyWorkspace: "../personal", in: temporary) == nil)
            let ws = UUID().uuidString.lowercased()
            #expect(TemporaryCopies.openedFolder(itemId: "a", version: "v", familyWorkspace: ws, in: temporary)?.path
                == temporary.appendingPathComponent("opened/family/\(ws)/a/v").path)
        }

        /*
         * A day on, the sweep removes family copies as it does personal ones, and leaves a fresh one,
         * the `family` folder read as the folder it is, not as an item. Fails if the sweep misreads it.
         */
        @Test func theSweepReadsFamilyCopies() async throws {
            let temporary = FileManager.default.temporaryDirectory.appendingPathComponent("copies-\(UUID().uuidString)")
            let ws = UUID().uuidString.lowercased()
            let files = FileManager.default
            func make(_ folder: URL?, age: TimeInterval) throws -> URL {
                let folder = try #require(folder)
                try files.createDirectory(at: folder, withIntermediateDirectories: true)
                let file = folder.appendingPathComponent("f.txt")
                try Data("x".utf8).write(to: file)
                try files.setAttributes([.modificationDate: Date().addingTimeInterval(-age)], ofItemAtPath: folder.path)
                return file
            }
            let oldFamily = try make(TemporaryCopies.openedFolder(itemId: "old", version: "v", familyWorkspace: ws, in: temporary), age: 2 * 86400)
            let freshFamily = try make(TemporaryCopies.openedFolder(itemId: "fresh", version: "v", familyWorkspace: ws, in: temporary), age: 60)
            let oldPersonal = try make(TemporaryCopies.openedFolder(itemId: "mine", version: "v", familyWorkspace: nil, in: temporary), age: 2 * 86400)
            // The family folders as old as a copy in them could make them look, as a node's folder would.
            try files.setAttributes([.modificationDate: Date().addingTimeInterval(-3 * 86400)], ofItemAtPath: temporary.appendingPathComponent("opened/family").path)
            TemporaryCopies.sweep(in: temporary)
            #expect(!files.fileExists(atPath: oldFamily.path))
            #expect(files.fileExists(atPath: freshFamily.path))
            #expect(!files.fileExists(atPath: oldPersonal.path))
        }

        /*
         * Route 2 doesn't load (a 503), or the server doesn't answer about the family (a 503 on route
         * 5): nothing is taken away. Only the server's not-member is a removal. Fails if a failed list
         * or a failed question counts as one.
         */
        @Test func aListOrAnAnswerThatFailsWipesNothing() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }

            server.groupsFail = true
            server.notMember = true
            await #expect(throws: GroupsAPIError.self) { _ = try await phone.sync.listReconciling() }
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId) != nil)
            #expect(phone.vault.areaLedger.isArea(workspaceId: family.workspaceId))

            server.groupsFail = false
            server.notMember = false
            server.listed = false
            server.rostersFail = true
            #expect(try await phone.sync.listReconciling().removed.isEmpty)
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId) != nil)
            #expect(phone.vault.areaLedger.isArea(workspaceId: family.workspaceId))
        }

        /*
         * Route 2 stops listing the family but the server still serves it (route 2 caught mid-change):
         * a race, never a removal, so nothing is wiped. Fails if absence from the list alone wipes.
         */
        @Test func aFamilyUnlistedButStillServedIsKept() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }

            server.listed = false
            #expect(try await phone.sync.listReconciling().removed.isEmpty)
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId) != nil)
            #expect(phone.vault.areaLedger.isArea(workspaceId: family.workspaceId))
            #expect(try await phone.vault.children(of: family.rootId).map(\.name) == ["Recipes.txt"])
        }

        /*
         * Another device saves a later pin (roster 3, an earlier words check) the moment this one
         * saves: this one's pin, merged against what it read before, must not land over it. The
         * family is accepted again against the stored pin, and only what that adds is saved.
         */
        @Test func aPinAnotherDeviceSavedFirstIsNeverWrittenOver() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2, family.r3], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            let theirs = try family.pin(through: [family.r1, family.r2, family.r3], checkedAt: "2026-10-18T08:00:00.000Z")
            server.beforePut = { try? server.storeSettings(pin: theirs) }

            guard case .accepted(let view) = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(view.rosterVersion == 3)
            let stored = try #require(try server.storedPin(family))
            // Their earlier check stands; this device only adds the folder it opened.
            #expect(stored.checkedAt == theirs.checkedAt && stored.rosterVersion == 3)
            #expect(stored.areas == [family.workspaceId: 1])
        }

        /*
         * This device accepted roster 2; before it saves, another device saved a pin at roster 3.
         * The stored pin is ahead: never lowered, and the family is accepted again with it as a
         * mark, reaching roster 3.
         */
        @Test func aStoredPinAheadIsNeverLoweredAndTheFamilyIsAcceptedAgainUpToIt() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            let ahead = try family.pin(through: [family.r1, family.r2, family.r3], checkedAt: "2026-10-18T08:00:00.000Z")
            server.afterRosters = {
                server.serve(chain: [family.r1, family.r2, family.r3])
                try? server.storeSettings(pin: ahead)
            }

            guard case .accepted(let view) = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(view.rosterVersion == 3)
            #expect(try server.storedPin(family)?.rosterVersion == 3)
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId)?.rosterVersion == 3)
        }

        /*
         * This session committed roster 3; the server then keeps serving roster 2 as the head. Each
         * run is overtaken (short of the chain held), read again quietly, and after the third the
         * family says the server keeps serving an older member list.
         */
        @Test func threeOvertakenRunsSayTheServerKeepsServingAnOlderList() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2, family.r3], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }

            server.serve(chain: [family.r1, family.r2], ignoringAfter: true)
            server.clearRequests()
            #expect(await phone.sync.sync(family.summary) == .failed(servedRaceMessage(split: false)))
            // Three runs, each the continuation and then version 1.
            #expect(server.count("/api/groups/\(family.groupId)/rosters") == 6)
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId)?.rosterVersion == 3)
        }

        /* A record that no longer opens (a master-key rotation) is deleted, and the family accepted again against the settings pin. */
        @Test func anUnreadableRecordIsResetAndTheFamilyAcceptedAgainstTheSettingsPin() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let row = try #require(phone.records.read(userId: family.member.userId, groupId: family.groupId))
            // One character of the sealed body changed: still base64url, no longer opens.
            var chars = Array(row.envelope)
            let at = chars.count / 2
            chars[at] = chars[at] == "A" ? "B" : "A"
            let damaged = FamilyRecords.Row(envelope: String(chars), rosterVersion: row.rosterVersion, areas: row.areas)
            try phone.records.put(userId: family.member.userId, groupId: family.groupId, damaged)

            let later = try await family.phone(server, records: phone.records)
            guard case .accepted(let view) = await later.sync.sync(family.summary) else { Issue.record("not accepted again"); return }
            #expect(view.recordReset)
            let fresh = try #require(later.records.read(userId: family.member.userId, groupId: family.groupId))
            #expect(fresh.envelope != damaged.envelope && fresh.rosterVersion == 2)
        }

        /*
         * The member pinned the creator after a words check over other keys than the ones the
         * member list names: the creator's file reads "Keys don't match", in the danger colour,
         * and the family vouches for nothing.
         */
        @Test func aKeyConflictMarksTheFileAndTheFamilyVouchesForNothing() async throws {
            let family = try FamilyFixture()
            let other = try FamilyPerson()
            let conflicting = try pinned(family.creator.userId, other.keys, name: "Maya Lindqvist")
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            try server.storeSettings(pin: try family.pin(through: [family.r1, family.r2]), contacts: [conflicting])
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let file = try #require(try await phone.vault.children(of: family.rootId).first)
            let verdict = await phone.sync.verdict(of: file.node, groupId: family.groupId)
            let mark = try #require(verdict.mark)
            #expect(mark.label == "Keys don’t match" && mark.danger)
            #expect(mark.lines == ["Maya’s keys don’t match the ones you checked. Check it’s them again."])
            #expect(verdict.verifiedBy == nil)
        }

        /*
         * What may be written comes from the family's accepted check only: the view kept for reading after a
         * check got no answer offers no writes. Fails if a retained view keeps a folder writable.
         */
        @Test func onlyAnAcceptedCheckMakesAFamilyFolderWritable() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted(let view) = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(FamilyState.accepted(view).writableArea(family.workspaceId.uppercased())?.workspaceId == family.workspaceId)
            #expect(FamilyState.failed(FamilyWords.noAnswer, .noAnswer).writableArea(family.workspaceId) == nil)
            #expect(FamilyState.waiting.writableArea(family.workspaceId) == nil)
        }

        /*
         * A family file's earlier version is judged by the family, as its row is: the creator's
         * version, vouched for by the member list, reads as the row does, and a version whose
         * signature was swapped is marked. Fails if versions are judged by this person's own
         * contacts (who don't know the creator: "Couldn't check"), or not judged at all.
         */
        @Test func anEarlierVersionIsJudgedByTheFamilyAsItsRowIs() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            server.put(family.photo)
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let file = try #require(try await phone.vault.children(of: family.rootId).first { $0.id == family.photo.id })
            let current = try #require(file.node.currentVersion)
            let row = await phone.sync.verdict(of: file.node, groupId: family.groupId)
            #expect(row.mark == nil)

            let genuine = FamilyWriteTests.listed(current)
            var swapped = genuine
            swapped.signature = base64urlEncode(bytes: Data(repeating: 7, count: 64))
            let judged = await phone.sync.verdicts(of: [genuine, swapped], in: file.node, groupId: family.groupId)
            #expect(judged.count == 2)
            #expect(judged[0] == row)
            #expect(judged[1].mark != nil)
        }

        /*
         * What family folders don't offer (reports, keeping, a rotation of one's own, a restore
         * under the top folder), and sharing and links while the family's setting is Off (every
         * family's start, docs/family-sharing-design.md 1), are refused before anything reaches the
         * server, whatever the screens offer. Fails if any of their gates is removed.
         */
        @Test func shareLinkReportAndKeepStayRefusedInAFamilyFolder() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let vault = phone.vault
            let file = try #require(try await vault.children(of: family.rootId).first)
            let anyone = try pinned(family.creator.userId, family.creator.keys)
            server.clearRequests()

            func refusedAsOff(_ body: () async throws -> Void) async {
                do {
                    try await body()
                    Issue.record("not refused")
                } catch DriveAPIError.server(409, let words) {
                    #expect(words == "Your family’s managers haven’t turned on sharing for you.")
                } catch {
                    Issue.record("refused as \(error)")
                }
            }
            await refusedAsOff { _ = try await vault.share(file, with: anyone, role: "viewer") }
            await refusedAsOff { _ = try await vault.createLink(for: file, password: nil, expiresAt: nil) }
            await #expect(throws: FamilyWriteError.unavailable) { _ = try await vault.rotate(file) }
            await #expect(throws: FamilyWriteError.unavailable) { _ = try await vault.report(file, category: "spam", reason: "x", email: nil) }
            await #expect(throws: FamilyWriteError.unavailable) { try await vault.keepDownloaded(file) }
            await #expect(throws: FamilyWriteError.unavailable) { _ = try await vault.restore(file, parentTrashed: true) }
            await #expect(throws: FamilyWriteError.unavailable) { _ = try await vault.planKeep(file) }
            #expect(server.writes.isEmpty)
        }

        /*
         * Another process finished a later acceptance (roster 3) while this one was fetching
         * roster 2: this one's record lands second and must not replace the later one.
         */
        /*
         * A route 2 row read before the join finished can still say `accepted`: with a device record on
         * this phone the family is synced as a member (never forgetting what the join opened); without
         * one it is still waiting to be let in.
         */
        @Test func anAcceptedRowWithADeviceRecordSyncsAsAMemberAndWithoutOneWaits() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            let s = family.summary
            let stale = GroupSummary(id: s.id, kind: s.kind, name: s.name, roles: s.roles, state: "accepted", rosterVersion: s.rosterVersion, groupKeyVersion: s.groupKeyVersion)

            #expect(await phone.sync.sync(stale) == .waiting)
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId) != nil)
            guard case .accepted = await phone.sync.sync(stale) else { Issue.record("a member's family forgotten on a stale row"); return }
            #expect(try await phone.vault.children(of: family.rootId).map(\.name) == ["Recipes.txt"])
        }

        @Test func aLateAcceptanceNeverWritesAnOlderRecordOverANewerOne() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let phone = try await family.phone(server)
            defer { phone.done() }
            let newer = FamilyRecords.Row(envelope: "sealed-at-roster-3", rosterVersion: 3, areas: [family.workspaceId], areasProven: true)
            server.onRosters = { try? phone.records.put(userId: family.member.userId, groupId: family.groupId, newer) }

            guard case .accepted(let view) = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            #expect(view.rosterVersion == 2)
            #expect(phone.records.read(userId: family.member.userId, groupId: family.groupId) == newer)
        }
    }
}

/* Base64url of SHA-256, as rosters name ML-DSA and ML-KEM keys. */
func digest(_ value: String) throws -> String {
    base64urlEncode(bytes: Data(SHA256.hash(data: try base64urlDecode(value: value))))
}

struct FamilyPerson {
    let userId: String
    let root: Data
    let keys: IdentityKeys
    let envelope: IdentityEnvelope

    init(keyVersion: UInt64 = 1) throws {
        userId = UUID().uuidString.lowercased()
        root = try randomBytes(length: 32)
        envelope = try identityCreate(userId: userId, accountKey: root, keyVersion: keyVersion)
        keys = try identityOpen(userId: userId, accountKey: root, envelope: envelope)
    }

    init(userId: String, root: Data, keys: IdentityKeys, envelope: IdentityEnvelope) {
        (self.userId, self.root, self.keys, self.envelope) = (userId, root, keys, envelope)
    }

    var served: ServedKeys {
        ServedKeys(keyVersion: keys.keyVersion, encryptionPublicKey: keys.encryptionPublicKey, signingPublicKey: keys.signingPublicKey,
                   mlDsaPublicKey: keys.mlDsaPublicKey!, kemPublicKey: keys.kemPublicKey!)
    }

    var own: OwnIdentities { OwnIdentities(userId: userId, identities: [served]) }

    private init(userId: String, root: Data, envelope: IdentityEnvelope) throws {
        (self.userId, self.root, self.envelope) = (userId, root, envelope)
        keys = try identityOpen(userId: userId, accountKey: root, envelope: envelope)
    }

    /* "Replace keys" on their own device: their next identity, and the link their keys signed to it, as route 6 serves it. */
    func replacingKeys() throws -> (person: FamilyPerson, link: [String: Any]) {
        let next = try identitySucceed(userId: userId, accountKey: root, current: envelope)
        let person = try FamilyPerson(userId: userId, root: root, envelope: next.identity)
        return (person, ["oldKeyVersion": keys.keyVersion, "newKeyVersion": person.keys.keyVersion,
                         "oldEncryptionPublicKey": keys.encryptionPublicKey, "oldSigningPublicKey": keys.signingPublicKey, "oldMlDsaPublicKey": keys.mlDsaPublicKey!,
                         "newEncryptionPublicKey": person.keys.encryptionPublicKey, "newSigningPublicKey": person.keys.signingPublicKey,
                         "newMlDsaPublicKey": person.keys.mlDsaPublicKey!, "newKemPublicKey": person.keys.kemPublicKey!,
                         "signature": next.signature, "consent": next.consent])
    }

    /* Their upgrade to version 3 keys, with the link both identities signed. */
    func upgrading() throws -> (person: FamilyPerson, link: [String: Any]) {
        let next = try identityUpgradeV3(userId: userId, accountKey: root, envelope: envelope)
        let person = FamilyPerson(userId: userId, root: root, keys: try identityOpenV3(userId: userId, accountKey: root, envelope: next.identity), envelope: next.identity)
        let link = next.link
        return (person, ["kind": "upgrade", "oldKeyVersion": link.oldKeyVersion, "newKeyVersion": link.newKeyVersion, "signingPublicKey": link.signingPublicKey,
                         "oldEncryptionPublicKey": link.oldEncryptionPublicKey, "oldMlDsaPublicKey": link.oldMlDsaPublicKey,
                         "newEncryptionPublicKey": link.newEncryptionPublicKey, "newMlDsaPublicKey": link.newMlDsaPublicKey,
                         "newKemPublicKey": link.newKemPublicKey, "signature": link.signature,
                         "replaced": ["kemPublicKey": keys.kemPublicKey, "keysSignature": envelope.keysSignature]])
    }

    func entry(_ roles: [GroupRole], since: UInt64) throws -> RosterMember {
        RosterMember(userId: userId, keyVersion: keys.keyVersion, encryptionPublicKey: keys.encryptionPublicKey, signingPublicKey: keys.signingPublicKey,
                     mlDsaPublicKeyDigest: try digest(keys.mlDsaPublicKey!), kemPublicKeyDigest: try digest(keys.kemPublicKey!),
                     status: .active, roles: roles, sinceVersion: since)
    }
}

/*
 * A family as the web makes one: the creator signs roster 1 (one family folder, its key and its
 * top folder's key committed), lets the member in at roster 2 with a grant of the folder's key,
 * and makes them the organizer at roster 3 (or, on a server's other branch, a guardian, then
 * roster 4 on top). The creator wrote a file into the folder.
 */
struct FamilyFixture {
    let creator: FamilyPerson
    let member: FamilyPerson
    let groupId: String
    let groupSeed: Data
    let workspaceId: String
    let workspaceSeed: String
    let areaKey: Data
    let rootKey: Data
    let rootId: String
    let fileId: String
    let r1: SignedGroupStatement
    let r2: SignedGroupStatement
    let r3: SignedGroupStatement
    let r3Fork: SignedGroupStatement
    /* Another roster 2 on the same roster 1 (the member let in with another role): what a server shows instead of r2. */
    let r2Other: SignedGroupStatement
    let r4Fork: SignedGroupStatement
    let grant: Data
    let root: NodeView
    let file: NodeView
    let fileKey: Data
    let personal = UUID().uuidString.lowercased()
    /* The member's own drive: its key and top folder, where a move out of the family folder lands. */
    let personalKey: Data
    let personalRootKey: Data
    let personalRoot: NodeView
    /* A folder in the family folder (not served unless a test adds it) and a photo with content the creator uploaded. */
    let docsKey: Data
    let docs: NodeView
    let photoKey: Data
    let photo: NodeView
    let photoBytes: Data
    let photoObject: Data

    var summary: GroupSummary { GroupSummary(id: groupId, kind: "family", name: "Lindqvist family", roles: [], state: "active", rosterVersion: 2, groupKeyVersion: 1) }
    var firstKeys: GroupPublicKey { get throws { try groupPublicKey(seed: groupSeed) } }
    /* The creator's keys, and the member's, who signs a manager's calls once made one (memberManages). */
    var signerKeys: [String: String] { get throws {
        [try digest(creator.keys.mlDsaPublicKey!): creator.keys.mlDsaPublicKey!, try digest(member.keys.mlDsaPublicKey!): member.keys.mlDsaPublicKey!]
    } }

    /* `namingPersonal`: roster 1 also names the member's own drive as a family folder (a server or creator lying). */
    /*
     * Roster 1 also names this workspace (another's, a received share's) as a family folder, for a
     * fixture made inside `FamilyFixture.$naming.withValue`. A task-local, not a parameter: this
     * initializer's frame is close to the test thread's stack limit (ML-DSA keys), and one more
     * parameter crashed an unrelated test.
     */
    @TaskLocal static var naming: String?
    /* The member of a family made inside `FamilyFixture.$joining.withValue`: somebody who is in another one too. */
    @TaskLocal static var joining: FamilyPerson?

    /* Every area key roster 1 names: the family folder's, and any other workspace a test has it name. */
    private static func areaKeys(_ workspaceId: String, _ areaKey: Data, _ rootKey: Data, also others: [String]) throws -> [AreaKey] {
        try [AreaKey(workspaceId: workspaceId, workspaceKey: areaKey, rootKey: rootKey)]
            + others.map { AreaKey(workspaceId: $0, workspaceKey: try randomBytes(length: 32), rootKey: try randomBytes(length: 32)) }
    }

    init(namingPersonal: Bool = false) throws {
        creator = try FamilyPerson()
        member = try Self.joining ?? FamilyPerson()
        groupId = try newId(kind: .group, scopeId: creator.userId).id
        groupSeed = groupSeedCreate()
        let area = try newId(kind: .workspace, scopeId: groupId)
        workspaceId = area.id
        workspaceSeed = area.seed
        areaKey = try randomBytes(length: 32)
        rootKey = try randomBytes(length: 32)
        let owner = try creator.entry([.billing, .members], since: 1)
        let first = try rosterFirst(groupId: groupId, kind: .family, creator: owner,
                                    areaKeys: try Self.areaKeys(workspaceId, areaKey, rootKey, also: [namingPersonal ? personal : nil, Self.naming].compactMap { $0 }),
                                    format: 2)
        r1 = try rosterSign(roster: first, groupSeed: groupSeed, signer: creator.keys)
        let (group, seed, signer) = (groupId, groupSeed, creator)
        func next(_ previous: SignedGroupStatement, version: UInt64, _ memberEntry: RosterMember) throws -> SignedGroupStatement {
            let members = [owner, memberEntry].sorted { $0.userId < $1.userId }
            let roster = Roster(groupId: group, kind: .family, rosterVersion: version, previousRosterDigest: rosterDigest(statement: previous.statement),
                                groupKeyVersion: 1, signerUserId: signer.userId, members: members, areas: [], format: 2)
            return try rosterSign(roster: roster, groupSeed: seed, signer: signer.keys)
        }
        r2 = try next(r1, version: 2, try member.entry([], since: 2))
        r3 = try next(r2, version: 3, try member.entry([.billing], since: 3))
        r3Fork = try next(r2, version: 3, try member.entry([.guardian], since: 3))
        r2Other = try next(r1, version: 2, try member.entry([.guardian], since: 2))
        r4Fork = try next(r3Fork, version: 4, try member.entry([], since: 4))

        // The creator's device grants the folder's key to the member at roster 2.
        guard case .accepted(let chain) = try acceptRosters(
            groupId: groupId, firstKeys: try groupPublicKey(seed: groupSeed), anchor: .created, pins: [], rosters: [r1, r2],
            successions: [], mlDsaKeys: [try digest(creator.keys.mlDsaPublicKey!): creator.keys.mlDsaPublicKey!], me: creator.own, cache: nil
        ) else { throw FamilyFailure(message: "the creator's chain didn't accept") }
        grant = try areaGrantSeal(
            workspaceKey: areaKey,
            ctx: AreaGrantContext(groupId: groupId, workspaceId: workspaceId, workspaceKeyVersion: 1, granteeUserId: member.userId,
                                  granteeKeyVersion: member.keys.keyVersion, granterUserId: creator.userId, rosterVersion: 2,
                                  rosterDigest: rosterDigest(statement: r2.statement)),
            chain: chain, areaIdSeed: workspaceSeed, granteeKemPublicKey: try base64urlDecode(value: member.keys.kemPublicKey!), granter: creator.keys
        )

        rootId = try newId(kind: .node, scopeId: workspaceId).id
        fileId = try newId(kind: .node, scopeId: workspaceId).id
        root = try Self.node(id: rootId, in: workspaceId, parent: nil, parentKey: areaKey, key: rootKey, kind: .folder, name: "Photos", writer: creator)
        fileKey = try randomBytes(length: 32)
        file = try Self.node(id: fileId, in: workspaceId, parent: rootId, parentKey: rootKey, key: fileKey, kind: .file,
                             name: "Recipes.txt", writer: creator, attributes: Self.attributes)
        personalKey = try randomBytes(length: 32)
        personalRootKey = try randomBytes(length: 32)
        personalRoot = try Self.node(id: try newId(kind: .node, scopeId: personal).id, in: personal, parent: nil, parentKey: personalKey, key: personalRootKey,
                                     kind: .folder, name: "Drive", writer: member)
        docsKey = try randomBytes(length: 32)
        docs = try Self.node(id: try newId(kind: .node, scopeId: workspaceId).id, in: workspaceId, parent: rootId, parentKey: rootKey, key: docsKey,
                             kind: .folder, name: "Docs", writer: creator, keyEpoch: 2)
        // The creator's photo: real content, sealed as an upload seals it, with a signed version.
        photoKey = try randomBytes(length: 32)
        let photoId = try newId(kind: .node, scopeId: workspaceId).id
        let bare = try Self.node(id: photoId, in: workspaceId, parent: rootId, parentKey: rootKey, key: photoKey, kind: .file, name: "Beach.jpg", writer: creator, keyEpoch: 3,
                                 attributes: Self.attributes)
        photoBytes = Data((0 ..< 3000).map { UInt8($0 % 251) })
        let versionId = try newId(kind: .version, scopeId: workspaceId).id
        let objectId = try newId(kind: .object, scopeId: workspaceId).id
        let contentKey = try randomBytes(length: 32)
        let nonce = try randomBytes(length: 16)
        let suite = HushOSCore.contentSuite()
        let size = UInt64(photoBytes.count)
        let content = Content(workspaceId: workspaceId, objectId: objectId, suite: suite, key: contentKey, nonce: nonce, plaintextSize: size, thumbnailBytes: 0)
        let layout = try contentLayout(suite: suite, plaintextSize: size, thumbnailBytes: 0)
        var object = Data()
        var at = 0
        for index in 0 ..< layout.chunkCount {
            let length = Int(chunkLength(plaintextSize: size, index: index))
            object.append(try chunkEncrypt(content: content, index: index, plaintext: photoBytes.subdata(in: at ..< at + length)))
            at += length
        }
        photoObject = object
        let sealed = try versionSeal(ctx: VersionContext(workspaceId: workspaceId, nodeId: photoId, versionId: versionId, objectId: objectId),
                                     nodeKey: photoKey, contentKey: contentKey, plaintextSize: size, thumbnailBytes: 0)
        let versionSignature = try versionSign(signingSeed: creator.keys.signingSeed,
                                               statement: VersionStatement(workspaceId: workspaceId, nodeId: photoId, versionId: versionId, objectId: objectId, contentSuite: suite),
                                               contentKeyEnvelope: sealed.envelope)
        var version = VersionView(id: versionId, objectId: objectId, contentKeyEnvelope: base64urlEncode(bytes: sealed.envelope), status: "ready", contentSuite: suite,
                                  chunkCount: Int(layout.chunkCount), contentNonce: base64urlEncode(bytes: nonce), plaintextSize: nil,
                                  ciphertextSize: String(object.count), readyAt: "2026-10-18T10:00:00.000Z")
        version.signer = Signer(id: creator.userId)
        version.signature = base64urlEncode(bytes: versionSignature)
        photo = bare.with(version: version)
    }

    /* What the fixture's file and photo carry beside their names: a colour, and a key no client knows yet. */
    static let attributes = ["colour": "green", "zz-unknown": "from a newer client"]

    /* A node wrapped under its parent (the area key at version 1 for the top folder) and signed by its writer. */
    static func node(id: String, in workspaceId: String, parent: String?, parentKey: Data, key: Data, kind: NodeKind, name: String, writer: FamilyPerson,
                     keyEpoch: UInt64 = 1, parentKeyEpoch: UInt64 = 1, attributes: [String: String] = [:]) throws -> NodeView {
        let wrapped = try nodeWrap(ctx: NodeKeyContext(workspaceId: workspaceId, nodeId: id, parentId: parent ?? workspaceId, parentKeyEpoch: parentKeyEpoch, keyEpoch: keyEpoch),
                                   parentKey: parentKey, nodeKey: key)
        let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: workspaceId, nodeId: id, metadataVersion: 1), nodeKey: key,
                                      metadata: NodeMetadata(name: name, mime: kind == .file ? "text/plain" : nil, size: nil, modified: nil, attributes: attributes))
        let signature = try metadataSign(signingSeed: writer.keys.signingSeed,
                                         statement: MetadataStatement(workspaceId: workspaceId, nodeId: id, kind: kind, metadataVersion: 1), metadataEnvelope: sealed)
        var node = NodeView(id: id, workspaceId: workspaceId, parentId: parent, kind: kind == .folder ? "folder" : "file", keyEpoch: keyEpoch, parentKeyEpoch: parentKeyEpoch,
                            keyEnvelope: base64urlEncode(bytes: wrapped), metadataVersion: 1, metadataEnvelope: base64urlEncode(bytes: sealed),
                            currentVersion: nil, trashedAt: nil, changeSeq: 1, createdAt: "2026-10-18T10:00:00.000Z", updatedAt: "2026-10-18T10:00:00.000Z")
        node.metadataSigner = Signer(id: writer.userId)
        node.metadataSignature = base64urlEncode(bytes: signature)
        return node
    }

    /* The member's settings pin over `rosters`, as joining on the web left it. */
    func chain(through rosters: [SignedGroupStatement]) throws -> AcceptedRosters {
        guard case .accepted(let chain) = try acceptRosters(groupId: groupId, firstKeys: try firstKeys, anchor: .created, pins: [], rosters: rosters,
                                                           successions: [], mlDsaKeys: try signerKeys, me: member.own, cache: nil)
        else { throw FamilyFailure(message: "the member's chain didn't accept") }
        return chain
    }

    func pin(through rosters: [SignedGroupStatement], checkedAt: String = "2026-10-18T09:00:00.000Z") throws -> GroupPin {
        try pinAfter(pins: [], chain: try chain(through: rosters), checkedAt: checkedAt)
    }

    func server(chain: [SignedGroupStatement], pin: GroupPin) -> FamilyServer {
        let server = FamilyServer(family: self)
        server.serve(chain: chain)
        try? server.storeSettings(pin: pin)
        return server
    }

    /* The member's phone: a vault with their keys and drive, its own ledger, and FamilySync over the stub. */
    /* `account`: the session epoch its vault and sync are kept to (a test's own, so ending it touches no other test). */
    /* `renewed`: the account's keys as it replaced them on another device, which this phone unlocked with. */
    func phone(_ server: FamilyServer, renewed: FamilyPerson? = nil, records: FamilyRecords? = nil, guards: FamilyGuardStore? = nil, account: CopyEpoch = CopyEpoch(),
               filesDomains: FamilyFilesDomains = TestFamilyDomains.throwaway(), queued: @escaping @Sendable () async -> Set<String> = { [] }) async throws -> Phone {
        let session = SharedKeychain.Session(origin: FamilyServer.origin, token: "t", userId: member.userId)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [FamilyServerProtocol.self]
        FamilyServer.current = server
        Auth.testSession = session
        Auth.testTransport = configuration
        let api = DriveAPI(session: session, configuration: configuration)
        let vault = Vault(api: api, session: session, account: account)
        await vault.adopt(accountKey: member.root)
        await vault.adopt(identity: (renewed ?? member).keys, earlier: renewed == nil ? [] : nil, envelope: (renewed ?? member).envelope)
        // The personal workspace's grant names the account key's version, which a self-grant names too.
        let grant = GrantView(version: 1, workspaceId: personal, keyVersion: 1, workspaceKeyVersion: 1, wrappingSalt: "", wrappingNonce: "", encryptedKey: "")
        await vault.adopt(workspace: WorkspaceView(workspaceId: personal, changeSeq: nil, grant: grant, root: personalRoot), key: personalKey)
        let store = records ?? FamilyRecords(folder: FileManager.default.temporaryDirectory.appendingPathComponent("family-records-\(UUID().uuidString)"), activity: .expired)
        // The phone's family guard in a folder of the test's own: a relaunch passes the same one.
        let guards = guards ?? familyGuards(member)
        await vault.adopt(familyGuard: guards)
        // The contact guard in the same folder (a family check moves it): never the app group's.
        await vault.adopt(guard: ContactGuardStore(folder: guards.folder, owner: guards.owner, activity: .expired, generation: GuardGeneration()))
        var held = guards
        held.key = server.guardKey
        // Opened copies in a folder of the test's own, beside the guard: a relaunch passing the same guard finds them.
        let temporary = guards.folder.deletingLastPathComponent().appendingPathComponent(guards.folder.lastPathComponent + "-tmp", isDirectory: true)
        // The editors' unsaved changes too, never the app group's.
        let drafts = DraftStore(folder: guards.folder.deletingLastPathComponent().appendingPathComponent(guards.folder.lastPathComponent + "-drafts", isDirectory: true))
        return Phone(vault: vault, sync: FamilySync(vault: vault, api: GroupsAPI(drive: api), records: store, temporary: temporary, drafts: drafts, filesDomains: filesDomains, queued: queued),
                     records: store, guards: guards, held: held, temporary: temporary, drafts: drafts)
    }

    struct Phone {
        let vault: Vault
        let sync: FamilySync
        let records: FamilyRecords
        let guards: FamilyGuardStore
        /* The same store under the settings key the phone seals it with: what a test reads it through. */
        let held: FamilyGuardStore
        let temporary: URL
        let drafts: DraftStore
        func done() {
            Auth.testSession = nil; Auth.testTransport = nil; FamilyServer.current = nil
            AppUpdate.nothingOwed(FamilyServer.origin)
        }
    }
}

/* A phone's family guard in a folder of the test's own, which a test can make refuse writes, as a full disk would. */
/*
 * `body` on a thread with an 8 MB stack: FamilyFixture's initializer (ML-DSA keys) sits close to a
 * test thread's limit, and a fixture made under a task-local's closure goes over it.
 */
func onLargeStack<T: Sendable>(_ body: @escaping @Sendable () throws -> T) async throws -> T {
    try await withCheckedThrowingContinuation { done in
        let thread = Thread { done.resume(with: Result { try body() }) }
        thread.stackSize = 8 << 20
        thread.start()
    }
}

func familyGuards(_ person: FamilyPerson, writes: GuardSwitch = GuardSwitch()) -> FamilyGuardStore {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("family-guard-\(UUID().uuidString)", isDirectory: true)
    return FamilyGuardStore(folder: folder, owner: AccountOwner(userId: person.userId, origin: "https://family.test"), activity: .expired,
                            generation: GuardGeneration()) { writes.writable }
}

extension AppUpdate {
    /*
     * An update a test's server asked for is kept for the whole process, as it is for the app until the app asks again at its next
     * start. Every later test at that server would find it owed, and its own 426 not looked into.
     */
    static func nothingOwed(_ origin: String) { lock.withLock { _ = Unbacked.write(kept().filter { $0.key != origin }, file) } }
}

/* The group routes, the settings routes, and the family folder's and the member's own drive's tree, as the server has them. */
final class FamilyServer: @unchecked Sendable {
    static let origin = "https://family.test"
    nonisolated(unsafe) static var current: FamilyServer?
    let family: FamilyFixture
    let lock = NSLock()
    var chain: [SignedGroupStatement] = []
    /* Key changes, the change feed and route 20 (FamilyRotationStub). */
    let rotations = RotationStub()
    /* A manager's routes (FamilyManageStub). */
    let manage = ManageStub()
    private var ignoringAfter = false
    var notMember = false
    /* Route 2 lists the family (false: the server stopped listing it); `groupsFail` answers route 2 with a 503. */
    var listed = true
    var groupsFail = false
    /* What route 2 or route 5 answers instead of its own: a body that isn't JSON is a page of something in front of the server. */
    var groupsAnswer: (Int, Any)?
    var rostersAnswer: (Int, Any)?
    /* The same for the account's settings, read and saved. */
    var settingsAnswer: (Int, Any)?
    /* Route 5 answers with a 503 (a server in trouble, never a refusal). */
    var rostersFail = false
    /* What a failing member list answers: a server error, or too many requests. */
    var rostersFailStatus = 503
    /* Route 3 answers not-member while route 5 still serves: removed between the two. */
    var detailNotMember = false
    /* Route 3's `due.grants`: members owed a folder's current key. */
    var dueGrants: [[String: String]] = []
    /* Who left without the member list saying so yet (route 3's `due.markLeft`). */
    var dueMarkLeft: [String] = []
    /* The folders a manager owes new keys (route 3's `due.rotations`). */
    var dueRotations: [String] = []
    /* The members whose keys aren't the ones the member list names (route 3's `due.foldIn`). */
    var dueFoldIn: [String] = []
    /* People who left, whom route 3 no longer lists as active whatever the member list still says. */
    var departed: Set<String> = []
    /* Runs as route 3 is asked (counted from 1), before it answers; and one that gets no answer. */
    var beforeDetail: (@Sendable (Int) -> Void)?
    var details = 0
    var detailFails = false
    /* Route 3's answer before it leaves: a server that leaves something out, or another page's. */
    var detailRow: (@Sendable (inout [String: Any]) -> Void)?
    /* What the history of the account's identities answers instead of it; status 0: the connection is lost. */
    var historyAnswer: (Int, [String: Any])?
    /* The same for the identity it has now. */
    var identityAnswer: (Int, [String: Any])?
    /* Runs once, as that identity is next asked for. */
    var beforeIdentity: (@Sendable () -> Void)?
    /* Each member's row of route 6 before it leaves: a server that leaves something out. */
    var memberRow: (@Sendable (inout [String: Any]) -> Void)?
    /* The member list version route 3 says, where it isn't the one it serves. */
    var headVersion: Int?
    /* The one request this picks waits, once, for `heldRelease` before the server answers it; `heldArrived` says it came. */
    var holds: (@Sendable (URLRequest) -> Bool)?
    /* The same, answered as things stand when it arrives and held on its way back: a slow reply, out of date when it lands. */
    var holdsReply: (@Sendable (URLRequest) -> Bool)?
    /* A request whose answer has this status, and breaks off three seconds into its body. With a type, or the system would wait for more to tell it by. */
    var breaksOff: (@Sendable (URLRequest) -> Int?)?
    let heldArrived = DispatchSemaphore(value: 0)
    let heldRelease = DispatchSemaphore(value: 0)
    /* Whether the held request came, waited for off the cooperative threads; false when it never does. */
    func arrived(within seconds: TimeInterval = 30) async -> Bool {
        await withCheckedContinuation { done in
            Thread.detachNewThread { done.resume(returning: self.heldArrived.wait(timeout: .now() + seconds) == .success) }
        }
    }
    /* Route 3's members where a test sets none: whoever the member list says is in the family and hasn't left. Under the lock. */
    private var activeMembers: [[String: Any]] {
        let names = Dictionary(manage.people.values.map { ($0.person.userId.lowercased(), $0.name) }, uniquingKeysWith: { a, _ in a })
        return ((try? creatorChain())?.roster().members ?? []).filter { $0.status == .active && !departed.contains($0.userId.lowercased()) }
            .map { ["userId": $0.userId, "name": names[$0.userId.lowercased()] ?? "", "email": NSNull(), "state": "active", "roles": [String]()] }
    }
    /* Route 25 lists the family's folder (false: it was deleted, and the family's space lists no folder). */
    var areaListed = true
    /* Route 25 (the account's spaces) answers with a 503: a family accepted but its folders not opened yet. */
    var spacesFail = false
    /* Route 5 from version 1 answers not-member (a member check's own read), while a continuation still serves. */
    var notMemberFromStart = false
    var unauthorized = false
    /* Route 2's state for the member: `accepted` (waiting to be let in) or `active`. */
    var groupState = "active"
    /* Routes 14 and 15, answered with these when set (the invitation the member opens from the mailed link). */
    var invitationAnswer: (Int, Any)?
    var acceptAnswer: (Int, Any)?
    /*
     * Holds the answer to a key epoch request (a new folder's first await) until signalled, answered
     * off the loading thread so other requests go on meanwhile; `epochsArrived` is signalled as it comes in.
     */
    var holdEpochs: DispatchSemaphore?

    let epochsArrived = DispatchSemaphore(value: 0)
    /* Every request as it went out: method, the whole URL (query included) and the body's bytes. */
    private(set) var traffic: [(method: String, url: String, body: Data)] = []
    /* Every settings document a PUT stored, sealed as sent. */
    private(set) var savedSettings: [SettingsEnvelope] = []
    /* Runs as route 5 is answered: another process at work meanwhile. */
    var onRosters: (@Sendable () -> Void)?
    /* Runs once, after the first route 5 answer is built: the server or another device moves on meanwhile. */
    var afterRosters: (@Sendable () -> Void)?
    /* Runs once, as the first settings save arrives: another device saved first. */
    var beforePut: (@Sendable () -> Void)?
    /* Route 3's members, as a manager's view names them. */
    var members: [[String: Any]] = []
    /* Route 6 without the creator's identity: their account is gone (the folder's granter). */
    var granterGone = false
    /* Route 6's row for the creator as a test changes it. */
    var creatorRow: (@Sendable (inout [String: Any]) -> Void)?
    /* The member's self-grant as route 23 stored it, served back on route 25. */
    var selfGrant: [String: Any]?
    /* Route 25's grant envelope and route 6's granter key as something that doesn't decode. */
    var malformedGrant = false
    /* The family folder's key version and the member's grant at it, as route 25 serves them. */
    var areaVersion: UInt64 = 1
    /* Route 25's change sequence for the family folder (its feed's head). */
    var areaChangeSeq = 2
    var areaGrant: (rosterVersion: UInt64, rosterDigest: String, envelope: Data)
    /* Every node either drive holds, by id: listings, route 25's top folder and every write go through it. */
    var tree: [String: NodeView] = [:]
    /* At most this many children a page of a listing (nil: all at once); the cursor is where the next page starts. */
    var childrenPage: Int?
    /* Each file's earlier versions, newest first, by node id: what its versions list serves beside the current one. */
    var earlier: [String: [VersionView]] = [:]
    /* Runs once, as a version's address is asked for: another device at work while this phone reads the file. */
    var onVersionURL: (@Sendable () -> Void)?
    /* Whether a save over a file puts the version it replaced there. */
    var keepsReplaced = false
    /* Whether it has the route of a file's history, and the delete of all of it at once (`earlier`); a server from before answers neither. */
    var keepsHistory = false
    /* What a file's held removal (`while-only`) is answered with instead. */
    var whileOnlyAnswer: (Int, Any)?
    /* The node route 25 names as the family area's top folder (a server's choice): the family's own unless a test names another. */
    var servedRootId: String?
    /* Upload begins answered 409 `rotating` (a key change the server knows of), then 409 `stale`, before one is taken. */
    var rotatingBegins = 0
    var staleBegins = 0
    /* Restores answered 409 `rotating` before one is taken: the top folder a key change hasn't reached. */
    var rotatingRestores = 0
    /* Another workspace whose trashed nodes every Trash listing names too: a server that mixes them up, or lies. */
    var trashAlsoLists: String?
    /* A folder the Trash listing puts nearest above a node, whatever workspace it is in. */
    var trashAlsoAbove: [String: NodeView] = [:]
    /* What the Trash listing says of rows as `mayDelete`; nothing of the others, as a server from before it. */
    var trashMayDelete: [String: Bool] = [:]
    /*
     * A move's source changed on another device right after its begin was taken (a new version): its
     * completion is then `stale`, as packages/db `moveStillHolds` answers it, and the source stays.
     */
    var moveSourceChangesAfterBegin = false
    /* What the phone sent: each upload begin's body, by upload id, and each part it PUT, by upload and part. */
    private(set) var begins: [(id: String, body: [String: Any])] = []
    private(set) var parts: [String: [Int: Data]] = [:]
    private(set) var bodies: [(method: String, path: String, body: [String: Any])] = []
    /* Stored objects, by version id: what a ranged read of a version's URL is answered from. */
    var objects: [String: Data] = [:]
    /* Every part PUT, in order, by upload id and part number. */
    private(set) var putLog: [(uploadId: String, part: Int)] = []
    /* The completed node served with a key envelope nothing opens: an upload that lands but whose row won't open here. */
    var corruptCompletedNode = false
    /* Canned answers, taken one per request before the route's own: begins, completions, name records. */
    var beginAnswers: [(Int, [String: Any])] = []
    var completeAnswers: [(Int, [String: Any])] = []
    /* What another page answers every completion with, and a 200, in the server's place. */
    var completePage: Data?
    var metadataAnswers: [(Int, [String: Any])] = []
    /* The app is below the server's minimum: the Drive and family routes answer 426, the account's (its settings) still serve it. */
    var outdated = false
    /* Completions made but answered with a 503, as if the answer was lost on the way. */
    var loseCompletions = 0
    /* Uploads completed: a second completion answers `completed` with the node as it is, as the server's startCompleting. */
    private var completed: Set<String> = []
    private var nextEpoch: UInt64 = 10
    /* Every epoch drawn from now on is past `epoch`, as past a running key change's. */
    func epochsPast(_ epoch: UInt64) { lock.withLock { nextEpoch = max(nextEpoch, epoch + 1) } }
    private(set) var requests: [(method: String, path: String)] = []
    private let settingsKey: Data
    private let settingsKeyEnvelope: SettingsKeyEnvelope
    private var settings: SettingsEnvelope?

    init(family: FamilyFixture) {
        self.family = family
        let made = try! settingsKeyCreate(userId: family.member.userId, accountKey: family.member.root)
        settingsKey = made.key
        settingsKeyEnvelope = made.envelope
        areaGrant = (2, rosterDigest(statement: family.r2.statement), family.grant)
        for node in [family.root, family.file, family.personalRoot] { tree[node.id] = node }
    }

    func serve(chain: [SignedGroupStatement], ignoringAfter: Bool = false) {
        lock.withLock { self.chain = chain; self.ignoringAfter = ignoringAfter }
    }

    func put(_ nodes: NodeView...) {
        lock.withLock {
            for node in nodes {
                tree[node.id] = node
                if let version = node.currentVersion?.id { fileOf[version] = node.id }
            }
        }
    }
    /* The file of each version put here, those replaced since too. */
    private var fileOf: [String: String] = [:]

    /*
     * Workspace documents (a family folder's tag list) by workspace and kind, as packages/db keeps them: a write
     * names the version it read, a stale one is answered 409 `stale`, and each write is one version up. A family
     * folder's write also names the key version it is sealed under, which must be the folder's current one
     * (`areaVersion`), else 409 `key-changed`: the first list a member on a replaced key could otherwise create.
     */
    private var documents: [String: (version: Int, envelope: String)] = [:]
    func document(_ workspaceId: String, _ kind: String) -> (version: Int, envelope: String)? {
        lock.withLock { documents["\(workspaceId.lowercased())/\(kind)"] }
    }
    func storeDocument(_ workspaceId: String, _ kind: String, version: Int, envelope: Data) {
        lock.withLock { documents["\(workspaceId.lowercased())/\(kind)"] = (version, base64urlEncode(bytes: envelope)) }
    }
    /* Runs once, as the next document write arrives: another member saved first. */
    var beforeDocumentPut: (@Sendable () -> Void)?

    fileprivate func documentRoute(method: String, parts: [String], sent: [String: Any]) -> (Int, Any)? {
        // /api/drive/workspaces/<id>/documents/<kind>
        guard parts.count == 6, parts[0] == "api", parts[1] == "drive", parts[2] == "workspaces", parts[4] == "documents" else { return nil }
        let key = "\(parts[3].lowercased())/\(parts[5])"
        if method == "PUT" {
            let hook = lock.withLock { () -> (@Sendable () -> Void)? in defer { beforeDocumentPut = nil }; return beforeDocumentPut }
            hook?()
            // Sharing's scripted refusals (ManageStub): a write that gets no answer, or one refused for a key change.
            let refusal = lock.withLock { () -> (Int, Any)? in
                manage.putKeyVersions.append((sent["keyVersion"] as? NSNumber)?.uint64Value)
                if let refusal = manage.documentPutRefusal { return refusal }
                if manage.failDocumentPuts > 0 {
                    manage.failDocumentPuts -= 1
                    return (503, ["message": "HushOS is temporarily unavailable."])
                }
                if manage.keyChangedPuts > 0 {
                    manage.keyChangedPuts -= 1
                    return (409, ["code": "key-changed", "message": "This folder’s keys changed."])
                }
                return nil
            }
            if let refusal { return refusal }
        } else {
            let (hook, reads) = lock.withLock { () -> ((@Sendable (String, Int) -> Void)?, Int) in
                manage.documentGets[parts[5], default: 0] += 1
                return (manage.beforeDocumentGet, manage.documentGets[parts[5]]!)
            }
            hook?(parts[5], reads)
        }
        return lock.withLock {
            if method == "GET", manage.failDocumentGets > 0 {
                manage.failDocumentGets -= 1
                return (503, ["message": "HushOS is temporarily unavailable."])
            }
            if method == "GET", let answer = manage.documentAnswer { return (200, answer) }
            let held = documents[key]
            func view(_ held: (version: Int, envelope: String)) -> [String: Any] {
                ["kind": parts[5], "version": held.version, "envelope": held.envelope, "updatedAt": "2026-12-01T10:00:00.000Z", "envelopeSuite": 1]
            }
            if method == "GET" { return (200, ["document": held.map(view) as Any? ?? NSNull()]) }
            guard method == "PUT", let envelope = sent["envelope"] as? String else { return (400, ["message": "Invalid document."]) }
            if parts[3].lowercased() == family.workspaceId.lowercased(), (sent["keyVersion"] as? NSNumber)?.uint64Value != areaVersion {
                return (409, ["code": "key-changed", "message": "This folder’s keys changed."])
            }
            let base = (sent["version"] as? NSNumber)?.intValue ?? -1
            guard base == (held?.version ?? 0) else {
                return (409, ["code": "stale", "message": "Someone else saved first.", "document": held.map(view) as Any? ?? NSNull()])
            }
            let written = (version: base + 1, envelope: envelope)
            documents[key] = written
            if manage.losePutAnswers > 0 {
                manage.losePutAnswers -= 1
                return (503, ["message": "HushOS is temporarily unavailable."])
            }
            return (200, ["document": view(written)])
        }
    }
    func node(_ id: String) -> NodeView? { lock.withLock { tree[id] } }

    func clearRequests() { lock.withLock { requests = []; bodies = [] } }

    func requested(_ path: String, method: String = "GET") -> Bool {
        lock.withLock { requests.contains { $0.path == path && $0.method == method } }
    }

    func count(_ path: String, method: String = "GET") -> Int {
        lock.withLock { requests.filter { $0.path == path && $0.method == method }.count }
    }

    /* The bodies sent to `path` with `method`, in order. */
    func sent(_ path: String, method: String = "POST") -> [[String: Any]] {
        lock.withLock { bodies.filter { $0.path == path && $0.method == method }.map(\.body) }
    }

    var allBegins: [(id: String, body: [String: Any])] { lock.withLock { begins } }
    func putParts(_ uploadId: String) -> [Int: Data] { lock.withLock { parts[uploadId] ?? [:] } }

    /* Anything but a read: a write the phone must never send. */
    /* A file's versions as the server lists them, newest first. The lock is held. */
    private func listedVersions(of node: NodeView) -> [[String: Any]] {
        let listed = (node.currentVersion.map { [(version: $0, current: true)] } ?? []) + (earlier[node.id] ?? []).map { (version: $0, current: false) }
        return listed.map { row in
            (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(VersionListView(
                id: row.version.id, objectId: row.version.objectId, contentKeyEnvelope: row.version.contentKeyEnvelope, status: "ready",
                contentSuite: row.version.contentSuite, contentNonce: row.version.contentNonce, plaintextSize: row.version.plaintextSize,
                ciphertextSize: row.version.ciphertextSize, current: row.current, supersededAt: row.current ? nil : "2026-10-19T09:00:00.000Z",
                createdAt: "2026-10-18T10:00:00.000Z", signer: row.version.signer, signature: row.version.signature)))) as? [String: Any] ?? [:]
        }
    }

    var writes: [String] { lock.withLock { requests.filter { $0.method != "GET" && !$0.path.hasPrefix("/api/auth/settings") && !$0.path.hasSuffix("/self-grant") }.map(\.path) } }

    /* The member's settings document, sealed one version above what is stored, holding `pin` for the family. */
    func storeSettings(pin: GroupPin?, contacts: [ContactPin] = []) throws {
        var document = Settings()
        if let pin { document.setGroupPin(family.groupId, pin) }
        for contact in contacts { document.setPin(contact) }
        let next = (lock.withLock { settings?.settingsVersion } ?? 0) + 1
        let sealed = try settingsSeal(userId: family.member.userId, settingsKey: settingsKey, settingsVersion: next, json: try document.json())
        lock.withLock { settings = sealed }
    }

    /* The settings key and its envelope, as the phone's guards are sealed under it. */
    var guardKey: MarksKey { MarksKey(key: settingsKey, envelope: settingsKeyEnvelope) }

    /* A whole settings document, sealed one version above what is stored (fields other clients write included). */
    func storeSettings(document: Settings) throws {
        let next = (lock.withLock { settings?.settingsVersion } ?? 0) + 1
        let sealed = try settingsSeal(userId: family.member.userId, settingsKey: settingsKey, settingsVersion: next, json: try document.json())
        lock.withLock { settings = sealed }
    }

    /* What the server holds now, served again when the returned call runs: a server replaying an older copy (a rollback). */
    func settingsSnapshot() -> @Sendable () -> Void {
        let held = lock.withLock { settings }
        return { self.lock.withLock { self.settings = held } }
    }

    /* Another device's save: the stored settings opened, changed, and sealed one version above. */
    func editSettings(_ change: (inout Settings) throws -> Void) throws {
        guard let envelope = lock.withLock({ settings }),
              let json = try settingsOpen(userId: family.member.userId, settingsKey: settingsKey, envelope: envelope) else { return }
        var document = try Settings(json: json, version: envelope.settingsVersion)
        try change(&document)
        try storeSettings(document: document)
    }

    /* The stored settings document, opened. */
    func storedDocument() throws -> [String: Any]? {
        guard let envelope = lock.withLock({ settings }),
              let json = try settingsOpen(userId: family.member.userId, settingsKey: settingsKey, envelope: envelope) else { return nil }
        return try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any]
    }

    /* Every settings document the phone saved, opened: what it wrote into the account's own sealed settings. */
    func savedDocuments() throws -> [String] {
        try lock.withLock { savedSettings }.compactMap { try settingsOpen(userId: family.member.userId, settingsKey: settingsKey, envelope: $0) }
    }

    /* The family's pin as the stored settings hold it. */
    func storedPin(_ family: FamilyFixture) throws -> GroupPin? {
        guard let envelope = lock.withLock({ settings }),
              let json = try settingsOpen(userId: family.member.userId, settingsKey: settingsKey, envelope: envelope) else { return nil }
        return try Settings(json: json, version: envelope.settingsVersion).groupPin(family.groupId)
    }

    private func wire(_ signed: SignedGroupStatement, version: Int) -> [String: Any] {
        Self.wire(signed).merging(["version": version]) { $1 }
    }

    private static func wire(_ signed: SignedGroupStatement) -> [String: Any] {
        ["statement": base64urlEncode(bytes: signed.statement),
         "signature": ["ed25519": base64urlEncode(bytes: signed.signature.ed25519), "mlDsa": base64urlEncode(bytes: signed.signature.mlDsa)],
         "signerSignature": base64urlEncode(bytes: signed.signerSignature)]
    }

    private func json(_ node: NodeView) -> Any {
        (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(node))) ?? [:]
    }

    private func identity(_ person: FamilyPerson) -> [String: Any] {
        let keys = person.keys
        return ["userId": person.userId, "links": lock.withLock { manage.links[person.userId.lowercased()] } ?? [Any](),
                "identity": ["keyVersion": keys.keyVersion, "encryptionPublicKey": keys.encryptionPublicKey, "signingPublicKey": keys.signingPublicKey,
                             "mlDsaPublicKey": keys.mlDsaPublicKey!, "kemPublicKey": keys.kemPublicKey!, "keysSignature": person.envelope.keysSignature ?? ""]]
    }

    /*
     * A folder's listing from the tree: its ancestors top first, and its children not in the trash.
     * Asked in another workspace than the folder's, none, as the server answers (no such node there).
     */
    func listing(_ id: String, in workspaceId: String, after: String? = nil) -> (Int, Any) {
        lock.withLock {
            guard let folder = tree[id], workspaceId.isEmpty || folder.workspaceId.lowercased() == workspaceId.lowercased() else {
                return (404, ["code": "not-found", "message": "This item no longer exists."])
            }
            // In or under the trash: the server lists none of it.
            if underTrash(id) { return (409, ["code": "trashed", "message": "This item is in the trash. Restore it first."]) }
            var ancestors: [NodeView] = []
            var cursor = folder.parentId
            while let parent = cursor, let node = tree[parent] { ancestors.insert(node, at: 0); cursor = node.parentId }
            let children = tree.values.filter { $0.parentId == id && $0.trashedAt == nil }.sorted { $0.id < $1.id }
            let from = after.flatMap(Int.init) ?? 0
            let page = Array(children.dropFirst(from).prefix(childrenPage ?? .max))
            return (200, ["folder": json(folder), "ancestors": ancestors.map(json), "children": page.map(json),
                          "nextCursor": from + page.count < children.count ? String(from + page.count) as Any : NSNull()])
        }
    }

    /* A node a write made, as the server stores it: the envelopes it was sent, signed by the member. */
    private func made(_ body: [String: Any], workspaceId: String, kind: String, version: VersionView? = nil) -> NodeView {
        var node = NodeView(id: body["id"] as? String ?? "", workspaceId: workspaceId, parentId: body["parentId"] as? String, kind: kind,
                            keyEpoch: (body["keyEpoch"] as? NSNumber)?.uint64Value ?? 0, parentKeyEpoch: (body["parentKeyEpoch"] as? NSNumber)?.uint64Value ?? 0,
                            keyEnvelope: body["keyEnvelope"] as? String ?? "", metadataVersion: 1, metadataEnvelope: body["metadataEnvelope"] as? String ?? "",
                            currentVersion: version, trashedAt: nil, changeSeq: 3, createdAt: "2026-10-19T10:00:00.000Z", updatedAt: "2026-10-19T10:00:00.000Z")
        node.metadataSigner = Signer(id: family.member.userId)
        node.metadataSignature = body["metadataSignature"] as? String
        return node
    }

    /* A server that keeps what moves and renames replace (KeptFamilyTests): asked before every other Drive route. */
    var keptRoute: ((_ method: String, _ rest: [String], _ sent: [String: Any], _ query: [URLQueryItem]) -> (Int, Any)?)?
    /* Asked before anything else, the store's own requests too; status 0: the connection is lost. */
    var everything: (@Sendable (_ method: String, _ path: String) -> (Int, Any)?)?

    /* Another family of the same member, on the same server: what names it, its folder or anything in it is answered there. */
    var beside: FamilyServer?

    func answer(_ request: URLRequest, body: Data?) -> (Int, Any) {
        guard let beside, let path = request.url?.path else { return ownAnswer(request, body: body) }
        if path == "/api/drive/spaces" {
            let (mine, others) = (ownAnswer(request, body: body), beside.ownAnswer(request, body: body))
            guard var spaces = mine.1 as? [String: Any], let own = spaces["spaces"] as? [[String: Any]], let more = (others.1 as? [String: Any])?["spaces"] as? [[String: Any]] else { return mine }
            spaces["spaces"] = own + more.filter { ($0["space"] as? [String: Any])?["groupId"] as? String == beside.family.groupId }
            return (mine.0, spaces)
        }
        let its = path.split(separator: "/").contains { part in
            [beside.family.groupId, beside.family.workspaceId].contains(String(part)) || beside.lock.withLock { beside.tree[String(part)] != nil }
        }
        return (its ? beside : self).ownAnswer(request, body: body)
    }

    private func ownAnswer(_ request: URLRequest, body: Data?) -> (Int, Any) {
        let path = request.url?.path ?? ""
        let method = request.httpMethod ?? "GET"
        let sent = body.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        lock.withLock {
            requests.append((method, path))
            traffic.append((method, request.url?.absoluteString ?? "", body ?? Data()))
            if method != "GET" { bodies.append((method, path, sent)) }
        }
        let query = URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let f = family
        let parts = path.split(separator: "/").map(String.init)
        if let routed = lock.withLock({ everything })?(method, path) { return routed }
        // The object store: a part PUT, a ranged read of a version.
        if request.url?.host == "store.test" {
            if method == "PUT", parts.count == 2 {
                lock.withLock {
                    self.parts[parts[0], default: [:]][Int(parts[1]) ?? 0] = body ?? Data()
                    putLog.append((parts[0], Int(parts[1]) ?? 0))
                }
                return (200, Data())
            }
            guard parts.count == 1, let object = lock.withLock({ objects[parts[0]] }) else { return (404, Data()) }
            let range = (request.value(forHTTPHeaderField: "Range") ?? "").dropFirst("bytes=".count).split(separator: "-").compactMap { Int($0) }
            guard range.count == 2 else { return (200, object) }
            return (206, object.subdata(in: range[0] ..< min(range[1] + 1, object.count)))
        }
        if !path.hasPrefix("/api/auth"), lock.withLock({ outdated }) { return (426, ["code": "unsupported", "message": "Update ios to version 9.0.0 or later to keep using Drive."]) }
        // The session ended: every group route answers 401.
        if path.hasPrefix("/api/groups"), lock.withLock({ unauthorized }) { return (401, ["message": "Sign in."]) }
        if let keptRoute, parts.count > 2, let routed = keptRoute(method, Array(parts.dropFirst(2)), sent, query) { return routed }
        if let routed = documentRoute(method: method, parts: parts, sent: sent) { return routed }
        if let routed = rotationRoute(method: method, path: path, sent: sent, query: query) { return routed }
        if let routed = manageRoute(request, method: method, path: path, body: body, sent: sent) { return routed }
        switch (method, path) {
        case (_, "/api/auth/settings") where lock.withLock({ settingsAnswer != nil }):
            return lock.withLock { settingsAnswer! }
        case ("GET", "/api/auth/settings"):
            return lock.withLock {
                guard let settings else { return (200, ["settingsVersion": 0]) }
                return (200, ["settingsVersion": settings.settingsVersion,
                              "settings": ["version": settings.version, "settingsVersion": settings.settingsVersion, "nonce": settings.nonce, "ciphertext": settings.ciphertext],
                              "settingsKey": Auth.json(settingsKeyEnvelope)])
            }
        case ("PUT", "/api/auth/settings"):
            let hook = lock.withLock { () -> (@Sendable () -> Void)? in defer { beforePut = nil }; return beforePut }
            hook?()
            return lock.withLock {
                let expected = (sent["expectedVersion"] as? NSNumber)?.uint64Value ?? 0
                guard expected == (settings?.settingsVersion ?? 0) else { return (409, ["message": "Your settings changed on another device."]) }
                settings = SettingsEnvelope(version: UInt32((sent["version"] as? NSNumber)?.intValue ?? 2), settingsVersion: expected + 1,
                                            nonce: sent["nonce"] as? String ?? "", ciphertext: sent["ciphertext"] as? String ?? "")
                savedSettings.append(settings!)
                return (200, ["settingsVersion": expected + 1])
            }
        case ("GET", "/api/groups/\(f.groupId)/rosters"):
            if notMember { return (404, ["code": "not-member", "message": "You are not in this group."]) }
            if let instead = lock.withLock({ rostersAnswer }) { return instead }
            if lock.withLock({ rostersFail }) { return (lock.withLock { rostersFailStatus }, ["message": "Drive is temporarily unavailable. Please try again."]) }
            let after = Int(query.first { $0.name == "after" }?.value ?? "0") ?? 0
            if after == 0, lock.withLock({ notMemberFromStart }) { return (404, ["code": "not-member", "message": "You are not in this group."]) }
            onRosters?()
            let answer: (Int, Any) = lock.withLock {
                let rosters = chain.enumerated().filter { ignoringAfter || $0.offset + 1 > after }.map { wire($0.element, version: $0.offset + 1) }
                return (200, ["rosters": rosters, "successions": manage.successions.map(Self.wire),
                              "firstKeys": ["ed25519PublicKey": (try? f.firstKeys.ed25519PublicKey) ?? "", "mlDsaPublicKey": (try? f.firstKeys.mlDsaPublicKey) ?? ""],
                              "signerKeys": (try? signerKeys()) ?? [:], "head": ["version": chain.count, "digest": ""], "next": NSNull()])
            }
            let next = lock.withLock { () -> (@Sendable () -> Void)? in defer { afterRosters = nil }; return afterRosters }
            next?()
            return answer
        case ("POST", "/api/invitations/open"):
            return lock.withLock { invitationAnswer } ?? (410, ["code": "gone", "message": "This invitation is no longer open."] as [String: Any])
        case ("POST", "/api/invitations/accept"):
            return lock.withLock { acceptAnswer } ?? (410, ["code": "gone", "message": "This invitation is no longer open."] as [String: Any])
        case ("GET", "/api/groups"):
            if let instead = lock.withLock({ groupsAnswer }) { return instead }
            if lock.withLock({ groupsFail }) { return (503, ["message": "Drive is temporarily unavailable. Please try again."]) }
            if !lock.withLock({ listed }) { return (200, ["groups": [Any]()]) }
            return (200, ["groups": [["id": f.groupId, "kind": "family", "name": "Lindqvist family", "roles": lock.withLock { manage.listedRoles }, "state": lock.withLock { groupState },
                                      "rosterVersion": lock.withLock { chain.count }, "groupKeyVersion": 1]]])
        case ("GET", "/api/groups/\(f.groupId)"):
            if lock.withLock({ detailNotMember }) { return (404, ["code": "not-member", "message": "You are not in this group."]) }
            let looked = lock.withLock { () -> (Int, (@Sendable (Int) -> Void)?) in details += 1; return (details, beforeDetail) }
            looked.1?(looked.0)
            if lock.withLock({ detailFails }) { return (503, ["message": "HushOS is temporarily unavailable."]) }
            var detail: [String: Any] = ["members": lock.withLock { members.isEmpty ? activeMembers : members }, "seats": ["used": 2, "limit": 6],
                          "head": lock.withLock { ["version": headVersion ?? chain.count, "revision": revision, "groupKeyVersion": manage.successions.count + 1] },
                          "due": ["grants": lock.withLock { dueGrants }, "markLeft": lock.withLock { dueMarkLeft }, "rotations": lock.withLock { dueRotations }, "foldIn": lock.withLock { dueFoldIn },
                                  "holds": lock.withLock { manage.holds }]]
            lock.withLock { detailRow }?(&detail)
            return (200, detail)
        case ("GET", "/api/auth/identity"):
            lock.withLock { () -> (@Sendable () -> Void)? in defer { beforeIdentity = nil }; return beforeIdentity }?()
            if let answer = lock.withLock({ identityAnswer }) { return answer }
            return (200, ["identity": Auth.json((lock.withLock { manage.renewed } ?? f.member).envelope)])
        // The account's identities before the one it has (replaceOwnKeys), as the history route serves them.
        case ("GET", "/api/auth/identity/history"):
            if let answer = lock.withLock({ historyAnswer }) { return answer }
            return (200, ["identities": lock.withLock { manage.renewed == nil ? [] : ([f.member] + manage.between).map { Auth.json($0.envelope) } }])
        case ("GET", "/api/groups/\(f.groupId)/identities"):
            if notMember { return (404, ["code": "not-member", "message": "You are not in this group."]) }
            if lock.withLock({ manage.identitiesFail }) { return (503, ["message": "Try again."]) }
            var creator = identity(f.creator)
            if lock.withLock({ granterGone }) { creator["identity"] = NSNull() }
            lock.withLock { creatorRow }?(&creator)
            if lock.withLock({ malformedGrant }), var keys = creator["identity"] as? [String: Any] {
                keys["mlDsaPublicKey"] = "not base64url!"
                creator["identity"] = keys
            }
            // Each asks for the lock itself.
            let people = lock.withLock { manage.people.values.map(\.person) }
            let edit = lock.withLock { memberRow }
            let others = people.map { person in
                var row = identity(person)
                edit?(&row)
                return row
            }
            return (200, ["identities": ([creator, identity(lock.withLock { manage.renewed } ?? f.member)] + others).sorted { ($0["userId"] as! String) < ($1["userId"] as! String) }, "next": NSNull()])
        case ("PUT", "/api/groups/\(f.groupId)/areas/\(f.workspaceId)/self-grant"):
            return lock.withLock {
                guard let grant = sent["grant"] as? [String: Any], (grant["workspaceKeyVersion"] as? NSNumber)?.uint64Value == areaVersion else {
                    return (409, ["code": "area-moved", "message": "This folder's key changed."])
                }
                selfGrant = grant
                return (200, ["ok": true])
            }
        case ("GET", "/api/drive/spaces"):
            if lock.withLock({ spacesFail }) { return (503, ["message": "Drive is temporarily unavailable. Please try again."]) }
            return lock.withLock {
                (200, ["spaces": [
                    ["space": ["kind": "personal"], "areas": [["workspaceId": f.personal, "workspaceKeyVersion": 1, "changeSeq": 0, "root": NSNull(), "rotation": NSNull()]]],
                    ["space": ["kind": "group", "groupId": f.groupId, "name": "Lindqvist family"], "areas": !areaListed ? [] : [[
                        "workspaceId": f.workspaceId, "idSeed": f.workspaceSeed, "workspaceKeyVersion": areaVersion, "changeSeq": areaChangeSeq,
                        "root": tree[servedRootId ?? f.rootId].map(json) ?? NSNull(), "rotation": rotationJSON(),
                        "grant": ["workspaceKeyVersion": areaVersion, "granteeKeyVersion": f.member.keys.keyVersion, "granterUserId": manage.granter ?? f.creator.userId,
                                  "rosterVersion": areaGrant.rosterVersion, "rosterDigest": areaGrant.rosterDigest,
                                  "envelope": malformedGrant ? "not base64url!" : base64urlEncode(bytes: areaGrant.envelope)],
                        "selfGrant": (selfGrant as Any?) ?? NSNull(),
                    ]]],
                ]])
            }
        default:
            break
        }
        // Drive: listings, the writes a family folder takes, uploads and versions.
        let workspaceId = sent["workspaceId"] as? String ?? query.first { $0.name == "workspaceId" }?.value ?? ""
        switch (method, parts.count >= 3 ? Array(parts.dropFirst(2)) : []) {
        case ("GET", let rest) where rest.count == 3 && rest[0] == "nodes" && rest[2] == "children":
            return listing(rest[1], in: workspaceId, after: query.first { $0.name == "after" }?.value)
        case ("GET", let rest) where rest.count == 3 && rest[0] == "workspaces" && rest[2] == "trash":
            // Every node with its own trashed_at, a page of two at a time, newest first, with the folders above it, top first.
            return lock.withLock {
                let all = tree.values.filter { [rest[1].lowercased(), trashAlsoLists?.lowercased()].contains($0.workspaceId.lowercased()) && $0.trashedAt != nil }
                    .sorted { ($0.trashedAt ?? "", $0.id) > ($1.trashedAt ?? "", $1.id) }
                let from = query.first { $0.name == "after" }?.value.flatMap { Int($0) } ?? 0
                let items: [[String: Any]] = all.dropFirst(from).prefix(2).map { node in
                    var ancestors: [NodeView] = []
                    var cursor = node.parentId
                    while let id = cursor, let above = tree[id] { ancestors.insert(above, at: 0); cursor = above.parentId }
                    if let odd = trashAlsoAbove[node.id] { ancestors.append(odd) }
                    var row: [String: Any] = ["node": json(node), "ancestors": ancestors.map(json), "parentTrashed": ancestors.contains { $0.trashedAt != nil }]
                    if let may = trashMayDelete[node.id] { row["mayDelete"] = may }
                    return row
                }
                return (200, ["items": items, "nextCursor": from + 2 < all.count ? String(from + 2) as Any : NSNull()])
            }
        case ("POST", let rest) where rest.count == 3 && rest[0] == "workspaces" && rest[2] == "epochs":
            return lock.withLock {
                let count = (sent["count"] as? NSNumber)?.uint64Value ?? 1
                defer { nextEpoch += count }
                return (200, ["from": nextEpoch, "to": nextEpoch + count - 1])
            }
        case ("POST", ["folders"]):
            let folders = (sent["folders"] as? [[String: Any]] ?? []).map { made($0, workspaceId: workspaceId, kind: "folder") }
            lock.withLock { for folder in folders { tree[folder.id] = folder } }
            return (200, ["nodes": folders.map(json)])
        case ("POST", let rest) where rest.count == 3 && rest[0] == "nodes" && rest[2] == "copy":
            // As the server's copyNode: a new file over the source's stored object, under the key it was sent.
            return lock.withLock {
                guard let source = tree[rest[1]]?.currentVersion, source.id == sent["sourceVersionId"] as? String, let node = sent["node"] as? [String: Any] else {
                    return (409, ["code": "stale", "message": "This item changed."])
                }
                var version = VersionView(id: sent["versionId"] as? String ?? "", objectId: source.objectId, contentKeyEnvelope: sent["contentKeyEnvelope"] as? String ?? "",
                                          status: "ready", contentSuite: source.contentSuite, chunkCount: source.chunkCount, contentNonce: source.contentNonce,
                                          plaintextSize: nil, ciphertextSize: source.ciphertextSize, readyAt: "2026-10-19T10:00:00.000Z")
                version.signer = Signer(id: family.member.userId)
                version.signature = sent["versionSignature"] as? String
                let copied = made(node, workspaceId: workspaceId, kind: "file", version: version)
                tree[copied.id] = copied
                return (200, ["node": json(copied)])
            }
        case ("POST", let rest) where rest.count == 3 && rest[0] == "nodes":
            return lock.withLock {
                guard let node = tree[rest[1]] else { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
                let changed: NodeView
                if rest[2] == "metadata", !metadataAnswers.isEmpty { return metadataAnswers.removeFirst() }
                switch rest[2] {
                case "metadata":
                    var written = node.with(metadataVersion: node.metadataVersion + 1, metadataEnvelope: sent["metadataEnvelope"] as? String ?? "",
                                            signature: sent["metadataSignature"] as? String)
                    written.metadataSigner = Signer(id: family.member.userId)
                    changed = written
                case "parent":
                    // As packages/db moveNode: a key of another epoch than the item's or the folder's now is refused.
                    if let named = (sent["keyEpoch"] as? NSNumber)?.uint64Value, named != node.keyEpoch || (sent["parentKeyEpoch"] as? NSNumber)?.uint64Value != tree[sent["parentId"] as? String ?? ""]?.keyEpoch {
                        return (409, ["code": "stale", "message": "This item changed."])
                    }
                    changed = node.with(parentId: sent["parentId"] as? String, parentKeyEpoch: (sent["parentKeyEpoch"] as? NSNumber)?.uint64Value ?? 0,
                                        keyEnvelope: sent["keyEnvelope"] as? String ?? "")
                case "trash":
                    changed = node.with(trashedAt: "2026-10-19T10:00:00.000Z")
                case "restore":
                    // As packages/db restoreNode: in place, or under the top folder re-wrapped when a folder above is in the trash.
                    if rotatingRestores > 0 {
                        rotatingRestores -= 1
                        return (409, ["code": "rotating", "message": "Keys are being rotated for this folder. Try again in a moment."])
                    }
                    if let parent = node.parentId, underTrash(parent) {
                        guard let to = sent["toRoot"] as? [String: Any] else { return (409, ["code": "parent-trashed", "message": "Its folder is in the trash."]) }
                        var top = node
                        while let id = top.parentId, let above = tree[id] { top = above }
                        guard (to["parentKeyEpoch"] as? NSNumber)?.uint64Value == top.keyEpoch else { return (409, ["code": "stale", "message": "This item changed."]) }
                        changed = node.with(parentId: top.id, parentKeyEpoch: top.keyEpoch, keyEnvelope: to["keyEnvelope"] as? String ?? "", trashedAt: .some(nil))
                    } else {
                        changed = node.with(trashedAt: .some(nil))
                    }
                default:
                    return (404, ["message": "Not here."])
                }
                tree[changed.id] = changed
                return (200, ["node": json(changed)])
            }
        case ("POST", let rest) where rest.count == 3 && rest[0] == "workspaces" && (rest[2] == "trash-batch" || rest[2] == "restore-batch"):
            // A selection to the trash, or back in place: per-item answers, as the server's batch routes give them.
            return lock.withLock {
                let trashing = rest[2] == "trash-batch"
                let at: String? = trashing ? "2026-10-19T10:00:00.000Z" : nil
                let results: [[String: Any]] = (sent["nodeIds"] as? [String] ?? []).map { id in
                    guard let node = tree[id], node.workspaceId.lowercased() == rest[1].lowercased() else {
                        return ["id": id, "status": "refused", "reason": "not-found", "message": "This item no longer exists."]
                    }
                    let changed = node.with(trashedAt: .some(at))
                    tree[id] = changed
                    let seq = changed.changeSeq ?? 0
                    return trashing ? ["id": id, "status": "trashed", "trashedAt": at ?? "", "changeSeq": seq] : ["id": id, "status": "restored", "changeSeq": seq]
                }
                return (200, ["results": results])
            }
        case ("POST", let rest) where rest.count == 3 && rest[0] == "workspaces" && rest[2] == "purge-batch":
            return lock.withLock { purgeMadeAnswer(sent, nodes: &tree, trashed: \.trashedAt) }
        case ("DELETE", let rest) where rest.count == 2 && rest[0] == "nodes":
            // Delete forever: only what is in the Trash, a folder with everything inside it.
            return lock.withLock {
                guard let node = tree[rest[1]] else { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
                guard node.trashedAt != nil else { return (409, ["code": "conflict", "message": "This item isn't in the Trash."]) }
                var queue = [node.id]
                while let next = queue.popLast() {
                    tree[next] = nil
                    queue += tree.values.filter { $0.parentId == next }.map(\.id)
                }
                return (200, ["purged": true])
            }
        case ("POST", ["uploads"]):
            return lock.withLock {
                if rotatingBegins > 0 {
                    rotatingBegins -= 1
                    return (409, ["code": "rotating", "message": "Keys are being rotated for this folder. Try again in a moment."])
                }
                if staleBegins > 0 {
                    staleBegins -= 1
                    return (409, ["code": "stale", "message": "This item changed since you last saw it. Refresh and try again."])
                }
                if !beginAnswers.isEmpty { return beginAnswers.removeFirst() }
                // A move's source as packages/db `moveSourceAtBegin` holds it: another workspace's file, live, at the version read.
                if let move = sent["moveOf"] as? [String: Any] {
                    guard let source = tree[move["nodeId"] as? String ?? ""], source.workspaceId == move["workspaceId"] as? String,
                          source.workspaceId != sent["workspaceId"] as? String, !source.isFolder else {
                        return (404, ["code": "not-found", "message": "This item no longer exists."])
                    }
                    if underTrash(source.id) || source.currentVersion?.id != move["versionId"] as? String {
                        return (409, ["code": "stale", "message": "This item changed since you last saw it. Refresh and try again."])
                    }
                    // Named with its change number: nothing at all done to it since (a rename or a move keeps its version).
                    if let seq = (move["changeSeq"] as? NSNumber)?.intValue, seq != source.changeSeq {
                        return (409, ["code": "stale", "data": ["move": true],
                                      "message": "This file changed while it was being moved, so it stayed where it was. Nothing was copied."])
                    }
                    if moveSourceChangesAfterBegin, let version = source.currentVersion {
                        tree[source.id] = source.with(version: .some(VersionView(id: UUID().uuidString.lowercased(), objectId: version.objectId,
                                                                                 contentKeyEnvelope: version.contentKeyEnvelope, status: "ready",
                                                                                 contentSuite: version.contentSuite, chunkCount: version.chunkCount,
                                                                                 contentNonce: version.contentNonce, plaintextSize: nil,
                                                                                 ciphertextSize: version.ciphertextSize, readyAt: version.readyAt)))
                    }
                }
                let id = UUID().uuidString.lowercased()
                begins.append((id, sent))
                let count = (sent["chunkCount"] as? NSNumber)?.intValue ?? 1
                let node = sent["node"] as? [String: Any] ?? [:]
                return (200, ["upload": ["id": id, "nodeId": node["id"] as? String ?? "", "versionId": sent["versionId"] as? String ?? "", "status": "pending", "chunkCount": count],
                              "parts": (1 ... count).map { ["partNumber": $0, "length": 0, "url": "https://store.test/\(id)/\($0)"] },
                              "urlExpiresAt": "2026-10-19T11:00:00.000Z"])
            }
        case ("POST", let rest) where rest.count == 3 && rest[0] == "uploads" && rest[2] == "complete":
            return lock.withLock {
                if let completePage { return (200, completePage) }
                guard let begun = begins.first(where: { $0.id == rest[1] })?.body, let node = begun["node"] as? [String: Any] else { return (404, ["message": "No upload."]) }
                if !completeAnswers.isEmpty { return completeAnswers.removeFirst() }
                if completed.contains(rest[1]) { return (200, ["status": "completed", "node": json(tree[node["id"] as? String ?? ""]!)]) }
                // As the server's finishCompleting: a node (or its folder) re-keyed while the parts were in flight is conflicted.
                let existing = node["existing"] as? Bool == true
                let id = node["id"] as? String ?? ""
                let moved: Bool
                if existing {
                    moved = tree[id]?.keyEpoch != (node["keyEpoch"] as? NSNumber)?.uint64Value
                } else {
                    moved = tree[node["parentId"] as? String ?? ""]?.keyEpoch != (node["parentKeyEpoch"] as? NSNumber)?.uint64Value
                }
                if moved { return (409, ["code": "conflict", "message": "This file changed while it was uploading.", "data": ["conflicted": true]]) }
                // A move deletes its source in the completion's transaction, or keeps it and releases the copy (packages/db finishCompleting).
                let move = begun["moveOf"] as? [String: Any]
                if let move {
                    let source = tree[move["nodeId"] as? String ?? ""]
                    if source == nil || source?.currentVersion?.id != move["versionId"] as? String || underTrash(source!.id) {
                        return (409, ["code": "stale", "message": "This file changed while it was being moved, so it stayed where it was. Nothing was copied."])
                    }
                }
                var version = VersionView(id: begun["versionId"] as? String ?? "", objectId: begun["objectId"] as? String ?? "",
                                          contentKeyEnvelope: begun["contentKeyEnvelope"] as? String ?? "", status: "ready",
                                          contentSuite: UInt32((begun["contentSuite"] as? NSNumber)?.intValue ?? 3), chunkCount: (begun["chunkCount"] as? NSNumber)?.intValue ?? 1,
                                          contentNonce: begun["contentNonce"] as? String ?? "", plaintextSize: nil, ciphertextSize: begun["ciphertextSize"] as? String,
                                          readyAt: "2026-10-19T10:00:00.000Z")
                (version.signer, version.signature) = (Signer(id: family.member.userId), begun["versionSignature"] as? String)
                // As the server keeps it: a save over a file leaves the version it replaced among its earlier ones.
                if existing, keepsReplaced, let replaced = tree[id]?.currentVersion { earlier[id] = [replaced] + (earlier[id] ?? []) }
                var landed = existing ? tree[id]!.with(version: version) : made(node, workspaceId: begun["workspaceId"] as? String ?? "", kind: "file", version: version)
                tree[landed.id] = landed
                if let source = move?["nodeId"] as? String { tree[source] = nil }
                completed.insert(rest[1])
                if loseCompletions > 0 {
                    loseCompletions -= 1
                    return (503, ["message": "Drive is temporarily unavailable. Please try again."])
                }
                if corruptCompletedNode { landed = landed.with(keyEnvelope: base64urlEncode(bytes: Data(repeating: 0, count: 72))) }
                return (200, ["status": "complete", "node": json(landed)])
            }
        case ("POST", let rest) where rest.count == 3 && rest[0] == "uploads" && rest[2] == "abort":
            return (200, ["aborted": true])
        case ("GET", ["thumbnails"]):
            // Where each version's object is: its thumbnail trailer is read from the tail of it.
            let ids = (query.first { $0.name == "versions" }?.value ?? "").split(separator: ",").map(String.init)
            return (200, ["urls": ids.map { ["versionId": $0, "url": "https://store.test/\($0)"] }])
        case ("GET", let rest) where rest.count == 3 && rest[0] == "versions" && rest[2] == "url":
            lock.withLock { () -> (@Sendable () -> Void)? in defer { onVersionURL = nil }; return onVersionURL }?()
            // With the file as it is now, as packages/drive's downloadUrl.
            let node = lock.withLock { fileOf[rest[1]].flatMap { tree[$0] } }.flatMap { try? JSONSerialization.jsonObject(with: JSONEncoder().encode($0)) }
            return (200, ["url": "https://store.test/\(rest[1])", "urlExpiresAt": "2026-10-19T11:00:00.000Z"].merging(node.map { ["node": $0] } ?? [:]) { $1 } as [String: Any])
        case ("GET", let rest) where keepsHistory && rest.count == 3 && rest[0] == "nodes" && rest[2] == "history":
            return lock.withLock {
                guard let node = tree[rest[1]], node.workspaceId == workspaceId else { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
                return (200, ["versions": listedVersions(of: node), "pastKeys": [], "nextCursor": NSNull(), "whole": true, "versionChanges": (earlier[node.id] ?? []).count])
            }
        case ("DELETE", let rest) where keepsHistory && rest.count == 5 && rest[0] == "nodes" && rest[2] == "history" && rest[3] == "beneath":
            return lock.withLock {
                guard let node = tree[rest[1]], node.workspaceId == workspaceId else { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
                let there = earlier[node.id] ?? []
                guard node.currentVersion?.id == rest[4], (sent["versionChanges"] as? NSNumber)?.intValue == there.count else {
                    return (409, ["code": "stale", "message": "This item changed since you last saw it."])
                }
                earlier[node.id] = nil
                return (200, ["discarded": there.count])
            }
        // A server from before past keys: a file with some is served by the tests that give it them.
        case ("GET", let rest) where rest.count == 3 && rest[0] == "nodes" && rest[2] == "history",
             ("POST", let rest) where rest.count == 4 && rest[2] == "versions" && rest[3] == "restore":
            return FakeDrive.unserved
        case ("GET", let rest) where rest.count == 3 && rest[0] == "nodes" && rest[2] == "versions":
            return lock.withLock {
                guard let node = tree[rest[1]], node.workspaceId == workspaceId else { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
                return (200, ["versions": listedVersions(of: node)])
            }
        case ("POST", let rest) where rest.count == 3 && rest[0] == "versions" && rest[2] == "restore":
            // As the server's restoreVersion: an earlier version becomes current, the one it displaces becomes the earlier one.
            return lock.withLock {
                if tree.values.contains(where: { $0.currentVersion?.id == rest[1] }) {
                    return (409, ["code": "conflict", "message": "This is already the current version."])
                }
                guard let (nodeId, list) = earlier.first(where: { $0.value.contains { $0.id == rest[1] } }), let node = tree[nodeId],
                      node.workspaceId == workspaceId, let version = list.first(where: { $0.id == rest[1] }) else {
                    return (404, ["code": "not-found", "message": "This version no longer exists."])
                }
                earlier[nodeId] = (node.currentVersion.map { [$0] } ?? []) + list.filter { $0.id != rest[1] }
                let restored = node.with(version: .some(version))
                tree[nodeId] = restored
                return (200, ["node": json(restored)])
            }
        case ("DELETE", let rest) where rest.count == 4 && rest[0] == "nodes" && rest[2] == "while-only":
            // A file removed only while that version is its one version, where and as it was made, and nobody has a share or link on it.
            return lock.withLock {
                if let answer = whileOnlyAnswer { return answer }
                guard let node = tree[rest[1]], node.workspaceId == workspaceId else { return (404, ["code": "not-found", "message": "This item no longer exists."]) }
                guard sent["parentId"] as? String == node.parentId, (sent["metadataVersion"] as? NSNumber)?.uint64Value == node.metadataVersion,
                      node.currentVersion?.id == rest[3], (earlier[node.id] ?? []).isEmpty, (manage.nodeShares[node.id] ?? []).isEmpty,
                      !manage.linkedNodes.contains(node.id) else { return (409, ["code": "stale", "message": "This file changed since it was made."]) }
                tree[node.id] = nil
                return (200, ["removed": "deleted"])
            }
        case ("DELETE", let rest) where rest.count == 2 && rest[0] == "versions":
            // Only an earlier version is deleted; the current one never.
            return lock.withLock {
                guard let nodeId = earlier.first(where: { $0.value.contains { $0.id == rest[1] } })?.key, tree[nodeId]?.workspaceId == workspaceId else {
                    return (404, ["code": "not-found", "message": "This version no longer exists."])
                }
                earlier[nodeId]?.removeAll { $0.id == rest[1] }
                return (200, ["ok": true])
            }
        case (_, let rest) where rest.count >= 3 && rest[0] == "workspaces" && ["kept", "replaced"].contains(rest[2]):
            // A server that keeps nothing has no such route: it says so of a Drive route it doesn't define.
            return (501, ["code": "unsupported", "message": "This server needs an update first."])
        default:
            return (404, ["message": "Not here."])
        }
    }
}

extension NodeView {
    /* The same row with some of its fields as a write left them. */
    func with(parentId: String?? = nil, parentKeyEpoch: UInt64? = nil, keyEpoch: UInt64? = nil, keyEnvelope: String? = nil, metadataVersion: UInt64? = nil,
              metadataEnvelope: String? = nil, signature: String?? = nil, version: VersionView?? = nil, trashedAt: String?? = nil,
              prev: (envelope: String, epoch: UInt64, parentEpoch: UInt64)?? = nil) -> NodeView {
        var node = NodeView(id: id, workspaceId: workspaceId, parentId: parentId ?? self.parentId, kind: kind, keyEpoch: keyEpoch ?? self.keyEpoch,
                            parentKeyEpoch: parentKeyEpoch ?? self.parentKeyEpoch, keyEnvelope: keyEnvelope ?? self.keyEnvelope,
                            metadataVersion: metadataVersion ?? self.metadataVersion, metadataEnvelope: metadataEnvelope ?? self.metadataEnvelope,
                            currentVersion: version ?? currentVersion, trashedAt: trashedAt ?? self.trashedAt, changeSeq: (changeSeq ?? 0) + 1,
                            createdAt: createdAt, updatedAt: updatedAt)
        node.envelopeSuite = envelopeSuite
        node.metadataSigner = metadataSigner
        node.metadataSignature = signature ?? metadataSignature
        // As packages/db renameNode: written anew, it keeps nothing of who wrote it before a key change.
        node.metadataRekey = metadataEnvelope == nil ? metadataRekey : nil
        node.metadataUnopened = metadataEnvelope == nil ? metadataUnopened : nil
        // Set aside at its key's epoch: new keys end it.
        node.frozen = keyEpoch == nil ? frozen : nil
        let previous = prev ?? (prevKeyEnvelope.map { ($0, prevKeyEpoch ?? 0, prevParentKeyEpoch ?? 0) })
        node.prevKeyEnvelope = previous?.envelope
        node.prevKeyEpoch = previous?.epoch
        node.prevParentKeyEpoch = previous?.parentEpoch
        return node
    }
}

final class FamilyServerProtocol: URLProtocol {
    // All but a store on this Mac's own network (LoopbackStore).
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host != "127.0.0.1" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var body = request.httpBody
        if body == nil, let stream = request.httpBodyStream {
            stream.open()
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let read = stream.read(&buffer, maxLength: buffer.count)
                if read <= 0 { break }
                data.append(buffer, count: read)
            }
            stream.close()
            body = data
        }
        let server = FamilyServer.current
        if let status = server?.lock.withLock({ server?.breaksOff })?(request) {
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data("{".utf8))
            Thread.detachNewThread {
                Thread.sleep(forTimeInterval: 3)
                self.client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
            }
            return
        }
        if let server, let holds = server.lock.withLock({ server.holds }), holds(request) {
            server.lock.withLock { server.holds = nil }
            server.heldArrived.signal()
            let sent = body
            Thread.detachNewThread {
                _ = server.heldRelease.wait(timeout: .now() + 60)
                let (status, json) = server.answer(self.request, body: sent)
                self.deliver(status, json)
            }
            return
        }
        let (status, json) = server?.answer(request, body: body) ?? (500, ["message": "No server"])
        if let server, let holds = server.lock.withLock({ server.holdsReply }), holds(request) {
            server.lock.withLock { server.holdsReply = nil }
            server.heldArrived.signal()
            Thread.detachNewThread {
                _ = server.heldRelease.wait(timeout: .now() + 60)
                self.deliver(status, json)
            }
            return
        }
        if let server, request.httpMethod == "POST", request.url?.path.hasSuffix("/rotation/nodes") == true,
           server.lock.withLock({ () -> Bool in defer { server.rotations.holding = false }; return server.rotations.holding }) {
            server.rotations.arrived.signal()
            DispatchQueue.global().async {
                server.rotations.release.wait()
                self.deliver(status, json)
            }
            return
        }
        if let server, let hold = server.holdEpochs, request.httpMethod == "POST", request.url?.path.hasSuffix("/epochs") == true {
            server.epochsArrived.signal()
            DispatchQueue.global().async {
                hold.wait()
                self.deliver(status, json)
            }
            return
        }
        deliver(status, json)
    }

    private func deliver(_ status: Int, _ json: Any) {
        if status == 0 {
            client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
            return
        }
        var headers = ["Content-Type": json is Data ? "application/octet-stream" : "application/json"]
        // The store answers a part PUT with its ETag.
        if request.url?.host == "store.test", request.httpMethod == "PUT" { headers["ETag"] = "\"etag-\(request.url?.lastPathComponent ?? "")\"" }
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: (json as? Data) ?? (try? JSONSerialization.data(withJSONObject: json)) ?? Data())
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

final class FoundState: @unchecked Sendable {
    private let lock = NSLock()
    private var held: FamilyState?
    var value: FamilyState? {
        get { lock.withLock { held } }
        set { lock.withLock { held = newValue } }
    }
}

extension Vault {
    /* Tests: a step run after a listing page arrives and before it is opened. */
    func listingPage(_ hook: (@Sendable () async -> Void)?) { afterListingPage = hook }
}
