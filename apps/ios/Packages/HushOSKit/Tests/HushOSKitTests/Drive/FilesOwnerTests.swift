import FileProvider
import Foundation
import Testing
@testable import HushOSKit

/*
 * Every account shares one Files location, and the location keeps what Files cached and has
 * not synced. On the simulator a sign-in to a second account without signing out kept the
 * first account's location, and its extension re-created the first account's folders in the
 * second account's drive. These hold the rules that stop that: the location is replaced for
 * another account, the extension refuses another account's location, the queue drops another
 * account's transfers, and decrypted copies are kept per account.
 */
@Suite final class FilesOwnerTests {
    let base: URL
    let alice = AccountOwner(userId: "5C7C6B89-26A2-4484-8921-04978891699F", origin: "https://hushos.com")
    let bob = AccountOwner(userId: "a71e7fed-fb84-4a3e-ba2c-3d3359a9dabe", origin: "https://hushos.com")
    /* Alice's user id on another server: a staging copy of production's database. */
    let aliceOnStaging = AccountOwner(userId: "5c7c6b89-26a2-4484-8921-04978891699f", origin: "https://staging.hushos.com")

    init() {
        base = FileManager.default.temporaryDirectory.appendingPathComponent("files-owner-" + UUID().uuidString, isDirectory: true)
    }

    deinit { try? FileManager.default.removeItem(at: base) }

    func session(_ owner: AccountOwner, origin: String? = nil) -> SharedKeychain.Session {
        SharedKeychain.Session(origin: origin ?? owner.origin, token: "token-\(owner.userId)", userId: owner.userId)
    }

    // MARK: - Signing in: keep or replace the location

    @Test func theSameAccountKeepsItsLocation() {
        // Kept downloads and anything not synced yet are its own.
        let typed = AccountOwner(userId: alice.userId.uppercased(), origin: "https://HushOS.com/")
        #expect(FilesDomainOwner.plan(domainExists: true, recorded: alice, signingIn: typed) == .keep)
    }

    @Test func anotherAccountOrServerReplacesTheLocation() {
        #expect(FilesDomainOwner.plan(domainExists: true, recorded: alice, signingIn: bob) == .replace)
        #expect(FilesDomainOwner.plan(domainExists: true, recorded: alice, signingIn: aliceOnStaging) == .replace)
    }

    @Test func aLocationNobodyIsRecordedAsOwningIsReplaced() {
        // Added by a version that recorded no owner, or left by an uninstall (the app group goes, the domain does not).
        #expect(FilesDomainOwner.plan(domainExists: true, recorded: nil, signingIn: alice) == .replace)
    }

    @Test func noLocationIsAdded() {
        #expect(FilesDomainOwner.plan(domainExists: false, recorded: bob, signingIn: alice) == .add)
        #expect(FilesDomainOwner.plan(domainExists: false, recorded: nil, signingIn: alice) == .add)
    }

    @Test func theOwnerRecordReadsBackWhatWasWrittenAndNothingElse() throws {
        let record = FilesDomainOwner(file: base.appendingPathComponent("local/files-domain-owner.json"))
        #expect(record.read() == nil)
        try record.write(alice)
        #expect(record.read() == alice)
        // A damaged record is no owner, never someone's.
        try Data("5c7c6b89-26a2-4484-8921-04978891699f".utf8).write(to: record.file)
        #expect(record.read() == nil)
        try record.write(bob)
        record.clear()
        #expect(record.read() == nil)
    }

    // MARK: - The Files extension's gate

    /* A gate over a stand-in vault, counting the vaults made: a vault is the only way to the server. */
    final class Harness: @unchecked Sendable {
        var owner: AccountOwner?
        var session: SharedKeychain.Session?
        var made: [SharedKeychain.Session] = []
        var served: [AccountOwner?] = []
        var foreign: [AccountOwner] = []
        var over: [String] = []
        lazy var gate = FilesGate<String>(
            owner: { [unowned self] in owner },
            session: { [unowned self] in session },
            account: CopyEpoch(),
            changed: { [unowned self] in served.append($0) },
            refusedForeign: { [unowned self] in foreign.append($0) },
            over: { [unowned self] in over.append($0) },
            make: { [unowned self] in made.append($0); return "vault for \($0.userId)" }
        )
    }

    func refused(_ harness: Harness) -> Bool {
        do {
            _ = try harness.gate.open()
            return false
        } catch let error as NSFileProviderError {
            return error.code == .notAuthenticated
        } catch {
            return false
        }
    }

    /*
     * The first download after the extension claims its folder for the account (a new session, a
     * relaunch): opening the vault claims, and the download's own copy, kept to that vault's
     * session, goes on. A sign-out after still stops it. Fails if the vault is made before the claim.
     */
    @Test func aDownloadThatClaimsTheFolderStillCompletes() async throws {
        let temporary = FileManager.default.temporaryDirectory.appendingPathComponent("claim-\(UUID().uuidString)", isDirectory: true)
        let account = CopyEpoch()
        let (owner, signedIn) = (alice, session(alice))
        let gate = FilesGate<Vault>(owner: { owner }, session: { signedIn }, account: account,
                                    changed: { TemporaryCopies.claim($0, in: temporary, account: account) },
                                    make: { Vault(api: DriveAPI(session: $0), session: $0, account: account) })
        let copies = try gate.open().copyGate(familyWorkspace: nil)
        let copy = temporary.appendingPathComponent("downloads/node-a/version-1/content")
        try await Resumable.download(to: copy, count: 1, chunkBytes: 4, gate: copies) { _ in Data("abcd".utf8) }
        #expect(FileManager.default.fileExists(atPath: copy.path), "the claim refused the download that made it")

        let later = try gate.open().copyGate(familyWorkspace: nil)
        TemporaryCopies.endAccount(account)
        let other = temporary.appendingPathComponent("downloads/node-b/version-1/content")
        await #expect(throws: (any Error).self) {
            try await Resumable.download(to: other, count: 1, chunkBytes: 4, gate: later) { _ in Data("abcd".utf8) }
        }
    }

    /*
     * Files asks twice at once, as it does for a folder and a file in it. Fails if the second closes the vault the first is still
     * downloading with: the extension's folder was claimed for the account in between, once.
     */
    @Test func theSecondOfTwoCallsLeavesTheFirstItsVault() throws {
        let temporary = FileManager.default.temporaryDirectory.appendingPathComponent("twice-\(UUID().uuidString)", isDirectory: true)
        let account = CopyEpoch()
        let (owner, signedIn) = (alice, session(alice))
        let gate = FilesGate<Vault>(owner: { owner }, session: { signedIn }, account: account,
                                    changed: { TemporaryCopies.claim($0, in: temporary, account: account) }, over: { $0.close() },
                                    make: { Vault(api: DriveAPI(session: $0), session: $0, account: account) })
        let first = try gate.open()
        #expect(try gate.open() === first && !first.isOver)
        TemporaryCopies.endAccount(account)
        #expect(try gate.open() !== first && first.isOver, "its session ended meanwhile")
    }

    @Test func theExtensionRefusesAnotherAccountsLocation() {
        // Bob signed in while Alice's location, with her pending folders, is still there.
        let harness = Harness()
        harness.owner = alice
        harness.session = session(bob)
        #expect(refused(harness))
        #expect(harness.made.isEmpty, "a vault was made for another account's location")
    }

    /*
     * A file saved into Alice's location, while Bob signs in and it is replaced by his as the file's picture is made. Fails if
     * the write is given his vault: the file would land in his drive. The same account signed in again goes on.
     */
    @Test func aWriteWhosePictureTakesAWhileStaysWithItsAccount() async throws {
        let harness = Harness()
        (harness.owner, harness.session) = (alice, session(alice))
        await #expect(throws: NSFileProviderError.self) {
            try await harness.gate.open {
                (harness.owner, harness.session) = (self.bob, self.session(self.bob))
                return Data()
            }
        }

        (harness.owner, harness.session) = (alice, session(alice))
        let again = SharedKeychain.Session(origin: alice.origin, token: "token-2", userId: alice.userId)
        let write = try await harness.gate.open {
            harness.session = again
            return Data([1])
        }
        #expect(write.value == "vault for \(alice.userId)" && write.picture == Data([1]) && harness.made.last == again)
    }

    @Test func theExtensionRefusesTheSameUserIdOnAnotherServer() {
        let harness = Harness()
        harness.owner = alice
        harness.session = session(aliceOnStaging)
        #expect(refused(harness))
        #expect(harness.made.isEmpty)
    }

    @Test func theExtensionRefusesALocationWithoutAnOwnerOrASession() {
        let harness = Harness()
        harness.session = session(alice)
        #expect(refused(harness), "a location nobody owns was served")
        harness.owner = alice
        harness.session = nil
        #expect(refused(harness), "served with nobody signed in")
        #expect(harness.made.isEmpty)
    }

    /*
     * A location recorded for another account than the one signed in (a family location that
     * outlived a switch) is refused alone: the account signed in keeps its copies and the sessions
     * its other sources hold. Only nobody signed in clears the process. Fails if one foreign location
     * ends the live account's session in the extension.
     */
    @Test func aForeignLocationLeavesTheSignedInAccountAlone() throws {
        let account = CopyEpoch()
        let temporary = FileManager.default.temporaryDirectory.appendingPathComponent("foreign-\(UUID().uuidString)", isDirectory: true)
        TemporaryCopies.claim(alice, in: temporary, account: account)
        let live = TemporaryCopies.session(account)
        final class Signed: @unchecked Sendable { var session: SharedKeychain.Session?; init(_ s: SharedKeychain.Session?) { session = s } }
        let signed = Signed(session(alice))
        let bob = self.bob
        let gate = FilesGate<String>(owner: { bob }, session: { signed.session }, account: account,
                                     changed: { TemporaryCopies.claim($0, in: temporary, account: account) },
                                     refusedForeign: { TemporaryCopies.claim($0, in: temporary, account: account) },
                                     make: { _ in "a vault" })
        #expect(throws: NSFileProviderError.self) { _ = try gate.open() }
        #expect(live.stands, "another account's location ended the signed-in account's session here")
        signed.session = nil
        #expect(throws: NSFileProviderError.self) { _ = try gate.open() }
        #expect(!live.stands, "nobody signed in left the last account's session standing")
    }

    @Test func aVaultMadeForOneAccountIsNotHandedOutOnceAnotherSignsIn() throws {
        let harness = Harness()
        harness.owner = alice
        harness.session = session(alice)
        #expect(try harness.gate.open() == "vault for \(alice.userId)")
        #expect(try harness.gate.open() == "vault for \(alice.userId)")
        #expect(harness.made.count == 1)
        // From the Files sheet: Bob's session lands, Alice's location stays until the app replaces it.
        harness.session = session(bob)
        #expect(refused(harness), "Alice's vault was handed out under Bob's session")
        // Closed then, not only left out: its keys don't wait in the extension for whatever still holds it.
        #expect(harness.over == ["vault for \(alice.userId)"])
        // The app replaced the location for Bob: served again, by a vault made for Bob.
        harness.owner = bob
        #expect(try harness.gate.open() == "vault for \(bob.userId)")
        #expect(harness.made.map(\.userId) == [alice.userId, bob.userId])
        // Every change of account told the extension, so it dropped what it decrypted for the last one: Bob's session over
        // Alice's location claims for Bob (what isn't his goes) without the sign-out that would end his own sources too.
        #expect(harness.served == [alice, bob])
        #expect(harness.foreign == [bob])
    }

    // MARK: - The queue

    @Test func aTransferQueuedForAnotherAccountIsDroppedNotRun() {
        #expect(TransferOwnership.of(alice, signedIn: bob) == .drop)
        #expect(TransferOwnership.of(alice, signedIn: aliceOnStaging) == .drop)
        // Queued by a version that did not say whose: nobody can vouch it is this account's.
        #expect(TransferOwnership.of(nil, signedIn: bob) == .drop)
    }

    @Test func aTransferRunsForItsOwnAccountAndWaitsWhileNobodyIsSignedIn() {
        #expect(TransferOwnership.of(alice, signedIn: AccountOwner(userId: alice.userId.lowercased(), origin: "https://hushos.com/")) == .run)
        // Alice's session ended; she may sign back in, so her queue is kept, not run.
        #expect(TransferOwnership.of(alice, signedIn: nil) == .wait)
    }

    @Test func aSaveToHushOSNoteKeepsItsOwnerAndAnOlderOneHasNone() throws {
        let sealed = Vault.SealedUpload(uploadId: "u", workspaceId: "w", nodeId: "n", parentId: "p", partCount: 1, replacing: false,
                                        name: "Scan.pdf", mime: "application/pdf", size: 3, modified: nil, urls: [1: "https://store/part-1"])
        let note = ShareHandoff(id: UUID(), name: "Scan.pdf", folderId: "p", mime: "application/pdf", size: 3, sealed: sealed, owner: alice)
        let written = try JSONEncoder().encode(note)
        #expect(try JSONDecoder().decode(ShareHandoff.self, from: written).owner == alice)
        // A note written before notes said whose: still read, then dropped by the queue's rule.
        var fields = try #require(try JSONSerialization.jsonObject(with: written) as? [String: Any])
        fields["owner"] = nil
        let older = try JSONDecoder().decode(ShareHandoff.self, from: JSONSerialization.data(withJSONObject: fields))
        #expect(older.owner == nil)
        #expect(TransferOwnership.of(older.owner, signedIn: alice) == .drop)
    }

    /* A sign-out takes what Save to HushOS is still sending, also in the two minutes the app leaves it to the extension: said before. */
    @Test func everyHandoffOfTheAccountCountsAsUnsent() throws {
        let root = base.appendingPathComponent("handoffs", isDirectory: true)
        func leave(_ owner: AccountOwner, released: Bool) throws -> UUID {
            let sealed = Vault.SealedUpload(uploadId: "u", workspaceId: "w", nodeId: "n", parentId: "p", partCount: 1, replacing: false,
                                            name: "Scan.pdf", mime: nil, size: 3, modified: nil, urls: [1: "https://store/part-1"])
            var note = ShareHandoff(id: UUID(), name: "Scan.pdf", folderId: "p", mime: nil, size: 3, sealed: sealed, owner: owner)
            note.released = released
            let folder = root.appendingPathComponent(note.id.uuidString, isDirectory: true)
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try JSONEncoder().encode(note).write(to: folder.appendingPathComponent("handoff.json"))
            return note.id
        }
        _ = try leave(alice, released: false)
        _ = try leave(alice, released: true)
        let taken = try leave(alice, released: true)
        _ = try leave(bob, released: true)
        #expect(ShareHandoff.unsent(of: alice, queued: [taken], in: root) == 2)
        // A folder that doesn't say what is in it: not nothing to lose.
        try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: root.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: root.path) }
        let untold = ShareHandoff.unsent(of: alice, queued: [], in: root)
        #expect(untold == nil && ShareHandoff.lostWords(untold) == "Files that haven’t been uploaded will be lost.")
        #expect(ShareHandoff.unsent(of: alice, queued: [], in: base.appendingPathComponent("none")) == 0 && ShareHandoff.lostWords(0) == nil)
    }

    // MARK: - Decrypted copies per account

    @Test func decryptedCopiesGoWhenAnotherAccountIsServed() throws {
        let temporary = base.appendingPathComponent("tmp", isDirectory: true)
        let copy = temporary.appendingPathComponent("downloads/node-a/version-1/content")
        // Alice is served, then Files downloads one of her files.
        TemporaryCopies.claim(alice, in: temporary, account: CopyEpoch())
        try FileManager.default.createDirectory(at: copy.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("decrypted".utf8).write(to: copy)

        TemporaryCopies.claim(AccountOwner(userId: alice.userId, origin: "https://hushos.com/"), in: temporary, account: CopyEpoch())
        #expect(FileManager.default.fileExists(atPath: copy.path), "the same account lost its copies")

        TemporaryCopies.claim(aliceOnStaging, in: temporary, account: CopyEpoch())
        #expect(!FileManager.default.fileExists(atPath: copy.path), "Alice's copy survived the same user id on another server")

        try FileManager.default.createDirectory(at: copy.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("decrypted".utf8).write(to: copy)
        TemporaryCopies.claim(nil, in: temporary, account: CopyEpoch())
        #expect(!FileManager.default.fileExists(atPath: copy.path), "a copy survived with nobody signed in")
    }

    /*
     * Files serves another account while one of Alice's files comes down (the extension saw the
     * change, not a sign-out): her download writes nothing into the folder emptied for the next,
     * while the same account served again lets its own go on. Fails if a claim that empties the
     * folder doesn't end what was begun before it.
     */
    @Test func aDownloadBegunForAnotherAccountWritesNothing() async throws {
        let temporary = base.appendingPathComponent("tmp-switch", isDirectory: true)
        let account = CopyEpoch()
        TemporaryCopies.claim(alice, in: temporary, account: account)
        let copy = temporary.appendingPathComponent("downloads/node-a/version-1/content")
        let gate = TemporaryCopies.copyGate(familyWorkspace: nil, account: account)
        TemporaryCopies.claim(alice, in: temporary, account: account)
        try await Resumable.download(to: copy, count: 1, chunkBytes: 4, gate: gate) { _ in Data("abcd".utf8) }
        #expect(FileManager.default.fileExists(atPath: copy.path), "the same account's download was stopped")

        let other = temporary.appendingPathComponent("downloads/node-b/version-1/content")
        let begun = TemporaryCopies.copyGate(familyWorkspace: nil, account: account)
        TemporaryCopies.claim(aliceOnStaging, in: temporary, account: account)
        await #expect(throws: (any Error).self) {
            try await Resumable.download(to: other, count: 1, chunkBytes: 4, gate: begun) { _ in Data("abcd".utf8) }
        }
        #expect(!FileManager.default.fileExists(atPath: other.path))
        #expect(!FileManager.default.fileExists(atPath: other.appendingPathExtension("part").path))
    }

    @Test func copiesUnderAnOlderVersionsMarkerAreNobodys() throws {
        // The extension once wrote the bare user id; it says nothing about the server.
        let temporary = base.appendingPathComponent("tmp-legacy", isDirectory: true)
        let copy = temporary.appendingPathComponent("downloads/node-a/version-1/content")
        try FileManager.default.createDirectory(at: copy.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("decrypted".utf8).write(to: copy)
        try Data(alice.userId.utf8).write(to: temporary.appendingPathComponent("account-owner"))
        TemporaryCopies.claim(alice, in: temporary, account: CopyEpoch())
        #expect(!FileManager.default.fileExists(atPath: copy.path))
    }

    #if os(macOS)
    /*
     * What HushOS can't take leaves the list the window reads together with the file (seen on a Mac, 2026-12-23: its name stayed
     * until the sign-out). Fails if a name outlives its file, or if one goes whose folder can't be looked into just now.
     */
    @Test func whatHushOSCantTakeLeavesTheListWithItsFile() async throws {
        let top = base.appendingPathComponent("refused", isDirectory: true)
        try FileManager.default.createDirectory(at: top.appendingPathComponent("Notes.rtfd"), withIntermediateDirectories: true)
        let list = DiskRefusals(file: base.appendingPathComponent("refusals.json"))
        list.note("a", name: "Notes.rtfd", folder: "top", why: "A folder of files.")
        list.note("b", name: "Plan.rtfd", folder: "away", why: "A folder of files.")
        let away = base.appendingPathComponent("not there", isDirectory: true)
        func shown() async -> [String] {
            await FilesDomain.refused(list) { $0.folder == "top" ? top : away }.map(\.name)
        }
        #expect(await shown() == ["Notes.rtfd"])
        #expect(list.read().map(\.id) == ["a", "b"])
        try FileManager.default.removeItem(at: top.appendingPathComponent("Notes.rtfd"))
        #expect(await shown() == [])
        #expect(list.read().map(\.id) == ["b"])
    }
    #endif
}
