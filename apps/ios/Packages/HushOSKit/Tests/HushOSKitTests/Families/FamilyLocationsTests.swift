import Foundation
import Testing
@testable import HushOSKit

#if os(macOS)
/* The extension finds a family left and the app shows what was only on this Mac. Lost between them, a person's only copy is in a folder nobody opens. */
@Suite struct LeftBehindTests {
    @Test func whatOneProcessKeepsAnotherShowsOnce() {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("left-behind-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        let (files, app) = (LeftBehind(folder: folder), LeftBehind(folder: folder))
        #expect(app.take().isEmpty)
        files.keep(URL(fileURLWithPath: "/tmp/HushOS-Lindqvistfamily (04-12-26 21:27)"))
        app.keep(URL(fileURLWithPath: "/tmp/HushOS-HushOS (04-12-26 21:28)"))
        // One nobody can read now is left for later, and the others are shown.
        let unread = folder.appendingPathComponent("unreadable")
        try? Data("/tmp/HushOS-Bergfamily".utf8).write(to: unread)
        chmod(unread.path, 0)
        #expect(app.take().map(\.lastPathComponent) == ["HushOS-HushOS (04-12-26 21:28)", "HushOS-Lindqvistfamily (04-12-26 21:27)"])
        #expect(app.take().isEmpty && files.take().isEmpty)
        chmod(unread.path, 0o600)
        #expect(app.take().map(\.lastPathComponent) == ["HushOS-Bergfamily"])
        // No room for the note: the app's own is shown all the same.
        let full = LeftBehind(folder: URL(fileURLWithPath: "/dev/null/left-behind"))
        full.keep(URL(fileURLWithPath: "/tmp/HushOS-HushOS"))
        #expect(full.take().map(\.lastPathComponent) == ["HushOS-HushOS"])
        #expect(full.take().isEmpty)
    }
}
#endif

extension OnFakeDrive {
    /*
     * The Mac's look at its families, with real rosters and the core's ledger: what is put in Finder, what is taken out of
     * it, and what the window says of each. Each test fails on a family in Finder that nobody checked, one that stays there
     * after its person left it, or one that goes because the network did.
     */
    @Suite struct FamilyLocationsTests {
        struct Mac {
            let finderCopies: URL
            let family: FamilyFixture
            let server: FamilyServer
            let phone: FamilyFixture.Phone
            let manager: TestFamilyDomains
            var inFinder: [String] { manager.names.values.sorted() }
            func said() async throws -> [FamilyLocation.State] { try await phone.sync.locate().map(\.state) }
        }

        static func mac(pinned: Bool = true, rounds: Int = 2) async throws -> Mac {
            let family = try FamilyFixture()
            let server = FamilyServer(family: family)
            server.serve(chain: Array([family.r1, family.r2, family.r3].prefix(rounds)))
            try server.storeSettings(pin: pinned ? try family.pin(through: [family.r1, family.r2]) : nil)
            let manager = TestFamilyDomains()
            let records = FamilyDomainRecords(folder: FileManager.default.temporaryDirectory.appendingPathComponent("family-domains-\(UUID().uuidString)"), activity: .expired)
            let keychain = FamilyFilesSourceTests.Shared(nil)
            let finderCopies = FileManager.default.temporaryDirectory.appendingPathComponent("finder-copies-\(UUID().uuidString)")
            let domains = FamilyFilesDomains(records: records, manager: manager, temporary: FileManager.default.temporaryDirectory.appendingPathComponent("app-\(UUID().uuidString)"),
                                             finderCopies: finderCopies, sharedSession: { keychain.session })
            let phone = try await family.phone(server, filesDomains: domains)
            keychain.session = await phone.vault.session
            return Mac(finderCopies: finderCopies, family: family, server: server, phone: phone, manager: manager)
        }

        @Test func aFamilyThatChecksOutIsInFinderAndOneLeftIsNot() async throws {
            let mac = try await Self.mac()
            defer { mac.phone.done() }
            #expect(try await mac.said() == [.ready])
            #expect(mac.inFinder == [mac.family.summary.name])
            #if os(macOS)
            // Cut off in the middle of a download, with nobody to sweep for it; and another family's, still going.
            let cut = mac.finderCopies.appendingPathComponent("opened/family/\(mac.family.workspaceId.lowercased())/node/version/content.part")
            let other = mac.finderCopies.appendingPathComponent("opened/family/\(UUID().uuidString.lowercased())/node/version/content.part")
            for file in [cut, other] {
                try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
                try Data("plain".utf8).write(to: file)
            }
            #endif

            mac.server.listed = false
            mac.server.notMember = true
            #expect(try await mac.said() == [])
            #if os(macOS)
            #expect(!FileManager.default.fileExists(atPath: cut.path))
            #expect(FileManager.default.fileExists(atPath: other.path))
            #endif
            // Taken out on the queue of the system's calls, which a signal joins at its end.
            for _ in 0 ..< 200 where !mac.inFinder.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
            #expect(mac.inFinder.isEmpty)
        }

        #if os(macOS)
        /* One of its folders is deleted while the family stays: what Finder was downloading of it goes, and nothing of the rest. */
        @Test func aFolderTheFamilyDeletedLeavesNothingOfItsDownloads() async throws {
            let mac = try await Self.mac()
            defer { mac.phone.done() }
            _ = try await mac.said()
            let cut = mac.finderCopies.appendingPathComponent("opened/family/\(mac.family.workspaceId.lowercased())/node/version/content.part")
            let other = mac.finderCopies.appendingPathComponent("opened/family/\(UUID().uuidString.lowercased())/node/version/content.part")
            for file in [cut, other] {
                try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
                try Data("plain".utf8).write(to: file)
            }
            mac.server.areaListed = false
            #expect(try await mac.said() == [.ready])
            #expect(!FileManager.default.fileExists(atPath: cut.path))
            #expect(FileManager.default.fileExists(atPath: other.path))
        }
        #endif

        /* A train in a tunnel takes nobody's folders away, nor does an app too old for the server. */
        @Test func noAnswerTakesNothingOutOfFinder() async throws {
            let mac = try await Self.mac()
            defer { mac.phone.done() }
            _ = try await mac.said()
            mac.server.rostersFail = true
            #expect(try await mac.said() == [.unanswered])
            // A server this version is too old for says no more of the family than none does.
            (mac.server.rostersFail, mac.server.rostersAnswer) = (false, OnFakeDrive.FamilySyncTests.outdated)
            #expect(try await mac.said() == [.unanswered])
            mac.server.groupsFail = true
            await #expect(throws: GroupsAPIError.self) { _ = try await mac.said() }
            try await Task.sleep(for: .milliseconds(100))
            #expect(mac.inFinder == [mac.family.summary.name])
            #expect(mac.manager.removals.isEmpty)
        }

        /* The system refused to add it: a button to open it would do nothing. */
        @Test func aFamilyTheSystemWouldntAddIsNotSaidToBeThere() async throws {
            let mac = try await Self.mac()
            defer { mac.phone.done() }
            mac.manager.addFails = true
            #expect(try await mac.said() == [.missing])
            mac.manager.addFails = false
            #expect(try await mac.said() == [.ready])
        }

        /* Left out of the list while the server still serves it: its folder is in Finder, so it is in the window and told to look. */
        @Test func aFamilyLeftOutOfTheListStaysAsLongAsItsLocationDoes() async throws {
            let mac = try await Self.mac()
            defer { mac.phone.done() }
            _ = try await mac.said()
            mac.server.listed = false
            #expect(try await mac.said() == [.ready])
            #expect(mac.inFinder == [mac.family.summary.name])
        }

        /* The window closed while it was checking: what it had found so far isn't all there is. */
        @Test func aCheckCutShortSaysNothing() async throws {
            let mac = try await Self.mac()
            defer { mac.phone.done() }
            let check = Task { try await mac.phone.sync.locate() }
            check.cancel()
            let found = await check.result
            if case .success(let families) = found { Issue.record("said \(families)") }
        }

        /* Joining is where a person is shown whose family it is: a Mac, which has no screen for it, never joins by itself. */
        @Test func aFamilyNobodyCheckedIsNotPutInFinder() async throws {
            let mac = try await Self.mac(pinned: false)
            defer { mac.phone.done() }
            #expect(try await mac.said() == [.joining])
            #expect(mac.inFinder.isEmpty && mac.manager.adds.isEmpty)
            // Asked every few minutes for as long as it waits: nothing piles up.
            _ = try await mac.said()
            #expect(mac.phone.sync.releases.take().isEmpty)
        }

        /* Shown a different member list than before: its folders leave Finder, and the window says where to look. */
        @Test func aFamilyShownDifferentlyLeavesFinderAndIsNamed() async throws {
            let mac = try await Self.mac(rounds: 3)
            defer { mac.phone.done() }
            #expect(try await mac.said() == [.ready])
            mac.server.serve(chain: [mac.family.r1, mac.family.r2, mac.family.r3Fork, mac.family.r4Fork])
            let found = try await mac.phone.sync.locate()
            #expect(found.map(\.name) == [mac.family.summary.name])
            guard case .refused = found.first?.state else { Issue.record("said \(String(describing: found.first?.state))"); return }
            for _ in 0 ..< 200 where !mac.inFinder.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
            #expect(mac.inFinder.isEmpty)
        }
    }
}
