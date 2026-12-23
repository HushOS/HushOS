import FileProvider
import Foundation
import Testing
import os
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

    // MARK: - A drive the server refuses

    /* What the system has of locations, as the kit asks for them. */
    final class Locations: @unchecked Sendable {
        private let lock = NSLock()
        private var there: Set<String> = []
        private(set) var adds = 0
        private(set) var removals = 0
        private var waiting = false
        private var noted = false
        /* Whether something in the drive's location waits to be sent. */
        var waits: Bool { get { lock.withLock { waiting } } set { lock.withLock { waiting = newValue } } }
        /* Whether the extension's own list names something. */
        var notes: Bool { get { lock.withLock { noted } } set { lock.withLock { noted = newValue } } }
        var present: Bool { lock.withLock { there.contains(FilesDomain.identifier.rawValue) } }

        var system: FilesDomain.System {
            var system = FilesDomain.System()
            system.domains = { [self] in lock.withLock { there.map { NSFileProviderDomain(identifier: .init($0), displayName: "") } } }
            system.add = { [self] domain in lock.withLock { adds += 1; _ = there.insert(domain.identifier.rawValue) } }
            system.remove = { [self] domain in lock.withLock { removals += 1; return there.remove(domain.identifier.rawValue) != nil } }
            system.waits = { [self] in waits }
            system.nothingNoted = { [self] in !notes }
            return system
        }
    }

    /* The drive's location as `alice`'s, with the system's part of it. */
    private func located(_ owner: AccountOwner) async throws -> (record: FilesDomainOwner, locations: Locations) {
        let record = FilesDomainOwner(file: base.appendingPathComponent("local/files-domain-owner.json"))
        try record.write(owner)
        let locations = Locations()
        try await locations.system.add(NSFileProviderDomain(identifier: FilesDomain.identifier, displayName: ""))
        return (record, locations)
    }

    /*
     * The location goes with the drive the server refused, and is not added at the next start or check until the server serves
     * the drive again; then it is back. The account's families' locations stay throughout. Fails if the location is put back
     * while the drive is refused, never comes back, or takes the families' with it.
     */
    @Test func aRefusedDrivesLocationComesBackOnceServed() async throws {
        let (alice, locations) = (alice, Locations())
        let record = FilesDomainOwner(file: base.appendingPathComponent("local/files-domain-owner.json"))
        let manager = TestFamilyDomains()
        let families = FamilyFilesDomains(records: FamilyDomainRecords(folder: base.appendingPathComponent("domains"), activity: .expired), manager: manager)
        let downloads = base.appendingPathComponent("downloads", isDirectory: true)
        func register(served: Bool) async {
            await FilesDomain.register(for: alice, record: record, families: families, system: locations.system, signedIn: { alice }, served: { served }, downloads: downloads)
        }
        // Nobody's before: a sign-in adds it without asking, as ever.
        await register(served: false)
        #expect(locations.present && record.read() == alice)
        let group = UUID().uuidString.lowercased()
        #expect(families.records.update { $0.records[group] = FamilyDomainRecord(owner: alice, name: "Family", workspaces: []) })
        manager.put(FamilyFileIds.domain(group), name: "Family")

        #expect(await FilesDomain.letGo(of: alice, record: record, system: locations.system, signedIn: { alice }, served: { false }) == .gone)
        #expect(!locations.present && record.read() == alice)
        // Cut off as the location went, and nothing else is left to take it.
        let cutOff = downloads.appendingPathComponent("node/version/content")
        try FileManager.default.createDirectory(at: cutOff.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("part".utf8).write(to: cutOff)
        await register(served: false)
        #expect(!FileManager.default.fileExists(atPath: cutOff.path), "a decrypted part of a file is left behind")
        #expect(!locations.present && locations.adds == 1, "added while the server refuses the drive")
        await register(served: true)
        #expect(locations.present && locations.adds == 2)
        #expect(manager.removals.isEmpty && manager.names.count == 1, "the families' locations went with the drive's")
    }

    /* A refusal heard late, once somebody else signed in or nobody is: the location is theirs, or the sign-out's. */
    @Test func aLateRefusalTakesNobodyElsesLocation() async throws {
        let (alice, bob) = (alice, bob)
        let record = FilesDomainOwner(file: base.appendingPathComponent("local/files-domain-owner.json"))
        for (recorded, signedIn) in [(bob, bob), (alice, bob), (bob, alice), (alice, nil)] as [(AccountOwner, AccountOwner?)] {
            try record.write(recorded)
            let locations = Locations()
            try await locations.system.add(NSFileProviderDomain(identifier: FilesDomain.identifier, displayName: ""))
            #expect(await FilesDomain.letGo(of: alice, record: record, system: locations.system, signedIn: { signedIn }, served: { false }) == .notOurs)
            #expect(locations.present && locations.removals == 0)
        }
    }

    /*
     * One refusal, and the server serves the drive when it is asked again, or doesn't answer: the location stays. Fails if the
     * first refusal takes it, as a slow one would after the app was served again.
     */
    @Test(arguments: [true, nil]) func aLocationStaysUnlessTheServerRefusesTwice(served: Bool?) async throws {
        let alice = alice
        let (record, locations) = try await located(alice)
        #expect(await FilesDomain.letGo(of: alice, record: record, system: locations.system, signedIn: { alice }, served: { served }) == (served == true ? .served : .stays))
        #expect(locations.present && locations.removals == 0)
    }

    /*
     * What the location goes for is over by the time the system has said that nothing waits: a folder was made in it, the drive
     * is served again, somebody else signed in, or the process was stopped for longer than the question may take. Fails if any
     * of these is only looked at before the last question.
     */
    @Test(arguments: ["a new folder", "served again", "somebody else", "too late"]) func whatHappensDuringTheLastQuestionKeepsTheLocation(_ what: String) async throws {
        let (alice, bob) = (alice, bob)
        let (record, locations) = try await located(alice)
        let refused = OSAllocatedUnfairLock(initialState: true)
        var system = locations.system
        system.waits = {
            switch what {
            case "a new folder": locations.notes = true
            case "served again": refused.withLock { $0 = false }
            case "somebody else": try? record.write(bob)
            default: break
            }
            return false
        }
        if what == "too late" { system.nothingNoted = { usleep(400_000); return true } }
        let said = await FilesDomain.letGo(of: alice, record: record, system: system, limit: what == "too late" ? .milliseconds(100) : .seconds(30),
                                           signedIn: { record.read() }, still: { refused.withLock { $0 } }, served: { false })
        #expect(said == (what == "somebody else" ? .notOurs : .stays))
        // One that was given up on doesn't go afterwards either.
        if what == "too late" { try await Task.sleep(for: .milliseconds(800)) }
        #expect(locations.present && locations.removals == 0)
    }

    /*
     * The server serves the drive again just as the location goes, and whoever hears it finds the location there. Fails if it
     * stays away then, also when the system took longer to remove it than it was waited for.
     */
    @Test(arguments: [false, true]) func aLocationThatWentAsTheDriveCameBackIsBack(slow: Bool) async throws {
        let alice = alice
        let (record, locations) = try await located(alice)
        let (refused, back) = (OSAllocatedUnfairLock(initialState: true), OSAllocatedUnfairLock(initialState: 0))
        var system = locations.system
        let remove = system.remove
        system.remove = { domain in
            refused.withLock { $0 = false }
            if slow { try? await Task.sleep(for: .milliseconds(400)) }
            return await remove(domain)
        }
        _ = await FilesDomain.letGo(of: alice, record: record, system: system, limit: slow ? .milliseconds(100) : .seconds(30), signedIn: { alice },
                                    still: { refused.withLock { $0 } }, comeBack: { back.withLock { $0 += 1 } }, served: { false })
        for _ in 1 ... 100 where back.withLock({ $0 }) == 0 { try await Task.sleep(for: .milliseconds(50)) }
        #expect(back.withLock { $0 } == 1)
    }

    /*
     * The same person signs out and in again while a refusal is waited out. Fails if the question goes on being asked by the
     * session that ended, which gets no answer and would keep the location for as long as the process runs.
     */
    @Test func aRefusalIsAskedAboutByTheSessionInUse() async throws {
        let (alice, bob) = (alice, bob)
        let refusal = DriveRefusal(file: base.appendingPathComponent("refused.json"), pause: 0.1)
        try FileManager.default.createDirectory(at: base, withIntermediateDirectories: true)
        func by(_ token: String) -> SharedKeychain.Session { .init(origin: alice.origin, token: token, userId: alice.userId) }
        let sessions: [SharedKeychain.Session?] = [by("first"), nil, by("second")]
        let round = OSAllocatedUnfairLock(initialState: 0)
        let asked = OSAllocatedUnfairLock(initialState: [String]())
        await refusal.whileItStands(alice, again: 0.05) {
            let now = round.withLock { defer { $0 += 1 }; return $0 }
            guard now < sessions.count else { return .gone }
            return await FilesDomain.asked(of: alice, signedIn: { alice }, session: { sessions[now] }) { session in
                asked.withLock { $0.append(session.token) }
                return session.token == "second" ? .gone : .stays
            }
        }
        #expect(asked.withLock { $0 } == ["first", "second"])
        #expect(await FilesDomain.asked(of: alice, signedIn: { bob }, session: { by("second") }) { _ in .gone } == .notOurs)
    }

    /*
     * A new file or an edit waits in the location of a refused drive. Fails if the location goes with it, since a phone keeps
     * nothing of one that goes, or if it stays once that was sent or taken back.
     */
    @Test func aLocationWithSomethingThatWaitsStays() async throws {
        let alice = alice
        let (record, locations) = try await located(alice)
        locations.waits = true
        #expect(await FilesDomain.letGo(of: alice, record: record, system: locations.system, signedIn: { alice }, served: { false }) == .stays)
        #expect(locations.present && locations.removals == 0)
        locations.waits = false
        #expect(await FilesDomain.letGo(of: alice, record: record, system: locations.system, signedIn: { alice }, served: { false }) == .gone)
        #expect(!locations.present)
    }

    /*
     * The system never answers one of the questions, as it did when it was asked to let go of a file's bytes. Fails if the
     * location goes without that answer, or if whoever asked waits for it for good.
     */
    @Test(arguments: ["which locations", "what waits", "removing it"]) func aQuestionWithoutAnAnswerIsOverInTime(_ question: String) async throws {
        let alice = alice
        let (record, locations) = try await located(alice)
        var system = locations.system
        @Sendable func never() async { try? await Task.sleep(for: .seconds(3600)) }
        switch question {
        case "which locations": system.domains = { await never(); return [] }
        case "what waits": system.waits = { await never(); return false }
        default: system.remove = { _ in await never(); return true }
        }
        let began = ContinuousClock.now
        #expect(await FilesDomain.letGo(of: alice, record: record, system: system, limit: .milliseconds(100), signedIn: { alice }, served: { false }) == .stays)
        #expect(ContinuousClock.now - began < .seconds(20))
        #expect(locations.present)
        #expect(await FilesDomain.letGo(of: alice, record: record, system: locations.system, signedIn: { alice }, served: { false }) == .gone)
    }

    /*
     * What the system says of what waits: its list, asked twice as it follows a change after a moment, and its count of uploads,
     * which alone has a new file's first. Fails if anything but two whole, empty lists with nothing on its way counts as
     * nothing: a list that fails, that never comes, or that has something only the second time.
     */
    @Test(arguments: [("nothing", false), ("listed later", true), ("a new file", true), ("no list", true), ("no answer", true)]) func onlyTwoEmptyListsMeanThatNothingWaits(_ what: String, waits: Bool) async {
        let looks = OSAllocatedUnfairLock(initialState: 0)
        let said = await FilesDomain.waits(apart: .milliseconds(10), limit: .milliseconds(100), uploading: { what == "a new file" }, unsent: { false }) {
            let look = looks.withLock { $0 += 1; return $0 }
            switch what {
            case "listed later": return look == 1
            case "no list": return false
            case "no answer": try? await Task.sleep(for: .seconds(3600)); return true
            default: return true
            }
        }
        #expect(said == waits)
        if !waits { #expect(looks.withLock { $0 } == 2) }
    }

    /*
     * A new folder in a refused drive, which only the extension's own list has. Fails if the location would go with the folder
     * there, under the name it was made with, another since, or in another folder; if what was taken away or sent keeps
     * the location for good; or if a folder nobody can look into counts as one without it.
     */
    @Test func whatIsNewStaysOnTheListWhileItIsInTheFolder() async throws {
        let top = base.appendingPathComponent("top", isDirectory: true)
        try FileManager.default.createDirectory(at: top.appendingPathComponent("Trip"), withIntermediateDirectories: true)
        let list = DiskUnsent(file: base.appendingPathComponent("unsent.json"))
        let places = OSAllocatedUnfairLock(initialState: ["top": top])
        @Sendable func url(_ id: String) throws -> URL {
            guard let there = places.withLock({ $0[id] }) else { throw NSFileProviderError(.noSuchItem) }
            return there
        }
        #expect(await !FilesDomain.unsent(list, at: url))
        list.note("new", name: "Trip", folder: "top")
        #expect(await FilesDomain.unsent(list, at: url))
        try FileManager.default.moveItem(at: top.appendingPathComponent("Trip"), to: top.appendingPathComponent("Paris"))
        places.withLock { $0["new"] = top.appendingPathComponent("Paris") }
        #expect(await FilesDomain.unsent(list, at: url))
        #expect(await FilesDomain.unsent(list) { _ in throw NSFileProviderError(.serverUnreachable) })
        // The system can't say where it is now: that the name it was made with is gone says nothing.
        #expect(await FilesDomain.unsent(list) { id in
            if id == "new" { throw NSFileProviderError(.serverUnreachable) }
            return try url(id)
        })
        #expect(list.read()?.count == 1)

        // The system may still name the place of one that was taken away.
        try FileManager.default.removeItem(at: top.appendingPathComponent("Paris"))
        #expect(await !FilesDomain.unsent(list, at: url))
        #expect(list.read() == [])
        list.note("inside", name: "Day 1", folder: "gone with it")
        #expect(await !FilesDomain.unsent(list, at: url))
        try FileManager.default.createDirectory(at: top.appendingPathComponent("Sent"), withIntermediateDirectories: true)
        list.note("sent", name: "Sent", folder: "top")
        list.sent("sent")
        #expect(await !FilesDomain.unsent(list, at: url))
        // Nobody knows what is on a list that can't be read.
        try Data("[".utf8).write(to: base.appendingPathComponent("unsent.json"))
        #expect(await FilesDomain.unsent(list, at: url))
    }

    /*
     * A new folder waits, which the system says nothing of: its list is empty and nothing is on its way. Fails if the location
     * would go on the system's word alone, or on the extension's list as it was before the system answered.
     */
    @Test(arguments: [true, false]) func aNewFolderWaitsThoughTheSystemSaysNothing(before: Bool) async throws {
        let top = base.appendingPathComponent("top", isDirectory: true)
        try FileManager.default.createDirectory(at: top.appendingPathComponent("Trip"), withIntermediateDirectories: true)
        let list = DiskUnsent(file: base.appendingPathComponent("unsent.json"))
        if before { list.note("new", name: "Trip", folder: "top") }
        let looks = OSAllocatedUnfairLock(initialState: 0)
        func waits() async -> Bool {
            await FilesDomain.waits(apart: .milliseconds(10), uploading: { false }, unsent: {
                await FilesDomain.unsent(list) { id in
                    guard id == "top" else { throw NSFileProviderError(.noSuchItem) }
                    return top
                }
            }) {
                // Made while the system is asked the second time.
                if looks.withLock({ $0 += 1; return $0 }) == 2, !before { list.note("new", name: "Trip", folder: "top") }
                return true
            }
        }
        #expect(await waits())
        list.sent("new")
        #expect(await !waits())
    }

    /* The system's list as it comes. Fails if one with something in it, one that goes on, or one that broke off is taken for empty. */
    @Test func aListIsEmptyOnlyWhenWholeAndWithoutItems() {
        final class Something: NSObject, NSFileProviderItemProtocol {
            let itemIdentifier = NSFileProviderItemIdentifier("new"), parentItemIdentifier = NSFileProviderItemIdentifier.rootContainer, filename = "New.txt"
        }
        func said(_ list: (FilesDomain.Nothing) -> Void) -> Bool? {
            var answer: Bool?
            list(FilesDomain.Nothing { answer = $0 })
            return answer
        }
        #expect(said { $0.didEnumerate([]); $0.finishEnumerating(upTo: nil) } == true)
        #expect(said { $0.didEnumerate([Something()]); $0.didEnumerate([]); $0.finishEnumerating(upTo: nil) } == false)
        #expect(said { $0.finishEnumerating(upTo: NSFileProviderPage(Data([1]))) } == false)
        #expect(said { $0.finishEnumeratingWithError(NSFileProviderError(.cannotSynchronize)) } == false)
    }

    /*
     * The account signs out, or somebody else signs in, while the server is asked again: what is there by then isn't this
     * refusal's to take. Fails if who is signed in is only looked at before the wait.
     */
    @Test func whoeverSignsInDuringTheSecondAskKeepsTheirLocation() async throws {
        let (alice, bob) = (alice, bob)
        let (record, locations) = try await located(alice)
        #expect(await FilesDomain.letGo(of: alice, record: record, system: locations.system, signedIn: { record.read() }, served: {
            try? record.write(bob)
            return false
        }) == .notOurs)
        #expect(locations.present && locations.removals == 0)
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
        lazy var gate = FilesGate<String>(
            owner: { [unowned self] in owner },
            session: { [unowned self] in session },
            account: CopyEpoch(),
            changed: { [unowned self] in served.append($0) },
            refusedForeign: { [unowned self] in foreign.append($0) },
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

    @Test func theExtensionRefusesAnotherAccountsLocation() {
        // Bob signed in while Alice's location, with her pending folders, is still there.
        let harness = Harness()
        harness.owner = alice
        harness.session = session(bob)
        #expect(refused(harness))
        #expect(harness.made.isEmpty, "a vault was made for another account's location")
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
}
