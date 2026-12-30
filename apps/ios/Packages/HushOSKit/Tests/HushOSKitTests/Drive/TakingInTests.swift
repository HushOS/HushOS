import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * What strangers sent through Maya's links, on its way into her folders (the web's taking-in.test.ts): nobody she wasn't told
 * of sees it there, a damaged file never goes in, and none is dropped without a word.
 */
@MainActor @Suite struct TakingInTests {
    static let mine = "11111111-1111-4111-8111-111111111111", family = "22222222-2222-4222-8222-222222222222"
    static let inbox = "33333333-3333-4333-8333-333333333333", other = "44444444-4444-4444-8444-444444444444"
    static let link = "55555555-5555-4555-8555-555555555555"

    /* The server, the drive and who can open it, as a round finds them. */
    @MainActor final class Drive: TakingInParts {
        struct Sent: Equatable { let into: String, names: [String], audience: [String] }

        var files: [WaitingFile] = []
        var trashed: [String] = []
        var openers: [BackupOpener] = []
        var damaged: Set<String> = [], unread: Set<String> = [], frozen: Set<String> = [], shut: Set<String> = [], lost: Set<String> = []
        var open = true, here = true
        /* What happens while the files are read, and while they are sealed. */
        var meanwhile: () -> Void = {}, sealing: () -> Void = {}
        var answer: (String) -> Vault.TakenIn = { _ in .done(added: true) }
        var sent: [Sent] = []

        func stands() -> Bool { here }
        func waiting(after: String?) async throws -> (page: WaitingPage, files: [WaitingFile]) {
            let link = WaitingPage.Link(id: TakingInTests.link, workspaceId: TakingInTests.mine,
                                        nodeId: TakingInTests.inbox, generation: 1, record: "", path: [TakingInTests.inbox], trashed: trashed)
            return (WaitingPage(links: [link], files: files.map(\.file), after: nil), files)
        }
        func writable(_ workspaceId: String) async -> Bool { open }
        func folder(_ at: FolderAt) async throws -> FolderForSent {
            if lost.contains(at.folderId) { throw DriveAPIError.trashed("This item is in the trash.") }
            var node = NodeView(id: at.folderId, workspaceId: at.workspaceId, parentId: nil, kind: "folder", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "",
                                metadataVersion: 1, metadataEnvelope: "", currentVersion: nil, trashedAt: nil, changeSeq: 1, createdAt: "", updatedAt: "")
            node.frozen = frozen.contains(at.folderId)
            return FolderForSent(folder: node, opens: !shut.contains(at.folderId), names: ["a.pdf"])
        }
        func openers(_ folder: NodeView) async throws -> [BackupOpener] { openers }
        func prove(_ file: WaitingFile) async throws -> Bool {
            meanwhile()
            if unread.contains(file.id) { throw URLError(.timedOut) }
            return !damaged.contains(file.id)
        }
        func takeIn(_ files: [(file: WaitingFile, name: String)], into folder: NodeView, audience: [String],
                    beforeSend: @escaping @MainActor @Sendable () async throws -> Void) async throws -> [Vault.TakenIn] {
            sealing()
            try await beforeSend()
            sent.append(Sent(into: folder.id, names: files.map(\.name), audience: audience))
            let answers = files.map { answer($0.file.id) }
            let done = Set(zip(files, answers).compactMap { file, answer in if case .done = answer { file.file.id } else { nil } })
            self.files.removeAll { done.contains($0.id) }
            return answers
        }
        func landed(_ folder: NodeView) async {}
    }

    static func said(_ name: String?) -> WaitingFile.Opened {
        .said(.init(details: DropDetails(name: name, mime: nil, modified: nil, from: "Erik"), content: ContentKey(key: Data(count: 32), plaintextSize: 1, thumbnailBytes: 0),
                    node: NewId(id: "", seed: ""), version: NewId(id: "", seed: "")))
    }
    static func file(_ id: String, in workspace: String = mine, _ opened: WaitingFile.Opened? = nil) -> WaitingFile {
        WaitingFile(file: WaitingPage.File(id: id, linkId: link, objectId: id, keyEnvelope: "", body: "",
                                           contentSuite: 2, chunkCount: 1, contentNonce: "", ciphertextSize: "17", url: "https://example.com/\(id)"),
                    workspaceId: workspace, opened: opened ?? said("\(id).pdf"))
    }
    static func person(_ name: String, noted: Bool = true) -> BackupOpener {
        var opener = BackupOpener(who: "person:\(name)")
        (opener.email, opener.served, opener.noted) = ("\(name)@example.com", true, noted)
        return opener
    }
    static func why(_ taking: TakingIn) -> [String: AsideFile.Why] { Dictionary(uniqueKeysWithValues: taking.aside.map { ($0.id, $0.why) }) }

    @Test func somebodySheWasntToldOfStopsThemUntilSheSaysSo() async throws {
        let drive = Drive(), taking = TakingIn()
        drive.files = [Self.file("a"), Self.file("b")]
        let eve = Self.person("eve", noted: false), mallory = Self.person("mallory", noted: false)
        drive.openers = [Self.person("sam"), eve]
        try await taking.round(drive)
        #expect(drive.sent.isEmpty)
        #expect(Self.why(taking) == ["a": .seen([eve]), "b": .seen([eve])])
        taking.agree(taking.aside)
        // Somebody else again by the time she said yes: that was no yes to them.
        drive.openers.append(mallory)
        try await taking.round(drive)
        #expect(drive.sent.isEmpty)
        #expect(Self.why(taking)["a"] == .seen([mallory]))
        taking.agree(taking.aside)
        try await taking.round(drive)
        #expect(drive.sent.count == 1)
        #expect(drive.sent.first?.names.last == "b.pdf")
        #expect(drive.sent.first?.names.first != "a.pdf")
        #expect(drive.sent.first?.audience == ["person:sam", "person:eve", "person:mallory"])
        #expect(taking.aside.isEmpty && taking.adding.isEmpty)
    }

    /*
     * She chose another folder, which can't be read, so they are still shown for the first one. Fails if her "Add here" there
     * leaves the other one chosen: they would go where she no longer sends them.
     */
    @Test func addHereMeansTheFolderThatIsShown() async throws {
        let drive = Drive(), taking = TakingIn()
        drive.files = [Self.file("a")]
        drive.openers = [Self.person("eve", noted: false)]
        try await taking.round(drive)
        drive.lost = [Self.other]
        taking.choose(taking.aside, FolderAt(workspaceId: Self.mine, folderId: Self.other))
        try await taking.round(drive)
        #expect(drive.sent.isEmpty)
        #expect(taking.aside.map(\.at.folderId) == [Self.inbox])
        taking.agree(taking.aside)
        (drive.lost, drive.openers) = ([], [Self.person("sam")])
        try await taking.round(drive)
        #expect(drive.sent.map(\.into) == [Self.inbox])
    }

    @Test func aDamagedFileStaysOutAndOneThatCouldntBeReadWaitsUnsaid() async throws {
        let drive = Drive(), taking = TakingIn()
        drive.files = [Self.file("cut"), Self.file("shut", .damaged), Self.file("key", .link), Self.file("new", .later), Self.file("later"), Self.file("b", Self.said(nil))]
        (drive.damaged, drive.unread) = (["cut"], ["later"])
        try await taking.round(drive)
        #expect(drive.sent.map(\.names) == [[TakingIn.nameless]])
        #expect(Self.why(taking) == ["cut": .damaged, "shut": .damaged, "key": .unopened, "new": .later])
        drive.unread = []
        try await taking.round(drive)
        #expect(drive.sent.last?.names == ["later.pdf"])
    }

    @Test(arguments: [true, false]) func aFolderThatCantTakeThemIsSaidAndAnotherOneTakesThem(frozen: Bool) async throws {
        let drive = Drive(), taking = TakingIn()
        drive.files = [Self.file("a")]
        if frozen { drive.frozen = [Self.inbox] } else { drive.shut = [Self.inbox] }
        try await taking.round(drive)
        #expect(drive.sent.isEmpty)
        #expect(Self.why(taking) == ["a": .folder])
        // A folder of another drive is none.
        taking.choose(taking.aside, FolderAt(workspaceId: Self.family, folderId: Self.other))
        try await taking.round(drive)
        #expect(drive.sent.isEmpty)
        taking.choose(taking.aside, FolderAt(workspaceId: Self.mine, folderId: Self.other))
        try await taking.round(drive)
        #expect(drive.sent.map(\.into) == [Self.other])
        #expect(taking.aside.isEmpty)
    }

    @Test func refusedForTheMomentItWaitsUnsaidAndRefusedForGoodItIsSaid() async throws {
        let drive = Drive(), taking = TakingIn()
        drive.files = ["a", "b", "c", "d"].map { Self.file($0) }
        drive.answer = { ["a": .refused(code: "rotating"), "b": .refused(code: "too-deep"), "c": .refused(code: "invalid"), "d": .unsealed][$0]! }
        try await taking.round(drive)
        #expect(Self.why(taking) == ["b": .folder, "c": .damaged, "d": .folder])
        drive.answer = { _ in .done(added: false) }
        try await taking.round(drive)
        #expect(drive.files.map(\.id) == ["c"])
        #expect(Self.why(taking) == ["c": .damaged])
    }

    @Test func aNameThatCantBeUsedIsSetAsideAndTheRestGoIn() async throws {
        let drive = Drive(), taking = TakingIn()
        drive.files = [Self.file("long", Self.said(String(repeating: "x", count: 256))), Self.file("b")]
        try await taking.round(drive)
        #expect(drive.sent.map(\.names) == [["b.pdf"]])
        #expect(Self.why(taking) == ["long": .folder])
    }

    @Test func aFamilyFolderLetGoOfTakesItsOwnAlongAndNoOthers() async throws {
        let drive = Drive(), taking = TakingIn()
        drive.files = [Self.file("a", in: Self.family), Self.file("b")]
        drive.frozen = [Self.inbox]
        try await taking.round(drive)
        #expect(taking.aside.count == 2)
        taking.keepOnly { $0 != Self.family }
        #expect(Self.why(taking) == ["b": .folder])
    }

    @Test func forAFolderInTheTrashNothingIsTriedAndAfterALockNothingIsSent() async throws {
        let drive = Drive(), taking = TakingIn()
        drive.files = [Self.file("a")]
        drive.trashed = [Self.inbox]
        try await taking.round(drive)
        drive.trashed = []
        // Locked while the files are read.
        drive.meanwhile = { drive.here = false }
        try await taking.round(drive)
        #expect(drive.sent.isEmpty && taking.aside.isEmpty)
    }

    @Test func nothingGoesInOnceTheFolderCantBeChangedAndNothingIsAskedOfIt() async throws {
        let drive = Drive(), taking = TakingIn()
        drive.files = [Self.file("a"), Self.file("shut", .damaged)]
        // It ends while the files are sealed.
        drive.sealing = { drive.open = false }
        try await taking.round(drive)
        #expect(drive.sent.isEmpty)
        #expect(Self.why(taking) == ["shut": .damaged])
        try await taking.round(drive)
        #expect(taking.aside.isEmpty)
        (drive.open, drive.sealing) = (true, {})
        try await taking.round(drive)
        #expect(drive.sent.map(\.names.count) == [1])
    }

    @Test(arguments: [true, false]) func oneSentElsewhereWhileTheFirstFolderIsTriedAgainGoesThereAlone(whileRead: Bool) async throws {
        let drive = Drive(), taking = TakingIn()
        drive.files = [Self.file("c"), Self.file("b")]
        drive.frozen = [Self.inbox]
        try await taking.round(drive)
        let c = try #require(taking.aside.first { $0.id == "c" })
        // The folder takes them again by the time she has chosen.
        drive.frozen = []
        let choose = { taking.choose([c], FolderAt(workspaceId: Self.mine, folderId: Self.other)) }
        if whileRead { drive.meanwhile = choose } else { drive.sealing = choose }
        try await taking.round(drive)
        try await taking.round(drive)
        let into = drive.sent.flatMap { sent in sent.names.map { [$0, sent.into] } }
        #expect(Set(into) == [["c.pdf", Self.other], ["b.pdf", Self.inbox]])
        #expect(into.count == 2)
    }

    @Test func theyAreAnsweredTogetherOnlyWhereTheVerySamePeopleWouldSeeThem() {
        let eve = Self.person("eve", noted: false), mallory = Self.person("mallory", noted: false)
        func aside(_ id: String, _ by: [BackupOpener]) -> AsideFile {
            AsideFile(file: Self.file(id), at: FolderAt(workspaceId: Self.mine, folderId: Self.inbox), linkFolderId: Self.inbox, why: .seen(by))
        }
        let groups = AsideFile.groups([aside("a", [eve]), aside("b", [eve, mallory]), aside("c", [mallory, eve])])
        #expect(groups.map { $0.files.map(\.id) } == [["a"], ["b", "c"]])
        #expect(Set(groups.map(\.id)).count == 2)
    }

    @Test func deletingSeveralStopsWithTheSessionOrOnceTheirDriveCantBeChanged() async throws {
        for sessionEnds in [true, false] {
            let drive = Drive(), taking = TakingIn()
            drive.files = ["a", "b", "c"].map { Self.file($0) }
            drive.frozen = [Self.inbox]
            try await taking.round(drive)
            var over = false
            var gone: [String] = []
            func run() async throws {
                try await taking.deleteEach(taking.aside, current: { !(over && sessionEnds) }, writable: { _ in !(over && !sessionEnds) }) { one, check in
                    // It ends while the second waits to be sent.
                    if one.id == "b" { over = true }
                    try await check()
                    gone.append(one.id)
                }
            }
            if sessionEnds { try await run() } else { await #expect(throws: FamilyWriteError.self) { try await run() } }
            #expect(gone == ["a"])
            #expect(Set(taking.aside.map(\.id)) == ["b", "c"])
        }
    }
}
