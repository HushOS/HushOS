import Foundation
import HushOSCore
import Synchronization
import Testing
@testable import HushOSKit

/*
 * Sharing from family folders (docs/family-sharing-design.md): the folder's list of shares kept
 * through another device's writes, the family's Sharing setting (managers only, a policies call on
 * route 7), links refused while the setting doesn't allow this person and listed once it does,
 * and ending a share from the managers' list on the right route. Each fails on the defect it names.
 */

/* A folder's list on a server that compares versions, with another device able to write first. */
private actor ListServer: FamilySharesLedger {
    var version = 0
    var entries: [FamilyListEntry] = []
    var writes = 0
    var signed = 0
    /* Runs before each of the next writes lands, oldest first: another device's write in between. */
    var others: [@Sendable (inout [FamilyListEntry]) -> Void] = []
    /* Every write's base is checked against the version now. */
    var alwaysStale = false
    /* The marks kept, in order: the mark each signed version named. */
    var keptMarks: [String] = []
    /* What this device owes the list, and whether its storage takes no more. */
    var owes = FamilyOwed()
    var owed: [FamilyEnd] { owes.ends }
    var full = false
    /* The records it serves as live; nil answers nothing whole. What each look asked for; and what happens as it is answered. */
    var live: Set<String>? = []
    var asked: [[String]] = []
    var whileAsked: (@Sendable (inout FamilyOwed) -> Void)?
    func serves(_ digests: Set<String>?) { live = digests }
    func shares(_ at: FamilyListEntry) { live?.insert(at.digest) }
    func whenAsked(_ change: @escaping @Sendable (inout FamilyOwed) -> Void) { whileAsked = change }
    func served(_ entries: [FamilyListEntry], in workspaceId: String) async -> Set<String>? {
        asked.append(entries.map(\.digest))
        whileAsked?(&owes)
        whileAsked = nil
        return live.map { live in Set(entries.map(\.digest)).intersection(live) }
    }
    func holds(_ listed: [FamilyListEntry]) { (entries, version) = (listed, 1) }

    func otherDeviceWrites(_ change: @escaping @Sendable (inout [FamilyListEntry]) -> Void) { others.append(change) }
    func stale() { alwaysStale = true }
    var pairs: [String] { entries.map { "\($0.nodeId)/\($0.grantee)/\($0.digest)" } }

    func readList(_ workspaceId: String) async throws -> FamilySharesRead {
        let asked = owed
        earlier = owes.looks
        whileRead?(&owes.ends)
        whileRead = nil
        return FamilySharesRead(version: version, json: version == 0 ? nil : "listed", owed: asked)
    }

    func openList(_ workspaceId: String, read: FamilySharesRead) async throws -> FamilyListChecked {
        if let refusal = refusals.first {
            refusals.removeFirst()
            throw CoreError.Input(message: refusal)
        }
        return read.json == nil ? FamilyListChecked() : FamilyListChecked(version: UInt64(version), entries: entries)
    }

    /* Refusals the next checks throw, oldest first; and what each repair asked answers (none left: false). */
    var refusals: [String] = []
    var repairAnswers: [Bool] = []
    var repairsAsked = 0
    func refuse(_ messages: [String], repairs: [Bool]) { (refusals, repairAnswers) = (messages, repairs) }
    /* What each stored repair leaves off, and what the next repair meets instead of storing anything. */
    var leftOff: [FamilyLeftOff] = []
    var repairMeets: CoreError?
    func leaves(_ shares: [FamilyLeftOff]) { leftOff = shares }
    func meets(_ error: CoreError) { repairMeets = error }
    func repairList(_ workspaceId: String, read: FamilySharesRead) async throws -> [FamilyLeftOff]? {
        repairsAsked += 1
        if let met = repairMeets {
            repairMeets = nil
            throw met
        }
        guard !repairAnswers.isEmpty, repairAnswers.removeFirst() else { return nil }
        return leftOff
    }
    var told: [String] = []
    func tellEnding(_ workspaceId: String, _ leftOff: [FamilyLeftOff]) async { told += leftOff.map(\.nodeId) }

    func signList(_ workspaceId: String, current: FamilySharesRead, entries next: [FamilyListEntry]) async throws -> FamilySharesSigned {
        guard next.count <= 4096 else { throw CoreError.Input(message: "Invalid family share list.") }
        signed += 1
        // As the core: an entry as it was read keeps its version, any other is new.
        pendingWrite = next.map { at in
            guard at.addedAt == 0 || !entries.contains(at) else { return at }
            return FamilyListEntry(digest: at.digest, nodeId: at.nodeId, grantee: at.grantee, addedAt: UInt64(version + 1))
        }
        return FamilySharesSigned(document: "signed-\(signed)",
                                  mark: FamilySharesMark(seen: [SeenList(rosterVersion: 1, listVersion: UInt64(version + 1), digest: "signed-\(signed)", records: next.map(\.digest))]))
    }
    private var pendingWrite: [FamilyListEntry] = []

    /* The looks owed as the list was read, which what looked at it then pays as the next write is sent; and those owed after that. */
    var earlier: [FamilyLook] = []
    private var paysEarlier = false
    func payEarlier() { paysEarlier = true }
    var looksAsSent: [FamilyLook] = []

    func writeList(_ workspaceId: String, base: Int, json: String) async throws {
        if paysEarlier { owes.looks.removeAll(where: earlier.contains) }
        looksAsSent = owes.looks
        if !others.isEmpty {
            let change = others.removeFirst()
            version += 1
            change(&entries)
            // Listed by that device just now, unless it says otherwise.
            entries = entries.map { $0.addedAt > 0 ? $0 : FamilyListEntry(digest: $0.digest, nodeId: $0.nodeId, grantee: $0.grantee, addedAt: UInt64(version)) }
        }
        guard !alwaysStale, base == version else { throw FamilySharesStale() }
        if keepsBack {
            (keepsBack, keptBack) = (false, pendingWrite)
            throw DriveAPIError.transport("lost")
        }
        entries = pendingWrite
        version += 1
        writes += 1
        if losesAnswer {
            losesAnswer = false
            throw DriveAPIError.transport("lost")
        }
    }
    /* The next write gets no answer, and lands once `landsTheWrite` is called. */
    private var keepsBack = false
    private var keptBack: [FamilyListEntry] = []
    func keepsNextWriteBack() { keepsBack = true }
    func landsTheWrite() { (entries, version) = (keptBack, version + 1) }
    /* The next write lands and its answer doesn't. */
    private var losesAnswer = false
    func losesNextAnswer() { losesAnswer = true }

    func keepMark(_ workspaceId: String, _ mark: FamilySharesMark) async throws { keptMarks += mark.seen.map(\.digest) }
    func owe(_ end: FamilyEnd) { owes.ends.append(end) }
    func owesLook(_ look: FamilyLook) { owes.looks.append(look) }
    func fill(_ now: Bool = true) { full = now }
    func owed(_ workspaceId: String) async -> FamilyOwed { owes }
    /* What becomes of what is owed while the list is read: elsewhere on this phone. */
    var whileRead: (@Sendable (inout [FamilyEnd]) -> Void)?
    func meanwhile(_ change: @escaping @Sendable (inout [FamilyEnd]) -> Void) { whileRead = change }
    @discardableResult
    func pend(_ workspaceId: String, _ change: @Sendable (inout FamilyOwed) -> Void) async -> FamilyPended {
        let before = owes
        var after = owes
        change(&after)
        after.merge()
        let stored = !full || after.isEmpty || after == before
        if stored { owes = after }
        return (before, owes, stored)
    }
    func inTurn<T: Sendable>(_ workspaceId: String, _ body: @Sendable () async throws -> T) async throws -> T { try await body() }
    /* Another device lists `entry` in a version of its own, and writes are taken again. */
    func listsElsewhere(_ at: FamilyListEntry) {
        alwaysStale = false
        version += 1
        entries.append(FamilyListEntry(digest: at.digest, nodeId: at.nodeId, grantee: at.grantee, addedAt: UInt64(version)))
    }
    var keyChanges = 0
    func keyChanged(_ workspaceId: String) async { keyChanges += 1 }
}

extension FamilySharesPending {
    func owe(_ ends: [FamilyEnd], in workspaceId: String) { pend(workspaceId) { $0.ends += ends } }
}

private func entry(_ node: String, _ grantee: String, _ digest: String) -> FamilyListEntry { FamilyListEntry(digest: digest, nodeId: node, grantee: grantee) }

@Suite struct FamilySharesListTests {
    private static let folder = "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e"
    private static let sam = FamilyGrant(nodeId: "n", grantee: "sam")

    /* Shared at the server, then listed; and an edit with these ends alone. */
    private static func share(_ add: FamilyListEntry, on server: ListServer) async throws {
        await server.shares(add)
        try await list(add, on: server, before: UInt64(server.version))
    }
    /* One the server made, with nothing said of whether it serves it. */
    private static func list(_ add: FamilyListEntry, on server: ListServer, before: UInt64 = 0) async throws {
        try await FamilySharesList.update(folder, on: server, change: await FamilySharesList.made(add, before: before, in: folder, on: server))
    }
    private static func end(_ ends: [FamilyEnd] = [], on server: ListServer) async throws {
        try await FamilySharesList.update(folder, on: server, change: FamilyListChange(ends: ends))
    }

    /* A grant joins the list beside the others, written once over the version read. Fails if it replaces the list. */
    @Test func aGrantJoinsTheListBesideTheOthers() async throws {
        let server = ListServer()
        try await Self.share(entry("n", "sam", "a"), on: server)
        try await Self.share(entry("n", "ana", "b"), on: server)
        #expect(await server.pairs == ["n/sam/a", "n/ana/b"])
        #expect(await server.writes == 2)
    }

    /*
     * A role change replaces the pair's entry in the same edit: the old record never stays listed beside the new.
     * Fails if a grant only adds.
     */
    @Test func aRoleChangeReplacesThePairsEntry() async throws {
        let server = ListServer()
        try await Self.share(entry("n", "sam", "viewer"), on: server)
        try await Self.share(entry("n", "sam", "editor"), on: server)
        #expect(await server.pairs == ["n/sam/editor"])
        #expect(await server.writes == 2)
    }

    /*
     * Another device adds its grant between this read and this write: the write is refused (`stale`), the list read
     * again and the change made again over theirs. Fails if their grant is lost (written over), or this one is dropped.
     */
    @Test func aWriteAnotherDeviceBeatIsMadeAgainOverTheirs() async throws {
        let server = ListServer()
        try await Self.share(entry("n", "sam", "a"), on: server)
        await server.otherDeviceWrites { $0.append(entry("m", "ana", "theirs")) }
        try await Self.share(entry("n", "bo", "mine"), on: server)
        #expect(await server.pairs == ["n/sam/a", "m/ana/theirs", "n/bo/mine"])
        #expect(await server.signed == 3)
    }

    /*
     * Ending a grant takes every entry of its (item, grantee) pair off, whichever record each names, and nothing else.
     * Fails if an entry of the pair stays (a stale statement keeping the grant listed) or another pair goes.
     */
    @Test func endingAGrantTakesEveryEntryOfItsPairOffAndNothingElse() async throws {
        let server = ListServer()
        try await Self.share(entry("n", "sam", "a"), on: server)
        try await Self.share(entry("n", "ana", "b"), on: server)
        // Another device's old client left a second entry for the same pair.
        await server.otherDeviceWrites { $0.append(entry("n", "sam", "older")) }
        try await Self.share(entry("m", "sam", "c"), on: server)
        try await Self.end([FamilyEnd(FamilyGrant(nodeId: "n", grantee: "sam"))], on: server)
        #expect(await server.pairs == ["n/ana/b", "m/sam/c"])
    }

    /*
     * Ending a pair the list doesn't hold writes nothing (and signs nothing); sharing what is listed again lists it anew, at the
     * version written, so an end from before it takes nothing. Fails on a needless new version, or on a share that goes with
     * the end it follows.
     */
    @Test func aChangeThatChangesNothingWritesNothing() async throws {
        let server = ListServer()
        try await Self.share(entry("n", "sam", "a"), on: server)
        let before = (await server.writes, await server.signed)
        try await Self.end([FamilyEnd(FamilyGrant(nodeId: "z", grantee: "x"))], on: server)
        #expect((await server.writes, await server.signed) == before)
        try await Self.share(entry("n", "sam", "a"), on: server)
        #expect(await server.entries.map(\.addedAt) == [2])
        await server.owe(FamilyEnd(Self.sam, digest: "a", addedAt: 1))
        try await Self.end(on: server)
        #expect(await server.pairs == ["n/sam/a"])
        #expect(await server.owed.isEmpty)
    }

    /* A list that keeps changing under it gives up after a few tries rather than spin. Fails if it never returns. */
    @Test func aListThatKeepsChangingGivesUp() async throws {
        let server = ListServer()
        await server.stale()
        await #expect(throws: FamilySharesStale.self) {
            try await Self.share(entry("n", "sam", "a"), on: server)
        }
        #expect(await server.signed == FamilySharesList.tries)
    }

    /*
     * The mark is kept only once a write landed, and it is the one the landed version was signed with: a write another
     * device beat keeps nothing of its own. Fails if the mark moves before the write, or on a refused one.
     */
    @Test func theMarkIsKeptOnlyAfterTheWriteLands() async throws {
        let server = ListServer()
        await server.otherDeviceWrites { $0.append(entry("m", "ana", "theirs")) }
        try await Self.share(entry("n", "sam", "mine"), on: server)
        #expect(await server.keptMarks == ["signed-2"])
        let refused = ListServer()
        await refused.stale()
        _ = try? await Self.share(entry("n", "sam", "a"), on: refused)
        #expect(await refused.keptMarks.isEmpty)
    }

    /*
     * A removal an earlier end couldn't write rides the next write and is settled only once that lands; a pair the list
     * no longer holds is settled with nothing written. Fails if an owed removal is forgotten or settled by a failed write.
     */
    @Test func anOwedRemovalRidesTheNextWriteAndSettlesOnlyWhenItLands() async throws {
        let server = ListServer()
        for (grantee, digest) in [("sam", "a"), ("ana", "b")] {
            try await Self.share(entry("n", grantee, digest), on: server)
        }
        await server.owe(FamilyEnd(Self.sam))
        await server.stale()
        _ = try? await Self.end(on: server)
        // Closed at the version read for it: what is listed later stays.
        #expect(await server.owed == [FamilyEnd(Self.sam, addedAt: 2)], "settled by a write that never landed")

        let fresh = ListServer()
        for (grantee, digest) in [("sam", "a"), ("ana", "b")] {
            try await Self.share(entry("n", grantee, digest), on: fresh)
        }
        await fresh.owe(FamilyEnd(Self.sam))
        try await Self.share(entry("m", "bo", "c"), on: fresh)
        #expect(await fresh.pairs == ["n/ana/b", "m/bo/c"])
        #expect(await fresh.owed.isEmpty)

        let gone = ListServer()
        await gone.owe(FamilyEnd(Self.sam))
        try await Self.end(on: gone)
        #expect(await gone.owed.isEmpty)
        #expect(await gone.writes == 0)
    }

    /*
     * An end tried again takes off what it ended and nothing listed since, whoever listed it, with its write refused, beaten or
     * landed without an answer. Fails if a later share for the pair goes with it, or the ended one stays.
     */
    @Test(arguments: ["refused", "beaten", "unanswered"])
    func anEndTriedAgainTakesNothingListedSince(first: String) async throws {
        let server = ListServer()
        try await Self.share(entry("n", "sam", "a"), on: server)
        await server.owe(FamilyEnd(Self.sam))
        switch first {
        case "refused": await server.stale()
        case "beaten": await server.otherDeviceWrites { $0.append(entry("n", "sam", "since")) }
        default: await server.losesNextAnswer()
        }
        _ = try? await Self.end(on: server)
        if first != "beaten" { await server.listsElsewhere(entry("n", "sam", "since")) }
        try await Self.end(on: server)
        #expect(await server.pairs == ["n/sam/since"])
        #expect(await server.owed.isEmpty)
    }

    /*
     * A share ended elsewhere while this phone lists it: its look finds that the server doesn't serve it any more, and it comes off
     * again, and so does one listed since that this phone's end never read. A live one stays, and so does one shared here again
     * while the look was answered. Fails if an ended share stays listed, or a live one goes.
     */
    @Test func whatTheServerDoesntServeComesOffAfterTheEdit() async throws {
        let server = ListServer()
        try await Self.list(entry("n", "sam", "a"), on: server)
        #expect(await server.pairs.isEmpty)
        await server.holds([entry("n", "sam", "late"), entry("n", "sam", "live")].map { FamilyListEntry(digest: $0.digest, nodeId: "n", grantee: "sam", addedAt: 1) })
        await server.serves(["live"])
        try await FamilySharesList.update(Self.folder, on: server, change: FamilyListChange(looks: [FamilyLook(grant: Self.sam)]))
        #expect(await server.pairs == ["n/sam/live"])
        #expect(await server.owes.isEmpty)
        await server.serves([])
        await server.whenAsked { $0.looks.append(FamilyLook(grant: Self.sam, except: "live")) }
        _ = try? await FamilySharesList.update(Self.folder, on: server, change: FamilyListChange(looks: [FamilyLook(grant: Self.sam)]))
        #expect(await server.pairs == ["n/sam/live"])
        #expect(await server.owed.isEmpty)
        // One owed since before says nothing of it.
        #expect(await server.owes.looks.contains { $0.except == "live" })
        try await FamilySharesList.update(Self.folder, on: server, change: FamilyListChange(looks: [FamilyLook(grant: Self.sam)]))
        #expect(await server.pairs.isEmpty)
    }

    /* A look tried again by two at once, with no answer for either, stays one. Fails if each leaves another, and they double every time. */
    @Test func aLookTriedAgainStaysOne() async throws {
        let server = ListServer()
        await server.holds([FamilyListEntry(digest: "a", nodeId: "n", grantee: "sam", addedAt: 1)])
        await server.serves(nil)
        let look = FamilyLook(grant: Self.sam)
        await server.owesLook(look)
        for _ in 0 ..< 2 { _ = try? await FamilySharesList.update(Self.folder, on: server, change: FamilyListChange(looks: [look])) }
        #expect(await server.owes.looks == [look])
        await server.refuse(["unreadable", "unreadable"], repairs: [])
        for _ in 0 ..< 2 { _ = try? await FamilySharesList.update(Self.folder, on: server, change: FamilyListChange(looks: [look])) }
        #expect(await server.owes.looks == [look])
    }

    /*
     * A look read before it was owed for a later list leaves that one as it is, one of it, with no answer and with a whole one.
     * Fails if it is owed as it was read again, for an earlier list to pay, or settles the later one.
     */
    @Test func aLookNeverGoesBackToAnEarlierList() async throws {
        for live in [nil, ["a"]] as [Set<String>?] {
            let server = ListServer()
            await server.holds([FamilyListEntry(digest: "a", nodeId: "n", grantee: "sam", addedAt: 1)])
            await server.serves(live)
            let read = FamilyLook(grant: Self.sam)
            let later = FamilyLook(grant: read.grant, name: read.name, from: 7)
            await server.whenAsked { $0.looks = [later] }
            _ = try? await FamilySharesList.update(Self.folder, on: server, change: FamilyListChange(looks: [read]))
            #expect(await server.owes.looks == [later])
        }
    }

    /* On disk too each look is kept once, for the latest list, and two ends of one pair stay two. Fails if either is written as it came. */
    @Test func whatIsOwedIsKeptOnce() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("pending-" + UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let pending = FamilySharesPending(folder: folder, userId: "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e03")
        let look = FamilyLook(grant: Self.sam, from: 7)
        let ends = [FamilyEnd(Self.sam, addedAt: 3), FamilyEnd(Self.sam, digest: "d")]
        for from in [7, nil, 3] {
            pending.pend(Self.folder) { owed in
                owed.looks.append(FamilyLook(grant: look.grant, name: look.name, from: from))
                owed.ends += ends
            }
        }
        #expect(pending.of(Self.folder) == FamilyOwed(ends: ends, looks: [look]))
    }

    /*
     * A share's look is owed as its list is sent, and one owed before that doesn't stand for it. Fails if nothing is left to
     * look again.
     */
    @Test func aShareOwesItsLookAsItsListIsSent() async throws {
        let server = ListServer()
        await server.shares(entry("n", "sam", "a"))
        await server.payEarlier()
        try await Self.list(entry("n", "sam", "a"), on: server)
        #expect(await server.earlier.map(\.except) == ["a"])
        #expect(await server.looksAsSent.map(\.except) == ["a"])
        #expect(await server.owes.isEmpty)
    }

    /* A look owed for a list is paid by that list or a later one, never by one before it. Fails if the list as it was pays it. */
    @Test func aLookWaitsForTheListItIsOwedFor() async throws {
        let server = ListServer()
        await server.keepsNextWriteBack()
        await #expect(throws: DriveAPIError.self) { try await Self.list(entry("n", "sam", "a"), on: server) }
        for _ in 0 ..< 2 { _ = try? await FamilySharesList.update(Self.folder, on: server, change: FamilyListChange(looks: server.owes.looks)) }
        #expect(await server.owes.looks.count == 1)
        #expect(await !server.owes.isDue)
        await server.landsTheWrite()
        #expect(await server.pairs == ["n/sam/a"])
        try await FamilySharesList.update(Self.folder, on: server, change: FamilyListChange(looks: server.owes.looks))
        #expect(await server.pairs.isEmpty)
        #expect(await server.owes.isEmpty)
    }

    /*
     * With no whole answer nothing more comes off, the look stays owed, a share is listed all the same, and an end isn't finished.
     * Fails if no answer is taken for none live (a live share goes), or an end is said done that nobody could check.
     */
    @Test func withoutAWholeAnswerNothingMoreComesOff() async throws {
        let server = ListServer()
        await server.serves(nil)
        try await Self.list(entry("n", "sam", "a"), on: server)
        #expect(await server.pairs == ["n/sam/a"])
        #expect(await server.owes.looks.count == 1)
        await #expect(throws: FamilySharesStale.self) {
            try await FamilySharesList.update(Self.folder, on: server, change: FamilyListChange(looks: server.owes.looks))
        }
        #expect(await server.pairs == ["n/sam/a"])
        #expect(await server.owes.looks.count == 1)
    }

    /* An edit asks about its own pair alone. Fails if a share waits for the looks other items are owed, or settles them unasked. */
    @Test func anEditPaysItsOwnLookAlone() async throws {
        let server = ListServer()
        await server.holds([FamilyListEntry(digest: "x", nodeId: "m", grantee: "ana", addedAt: 1)])
        let other = FamilyLook(grant: FamilyGrant(nodeId: "m", grantee: "ana"))
        await server.owesLook(other)
        try await Self.share(entry("n", "sam", "a"), on: server)
        #expect(await server.asked == [["a"]])
        #expect(await server.owes.looks == [other])
    }

    /* A new role on a list with no room for both: the old one is looked at first. Fails if the write is refused as too long. */
    @Test func aNewRoleFitsOnAFullList() async throws {
        let server = ListServer()
        let others = (1 ..< 4096).map { FamilyListEntry(digest: "d\($0)", nodeId: "n\($0)", grantee: "ana", addedAt: 1) }
        await server.holds([FamilyListEntry(digest: "viewer", nodeId: "n", grantee: "sam", addedAt: 1)] + others)
        await server.shares(entry("n", "sam", "editor"))
        try await Self.list(entry("n", "sam", "editor"), on: server)
        #expect(await server.entries.count == 4096)
        #expect(await server.pairs.last == "n/sam/editor")
        // Shared here again while it is asked: not taken off, so the new one finds no room.
        await server.whenAsked { $0.looks.append(FamilyLook(grant: Self.sam, except: "editor")) }
        await server.serves(["viewer"])
        _ = try? await Self.list(entry("n", "sam", "viewer"), on: server)
        #expect(await server.pairs.contains("n/sam/editor"))
    }

    /*
     * Only what was owed before the list was read, and still stands, is applied and settled by the edit. Fails if one that came to
     * be owed meanwhile is settled unwritten or judged by this list, or one given another shape since is applied as it was.
     */
    @Test func whatIsOwedMeanwhileIsLeftToTheNextEdit() async throws {
        let server = ListServer()
        try await Self.share(entry("n", "sam", "a"), on: server)
        await server.meanwhile { $0.append(FamilyEnd(Self.sam)) }
        try await Self.end(on: server)
        #expect(await server.owed == [FamilyEnd(Self.sam)])
        // Its record shared again while the list was read: live, and not taken off by what is owed.
        await server.meanwhile { $0 = [FamilyEnd(Self.sam, except: "a")] }
        try await Self.end(on: server)
        #expect(await server.pairs == ["n/sam/a"])
    }

    /*
     * With no room to keep how far an owed end goes, nothing is sent, and it stays owed until there is. Fails if the list is
     * written all the same: with its answer lost, the end, still open, would take off a share listed after it.
     */
    @Test func nothingIsSentUntilHowFarAnEndGoesIsKept() async throws {
        let server = ListServer()
        try await Self.share(entry("n", "sam", "a"), on: server)
        await server.owe(FamilyEnd(Self.sam))
        await server.fill()
        await #expect(throws: GuardError.unsaved) { try await Self.end(on: server) }
        #expect(await server.writes == 1)
        #expect(await server.owed == [FamilyEnd(Self.sam)])
        await server.fill(false)
        try await Self.end(on: server)
        #expect(await server.pairs.isEmpty)
        #expect(await server.owed.isEmpty)
    }

    /*
     * What is owed reads back as it was kept, and one an earlier release kept has all its pair. One that doesn't read is none, never
     * one that takes more off. Fails if a version, record or exception is lost on the way, or a damaged one names less.
     */
    @Test func whatIsOwedReadsBackAsItWasKept() {
        let ends = [FamilyEnd(Self.sam), FamilyEnd(Self.sam, digest: "d"), FamilyEnd(Self.sam, addedAt: 3), FamilyEnd(Self.sam, addedAt: 3, except: "x"),
                    FamilyEnd(FamilyGrant(nodeId: "n", grantee: "link:l"), digest: "d", addedAt: 7, except: "x")]
        for end in ends { #expect(FamilyEnd(kept: end.kept) == end, "\(end.kept)") }
        #expect(FamilyEnd(Self.sam).kept == "n|sam")
        for look in [FamilyLook(grant: Self.sam), FamilyLook(grant: Self.sam, except: "x"), FamilyLook(grant: Self.sam, from: 7),
                     FamilyLook(grant: Self.sam, sent: 9), FamilyLook(grant: Self.sam, except: "x", from: 7, sent: 9)] { #expect(FamilyLook(kept: look.kept) == look) }
        for damaged in ["n|sam||", "n|sam||one|0", "n|sam||one|x", "n|sam||one||", "n|sam||one|0|9", "n|sam||one||x"] { #expect(FamilyLook(kept: damaged) == nil, "\(damaged)") }
        for damaged in ["n|sam|0||", "n|sam|-1||", "n|sam|x||", "n|sam|3", "n|sam|3|d", "|sam", "n", ""] { #expect(FamilyEnd(kept: damaged) == nil, "\(damaged)") }
    }

    /* The device's mark keeps the records the core named, so a removed person's shares are judged later. Fails if `records` is dropped. */
    @Test func theStoredMarkKeepsItsRecords() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let marks = FamilySharesMarks(folder: folder, userId: "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e01")
        let mark = FamilySharesMark(seen: [SeenList(rosterVersion: 3, listVersion: 7, digest: "d", records: ["r1", "r2"]),
                                           SeenList(rosterVersion: 4, listVersion: 8, digest: "e", records: nil)])
        try marks.write(Self.folder, mark, seen: true)
        #expect(try marks.read(Self.folder) == mark)
    }

    /*
     * The manager's report counts a link the core couldn't seal again as ended, not kept. Fails if an unsealable link is
     * reported as kept (the person who has it can't open the item any more).
     */
    @Test func anUnsealableLinkIsCountedAsEndedNotKept() {
        var totals = FamilyCarryTotals()
        let rotated = RotatedNode(nodeId: "n", keyEnvelope: Data(), rewrap: false, metadata: nil, versions: [], unsealableLinks: ["l1"])
        totals.add(CarriedNode(node: rotated, carried: ["s1", "l1"], ended: [EndedShare(id: "s2", reason: .notListed)], fromRemoved: 0))
        #expect(totals.carried == 1)
        #expect(totals.ended == 2)
    }

    /* A family item's path, the item first, its top folder last: every folder by id, and what each is shared with. */
    private struct Path: Sendable {
        var item: Opened
        var folders: [String: Opened] = [:]
        var people: [String: [ShareView]] = [:]
        var links: [String: [LinkView]] = [:]

        /* An item `levels` folders below the workspace's top ("f1" holds it, "f<levels>" is the top). */
        init(levels: Int) {
            item = opened("file", parent: "f1", version: "v", name: "Map.pdf")
            for level in 1 ... levels { folders["f\(level)"] = opened("f\(level)", parent: level == levels ? "ws" : "f\(level + 1)", name: "Folder \(level)") }
        }

        static func share(_ id: String, _ name: String) -> ShareView {
            ShareView(id: "s-\(id)", role: "viewer", keyEpoch: 1, createdAt: "", suite: 4, grantee: .init(id: id, name: name, email: "\(id)@example.com"))
        }

        static func link(expires: String?) -> LinkView {
            LinkView(id: "l", keyEpoch: 1, secretEnvelope: nil, hasPassword: false, expiresAt: expires, useCount: 0, lastUsedAt: nil, createdAt: "")
        }

        func whoCanOpen(asked: Asked = Asked(), failing: String? = nil) async -> FamilyWhoCanOpen.Answer { await reach(asked: asked, failing: failing).answer }

        /* `failing`: the node neither of whose grants answer; `noShares`, `noLinks`: those whose one kind doesn't. */
        func reach(asked: Asked = Asked(), failing: String? = nil, noShares: String? = nil, noLinks: String? = nil,
                   family: String? = "Lindqvist family") async -> FamilyWhoCanOpen.Reach {
            struct Failed: Error {}
            let path = self
            return await FamilyWhoCanOpen.reach(item, family: family, shares: { node in
                asked.add()
                if [failing, noShares].contains(node.id) { throw Failed() }
                return path.people[node.id] ?? []
            }, links: { node in
                if [failing, noLinks].contains(node.id) { throw Failed() }
                return path.links[node.id] ?? []
            }, parent: { path.folders[$0] })
        }
    }

    private final class Asked: @unchecked Sendable {
        private let lock = NSLock()
        private var value = 0
        var count: Int { lock.withLock { value } }
        func add() { lock.withLock { value += 1 } }
    }

    /*
     * Who can open: the item's own people, then each folder's above it through that folder, each person once by the
     * nearest; a link anywhere on the path is said once, last, without a folder (as the web and Android), an expired one
     * not at all. A grant query that fails makes it incomplete, never the family and whoever did load.
     */
    @Test func whoCanOpenNamesThePathsPeopleAndOneLinkAndIsIncompleteWhenAQueryFails() async {
        var path = Path(levels: 2)
        path.people = ["file": [Path.share("sam", "Sam")], "f1": [Path.share("ana", "Ana"), Path.share("sam", "Sam")], "f2": [Path.share("bo", "Bo")]]
        path.links = ["file": [Path.link(expires: "2020-01-01T00:00:00.000Z")]]
        #expect(await path.whoCanOpen() == .lines(["Everyone in Lindqvist family", "Sam", "Ana, through “Folder 1”", "Bo, through “Folder 2”"]))
        path.links["f1"] = [Path.link(expires: nil)]
        #expect(await path.whoCanOpen() == .lines(["Everyone in Lindqvist family", "Sam", "Ana, through “Folder 1”", "Bo, through “Folder 2”", "Anyone with the link"]))
        #expect(await path.whoCanOpen(failing: "f1") == .incomplete)
    }

    /*
     * What "Replace and delete the original?" says of a family file: the family first, then everyone outside it, whoever in
     * the family shared it with them, on the item or a folder above. Fails if it is said from this account's own shares, or
     * if the family is left out or folded into the others.
     */
    @Test func theReplaceWarningNamesTheFamilyAndEveryOutsiderOnThePath() async {
        var path = Path(levels: 2)
        #expect(ImageClean.whoHadIt(await path.reach()) == "Everyone in Lindqvist family could already have opened or kept it.")
        path.people = ["file": [Path.share("sam", "Sam")], "f2": [Path.share("priya", "Priya Nair"), Path.share("sam", "Sam")]]
        #expect(ImageClean.whoHadIt(await path.reach()) == "Everyone in Lindqvist family, Sam and Priya Nair could already have opened or kept it.")
        path.links["f2"] = [Path.link(expires: nil)]
        #expect(ImageClean.whoHadIt(await path.reach())
            == "Everyone in Lindqvist family, Sam, Priya Nair and anyone with a link could already have opened or kept it.")
        // A link that has ended opened it while it lasted: it counts here, though Info no longer says it.
        path.links["f2"] = [Path.link(expires: "2020-01-01T00:00:00.000Z")]
        #expect(ImageClean.whoHadIt(await path.reach())
            == "Everyone in Lindqvist family, Sam, Priya Nair and anyone with a link could already have opened or kept it.")
        #expect(await path.whoCanOpen() == .lines(["Everyone in Lindqvist family", "Sam", "Priya Nair, through “Folder 2”"]))
        path.people["f1"] = [Path.share("ana", "Ana"), Path.share("bo", "Bo")]
        path.links = [:]
        #expect(ImageClean.whoHadIt(await path.reach()) == "Everyone in Lindqvist family, Sam and 3 others could already have opened or kept it.")
    }

    /*
     * Where some of it can't be read (a query that fails, a folder above that isn't found), the warning says so, and still
     * names the family and whoever was found. Fails if an unread path reads as checked, or the family goes with it.
     */
    @Test func theReplaceWarningStillNamesTheFamilyWhenTheRestCouldNotBeChecked() async {
        let unread = "HushOS couldn’t check who else could already have it. "
        #expect(ImageClean.whoHadIt(FamilyWhoCanOpen.Reach(family: "Lindqvist family")) == unread + "Everyone in Lindqvist family could already have opened or kept it.")
        var path = Path(levels: 2)
        #expect(ImageClean.whoHadIt(await path.reach(failing: "file")) == unread + "Everyone in Lindqvist family could already have opened or kept it.")
        // Found above the one that failed: named all the same.
        path.people["f2"] = [Path.share("priya", "Priya Nair")]
        #expect(ImageClean.whoHadIt(await path.reach(failing: "file")) == unread + "Everyone in Lindqvist family and Priya Nair could already have opened or kept it.")
        path.folders["f2"] = nil
        #expect(ImageClean.whoHadIt(await path.reach()) == unread + "Everyone in Lindqvist family could already have opened or kept it.")
    }

    /*
     * One lookup that fails takes nothing from what the other found, nor from the folders above: the photo's links don't
     * answer, and Priya, whom it is shared with, and Sam above are named all the same, after saying it isn't all. The other
     * way round, its link is. In My files the same, without a family. Fails if an answer is dropped with the one that failed.
     */
    @Test func aLookupThatFailsTakesNothingFromWhatTheOthersFound() async {
        let unread = "HushOS couldn’t check who else could already have it. "
        var path = Path(levels: 2)
        path.people = ["file": [Path.share("priya", "Priya Nair")], "f1": [Path.share("sam", "Sam")]]
        path.links["file"] = [Path.link(expires: nil)]
        #expect(ImageClean.whoHadIt(await path.reach(noLinks: "file")) == unread + "Everyone in Lindqvist family, Priya Nair and Sam could already have opened or kept it.")
        #expect(ImageClean.whoHadIt(await path.reach(noShares: "file")) == unread + "Everyone in Lindqvist family, Sam and anyone with a link could already have opened or kept it.")
        #expect(ImageClean.whoHadIt(await path.reach(noLinks: "file", family: nil)) == unread + "Priya Nair and Sam could already have opened or kept it.")
        #expect(ImageClean.whoHadIt(await path.reach(family: nil)) == "Priya Nair, Sam and anyone with a link could already have opened or kept it.")
        #expect(ImageClean.whoHadIt(await Path(levels: 1).reach(family: nil)) == "")
    }

    /* A folder above that can't be found leaves who it lets in unknown. Fails if the part found is said as everyone. */
    @Test func aMissingFolderAboveMakesWhoCanOpenIncomplete() async {
        var path = Path(levels: 3)
        path.folders["f2"] = nil
        #expect(await path.whoCanOpen() == .incomplete)
    }

    /* A path that loops back on itself stops where it does, asking for nothing twice. Fails if it goes round to the depth cap. */
    @Test func aLoopingPathStopsAtOnceAndIsIncomplete() async {
        var path = Path(levels: 2)
        path.folders["f2"] = opened("f2", parent: "f1", name: "Folder 2")
        let asked = Asked()
        #expect(await path.whoCanOpen(asked: asked) == .incomplete)
        #expect(asked.count == 3)
    }

    /* A grant forty folders up still opens the item. Past 64 the answer is incomplete, not cut short. Fails under a lower cap (32 once). */
    @Test func aGrantFarAboveIsNamedAndAPathPastTheDepthIsIncomplete() async {
        var path = Path(levels: 40)
        path.people["f40"] = [Path.share("ana", "Ana")]
        #expect(await path.whoCanOpen() == .lines(["Everyone in Lindqvist family", "Ana, through “Folder 40”"]))
        // The deepest item a drive holds: at depth 64, under 64 folders, whose top one lets someone in. One more is incomplete.
        var deepest = Path(levels: 64)
        deepest.people["f64"] = [Path.share("bo", "Bo")]
        #expect(await deepest.whoCanOpen() == .lines(["Everyone in Lindqvist family", "Bo, through “Folder 64”"]))
        #expect(await Path(levels: 65).whoCanOpen() == .incomplete)
    }

    /*
     * Owed removals are kept on disk per account and folder, so a relaunch still owes them, and the sign-out wipe
     * removes them. Fails if they live only in memory, or outlive the account on the phone.
     */
    @Test func owedRemovalsOutliveARelaunchButNotASignOut() throws {
        let base = FileManager.default.temporaryDirectory.appendingPathComponent("pending-" + UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: base) }
        let root = base.appendingPathComponent("group", isDirectory: true)
        let user = "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e02"
        let end = FamilyEnd(FamilyGrant(nodeId: "n", grantee: "link:l"), addedAt: 4)
        FamilySharesPending(folder: root.appendingPathComponent("local/groups", isDirectory: true), userId: user).owe([end], in: Self.folder)
        // A relaunch: a new store over the same files still owes it.
        #expect(FamilySharesPending(folder: root.appendingPathComponent("local/groups", isDirectory: true), userId: user).of(Self.folder).ends == [end])
        let store = AccountStore(root: root, temporary: base.appendingPathComponent("tmp", isDirectory: true)) {}
        try store.claim(AccountOwner(userId: user, origin: "https://hushos.com"))
        store.wipe()
        #expect(FamilySharesPending(folder: root.appendingPathComponent("local/groups", isDirectory: true), userId: user).of(Self.folder).isEmpty)

        // Work of the ended session that answers late writes neither store back.
        let account = CopyEpoch()
        let ended = TemporaryCopies.session(account)
        let folder = root.appendingPathComponent("local/groups", isDirectory: true)
        TemporaryCopies.endAccount(account)
        FamilySharesPending(folder: folder, userId: user, session: ended).owe([end], in: Self.folder)
        #expect(throws: SessionOver.self) { try FamilySharesMarks(folder: folder, userId: user, session: ended).write(Self.folder, FamilySharesMark(seen: [])) }
        #expect((try? FileManager.default.contentsOfDirectory(atPath: folder.path))?.isEmpty ?? true)
    }

    /*
     * A family folder's list says who can open an item from the family's grants as My files' rows do: an open link
     * first, else the first names of the item's own shares; nothing for an item with none of its own (an expired link
     * included, and a folder's grants never stand for what is in it). Fails if another item's grant or an ended link shows.
     */
    @Test func aFamilyListLineComesFromTheItemsOwnGrants() throws {
        let json = """
        {"shares":[{"nodeId":"a","grantee":{"id":"u1","name":"Sam Lee"}},{"nodeId":"a","grantee":{"id":"u2","name":"Priya Das"}},
                   {"nodeId":"b","grantee":{"id":"u1","name":"Sam Lee"}},{"nodeId":"folder","grantee":{"id":"u3","name":"Erik"}}],
         "links":[{"nodeId":"b","expiresAt":null},{"nodeId":"c","expiresAt":"2020-01-01T00:00:00.000Z"}]}
        """
        let grants = try JSONDecoder().decode(WorkspaceGrants.self, from: Data(json.utf8))
        #expect(grants.line(for: "a")?.text == "Sam and Priya")
        #expect(grants.line(for: "b")?.link == "Anyone with the link")
        #expect(grants.line(for: "c") == nil, "an ended link")
        #expect(grants.line(for: "d") == nil)
    }

    /*
     * A mark only moves forward: one that comes late (a batch's answer, after a list edit on this phone stored a newer one)
     * changes nothing at a member list version that has seen a newer list, and still adds what it alone saw. Within what
     * the core takes: 64 rows, 4,096 record digests, the newest kept. Fails if a write replaces what was stored.
     */
    @Test func aLateMarkNeverPutsAnOlderListBack() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let marks = FamilySharesMarks(folder: folder, userId: "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e03")
        func row(_ roster: UInt64, _ list: UInt64, _ digest: String, _ records: [String]? = []) -> SeenList {
            SeenList(rosterVersion: roster, listVersion: list, digest: digest, records: records)
        }
        try marks.write(Self.folder, FamilySharesMark(seen: [row(3, 4, "four"), row(5, 9, "nine", ["r"])]), seen: true)
        try marks.write(Self.folder, FamilySharesMark(seen: [row(4, 6, "six"), row(5, 8, "eight", ["r", "s"])]))
        #expect(try marks.read(Self.folder)?.seen == [row(3, 4, "four"), row(4, 6, "six"), row(5, 9, "nine", ["r"])])
        // The same list, read whole since: the later one's records, unless it has none; and another list at that version, which changes nothing.
        #expect(FamilySharesMarks.merged([row(5, 9, "nine", nil)], [row(5, 9, "nine", ["r"])]) == [row(5, 9, "nine", ["r"])])
        #expect(FamilySharesMarks.merged([row(5, 9, "nine", ["r"])], [row(5, 9, "nine", ["r", "s"])]) == [row(5, 9, "nine", ["r", "s"])])
        #expect(FamilySharesMarks.merged([row(5, 9, "nine", ["r"])], [row(5, 9, "nine", nil)]) == [row(5, 9, "nine", ["r"])])
        #expect(FamilySharesMarks.merged([row(5, 9, "nine")], [row(5, 9, "fork", ["r"])]) == [row(5, 9, "nine")])
        let many = (1 ... 70).map { row(UInt64($0), UInt64($0), "d", Array(repeating: "r", count: 100)) }
        let kept = FamilySharesMarks.merged(Array(many.prefix(40)), Array(many.suffix(30)))
        #expect(kept.map(\.rosterVersion) == Array(7 ... 70))
        #expect(kept.filter { $0.records != nil }.map(\.rosterVersion) == Array(31 ... 70))
    }

    /*
     * The mark's document number is kept in a file of its own: a build from before it reads the marks file as it knew it and
     * writes it back with its next row, and the number still stands, only ever raised. Fails if the number is kept where such a
     * build drops it (this phone could no longer tell a list written out of turn from an older copy), or a lower one replaces it.
     */
    @Test func theNumberOutlivesAnOlderBuildRewritingTheMarks() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let user = "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e06"
        let marks = FamilySharesMarks(folder: folder, userId: user)
        try marks.write(Self.folder, FamilySharesMark(seen: [SeenList(rosterVersion: 3, listVersion: 4, digest: "four", records: ["r"])], documentVersion: 9),
                        seen: true)
        // The marks file as 1.15.1 reads and writes it.
        struct OldSeen: Codable {
            let rosterVersion: UInt64
            let listVersion: UInt64
            let digest: String
            var records: [String]? = nil
        }
        let file = folder.appendingPathComponent("\(user).family-shares.json")
        var old = try JSONDecoder().decode([String: [OldSeen]].self, from: Data(contentsOf: file))
        old[Self.folder.lowercased(), default: []].append(OldSeen(rosterVersion: 4, listVersion: 5, digest: "five"))
        try JSONEncoder().encode(old).write(to: file)
        let read = try #require(try marks.read(Self.folder))
        #expect(read.documentVersion == 9)
        #expect(read.seen.map(\.digest) == ["four", "five"])
        try marks.write(Self.folder, FamilySharesMark(seen: [SeenList(rosterVersion: 4, listVersion: 6, digest: "six")], documentVersion: 4))
        #expect(try marks.read(Self.folder)?.documentVersion == 9)
        try marks.write(Self.folder, FamilySharesMark(seen: [SeenList(rosterVersion: 4, listVersion: 7, digest: "seven")], documentVersion: 12))
        #expect(try marks.read(Self.folder)?.documentVersion == 12)
    }

    /*
     * A row no list could have (more than 2^32 versions above the document number it is measured from: its own mark's, or the
     * merged one for a mark kept without) goes when marks merge, as the web's mergeMarks drops it. Fails if it stays: it would
     * be the newest for good, and every list after it refused.
     */
    @Test func aRowNoListCouldHaveGoesWhenMarksMerge() {
        func row(_ roster: UInt64, _ list: UInt64, _ digest: String) -> SeenList { SeenList(rosterVersion: roster, listVersion: list, digest: digest, records: nil) }
        let ahead = FamilySharesMarks.versionsAhead
        let numbered = FamilySharesMarks.merged(FamilySharesMark(seen: [row(3, 5 + ahead + 1, "planted"), row(4, 5 + ahead, "edge")], documentVersion: 5),
                                                FamilySharesMark(seen: [], documentVersion: nil))
        #expect(numbered.seen.map(\.digest) == ["edge"])
        #expect(numbered.documentVersion == 5)
        // A mark kept without the number is measured from the other's.
        let unnumbered = FamilySharesMarks.merged(FamilySharesMark(seen: [row(3, 7 + ahead + 1, "planted")], documentVersion: nil),
                                                  FamilySharesMark(seen: [row(4, 6, "six")], documentVersion: 7))
        #expect(unnumbered.seen.map(\.digest) == ["six"])
        // With no number on either, nothing is out of reach, as before.
        #expect(FamilySharesMarks.merged([row(3, ahead * 4, "far")], []).map(\.digest) == ["far"])
    }

    /*
     * A list someone wrote out of turn is written again by a manager's device, then read again and the change made over it.
     * Only that: an older copy is never repaired, a device that can't repair it goes no further, and repairs stop at three.
     * Fails if a repairable refusal is thrown without a repair, an older one is repaired, or a device repairs for ever.
     */
    @Test func aListWrittenOutOfTurnIsRepairedBeforeTheChange() async throws {
        let unlinked = "The server sent a list of this folder’s shares that does not follow the one this device saw."
        let gap = "This folder’s list of shares was last written by someone no longer in the family, after versions this device never saw."
        let older = "The server sent an older list of this folder’s shares than this device has seen."
        let server = ListServer()
        await server.refuse([unlinked, gap], repairs: [true, true])
        try await Self.share(entry("a", "u1", "d1"), on: server)
        #expect(await server.repairsAsked == 2)
        #expect(await server.pairs == ["a/u1/d1"])

        let member = ListServer()
        await member.refuse([unlinked], repairs: [false])
        await #expect(throws: CoreError.self) { try await Self.share(entry("a", "u1", "d1"), on: member) }
        #expect(await member.writes == 0)

        let replayed = ListServer()
        await replayed.refuse([older], repairs: [true])
        await #expect(throws: CoreError.self) { try await Self.share(entry("a", "u1", "d1"), on: replayed) }
        #expect(await replayed.repairsAsked == 0)

        let losing = ListServer()
        await losing.refuse(Array(repeating: unlinked, count: 5), repairs: Array(repeating: true, count: 5))
        await #expect(throws: CoreError.self) { try await Self.share(entry("a", "u1", "d1"), on: losing) }
        #expect(await losing.repairsAsked == FamilySharesList.repairs)
    }

    /*
     * What a repair leaves off is told once the edit it was part of is through, less what that edit lists: a share just made
     * is live and not on the list yet, and doesn't end. All of it when the edit fails. Fails if the manager is told that the
     * share they just made will end, or nothing of the others.
     */
    @Test func aShareListedByTheVeryEditIsNotSaidToEnd() async throws {
        let unlinked = "The server sent a list of this folder’s shares that does not follow the one this device saw."
        let left = [FamilyLeftOff(nodeId: "n", digest: "mine"), FamilyLeftOff(nodeId: "m", digest: "theirs"), FamilyLeftOff(nodeId: "o", digest: nil)]
        let server = ListServer()
        await server.refuse([unlinked], repairs: [true])
        await server.leaves(left)
        try await Self.share(entry("n", "sam", "mine"), on: server)
        #expect(await server.told == ["m", "o"])
        let losing = ListServer()
        await losing.stale()
        await losing.refuse([unlinked], repairs: [true])
        await losing.leaves(left)
        await #expect(throws: (any Error).self) {
            try await Self.share(entry("n", "sam", "mine"), on: losing)
        }
        #expect(await losing.told == ["n", "m", "o"])
    }

    /* What a manager is told of shares a repair left off (the web's endingWords). Fails on any word that differs. */
    @Test func theEndingWordsNameTheItemsOrSaySome() {
        let again = "If someone loses access, share with them again."
        #expect(FamilySharingWords.ending(folder: "Family", names: []) == nil)
        #expect(FamilySharingWords.ending(folder: "Family", names: ["Beach"]) == "Some shares of “Beach” in “Family” will end. \(again)")
        #expect(FamilySharingWords.ending(folder: "Family", names: ["Beach", "Tax", "Beach"]) == "Some shares of “Beach” and “Tax” in “Family” will end. \(again)")
        #expect(FamilySharingWords.ending(folder: nil, names: ["A", "B", "C"]) == "Some shares of “A”, “B” and “C” will end. \(again)")
        #expect(FamilySharingWords.ending(folder: "Family", names: ["A", "B", "C", "D"]) == "Some shares in “Family” will end. \(again)")
        #expect(FamilySharingWords.ending(folder: "Family", names: ["Beach", nil]) == "Some shares in “Family” will end. \(again)")
        #expect(FamilySharingWords.ending(folder: nil, names: [nil]) == "Some shares will end. \(again)")
    }

    /*
     * What counts as seen. A family check saw {ana, lee} at version 5. An edit that moves the list to {ana, late}, and a
     * walk at the next member list version, move the version and digest and keep only ana: late was listed by someone who
     * may have left by then, and lee is gone. Another read of a version already moved to holds that list whole, and a row
     * already held is left as it is. Where an edit makes or meets the first list, with no check before it, that list's
     * records are kept, and late, listed after it, isn't. Fails if an edit or a walk counts what it read as seen, a read is
     * held back by the edit before it, or the first list is kept with no records (late would be carried as by a device that
     * has seen none).
     */
    @Test func onlyAFamilyChecksReadCountsAListAsSeen() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let marks = FamilySharesMarks(folder: folder, userId: "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e04")
        func row(_ roster: UInt64, _ list: UInt64, _ digest: String, _ records: [String]? = nil) -> SeenList {
            SeenList(rosterVersion: roster, listVersion: list, digest: digest, records: records)
        }
        func kept(_ rows: [SeenList], seen: Bool = false, in workspace: String = Self.folder) throws -> [SeenList]? {
            try marks.write(workspace, FamilySharesMark(seen: rows), seen: seen)
            return try marks.read(workspace)?.seen
        }
        #expect(try kept([row(3, 5, "five", ["ana", "lee"])], seen: true) == [row(3, 5, "five", ["ana", "lee"])])
        // The check before an edit reads the same version, whatever it holds by then.
        #expect(try kept([row(3, 5, "five", ["ana", "late", "lee"])]) == [row(3, 5, "five", ["ana", "lee"])])
        #expect(try kept([row(3, 7, "seven", ["ana", "late"])]) == [row(3, 7, "seven", ["ana"])])
        #expect(try kept([row(3, 7, "seven", ["ana"]), row(4, 8, "eight", ["ana", "late"])]) == [row(3, 7, "seven", ["ana"]), row(4, 8, "eight", ["ana"])])
        // Moved with no records of its own (they didn't fit): those seen before stay.
        #expect(try kept([row(4, 9, "nine")])?.last == row(4, 9, "nine", ["ana"]))
        #expect(try kept([row(4, 9, "nine", ["ana", "late"])], seen: true)?.last == row(4, 9, "nine", ["ana", "late"]))
        let unchecked = "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e05"
        #expect(try kept([row(3, 1, "one", ["ana"])], in: unchecked) == [row(3, 1, "one", ["ana"])])
        #expect(try kept([row(3, 2, "two", ["ana", "late"])], in: unchecked) == [row(3, 2, "two", ["ana"])])
        #expect(try kept([row(3, 2, "two", ["ana"]), row(4, 3, "three", ["ana", "late"])], in: unchecked)?.last == row(4, 3, "three", ["ana"]))
    }

    /*
     * A document version no server counts to is refused. Fails (the app stops) if it is converted, or one is added to it.
     */
    @Test(arguments: [-1, Int.max])
    func aDocumentVersionThatCantBeIsRefused(version: Int) {
        let document = DocumentView(kind: "family-shares", version: version, envelope: "", updatedAt: "")
        #expect(throws: FamilyFailure.self) { _ = try document.listVersion }
    }

    /* Narrowing asks first: to Off from anything, and Everyone to Managers; widening doesn't. */
    @Test func onlyANarrowerSettingAsksFirst() {
        #expect(SharingPolicy.everyone.narrows(to: .managers))
        #expect(SharingPolicy.everyone.narrows(to: .off))
        #expect(SharingPolicy.managers.narrows(to: .off))
        #expect(!SharingPolicy.off.narrows(to: .managers))
        #expect(!SharingPolicy.managers.narrows(to: .everyone))
        #expect(!SharingPolicy.managers.narrows(to: .managers))
    }

    /* The walk's report, in the owner's words. */
    @Test func theWalksReportSaysWhatWasKeptFromWhomAndWhatEnded() {
        #expect(FamilySharingWords.carried(FamilyCarryTotals(carried: 3)) == ["3 shares kept."])
        // Ended for other reasons: no word about the list.
        #expect(!FamilySharingWords.carried(FamilyCarryTotals(ended: 2)).contains(FamilySharingWords.listUnreadable))
        #expect(FamilySharingWords.carried(FamilyCarryTotals(carried: 2, ended: 1, fromRemoved: 2)) == [
            "2 shares kept.", "2 were made by people no longer in the family. Check them in Shared outside the family.", "1 share ended.",
        ])
    }
}

extension OnFakeDrive {
    @Suite struct FamilySharingTests {
        typealias Managed = FamilyManageTests.Managed

        static func view(_ m: Managed) async throws -> FamilyView {
            guard case .accepted(let view) = await m.phone.sync.sync(m.summary) else { throw FamilyFailure(message: "not accepted") }
            return view
        }

        /*
         * A manager sets Sharing to Everyone: one policies call on route 7 (no member's route), signed into the member
         * list, which then reads Everyone and lets this account share. Fails if it goes anywhere else or the next member
         * list doesn't carry it.
         */
        @Test func aManagersSettingIsAPoliciesCallOnRoute7() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await Self.view(m).sharing == .off)
            #expect(try await !Self.view(m).mayShare)
            let end = try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) }
            #expect(end == .landed)
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls.count } == 1)
            #expect(m.server.lock.withLock { m.server.manage.memberCalls }.isEmpty)
            let view = try await Self.view(m)
            #expect(view.sharing == .everyone)
            #expect(view.mayShare)
            #expect(try m.kept.isEmpty)
        }

        /*
         * Someone who doesn't manage the family can't change it: nothing is signed, kept or sent, whatever the screen
         * offered. Fails if a member's phone stages a policies call.
         */
        @Test func aMemberWhoDoesntManageCantStageTheSetting() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            try m.server.creatorSetsRoles([m.me.lowercased(): []])
            #expect(try await Self.view(m).members.first { $0.userId.lowercased() == m.me.lowercased() }?.roles.isEmpty == true)
            let end = try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) }
            #expect(end == .refused(PolicyWords.managersOnly))
            #expect(m.server.lock.withLock { m.server.manage.rosterCalls }.isEmpty)
            #expect(try m.kept.isEmpty)
        }

        /*
         * With the setting Off (every family's start) a link in a family folder is refused before anything is minted
         * or sent. Then, set to Everyone, the link carries its maker's signed record and its digest joins the folder's
         * list of shares, sealed and written. Fails if a link goes out without a record, or isn't listed (the next key
         * change would end it).
         */
        @Test func aFamilyLinkIsRefusedWhileOffAndListedOnceAllowed() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.view(m)
            let file = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            await #expect(throws: (any Error).self) { _ = try await m.phone.vault.createLink(for: file, password: nil, expiresAt: nil) }
            #expect(m.server.lock.withLock { m.server.manage.linkPosts }.isEmpty)

            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            _ = try await Self.view(m)
            let made = try await m.phone.vault.createLink(for: file, password: nil, expiresAt: nil)
            #expect(m.server.lock.withLock { m.server.manage.grantsNamed } == [file.node.changeSeq])
            let sent = try #require(m.server.lock.withLock { m.server.manage.linkPosts }.first)
            let wire = try #require(sent["record"] as? [String: Any])
            let record = SignedShareRecord(statement: try #require(wire["statement"] as? String), signature: try #require(wire["signature"] as? String),
                                           granterMlDsaPublicKey: try #require(wire["granterMlDsaPublicKey"] as? String))
            let parsed = try shareRecordParse(statement: record.statement)
            #expect(parsed.grantee == (try linkGrantee(linkId: made.link.id)))
            #expect(parsed.granterUserId == m.me.lowercased())
            // The list on the server, opened and checked as any device reads it, names the link's record.
            let listed = try await m.phone.vault.checkList(m.family.workspaceId, read: try await m.phone.vault.readList(m.family.workspaceId))
            #expect(listed == [FamilyListEntry(digest: try shareRecordDigest(record: record), nodeId: file.id.lowercased(), grantee: try linkGrantee(linkId: made.link.id), addedAt: 1)])
        }

        /*
         * End from the managers' list: a share goes to the shares route and a link to the links route, each naming the
         * family folder. Fails if a share is ended as a link (or the other way), or without its workspace.
         */
        @Test func endingFromTheManagersListUsesEachOnesOwnRoute() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.view(m)
            let share = FamilyShareRow(id: "5a5a5a5a-0000-4000-8000-000000000001", workspaceId: m.family.workspaceId, nodeId: m.family.fileId, role: "viewer",
                                       createdAt: "2026-12-01T10:00:00.000Z", sharedBy: nil,
                                       grantee: .init(id: "5a5a5a5a-0000-4000-8000-0000000000aa", name: "Sam", email: "sam@example.com"))
            let link = FamilyShareRow(id: "5a5a5a5a-0000-4000-8000-000000000002", workspaceId: m.family.workspaceId, nodeId: m.family.fileId,
                                      createdAt: "2026-12-01T10:00:00.000Z", sharedBy: nil, hasPassword: false)
            try await m.phone.vault.endFamilyShare(share)
            try await m.phone.vault.endFamilyShare(link)
            let ended = m.server.lock.withLock { m.server.manage.ended }
            #expect(ended.map(\.path) == ["/api/drive/shares/\(share.id)", "/api/drive/links/\(link.id)"])
            #expect(ended.allSatisfy { $0.workspaceId == m.family.workspaceId })
        }

        /* Everyone may share, and the family's file carries a link of this phone's, listed. The link's view and its record. */
        static func sharedFile(_ m: Managed) async throws -> (file: Opened, link: LinkView, digest: String, record: SharedWithMeView.Record) {
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            _ = try await Self.view(m)
            let file = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            let made = try await m.phone.vault.createLink(for: file, password: nil, expiresAt: nil)
            let wire = try #require(m.server.lock.withLock { m.server.manage.linkPosts }.last?["record"] as? [String: Any])
            let record = SharedWithMeView.Record(statement: wire["statement"] as! String, signature: wire["signature"] as! String,
                                                 granterMlDsaPublicKey: wire["granterMlDsaPublicKey"] as! String)
            return (file, made.link, try shareRecordDigest(record: record.signed), record)
        }

        /* The digests on the family folder's list, as any device reads it. */
        static func listed(_ m: Managed) async throws -> [String] {
            try await m.phone.vault.checkList(m.family.workspaceId, read: try await m.phone.vault.readList(m.family.workspaceId)).map(\.digest)
        }

        /*
         * A manager ends a link: the link ends, its (item, link) entry leaves the folder's list whatever the server says
         * of it, and the item gets new keys, a key change of that item walked to its end. Fails if the entry stays
         * listed, or the item keeps the keys the link opened.
         */
        @Test func endingALinkTakesItsEntryOffAndGivesTheItemNewKeys() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, link, digest, _) = try await Self.sharedFile(m)
            #expect(try await Self.listed(m) == [digest])
            let before = try #require(m.server.node(file.id)).keyEpoch
            // What the server serves of it is a lie: the pair alone decides what leaves the list.
            let row = FamilyShareRow(id: link.id, workspaceId: m.family.workspaceId, nodeId: file.id, createdAt: link.createdAt, sharedBy: nil,
                                     hasPassword: false, recordDigest: "not-the-digest")
            let rekeyed = try await m.phone.vault.endFamilyShare(row)
            guard case .rekeyed = rekeyed else { Issue.record("not re-keyed: \(rekeyed)"); return }
            #expect(m.server.lock.withLock { m.server.manage.ended }.map(\.path) == ["/api/drive/links/\(link.id)"])
            #expect(try await Self.listed(m).isEmpty)
            #expect(m.server.lock.withLock { m.server.manage.rotationStarts } == [file.id])
            #expect(try #require(m.server.node(file.id)).keyEpoch == before + 1)
            #expect(!m.server.running(file.id))
        }

        /*
         * The folder's top folder changes keys only with the member list (403 `forbidden`), and another key change
         * running (409) holds an item back: both are said and left due, nothing walked. Fails if either is walked or thrown.
         */
        @Test func aTopFolderOrABusyFolderIsLeftDue() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.view(m)
            m.server.lock.withLock {
                m.server.manage.startAnswers[m.family.rootId] = (403, ["code": "forbidden", "message": "Only a manager can do that."])
                m.server.manage.startAnswers[m.family.fileId] = (409, ["code": "busy", "message": "Another key change is running here."])
            }
            #expect(try await m.phone.vault.rekeyFamilyItem(m.family.rootId, in: m.family.workspaceId) == .top)
            #expect(try await m.phone.vault.rekeyFamilyItem(m.family.fileId, in: m.family.workspaceId) == .busy)
            #expect(m.server.rotationBatches.isEmpty)
        }

        /*
         * A manager paused this person's changes for now, and new keys are asked for: said as that pause, and not as an answer
         * that didn't come, which would be asked again and again meanwhile. Fails if the server's own word is taken for none.
         */
        @Test func newKeysDuringAPauseAreSaidAsThePause() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.view(m)
            m.server.lock.withLock { m.server.manage.startAnswers[m.family.fileId] = (403, ["code": "held", "message": "A group manager has paused changes to this folder."]) }
            do {
                _ = try await m.phone.vault.rekeyFamilyItem(m.family.fileId, in: m.family.workspaceId)
                Issue.record("changed keys under a pause")
            } catch DriveAPIError.held {} catch { Issue.record("said as \(error)") }
            #expect(m.server.rotationBatches.isEmpty)
        }

        /*
         * This account's present keys can't be read: the server is asked for no key change, which nobody could walk then. Fails
         * if one is begun and left running, which holds up every other in the folder.
         */
        @Test func noKeyChangeIsBegunWithoutThisAccountsKeys() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.view(m)
            _ = try m.server.replaceOwnKeys(upgrading: true)
            m.server.lock.withLock { m.server.identityAnswer = (503, ["message": "Try again."]) }
            await #expect(throws: (any Error).self) { try await m.phone.vault.rekeyFamilyItem(m.family.fileId, in: m.family.workspaceId) }
            #expect(m.server.lock.withLock { m.server.manage.rotationStarts }.isEmpty)
        }

        /*
         * A manager's device after a check re-keys every item due in a writable folder, each walked to its end. Fails
         * if any is skipped (it would keep the keys an ended share or link opened).
         */
        @Test func aManagersDeviceReKeysEveryDueItem() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let view = try await Self.view(m)
            _ = try await m.phone.vault.children(of: m.family.rootId)
            let folder = try await m.phone.vault.createFolder(in: m.family.rootId, name: "Trips")
            m.server.lock.withLock { m.server.manage.due = [m.family.fileId, folder.id] }
            let done = try await m.phone.sync.rekeyDueItems(view)
            let results = try #require(done[m.family.workspaceId.lowercased()])
            #expect(results.count == 2)
            #expect(results.allSatisfy { if case .rekeyed = $0 { true } else { false } })
            #expect(m.server.lock.withLock { m.server.manage.rotationStarts } == [m.family.fileId, folder.id])
            #expect(!m.server.running(m.family.fileId) && !m.server.running(folder.id))
            // A member who doesn't manage the family re-keys nothing.
            try m.server.creatorSetsRoles([m.me.lowercased(): []])
            m.server.lock.withLock { m.server.manage.due = [m.family.fileId]; m.server.manage.rotationStarts = [] }
            #expect(try await m.phone.sync.rekeyDueItems(try await Self.view(m)).isEmpty)
            #expect(m.server.lock.withLock { m.server.manage.rotationStarts }.isEmpty)
        }

        /*
         * A recipient's row: "From Maya in Lindqvist family", verified only when the maker's record names this item,
         * this account and one of its keys, signed under the maker's keys as trusted here. Fails if a record for
         * other keys, another item or someone else's keys passes, or a good one is marked Unverified.
         */
        @Test func aFamilyShareIsVerifiedOnlyWhenItsRecordHoldsForThisRecipient() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            _ = try await Self.view(m)
            _ = try await m.phone.vault.children(of: m.family.rootId)
            let outsider = try await onLargeStack { try FamilyPerson() }
            let keys = outsider.keys
            let granter = try await m.phone.vault.identityKeys()
            let record = try m.phone.vault.areaLedger.familyShareRecord(
                workspaceId: m.family.workspaceId, nodeId: m.family.fileId,
                grantee: .user(userId: outsider.userId, encryptionPublicKey: try base64urlDecode(value: keys.encryptionPublicKey),
                               kemPublicKey: try base64urlDecode(value: keys.kemPublicKey!)),
                role: .viewer, granter: granter
            )
            let maker = PinnedGranter(signingPublicKey: try base64urlDecode(value: granter.signingPublicKey),
                                      mlDsaPublicKey: try base64urlDecode(value: granter.mlDsaPublicKey!), replacedKeys: false, name: "Maya")
            func holds(_ record: SignedShareRecord, sharer: PinnedGranter? = nil, node: String? = nil, identities: [IdentityKeys]? = nil) -> Bool {
                FamilyShareFrom.holds(record, sharerUserId: m.me, sharer: sharer ?? maker, workspaceId: m.family.workspaceId, nodeId: node ?? m.family.fileId,
                                      granteeUserId: outsider.userId, identities: identities ?? [keys])
            }
            #expect(holds(record))
            // Maya upgraded since: her larger key comes first, and the one this was signed with after it.
            let larger = GranterKeys(keyVersion: 2, keys: HybridPublicKey(signingPublicKey: try base64urlDecode(value: granter.signingPublicKey),
                                                                          mlDsaPublicKey: Data(repeating: 1, count: 2592)))
            #expect(holds(record, sharer: PinnedGranter(keys: [larger] + maker.keys, replacedKeys: false, name: "Maya")), "a record from before her upgrade")
            #expect(!holds(record, node: m.family.rootId), "a record for another item")
            let other = try await onLargeStack { try FamilyPerson() }
            #expect(!holds(record, identities: [other.keys]), "a record for keys this account doesn't hold")
            let stranger = PinnedGranter(signingPublicKey: try base64urlDecode(value: other.keys.signingPublicKey),
                                         mlDsaPublicKey: try base64urlDecode(value: other.keys.mlDsaPublicKey!), replacedKeys: false, name: "Sam")
            #expect(!holds(record, sharer: stranger), "a record checked under someone else's keys")
            var tampered = record
            tampered.signature = String(record.signature.dropLast(4)) + (record.signature.hasSuffix("AAAA") ? "BBBB" : "AAAA")
            #expect(!holds(tampered))

            let from = SharedWithMeView.FromFamily(name: "Lindqvist family",
                                                   sharedBy: SharedWithMeView.Granter(id: m.me, name: "Maya Lindqvist", email: "maya@example.com", encryptionPublicKey: ""),
                                                   record: SharedWithMeView.Record(statement: record.statement, signature: record.signature,
                                                                                   granterMlDsaPublicKey: record.granterMlDsaPublicKey))
            #expect(FamilyShareFrom(from, verified: true).line == "From Maya in Lindqvist family")
        }

        /*
         * The server ends a link but the list can't be written then: the end says so (FamilyEndUnlisted), the removal is
         * kept on this phone, and the next family check takes the digest off. Made again with the same record, its
         * owed removal goes. Fails if an unwritten removal is forgotten (the list keeps naming an ended share).
         */
        @Test func aRemovalTheListCouldntTakeIsKeptAndTriedAgain() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, link, digest, _) = try await Self.sharedFile(m)
            let row = FamilyShareRow(id: link.id, workspaceId: m.family.workspaceId, nodeId: file.id, createdAt: link.createdAt, sharedBy: nil,
                                     hasPassword: false)
            m.server.lock.withLock { m.server.manage.failDocumentPuts = 1 }
            await #expect(throws: FamilyEndUnlisted.self) { try await m.phone.vault.endFamilyShare(row) }
            #expect(m.server.lock.withLock { m.server.manage.ended }.count == 1)
            #expect(try await Self.listed(m) == [digest])
            let pending = FamilySharesPending.shared(for: m.me)
            #expect(pending.of(m.family.workspaceId).ends == [FamilyEnd(FamilyGrant(nodeId: file.id, grantee: try linkGrantee(linkId: link.id)), addedAt: 1)])
            #expect(try await m.phone.vault.retryPendingRemovals(try await Self.view(m)) == false)
            #expect(try await Self.listed(m).isEmpty)
            #expect(pending.of(m.family.workspaceId).isEmpty)
        }

        /* The session ends while the list is written after an end. Fails if that is said as an end that is only half done. */
        @Test func anEndTheSessionEndsUnderSaysThat() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, link, _, _) = try await Self.sharedFile(m), vault = m.phone.vault
            let row = FamilyShareRow(id: link.id, workspaceId: m.family.workspaceId, nodeId: file.id, createdAt: link.createdAt, sharedBy: nil, hasPassword: false)
            m.server.keptRoute = { [weak vault] method, rest, _, _ in
                if method == "PUT", rest.contains("documents") { vault?.close() }
                return nil
            }
            await #expect(throws: SessionOver.self) { try await vault.endFamilyShare(row) }
            #expect(m.server.lock.withLock { m.server.manage.ended }.count == 1)
        }

        /*
         * A link the server made whose digest the list couldn't take is a partial success, in the owner's words. Fails if
         * it is said as a failure (or as anything else).
         */
        @Test func aShareTheListCouldntTakeIsSharedButSaidSo() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            _ = try await Self.view(m)
            let file = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            m.server.lock.withLock { m.server.manage.failDocumentPuts = 1 }
            do {
                _ = try await m.phone.vault.createLink(for: file, password: nil, expiresAt: nil)
                Issue.record("said as nothing")
            } catch let partly as FamilySharesUnlisted {
                #expect(partly.localizedDescription == "Shared, but it may end by itself later. Share it again to fix that.")
            }
            #expect(m.server.lock.withLock { m.server.manage.linkPosts }.count == 1)
        }

        /*
         * A list write names the key version it was sealed under. Refused `key-changed` once, the family is checked
         * again and the write tried once more, and lands; refused twice, it is not tried a third time and the link is
         * said as shared but unlisted. Fails if the key version isn't sent, or the refusal isn't followed by a check
         * and one retry (or is retried for ever).
         */
        @Test func aListWriteRefusedForAKeyChangeChecksTheFamilyAndTriesOnce() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            _ = try await Self.view(m)
            let file = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            let rosters = "/api/groups/\(m.family.groupId)/rosters"

            m.server.lock.withLock { m.server.manage.keyChangedPuts = 1 }
            let checks = m.server.count(rosters)
            _ = try await m.phone.vault.createLink(for: file, password: nil, expiresAt: nil)
            let sent = m.server.lock.withLock { m.server.manage.putKeyVersions }
            #expect(sent.count == 2)
            #expect(sent.allSatisfy { $0 != nil }, "a list write without its key version")
            #expect(m.server.count(rosters) > checks, "retried without checking the family again")
            #expect(try await Self.listed(m).count == 1)

            m.server.lock.withLock { m.server.manage.keyChangedPuts = 2; m.server.manage.putKeyVersions = [] }
            await #expect(throws: FamilySharesUnlisted.self) { _ = try await m.phone.vault.createLink(for: file, password: nil, expiresAt: nil) }
            #expect(m.server.lock.withLock { m.server.manage.putKeyVersions }.count == 2, "a second refusal was tried again")
        }

        /*
         * An entry another device already took off: the end is done at once, with no write and nothing owed. Fails if
         * it writes, or leaves a removal owed for a grant the list no longer holds.
         */
        @Test func anEntryAlreadyRemovedElsewhereCompletesTheEndWithNothingOwed() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, link, _, _) = try await Self.sharedFile(m)
            let grant = FamilyGrant(nodeId: file.id, grantee: try linkGrantee(linkId: link.id))
            // Another device ended it first and took its entry off.
            try await FamilySharesList.update(m.family.workspaceId, on: m.phone.vault, change: FamilyListChange(ends: [FamilyEnd(grant)]))
            #expect(try await Self.listed(m).isEmpty)
            let writes = m.server.lock.withLock { m.server.manage.putKeyVersions.count }
            let row = FamilyShareRow(id: link.id, workspaceId: m.family.workspaceId, nodeId: file.id, createdAt: link.createdAt, sharedBy: nil, hasPassword: false)
            try await m.phone.vault.endFamilyShare(row)
            #expect(m.server.lock.withLock { m.server.manage.putKeyVersions.count } == writes, "a list write for nothing")
            #expect(FamilySharesPending.shared(for: m.me).of(m.family.workspaceId).isEmpty)
        }

        /* Grace, pinned on this phone, to share with (she waits to join, so isn't in the family yet). */
        static func grace(_ m: Managed) async throws -> ContactPin {
            _ = try await m.phone.vault.addContact(email: FamilyManageTests.graceEmail)
            return try #require(try await m.phone.vault.contacts().first { $0.userId.lowercased() == m.grace.userId.lowercased() })
        }

        /* A phone that may share from the family folder, and Grace as a contact on it. */
        private static func sharing() async throws -> (m: Managed, grace: ContactPin) {
            let m = try await FamilyManageTests.managed()
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            _ = try await Self.view(m)
            return (m, try await Self.grace(m))
        }

        /*
         * Sam changes the folder's keys, and his phone re-keys the file, while the share sheet is open: refused by the number
         * the sheet named, and made under the file's new key once this phone has checked the family and listed the folder
         * again. Fails if the folder is listed under a member list that never heard of its new key: nothing in it opens then.
         */
        @Test func aShareAfterAnotherMembersKeyChangeIsMadeUnderTheNewKey() async throws {
            let (m, grace) = try await Self.sharing()
            defer { m.phone.done() }
            let file = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            try m.server.replaceKeys()
            m.server.rekeyedElsewhere(m.family.rootId, m.family.fileId)
            _ = try await m.phone.vault.share(file, with: grace, role: "viewer")
            let sent = m.server.sent("/api/drive/nodes/\(file.id)/shares")
            #expect((sent.last?["keyEpoch"] as? NSNumber)?.intValue == 100)
            #expect(m.server.lock.withLock { m.server.manage.grantsNamed.count } == sent.count)
        }

        /*
         * The same, and somebody new's address is typed: this phone checks the family first, and has the new key by the time it
         * shares. Fails if the file goes on as it was opened before, or as one with another name than was shown.
         */
        @Test func aShareToSomebodyNewAfterAnotherMembersKeyChangeGoesUnderTheNewKey() async throws {
            let (m, grace) = try await Self.sharing()
            defer { m.phone.done() }
            let file = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            try m.server.replaceKeys()
            m.server.rekeyedElsewhere(m.family.rootId, m.family.fileId)
            let shown = file.metadata
            let renamed = Opened(node: file.node, metadata: NodeMetadata(name: "Other.txt", mime: shown.mime, size: shown.size, modified: shown.modified, attributes: shown.attributes), nodeKey: nil)
            await #expect(throws: (any Error).self) { _ = try await m.phone.vault.openedToShareNow(renamed) }
            let now = try await m.phone.vault.openedToShareNow(file)
            _ = try await m.phone.vault.share(now, with: grace, role: "viewer")
            #expect((m.server.sent("/api/drive/nodes/\(file.id)/shares").map { ($0["keyEpoch"] as? NSNumber)?.intValue }) == [100])
        }

        /*
         * The folder has new keys, and the change of them hasn't reached the file: it opens, and can't be shared yet. Fails if it is
         * handed back as one that can: somebody would be added for a share that is refused right after.
         */
        @Test func aFileItsKeyChangeHasntReachedIsNotHandedBack() async throws {
            let (m, _) = try await Self.sharing()
            defer { m.phone.done() }
            let file = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            try m.server.replaceKeys()
            await #expect(throws: (any Error).self) { _ = try await m.phone.vault.openedToShareNow(file) }
            #expect(try await m.phone.vault.children(of: m.family.rootId).contains { $0.id == m.family.fileId })
        }

        /*
         * The same, and the family stops all sharing between this phone's check and the listing that opens the file again.
         * Fails if the file is handed back to be shared by what the check had found.
         */
        @Test func aFileOpenedAgainIsJudgedAgain() async throws {
            let (m, _) = try await Self.sharing()
            defer { m.phone.done() }
            let file = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            try m.server.replaceKeys()
            m.server.rekeyedElsewhere(m.family.rootId, m.family.fileId)
            let looks = Mutex(0)
            // The second look at the member list, whoever asks.
            m.server.onRosters = { if looks.withLock({ $0 += 1; return $0 }) == 2 { try? m.server.creatorSetsSharing(.off) } }
            await #expect { _ = try await m.phone.vault.openedToShareNow(file) } throws: { $0.localizedDescription == familySharingRefused }
            #expect(looks.withLock { $0 } >= 2)
        }

        /* Made, and off the family's list: it says what it found of whom to trust, as one on the list does. Fails if that is lost with the error. */
        @Test(arguments: [true, false]) func aShareOffTheListStillSaysWhetherTrustMoved(_ moved: Bool) async throws {
            let (m, grace) = try await Self.sharing()
            defer { m.phone.done() }
            let file = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            let checked = try await m.phone.vault.checkGrantee(grace, for: file)
            m.server.lock.withLock { m.server.manage.failDocumentPuts = 1 }
            do {
                _ = try await m.phone.vault.shareSaying(file, to: CheckedGrantee(contact: checked.contact, keys: checked.keys, trustChanged: moved), role: "viewer")
                Issue.record("said as nothing")
            } catch let partly as FamilySharesUnlisted {
                #expect(partly.trustChanged == moved)
            }
            // A new role is made the same way: changed, with what to say of the list.
            m.server.lock.withLock { m.server.manage.failDocumentPuts = 1 }
            let changed = try await m.phone.vault.changeRole(of: CheckedGrantee(contact: checked.contact, keys: checked.keys, trustChanged: moved), on: file, to: "editor")
            #expect(changed.trustChanged == moved && changed.left == "Shared, but it may end by itself later. Share it again to fix that.")
        }

        /*
         * Only managers may share, and Sam takes managing from this account while its share sheet is open. The share is refused,
         * the phone checks the family, and says that. Fails if Grace is looked up again first, which can move whom the phone
         * trusts, for a share that may not be made.
         */
        @Test func aShareTheFamilyNoLongerAllowsLooksNobodyUpAgain() async throws {
            let (m, grace) = try await Self.sharing()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .managers) } == .landed)
            _ = try await Self.view(m)
            let file = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            let checked = try await m.phone.vault.checkGrantee(grace, for: file)
            try m.server.creatorSetsRoles([m.me.lowercased(): []])
            m.server.lock.withLock { m.server.manage.shareAnswer = (409, ["code": "stale", "message": "This changed since you last saw it."]) }
            let before = m.server.lock.withLock { m.server.manage.lookups.count }
            do {
                _ = try await m.phone.vault.share(file, to: checked, role: "viewer")
                Issue.record("shared")
            } catch { #expect(error.localizedDescription == familySharingRefused) }
            #expect(m.server.lock.withLock { m.server.manage.lookups.count } == before)
        }

        /* The top folder is in no folder to list: its own listing brings its number. Fails if the row held stays, and Try again never goes. */
        @Test func aTopFolderSharedByAnotherMemberMeanwhileIsStillShared() async throws {
            let (m, grace) = try await Self.sharing()
            defer { m.phone.done() }
            _ = try await m.phone.vault.children(of: m.family.rootId)
            let top = try #require(await m.phone.vault.item(m.family.rootId))
            let now = m.server.lock.withLock { () -> Int? in
                m.server.change(m.family.rootId) { _ in }
                return m.server.tree[m.family.rootId]?.changeSeq
            }
            #expect(now != top.node.changeSeq)
            _ = try await m.phone.vault.share(top, with: grace, role: "viewer")
            #expect(m.server.lock.withLock { m.server.manage.grantsNamed } == [top.node.changeSeq, now])
        }

        /*
         * Shared by somebody else once more between two pages of its own listing: the last page's number is the one held, and
         * goes. Fails if the first page's stands for the folder.
         */
        private final class Pages: @unchecked Sendable { var seen = 0; var last: Int? }

        @Test func aTopFolderSharedBetweenTwoPagesOfItsListingIsStillShared() async throws {
            let (m, grace) = try await Self.sharing()
            defer { m.phone.done() }
            // A second one in it, for a second page.
            _ = try await m.phone.vault.createFolder(in: m.family.rootId, name: "Trips")
            _ = try await m.phone.vault.children(of: m.family.rootId)
            let top = try #require(await m.phone.vault.item(m.family.rootId))
            let pages = Pages()
            let (server, root) = (m.server, m.family.rootId)
            server.lock.withLock {
                server.change(root) { _ in }
                server.childrenPage = 1
            }
            await m.phone.vault.listingPage {
                server.lock.withLock {
                    pages.seen += 1
                    if pages.seen == 1 { server.change(root) { _ in } }
                    pages.last = server.tree[root]?.changeSeq
                }
            }
            _ = try await m.phone.vault.share(top, with: grace, role: "viewer")
            await m.phone.vault.listingPage(nil)
            #expect(server.lock.withLock { pages.seen } == 2)
            #expect(server.lock.withLock { server.manage.grantsNamed } == [top.node.changeSeq, pages.last])
        }

        /*
         * A role change replaces the pair's entry in the same edit, and an end then leaves nothing of it, even when the
         * server serves the statement from before the role change. Fails if the old record stays listed, or a stale
         * statement keeps the current grant on the list.
         */
        @Test func aRoleChangeReplacesThePairAndAStaleStatementCantKeepItListed() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            _ = try await Self.view(m)
            let file = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            let grace = try await Self.grace(m)
            let key = "\(file.id)/\(grace.userId.lowercased())"
            func record(_ wire: [String: Any]) -> SharedWithMeView.Record {
                SharedWithMeView.Record(statement: wire["statement"] as! String, signature: wire["signature"] as! String,
                                        granterMlDsaPublicKey: wire["granterMlDsaPublicKey"] as! String)
            }
            _ = try await m.phone.vault.share(file, with: grace, role: "viewer")
            _ = try await m.phone.vault.share(file, with: grace, role: "editor")
            // Each named the file as it was shown, the second by the number the first one's answer gave.
            let seq = try #require(file.node.changeSeq)
            #expect(m.server.lock.withLock { m.server.manage.grantsNamed } == [seq, seq + 1])
            let history = m.server.lock.withLock { m.server.manage.recordHistory[key] ?? [] }
            #expect(history.count == 2)
            #expect(try await Self.listed(m) == [try shareRecordDigest(record: record(history[1]).signed)], "the old record stayed listed")

            // The server serves the pre-role-change statement for the live share: the end still takes the grant off.
            let served = try #require(try await m.phone.vault.shares(of: file).first)
            let stale = FamilyShareRow(id: served.id, workspaceId: m.family.workspaceId, nodeId: file.id, role: "editor", createdAt: served.createdAt, sharedBy: nil,
                                       grantee: .init(id: grace.userId, name: grace.name, email: grace.email), recordDigest: try shareRecordDigest(record: record(history[0]).signed),
                                       record: record(history[0]))
            try await m.phone.vault.endFamilyShare(stale)
            #expect(try await Self.listed(m).isEmpty)
            #expect(FamilySharesPending.shared(for: m.me).of(m.family.workspaceId).isEmpty)
        }

        /*
         * An item's key change that stopped after it started (route 25 still names it): a manager's device walks it to
         * its end from the server's node and target, then goes on with the items due. Fails if a running item key change
         * holds the folder back (nothing re-keyed), or is left unfinished.
         */
        @Test func anInterruptedItemKeyChangeIsResumedThenTheDueItemsGoOn() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.view(m)
            _ = try await m.phone.vault.children(of: m.family.rootId)
            let folder = try await m.phone.vault.createFolder(in: m.family.rootId, name: "Trips")
            let before = try #require(m.server.node(m.family.fileId)).keyEpoch
            m.server.lock.withLock {
                m.server.rotations.runs[m.family.fileId] = RotationStub.Run(id: UUID().uuidString.lowercased(), workspaceId: m.family.workspaceId,
                                                                             target: before + 1, applied: [])
                m.server.manage.due = [folder.id]
            }
            let view = try await Self.view(m)
            #expect(view.areas.first?.itemWalkTarget?.nodeId == m.family.fileId)
            let done = try await m.phone.sync.rekeyDueItems(view)
            #expect(!m.server.running(m.family.fileId))
            #expect(try #require(m.server.node(m.family.fileId)).keyEpoch == before + 1)
            #expect(done[m.family.workspaceId.lowercased()]?.count == 2)
            #expect(m.server.lock.withLock { m.server.manage.rotationStarts } == [folder.id])
        }

        /*
         * The folder's top folder left due (the server refuses an item key change of it): a manager's iOS device replaces
         * the folder's keys with the member list, a call on route 24 the family's chain accepts. Fails if nothing schedules
         * it (an iOS-only family keeps the old key for good).
         */
        @Test func aDueTopFolderIsReplacedWithTheMemberList() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let view = try await Self.view(m)
            let chain = m.server.lock.withLock { m.server.chain.count }
            m.server.lock.withLock {
                m.server.manage.due = [m.family.rootId]
                m.server.manage.startAnswers[m.family.rootId] = (403, ["code": "forbidden", "message": "Only with the member list."])
            }
            let done = try await FamilyManageTests.quickly { try await m.phone.sync.rekeyDueItems(view) }
            #expect(done[m.family.workspaceId.lowercased()] == [.top], "\(done)")
            #expect(m.server.lock.withLock { m.server.manage.areaRotationCalls }.count == 1)
            #expect(m.server.lock.withLock { m.server.chain.count } == chain + 1, "the Replace keys call didn't land")
        }

        /* A link of the file, as the rotation work route serves it to a walker: its sealed secret and its record. */
        static func workLink(_ m: Managed, _ link: LinkView) throws -> [String: Any] {
            let post = try #require(m.server.lock.withLock { m.server.manage.linkPosts }.first { $0["linkId"] as? String == link.id })
            return ["id": link.id, "hasPassword": false, "secretEnvelope": post["secretEnvelope"] ?? NSNull(), "kdfVersion": Int(linkKdfVersion()),
                    "record": post["record"] ?? NSNull()]
        }

        /* An item key change of the file running on the server, with the file's link served to the walk. */
        static func fileRunWithLink(_ m: Managed, _ link: LinkView) throws -> WalkTarget {
            let file = try #require(m.server.node(m.family.fileId))
            let served = try Self.workLink(m, link)
            m.server.lock.withLock {
                m.server.rotations.runs[file.id] = RotationStub.Run(id: UUID().uuidString.lowercased(), workspaceId: m.family.workspaceId,
                                                                     target: file.keyEpoch + 1, applied: [])
                m.server.rotations.workLinks[file.id] = [served]
            }
            return WalkTarget(workspaceId: m.family.workspaceId, rotationId: nil, nodeId: file.id, targetEpoch: file.keyEpoch + 1)
        }

        /*
         * A device that only walks moves its mark on: after a batch the server took, it keeps the mark the carry returns.
         * Fails if the walker's mark stays where it was (a later replay of an older list would pass it).
         */
        @Test func aWalkerKeepsTheMarkItsCarryReturnsAfterAConfirmedBatch() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, _, _) = try await Self.sharedFile(m)
            let marks = FamilySharesMarks.shared(for: m.me)
            try Self.forgetMarks(m)
            let carried = try await m.phone.vault.resumeItemRotation(try Self.fileRunWithLink(m, link))
            #expect(carried.carried == 1, "the listed link wasn't carried")
            #expect(try marks.read(m.family.workspaceId)?.seen.isEmpty == false, "the walker's mark didn't move")
        }

        /*
         * A share to somebody on version 3 keys, carried by a key change: sealed again in the one form the server takes
         * between the two (5045 bytes), which names the version of their keys. Fails if the walk drops that version, which
         * would end the share, or seals the older form, which the server refuses.
         */
        @Test func aWalkSealsAShareToSomebodyOnVersion3AgainInTheFormTheServerTakes() async throws {
            let (m, _) = try await Self.sharing()
            defer { m.phone.done() }
            let lena = try await onLargeStack { try IdentityV3Fixture().person("third") }
            m.server.lock.withLock { m.server.manage.people["lena@example.com"] = (lena, "Lena Lind") }
            _ = try await m.phone.vault.addContact(email: "lena@example.com")
            let pin = try #require(try await m.phone.vault.contacts().first { $0.userId.lowercased() == lena.userId.lowercased() })
            let file = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            _ = try await m.phone.vault.share(file, with: pin, role: "viewer")
            let post = try #require(m.server.sent("/api/drive/nodes/\(file.id)/shares").last)
            let served: [String: Any] = [
                "id": UUID().uuidString.lowercased(), "granteeUserId": lena.userId.lowercased(), "record": post["record"] ?? NSNull(),
                "grantee": try JSONSerialization.jsonObject(with: JSONEncoder().encode(IdentityV3Fixture().served("third"))),
            ]
            let epoch = try #require(m.server.node(file.id)).keyEpoch + 1
            m.server.lock.withLock {
                m.server.rotations.runs[file.id] = RotationStub.Run(id: UUID().uuidString.lowercased(), workspaceId: m.family.workspaceId, target: epoch, applied: [])
                m.server.rotations.workShares[file.id] = [served]
            }
            let target = WalkTarget(workspaceId: m.family.workspaceId, rotationId: nil, nodeId: file.id, targetEpoch: epoch)
            #expect(try await m.phone.vault.resumeItemRotation(target) == FamilyCarryTotals(carried: 1))
            let batch = try #require(m.server.sent("/api/drive/nodes/\(file.id)/rotation/nodes").last?["nodes"] as? [[String: Any]])
            let shares = try #require((batch.first { $0["id"] as? String == file.id }?["rotated"] as? [String: Any])?["shares"] as? [[String: Any]])
            #expect(try shares.map { try base64urlDecode(value: try #require($0["shareEnvelope"] as? String)).count } == [5045])
        }

        /*
         * This account upgraded, and the member list still names the keys it had: what it shares from a family folder, a share
         * or a link, is recorded and listed with those, so every member reads it as theirs, and with the new ones once the list
         * names them. Fails if it is signed with keys the list doesn't know: it would end with the next key change.
         */
        @Test func aShareMadeBeforeTheListNamesMyNewKeysIsSignedWithTheOldOnes() async throws {
            let (m, grace) = try await Self.sharing()
            defer { m.phone.done() }
            let own = try m.server.replaceOwnKeys(upgrading: true)
            let phone = try await m.family.phone(m.server, renewed: own)
            defer { phone.done() }
            func file() async throws -> Opened {
                guard case .accepted = await phone.sync.sync(m.summary) else { throw FamilyFailure(message: "not accepted") }
                return try #require(try await phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            }
            func signedAt(_ wire: Any?) throws -> UInt64 {
                try shareRecordParse(statement: try #require((wire as? [String: Any])?["statement"] as? String)).granterKeyVersion
            }
            func listed() async throws -> Int { try await phone.vault.checkList(m.family.workspaceId, read: try await phone.vault.readList(m.family.workspaceId)).count }
            let before = m.family.member.keys.keyVersion
            let shares = "/api/drive/nodes/\(m.family.fileId)/shares"
            _ = try await phone.vault.share(try await file(), with: grace, role: "viewer")
            _ = try await phone.vault.createLink(for: try await file(), password: nil, expiresAt: nil)
            #expect(try signedAt(m.server.sent(shares).last?["record"]) == before)
            #expect(try signedAt(m.server.lock.withLock { m.server.manage.linkPosts }.last?["record"]) == before)
            #expect(try await listed() == 2)
            #expect(try await FamilyManageTests.quickly { try await phone.sync.runDue(m.summary) }.changed)
            _ = try await phone.vault.share(try await file(), with: grace, role: "editor")
            #expect(try signedAt(m.server.sent(shares).last?["record"]) == own.keys.keyVersion)
            #expect(try await listed() == 2, "the link made before is still theirs")
        }

        /*
         * A listed link whose secret only a former key of its file opens (sealed by a phone that held a swapped key), in the
         * file's key change: the file opens by itself, and the link goes on under its new key. Fails if the link is sent as one
         * that can't be sealed again before what the server kept of the file was read: it ends for good, and nobody is told.
         */
        @Test func aLinkOnlyAKeptKeyOpensStandsAfterAKeyChange() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, _, _) = try await Self.sharedFile(m)
            let target = try Self.fileRunWithLink(m, link)
            let other = try randomBytes(length: 32)
            let shelf = KeptShelf()
            let (file, workspace) = (m.family.fileId, m.family.workspaceId)
            let epoch = try #require(m.server.node(file)).keyEpoch
            let sealed = try linkCreate(ctx: LinkContext(workspaceId: workspace, nodeId: file, keyEpoch: epoch, linkId: link.id), nodeKey: other, password: nil)
            try m.server.lock.withLock {
                m.server.rotations.workLinks[file]?[0]["secretEnvelope"] = sealed.secretEnvelope
                let row = try #require(m.server.tree[file])
                let parent = try #require(row.parentId)
                let swapped = try nodeWrap(ctx: NodeKeyContext(workspaceId: workspace, nodeId: file, parentId: parent, parentKeyEpoch: row.parentKeyEpoch, keyEpoch: row.keyEpoch),
                                           parentKey: try #require(m.server.keyOf(parent)), nodeKey: other)
                let before = row.placed(row.parentId, parentKeyEpoch: row.parentKeyEpoch, keyEnvelope: base64urlEncode(bytes: swapped), changeSeq: row.changeSeq ?? 1)
                shelf.keepKey(before, by: m.family.creator.userId, owner: false, seen: false, sameKey: false, above: KeptShelf.ancestors(of: file, in: m.server.tree))
            }
            m.server.keptRoute = { [unowned server = m.server] method, rest, _, query in
                guard method == "GET", rest == ["workspaces", workspace, "kept"] else { return nil }
                func asked(_ name: String) -> String? { query.first { $0.name == name }?.value }
                return server.lock.withLock { (200, (try? shelf.page(of: server.tree, after: asked("after"), item: asked("item"))) ?? [:]) }
            }
            #expect(try await m.phone.vault.resumeItemRotation(target) == FamilyCarryTotals(carried: 1))
            let batch = try #require(m.server.sent("/api/drive/nodes/\(file)/rotation/nodes").last?["nodes"] as? [[String: Any]])
            let rotated = try #require(batch.first { $0["id"] as? String == file }?["rotated"] as? [String: Any])
            #expect((rotated["unsealableLinks"] as? [Any])?.isEmpty == true)
            let secret = try #require((rotated["links"] as? [[String: Any]])?.first?["secretEnvelope"] as? String)
            let key = try #require(m.server.lock.withLock { m.server.keyOf(file) })
            #expect(throws: Never.self) {
                try linkSecretOpen(ctx: LinkContext(workspaceId: workspace, nodeId: file, keyEpoch: target.targetEpoch, linkId: link.id), nodeKey: key,
                                   envelope: try base64urlDecode(value: secret))
            }
            #expect(m.phone.vault.areaLedger.rotateDropAll(workspaceId: workspace) == 0)
        }

        /*
         * The same for a link that comes once every page of what is kept was read, on a file those pages open: the file's own page
         * has the link's key, and they don't. Fails if that page is read and its keys not tried: the link ends for good.
         */
        @Test func aLinkMadeOnceTheDriveWasReadStandsAfterAKeyChange() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, _, _) = try await Self.sharedFile(m)
            let target = try Self.fileRunWithLink(m, link)
            // A phone that never opened the file.
            let phone = try await m.family.phone(m.server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(m.summary) else { Issue.record("not accepted"); return }
            let (other, shelf) = (try randomBytes(length: 32), KeptShelf())
            let (file, workspace) = (m.family.fileId, m.family.workspaceId)
            let garbage = base64urlEncode(bytes: try randomBytes(length: 72))
            let (swapped, above, served) = try m.server.lock.withLock {
                let row = try #require(m.server.tree[file])
                let parent = try #require(row.parentId)
                let above = KeptShelf.ancestors(of: file, in: m.server.tree)
                let wrap = try nodeWrap(ctx: NodeKeyContext(workspaceId: workspace, nodeId: file, parentId: parent, parentKeyEpoch: row.parentKeyEpoch, keyEpoch: row.keyEpoch),
                                        parentKey: try #require(m.server.keyOf(parent)), nodeKey: other)
                var served = try #require(m.server.rotations.workLinks[file]?.first)
                served["secretEnvelope"] = try linkCreate(ctx: LinkContext(workspaceId: workspace, nodeId: file, keyEpoch: row.keyEpoch, linkId: link.id), nodeKey: other,
                                                          password: nil).secretEnvelope
                m.server.rotations.workLinks[file] = []
                shelf.keepKey(row, by: m.family.creator.userId, owner: false, seen: false, sameKey: false, above: above)
                m.server.change(file) { $0["keyEnvelope"] = garbage }
                return (row.placed(parent, parentKeyEpoch: row.parentKeyEpoch, keyEnvelope: base64urlEncode(bytes: wrap), changeSeq: row.changeSeq ?? 1), above, served)
            }
            m.server.keptRoute = { [unowned server = m.server] method, rest, _, query in
                guard method == "GET", rest == ["workspaces", workspace, "kept"] else { return nil }
                func asked(_ name: String) -> String? { query.first { $0.name == name }?.value }
                return server.lock.withLock {
                    let page = (try? shelf.page(of: server.tree, after: asked("after"), item: asked("item"))) ?? [:]
                    if asked("item") == nil, server.rotations.workLinks[file]?.isEmpty == true {
                        shelf.keepKey(swapped, by: m.family.creator.userId, owner: false, seen: false, sameKey: false, above: above)
                        server.rotations.workLinks[file] = [served]
                    }
                    return (200, page)
                }
            }
            #expect(try await phone.vault.resumeItemRotation(target) == FamilyCarryTotals(carried: 1))
            #expect(shelf.asked.suffix(2) == ["page:", "item:" + file])
        }

        /*
         * A list that doesn't read (damaged, or sealed under another key) doesn't stall the walk: its shares end with the
         * old key, and after the batch lands the list is written again, empty and signed here, over the version served.
         * Fails if the walk stops on it, carries a share it can't judge, or leaves the unreadable list in place.
         */
        @Test func anUnreadableListEndsItsSharesAndIsWrittenAgainEmpty() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, _, _) = try await Self.sharedFile(m)
            let held = try #require(m.server.document(m.family.workspaceId, "family-shares"))
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: held.version, envelope: try randomBytes(length: 120))
            let carried = try await m.phone.vault.resumeItemRotation(try Self.fileRunWithLink(m, link))
            #expect(carried.carried == 0 && carried.ended == 1)
            // The manager is told why, after the counts (Android's CarryTally words).
            #expect(FamilySharingWords.carried(carried) == ["0 shares kept.", "1 share ended.",
                                                            "This folder’s sharing couldn’t be checked, so some shares ended."])
            // Nothing of the link went to the server with the batch: it ended with the old key.
            let batch = try #require(m.server.sent("/api/drive/nodes/\(m.family.fileId)/rotation/nodes").last?["nodes"] as? [[String: Any]])
            let rotated = try #require(batch.first { $0["id"] as? String == m.family.fileId }?["rotated"] as? [String: Any])
            #expect((rotated["links"] as? [Any])?.isEmpty == true && (rotated["shares"] as? [Any])?.isEmpty == true)
            #expect(m.server.document(m.family.workspaceId, "family-shares")?.version == held.version + 1)
            #expect(try await Self.listed(m).isEmpty)
            #expect(!m.server.running(m.family.fileId))
        }

        /*
         * A share listed while a walk runs is judged by the list that names it: the list is read again for every batch.
         * Fails if a later batch is judged by the list read before it changed (the share ended as not listed).
         */
        @Test func aLinkListedMidWalkIsCarriedByTheLaterBatch() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, _, _, _) = try await Self.sharedFile(m)
            let trips = try await m.phone.vault.createFolder(in: m.family.rootId, name: "Trips")
            _ = try await m.phone.vault.children(of: trips.id)
            let inner = try await m.phone.vault.createFolder(in: trips.id, name: "Inner")
            let tripsRow = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == trips.id })
            let innerRow = try #require(try await m.phone.vault.children(of: trips.id).first { $0.id == inner.id })
            let tripsLink = try await m.phone.vault.createLink(for: tripsRow, password: nil, expiresAt: nil).link
            // Inner's link is made, but its list write fails: not listed when the walk begins.
            m.server.lock.withLock { m.server.manage.failDocumentPuts = 1 }
            await #expect(throws: FamilySharesUnlisted.self) { _ = try await m.phone.vault.createLink(for: innerRow, password: nil, expiresAt: nil) }
            let innerPost = try #require(m.server.lock.withLock { m.server.manage.linkPosts }.last)
            let innerLink = try #require(innerPost["linkId"] as? String)
            let innerWire = try #require(innerPost["record"] as? [String: Any])
            let innerRecord = SignedShareRecord(statement: innerWire["statement"] as! String, signature: innerWire["signature"] as! String,
                                                granterMlDsaPublicKey: innerWire["granterMlDsaPublicKey"] as! String)
            // The list with Inner's link on it, made now and served from between the walk's two batches.
            let read = try await m.phone.vault.readList(m.family.workspaceId)
            var entries = try await m.phone.vault.checkList(m.family.workspaceId, read: read)
            entries.append(FamilyListEntry(digest: try shareRecordDigest(record: innerRecord), nodeId: inner.id.lowercased(), grantee: try linkGrantee(linkId: innerLink)))
            let signed = try await m.phone.vault.signList(m.family.workspaceId, current: read, entries: entries)
            let sealed = try m.phone.vault.areaLedger.sealDocument(workspaceId: m.family.workspaceId, kind: "family-shares", version: UInt64(read.version + 1),
                                                                   json: signed.document)
            final class Once: @unchecked Sendable { var done = false }
            let once = Once()
            let server = m.server
            let workspace = m.family.workspaceId
            let version = read.version + 1
            let tripsNode = try #require(m.server.node(trips.id))
            // Read before the lock is taken (workLink takes it too; NSLock doesn't nest).
            let tripsServed = try Self.workLink(m, tripsLink)
            m.server.lock.withLock {
                server.rotations.runs[trips.id] = RotationStub.Run(id: UUID().uuidString.lowercased(), workspaceId: workspace, target: tripsNode.keyEpoch + 1, applied: [])
                server.rotations.rotationBatch = 1
                server.rotations.workLinks[trips.id] = [tripsServed]
                server.rotations.workLinks[inner.id] = [["id": innerLink, "hasPassword": false, "secretEnvelope": innerPost["secretEnvelope"] ?? NSNull(),
                                                         "kdfVersion": Int(linkKdfVersion()), "record": innerWire]]
                server.rotations.beforeRotationSend = { ids in
                    guard !once.done, ids.contains(trips.id) else { return }
                    once.done = true
                    server.storeDocument(workspace, "family-shares", version: version, envelope: sealed.envelope)
                }
            }
            let carried = try await m.phone.vault.resumeItemRotation(WalkTarget(workspaceId: workspace, rotationId: nil, nodeId: trips.id, targetEpoch: tripsNode.keyEpoch + 1))
            #expect(carried.carried == 2, "Inner's link, listed between the batches, was ended")
            #expect(carried.ended == 0)
        }

        /*
         * The list can't be read between two batches (the server is down): the walk stops there, to be tried again, and no
         * share is judged without it. The next walk carries what was left. Fails if it goes on without the list, or ends a
         * share or link.
         */
        @Test func aFailedListReadBetweenBatchesStopsTheWalkAndEndsNothing() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.sharedFile(m)
            let trips = try await m.phone.vault.createFolder(in: m.family.rootId, name: "Trips")
            _ = try await m.phone.vault.children(of: trips.id)
            let inner = try await m.phone.vault.createFolder(in: trips.id, name: "Inner")
            let tripsLink = try await m.phone.vault.createLink(for: try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == trips.id }),
                                                               password: nil, expiresAt: nil).link
            let innerLink = try await m.phone.vault.createLink(for: try #require(try await m.phone.vault.children(of: trips.id).first { $0.id == inner.id }),
                                                               password: nil, expiresAt: nil).link
            let before = try await Self.listed(m)
            let (tripsServed, innerServed) = (try Self.workLink(m, tripsLink), try Self.workLink(m, innerLink))
            let epoch = try #require(m.server.node(trips.id)).keyEpoch + 1
            let server = m.server
            m.server.lock.withLock {
                server.rotations.runs[trips.id] = RotationStub.Run(id: UUID().uuidString.lowercased(), workspaceId: m.family.workspaceId, target: epoch, applied: [])
                server.rotations.rotationBatch = 1
                server.rotations.workLinks = [trips.id: [tripsServed], inner.id: [innerServed]]
                server.rotations.beforeRotationSend = { ids in
                    if ids.contains(trips.id) { server.lock.withLock { server.manage.failDocumentGets = 1 } }
                }
            }
            let target = WalkTarget(workspaceId: m.family.workspaceId, rotationId: nil, nodeId: trips.id, targetEpoch: epoch)
            do {
                _ = try await m.phone.vault.resumeItemRotation(target)
                Issue.record("the walk went on")
            } catch {
                #expect(FamilySync.transient(error), "\(error)")
            }
            #expect(m.server.rotationBatches == [[trips.id]], "a batch was sent without the list")
            #expect(m.server.running(trips.id))
            #expect(try await Self.listed(m) == before)
            let carried = try await m.phone.vault.resumeItemRotation(target)
            #expect(carried == FamilyCarryTotals(carried: 1))
            #expect(!m.server.running(trips.id))
        }

        /*
         * The app stopped while the list write of an end is on its way: what is on disk as the write reaches the server is
         * all a relaunch has, and it owes the removal. Fails if the removal is kept only once the write has failed (a write
         * that never returns would leave the ended grant listed for good).
         */
        @Test func anEndOwesItsRemovalBeforeTheListWriteIsSent() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, link, _, _) = try await Self.sharedFile(m)
            final class Seen: @unchecked Sendable { var owed: [FamilyEnd]? }
            let seen = Seen()
            let (user, workspace) = (m.me, m.family.workspaceId)
            m.server.beforeDocumentPut = { seen.owed = FamilySharesPending.shared(for: user).of(workspace).ends }
            let row = FamilyShareRow(id: link.id, workspaceId: workspace, nodeId: file.id, createdAt: link.createdAt, sharedBy: nil, hasPassword: false)
            try await m.phone.vault.endFamilyShare(row)
            #expect(seen.owed == [FamilyEnd(FamilyGrant(nodeId: file.id, grantee: try linkGrantee(linkId: link.id)), addedAt: 1)])
            // This one did return: nothing is owed any more.
            #expect(FamilySharesPending.shared(for: user).of(workspace).isEmpty)
        }

        /* The family's file shared with Grace, as the sheet shows it and as the managers' list does. */
        static func sharedWithGrace(_ m: Managed) async throws -> (file: Opened, share: ShareView, row: FamilyShareRow) {
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            _ = try await Self.view(m)
            let file = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            _ = try await m.phone.vault.share(file, with: try await Self.grace(m), role: "viewer")
            let share = try #require(try await m.phone.vault.shares(of: file).first)
            #expect(try await Self.listed(m).count == 1)
            return (file, share, FamilyShareRow(id: share.id, workspaceId: m.family.workspaceId, nodeId: file.id, role: share.role, createdAt: share.createdAt, sharedBy: nil,
                                                grantee: .init(id: share.grantee.id, name: share.grantee.name, email: share.grantee.email)))
        }

        /*
         * An End that landed but whose answer was lost, pressed again: the server says it has ended, so the End is done, from
         * the share sheet and from the managers' list alike. The entry leaves the list and the item gets new keys. Fails if
         * the second press is said as an error (the ended grant stays listed, the item on keys it opened).
         */
        @Test(arguments: [false, true])
        func endingAgainAfterALostAnswerIsDone(fromTheManagersList: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, share, row) = try await Self.sharedWithGrace(m)
            func end() async throws {
                if fromTheManagersList { try await m.phone.vault.endFamilyShare(row) } else { try await m.phone.vault.revokeShare(share, for: file) }
            }
            m.server.lock.withLock { m.server.manage.loseEndAnswers = 1 }
            await #expect(throws: DriveAPIError.self) { try await end() }
            #expect(try await Self.listed(m).count == 1)
            #expect(m.server.lock.withLock { m.server.manage.rotationStarts }.isEmpty)
            try await end()
            #expect(try await Self.listed(m).isEmpty)
            #expect(m.server.lock.withLock { m.server.manage.rotationStarts } == [file.id])
            // The first press's look is the next family check's to pay.
            #expect(FamilySharesPending.shared(for: m.me).of(m.family.workspaceId).ends.isEmpty)
            Self.requestsOver(m)
            #expect(try await m.phone.vault.retryPendingRemovals(try await Self.view(m)) == false)
            #expect(FamilySharesPending.shared(for: m.me).of(m.family.workspaceId).isEmpty)
        }

        /*
         * The same loss with nobody pressing End again (the share is gone from every screen): the next family check takes the
         * entry off. Fails if a lost answer owes nothing, which leaves the ended grant listed for good.
         */
        @Test func aLostEndAnswerIsFinishedByTheNextFamilyCheck() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, _, row) = try await Self.sharedWithGrace(m)
            m.server.lock.withLock { m.server.manage.loseEndAnswers = 1 }
            await #expect(throws: DriveAPIError.self) { try await m.phone.vault.endFamilyShare(row) }
            Self.requestsOver(m)
            #expect(try await m.phone.vault.retryPendingRemovals(try await Self.view(m)) == false)
            #expect(try await Self.listed(m).isEmpty)
        }

        /* Every request this phone sent is over by now: what is owed for one is as old as that. */
        static func requestsOver(_ m: Managed) {
            m.phone.vault.sharesPending.pend(m.family.workspaceId) { owed in
                owed.looks = owed.looks.map { look in
                    var look = look
                    look.sent = look.sent.map { $0 - 300 }
                    return look
                }
            }
        }

        /*
         * An app stopped while a new role or an End is under way: what it kept by then is all there is. Once the request must be
         * over, the family's check takes off what it replaced or ended; not sooner, for a request may still land. Fails if the look
         * isn't on the disk before the request goes, or is paid while it may be under way.
         */
        @Test(arguments: [false, true])
        func anAppStoppedWhileItsRequestIsOutStillOwesTheLook(ends: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, _, row) = try await Self.sharedWithGrace(m)
            let (grace, pending, folder) = (try await Self.grace(m), m.phone.vault.sharesPending, m.family.workspaceId)
            let was = try await Self.listed(m)
            let kept = Mutex<FamilyOwed?>(nil)
            m.server.lock.withLock {
                m.server.manage.underWay = { kept.withLock { $0 = pending.of(folder) } }
                if ends { m.server.manage.loseEndAnswers = 1 }
                // The list can't be written by what comes after the answer.
                m.server.manage.failDocumentPuts = 100
            }
            if ends { _ = try? await m.phone.vault.endFamilyShare(row) } else { _ = try? await m.phone.vault.share(file, with: grace, role: "editor") }
            m.server.lock.withLock { m.server.manage.failDocumentPuts = 0 }
            let left = try #require(kept.withLock { $0 })
            #expect(left.looks.count == 1)
            pending.pend(folder) { $0 = left }
            let view = try await Self.view(m)
            _ = try await m.phone.vault.retryPendingRemovals(view)
            #expect(try await Self.listed(m) == was)
            #expect(pending.of(folder) == left)
            Self.requestsOver(m)
            #expect(try await m.phone.vault.retryPendingRemovals(view) == false)
            #expect(try await Self.listed(m).isEmpty)
            #expect(pending.of(folder).isEmpty)
        }

        /* A timeout, and a page of something in between, say nothing of the End: what it takes off is owed. Fails if either is taken for a refusal. */
        @Test(arguments: [(408, ["code": "limited", "message": "No."]), (400, [:]), (400, ["message": "Bad request"]), (403, [:]), (404, [:])] as [(Int, [String: String])])
        func anEndWithNoWordOfTheServersIsOwed(status: Int, body: [String: String]) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, _, row) = try await Self.sharedWithGrace(m)
            m.server.lock.withLock { m.server.manage.endRefusal = (status, body) }
            await #expect(throws: DriveAPIError.self) { try await m.phone.vault.endFamilyShare(row) }
            #expect(!FamilySharesPending.shared(for: m.me).of(m.family.workspaceId).ends.isEmpty)
        }

        /*
         * A family that ended is owed nothing more, by what answers late neither, and what refuses an older list of its folders
         * stays. One accepted here again is owed as any other. Fails if what was owed outlives the family, for a later list to
         * lose live shares by, or if nothing can be owed after a return.
         */
        @Test func aFamilyThatEndedIsOwedNothing() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (shared, share, _) = try await Self.sharedWithGrace(m)
            let (pending, folder) = (m.phone.vault.sharesPending, m.family.workspaceId)
            func owe() {
                pending.pend(folder) { owed in
                    let grant = FamilyGrant(nodeId: shared.id, grantee: share.grantee.id)
                    owed = FamilyOwed(ends: [FamilyEnd(grant)], looks: [FamilyLook(grant: grant)])
                }
                pending.start(shared.id, in: folder)
                pending.tell([shared.id], in: folder)
            }
            owe()
            #expect(pending.all().count == 4)
            m.server.lock.withLock { m.server.notMember = true }
            // What can't be let go of yet is the next check's, which finds the family's record still here.
            let file = pending.folder.appendingPathComponent("\(m.me.lowercased()).family-shares-pending.json").path
            try FileManager.default.setAttributes([.immutable: true], ofItemAtPath: file)
            let stopped = await m.phone.sync.sync(m.summary)
            try FileManager.default.setAttributes([.immutable: false], ofItemAtPath: file)
            #expect(stopped != .wiped)
            // Nor is one that can't be read now taken for one that owes nothing.
            try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: file)
            let unread = await m.phone.sync.sync(m.summary)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file)
            #expect(unread != .wiped)
            #expect(await m.phone.sync.sync(m.summary) == .wiped)
            #expect(pending.all().isEmpty)
            owe()
            #expect(pending.all().isEmpty)
            #expect(try FamilySharesMarks.shared(for: m.me).read(folder) != nil)
            m.server.lock.withLock { m.server.notMember = false }
            _ = try await Self.view(m)
            owe()
            #expect(pending.all().count == 4)
        }

        /* An End that never went out ended nothing. Fails if what stopped it here is taken for no answer of the server's. */
        @Test func anEndThatNeverWentOutOwesNothing() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, _, row) = try await Self.sharedWithGrace(m)
            let vault = m.phone.vault
            let sent = m.server.bodies.count
            await #expect(throws: (any Error).self) {
                try await Task {
                    withUnsafeCurrentTask { $0?.cancel() }
                    return try await vault.endFamilyShare(row)
                }.value
            }
            #expect(!m.server.bodies.dropFirst(sent).contains { $0.method == "DELETE" })
            #expect(FamilySharesPending.shared(for: m.me).of(m.family.workspaceId).isEmpty)
            #expect(try await Self.listed(m).count == 1)
        }

        /*
         * A refused End ended nothing: not found (no access, an id the server never had, an older server), forbidden, too
         * many requests, or shared again since (`conflict`: the share this phone shows is gone, its replacement live). The
         * server's words are what is said. Fails if any is taken for an ended share, or owes a removal (a live share would
         * leave the list, and end at the next key change).
         */
        @Test(arguments: [(404, "not-found"), (403, "forbidden"), (429, "limited"), (409, "conflict")])
        func aRefusedEndLeavesTheListAloneAndOwesNothing(status: Int, code: String) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, _, row) = try await Self.sharedWithGrace(m)
            let before = try await Self.listed(m)
            let writes = m.server.lock.withLock { () -> Int in
                m.server.manage.endRefusal = (status, ["code": code, "message": "Refused."])
                return m.server.manage.putKeyVersions.count
            }
            do {
                try await m.phone.vault.endFamilyShare(row)
                Issue.record("not refused")
            } catch {
                #expect(error is DriveAPIError)
                #expect(ErrorWords.say(error) == "Refused.")
            }
            #expect(FamilySharesPending.shared(for: m.me).of(m.family.workspaceId).isEmpty)
            #expect(try await m.phone.vault.retryPendingRemovals(try await Self.view(m)) == false)
            #expect(try await Self.listed(m) == before)
            #expect(m.server.lock.withLock { m.server.manage.putKeyVersions.count } == writes)
            #expect(m.server.lock.withLock { m.server.manage.rotationStarts }.isEmpty)
        }

        /* No answer, a timeout, a failing server and an answer that doesn't read may all have ended it. Fails if one owes nothing. */
        @Test func onlyAnEndWithNoDefiniteAnswerMayHaveLanded() {
            let unread = DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: ""))
            for error: Error in [DriveAPIError.transport("lost"), CancellationError(), unread, DriveAPIError.server(408, ""), DriveAPIError.server(500, ""), DriveAPIError.server(503, "")] {
                #expect(Vault.endMayHaveLanded(error), "\(error)")
            }
            for error: Error in [DriveAPIError.notFound(""), DriveAPIError.forbidden(""), DriveAPIError.held(""), DriveAPIError.notAuthenticated(), DriveAPIError.server(400, ""),
                                 DriveAPIError.server(429, ""), FamilyWriteError.notOpen] {
                #expect(!Vault.endMayHaveLanded(error), "\(error)")
            }
        }

        /* As a phone that never read this folder's list (`number` false: as one whose marks a build from before the number kept). */
        static func forgetMarks(_ m: Managed, number: Bool = true) throws {
            for kind in number ? ["family-shares", "family-shares-number"] : ["family-shares-number"] {
                let file = FamilySharesMarks.shared(for: m.me).folder.appendingPathComponent("\(m.me.lowercased()).\(kind).json")
                if FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
            }
        }

        /* The next list after `json` holding `entries`, as a member of the family signs and seals it now, at document version `version`. */
        static func nextList(_ m: Managed, after json: String?, _ entries: [FamilyListEntry], version: Int) async throws -> (json: String, envelope: Data) {
            let signed = try await m.phone.vault.signList(m.family.workspaceId, current: FamilySharesRead(version: 0, json: json), entries: entries)
            return (signed.document, try m.phone.vault.areaLedger.sealDocument(workspaceId: m.family.workspaceId, kind: "family-shares", version: UInt64(version),
                                                                              json: signed.document).envelope)
        }

        /* The row a device that just read `json` holds of it. */
        static func seen(_ m: Managed, _ json: String) async throws -> FamilySharesMark {
            try m.phone.vault.areaLedger.familySharesCheck(workspaceId: m.family.workspaceId, document: json, documentVersion: nil, rosters: try await m.phone.vault.servedRosters(of: m.family.workspaceId), mark: nil).mark
        }

        /*
         * Two items of the family folder, each with a link: `first` (this account's own) and `second`, made by Grace, who has left
         * the family since; the folder's key change of that removal runs, handing out one item at a time, `first` first. The
         * list before the removal holds both, and is no longer sealed or served: each test says what is.
         */
        struct Departed {
            let target: WalkTarget
            let first: FamilyListEntry
            let second: FamilyListEntry
            let list: String
        }

        /* Grace's device, before she is removed: the list this phone read (holding `first`), and her own link's entry. */
        struct GraceDevice {
            let ledger: AreaLedger
            let keys: IdentityKeys
            let read: FamilySharesRead
            let first: FamilyListEntry
            let second: FamilyListEntry
        }

        static func departed(_ m: Managed, secretOpens: Bool = true,
                             whileListed: ((_ envelope: Data, _ version: Int) async throws -> Void)? = nil,
                             beforeRemoval: ((GraceDevice) async throws -> Void)? = nil) async throws -> Departed {
            let f = m.family
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            m.server.put(f.docs)
            _ = try await Self.view(m)
            let (mine, hers) = f.docs.id < f.file.id ? (f.docs, f.file) : (f.file, f.docs)
            let herKey = hers.id == f.file.id ? f.fileKey : f.docsKey

            // Grace's own device: the family as her settings' pin vouches for it, and the folder opened with her grant.
            let (grace, rosters) = (m.grace, m.server.lock.withLock { m.server.chain })
            let chain = try m.server.lock.withLock { try m.server.creatorChain() }
            let head = chain.roster().rosterVersion
            let grant = try areaGrantSeal(
                workspaceKey: f.areaKey,
                ctx: AreaGrantContext(groupId: f.groupId, workspaceId: f.workspaceId, workspaceKeyVersion: 1, granteeUserId: grace.userId, granteeKeyVersion: grace.keys.keyVersion,
                                      granterUserId: f.creator.userId, rosterVersion: head, rosterDigest: chain.rosterDigest()),
                chain: chain, areaIdSeed: f.workspaceSeed, granteeKemPublicKey: try base64urlDecode(value: grace.keys.kemPublicKey!), granter: f.creator.keys)
            let link = try newId(kind: .link, scopeId: f.workspaceId).id
            let (firstKeys, signerKeys, hersNode) = (try f.firstKeys, try f.signerKeys, hers)
            let (record, graceLedger) = try await onLargeStack { () -> (SignedShareRecord, AreaLedger) in
                let ledger = AreaLedger()
                try ledger.openAccount(userId: grace.userId, signingPublicKey: try base64urlDecode(value: grace.keys.signingPublicKey), accountKey: grace.root)
                guard case .accepted(let hersChain) = try acceptRosters(groupId: f.groupId, firstKeys: firstKeys, anchor: .created, pins: [], rosters: rosters, successions: [],
                                                                        mlDsaKeys: signerKeys, me: grace.own, cache: nil) else { throw FamilyFailure(message: "Grace's chain didn't accept") }
                var settings = Settings()
                settings.setGroupPin(f.groupId, try pinAfter(pins: [], chain: hersChain, checkedAt: "2026-12-01T09:00:00.000Z"))
                let key = try settingsKeyCreate(userId: grace.userId, accountKey: grace.root)
                try ledger.useSettingsEnvelope(userId: grace.userId, keyEnvelope: key.envelope,
                                               settingsEnvelope: try settingsSeal(userId: grace.userId, settingsKey: key.key, settingsVersion: 1, json: try settings.json()))
                guard case .accepted = try ledger.acceptServed(me: grace.own, groupId: f.groupId, record: nil,
                                                               served: ServedChain(after: 0, firstKeys: firstKeys, rosters: rosters, successions: [], signerKeys: signerKeys),
                                                               guard: .absent, checkedAt: "2026-12-01T09:00:00.000Z") else { throw FamilyFailure(message: "Grace's device didn't accept") }
                _ = try ledger.openFamilyArea(
                    groupId: f.groupId,
                    area: ServedArea(workspaceId: f.workspaceId, idSeed: f.workspaceSeed, servedVersion: 1,
                                     grant: ServedAreaGrant(envelope: grant, workspaceKeyVersion: 1, granteeKeyVersion: grace.keys.keyVersion, granterUserId: f.creator.userId,
                                                            rosterVersion: head, rosterDigest: chain.rosterDigest(),
                                                            granterMlDsaPublicKey: try base64urlDecode(value: f.creator.keys.mlDsaPublicKey!),
                                                            granterHistory: SignerHistory(served: f.creator.served, links: []), holder: grace.envelope),
                                     selfGrant: nil),
                    accountKeyVersion: 1)
                _ = try ledger.openListedNode(workspaceId: f.workspaceId, node: try f.root.servedKey())
                _ = try ledger.openListedNode(workspaceId: f.workspaceId, node: try hersNode.servedKey())
                return (try ledger.familyShareRecord(workspaceId: f.workspaceId, nodeId: hersNode.id, grantee: .link(linkId: link), role: .viewer, granter: grace.keys),
                        ledger)
            }
            let made = try linkCreate(ctx: LinkContext(workspaceId: f.workspaceId, nodeId: hers.id, keyEpoch: hers.keyEpoch, linkId: link), nodeKey: herKey, password: nil)
            let hersServed: [String: Any] = ["id": link, "hasPassword": false, "secretEnvelope": secretOpens ? made.secretEnvelope : base64urlEncode(bytes: Data(repeating: 7, count: 92)),
                                             "kdfVersion": Int(linkKdfVersion()), "record": Vault.wire(record)]
            let myRow = try #require(try await m.phone.vault.children(of: f.rootId).first { $0.id == mine.id })
            let myLink = try await m.phone.vault.createLink(for: myRow, password: nil, expiresAt: nil).link
            let read = try await m.phone.vault.readList(f.workspaceId)
            let first = try #require(try await m.phone.vault.checkList(f.workspaceId, read: read).first)
            let second = FamilyListEntry(digest: try shareRecordDigest(record: record), nodeId: hers.id, grantee: try linkGrantee(linkId: link))
            let (list, sealed) = try await Self.nextList(m, after: read.json, [first, second], version: read.version + 1)
            try await whileListed?(sealed, read.version + 1)
            try await beforeRemoval?(GraceDevice(ledger: graceLedger, keys: grace.keys, read: read, first: first, second: second))

            // She is removed: the folder's keys change, and what is under the top folder waits for this walk.
            try m.server.replaceKeys(leaving: grace.userId)
            let myServed = try Self.workLink(m, myLink)
            m.server.lock.withLock {
                m.server.rotations.rotationBatch = 1
                m.server.rotations.workLinks = [mine.id: [myServed], hers.id: [hersServed]]
            }
            #expect(try await Self.view(m).members.allSatisfy { $0.userId != grace.userId })
            return Departed(target: WalkTarget(workspaceId: f.workspaceId, rotationId: nil, nodeId: f.rootId, targetEpoch: 100), first: first, second: second, list: list)
        }

        /*
         * Reading the same list twice never revives a departed person's ended share. This phone last saw the list without
         * Grace's link, never saw one from before she left, and is served one two versions on, signed by a member, that holds it
         * again: a list past a gap can't bring it back. Every batch is judged so, though the first one's answer moves this
         * phone's mark to that very list. Fails if a later batch is judged by the mark the first moved.
         */
        @Test func aDepartedPersonsEndedShareIsNotRevivedByReadingTheListTwice() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let d = try await Self.departed(m)
            let ended = try await Self.nextList(m, after: d.list, [d.first], version: 10)
            let between = try await Self.nextList(m, after: ended.json, [d.first], version: 11)
            let fork = try await Self.nextList(m, after: between.json, [d.first, d.second], version: 12)
            try Self.forgetMarks(m)
            try FamilySharesMarks.shared(for: m.me).write(m.family.workspaceId, try await Self.seen(m, ended.json), seen: true)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: 12, envelope: fork.envelope)
            let totals = try await m.phone.vault.walkFamilyFolder(d.target, progress: { _ in }, checkStop: {})
            #expect(m.server.rotationBatches == [[d.first.nodeId], [d.second.nodeId]])
            #expect(totals == FamilyCarryTotals(carried: 1, ended: 1), "Grace's ended link was sealed the new key")
        }

        /* Grace's device signs each of `lists` in turn over the list it read, and the server stores each at the next document number: the last, as signed. */
        @discardableResult
        static func graceWrites(_ m: Managed, _ grace: GraceDevice, _ lists: [[FamilyListEntry]]) async throws -> (json: String, number: UInt64) {
            let (workspace, rosters) = (m.family.workspaceId, try await m.phone.vault.servedRosters(of: m.family.workspaceId))
            var (json, number) = (grace.read.json, try #require(grace.read.number))
            for entries in lists {
                let (ledger, keys, current, at) = (grace.ledger, grace.keys, json, number)
                let (document, envelope) = try await onLargeStack { () -> (String, Data) in
                    let signed = try ledger.familySharesSign(workspaceId: workspace, current: current, documentVersion: at, rosters: rosters, entries: entries,
                                                             writer: keys, mark: nil)
                    return (signed.document, try ledger.sealDocument(workspaceId: workspace, kind: "family-shares", version: at + 1, json: signed.document).envelope)
                }
                m.server.storeDocument(workspace, "family-shares", version: Int(at + 1), envelope: envelope)
                (json, number) = (document, at + 1)
            }
            return (try #require(json), number)
        }

        /* The managers' list (GET /groups/:id/shares) serving the links the walk is served, each with its record, or refused. */
        static func serveLive(_ m: Managed, refused: Bool = false) {
            let workspace = m.family.workspaceId
            m.server.lock.withLock {
                guard !refused else {
                    m.server.manage.familyListing = (403, ["code": "forbidden", "message": "Only the family’s managers can see this."])
                    return
                }
                let links = (m.server.rotations.workLinks.flatMap { node, links in links.map { (node, $0) } } + m.server.manage.rootLinks.map { (m.family.rootId, $0) })
                    .map { node, link -> [String: Any] in
                        ["id": link["id"] ?? "", "workspaceId": workspace, "nodeId": node, "createdAt": "2026-12-01T10:00:00.000Z", "sharedBy": NSNull(),
                         "record": link["record"] ?? NSNull()]
                    }
                m.server.manage.familyListing = (200, ["shares": [Any](), "links": links])
            }
        }

        /* What this phone's repairs keep for its manager to be told, as a new process reads it: nobody listens here. */
        static func ending(_ m: Managed) -> [[String]] { FamilySharesPending.shared(for: m.me).ending.map(\.nodeIds) }

        /*
         * The next list after `json` holding `entries`, as another device of a member signs it (judged by no mark of this
         * phone's), sealed at document version `version`.
         */
        static func elsewhere(_ m: Managed, after json: String?, _ entries: [FamilyListEntry], version: Int) async throws -> (json: String, envelope: Data) {
            let vault = m.phone.vault
            let signed = try vault.areaLedger.familySharesSign(workspaceId: m.family.workspaceId, current: json, documentVersion: nil,
                                                                rosters: try await vault.servedRosters(of: m.family.workspaceId), entries: entries,
                                                                writer: try await vault.identityKeys(), mark: nil)
            return (signed.document, try vault.areaLedger.sealDocument(workspaceId: m.family.workspaceId, kind: "family-shares", version: UInt64(version),
                                                                       json: signed.document).envelope)
        }

        /* An entry for a share nobody made: a digest no record has, on an item of the folder. */
        static func phantom(_ m: Managed) throws -> FamilyListEntry {
            FamilyListEntry(digest: base64urlEncode(bytes: try randomBytes(length: 32)), nodeId: m.family.docs.id.lowercased(),
                            grantee: try linkGrantee(linkId: try newId(kind: .link, scopeId: m.family.workspaceId).id))
        }

        /*
         * The Bob case (#676). Grace, a member, shares twice while this manager's phone is away: two versions of the folder's list
         * it never sees. Then she is removed. The key change her removal starts finishes here: her list, past versions this phone
         * never saw by someone no longer in the family, is written again from what this phone saw and the server still serves, so
         * her unseen link ends, and the manager is told which. Fails if the walk stops on her list (until #676, for good), carries
         * her link, or says nothing of it.
         */
        @Test func aListWrittenBySomeoneRemovedPastWhatThisPhoneSawIsRepairedAndTheWalkFinishes() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            final class Last: @unchecked Sendable { var list: (json: String, number: UInt64)? }
            let last = Last()
            let d = try await Self.departed(m, beforeRemoval: { grace in
                last.list = try await Self.graceWrites(m, grace, [[grace.first, grace.second], [grace.first, grace.second]])
            })
            // Her removal sealed the folder's documents again under its new key, her list as it is, at the next number.
            let (json, number) = try #require(last.list)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: Int(number + 1),
                                   envelope: try m.phone.vault.areaLedger.sealDocument(workspaceId: m.family.workspaceId, kind: "family-shares",
                                                                                       version: number + 1, json: json).envelope)
            Self.serveLive(m)
            let totals = try await m.phone.vault.walkFamilyFolder(d.target, progress: { _ in }, checkStop: {})
            #expect(totals == FamilyCarryTotals(carried: 1, ended: 1), "her unseen link was carried, or the walk ended mine: \(totals)")
            #expect(try await Self.listed(m) == [d.first.digest])
            // Kept for whenever the app is there to say it, and said once.
            #expect(Self.ending(m) == [[d.second.nodeId.lowercased()]])
            let shares = try #require(m.phone.vault.sharesEnding.first)
            #expect(shares.workspaceId == m.family.workspaceId.lowercased())
            #expect(m.phone.vault.toldSharesEnding(shares))
            #expect(!m.phone.vault.toldSharesEnding(shares), "said twice")
            #expect(Self.ending(m).isEmpty)
        }

        /*
         * Another list at the version this phone saw, stored after it: no older copy (its document's number is higher) but a list
         * written out of turn. This manager's phone writes the next version from what it saw (the link it listed stays, an entry
         * it never saw goes), and the walk carries the link. Fails if the walk waits, or stops, on that list.
         */
        @Test func anotherListAtTheVersionSeenIsRepairedAndTheWalkCarriesWhatItSaw() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, digest, _) = try await Self.sharedFile(m)
            let read = try await m.phone.vault.readList(m.family.workspaceId)
            // Any read keeps the number of the document it read with its rows, an edit's and a family check's alike.
            try Self.forgetMarks(m)
            let seen = try await m.phone.vault.checkList(m.family.workspaceId, read: read)
            #expect(try FamilySharesMarks.shared(for: m.me).read(m.family.workspaceId)?.documentVersion == read.number)
            try Self.forgetMarks(m)
            try await m.phone.vault.keepSeen(m.family.workspaceId, try #require(try await m.phone.vault.checkedMark(m.family.workspaceId)))
            #expect(try FamilySharesMarks.shared(for: m.me).read(m.family.workspaceId)?.documentVersion == read.number)
            let rival = try await Self.elsewhere(m, after: nil, seen + [try Self.phantom(m)], version: read.version + 1)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: read.version + 1, envelope: rival.envelope)
            let target = try Self.fileRunWithLink(m, link)
            Self.serveLive(m)
            #expect(try await m.phone.vault.resumeItemRotation(target) == FamilyCarryTotals(carried: 1))
            #expect(try await Self.listed(m) == [digest])
            #expect(m.server.document(m.family.workspaceId, "family-shares")?.version == read.version + 2)
            // Nothing live was left off: the manager is told nothing.
            #expect(Self.ending(m).isEmpty)
        }

        /* This phone at a list another device wrote out of turn, over the shared file's: what it saw, and the walk that needs it. */
        static func atARival(_ m: Managed, _ link: LinkView) async throws -> (read: FamilySharesRead, target: WalkTarget) {
            let read = try await m.phone.vault.readList(m.family.workspaceId)
            let seen = try await m.phone.vault.checkList(m.family.workspaceId, read: read)
            let rival = try await Self.elsewhere(m, after: nil, seen + [try Self.phantom(m)], version: read.version + 1)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: read.version + 1, envelope: rival.envelope)
            let target = try Self.fileRunWithLink(m, link)
            Self.serveLive(m)
            return (read, target)
        }

        /*
         * The managers' list with something missing is no answer: nothing is repaired by it, the shared item waits, and the list
         * stays as it was. Fails if a list left out, or a row without its record, reads as "none shared": the repaired list
         * would drop the live link and the key change would end it.
         */
        @Test(arguments: ["nothing", "no links", "no record", "no item"])
        func aManagersListWithSomethingMissingRepairsNothing(missing: String) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, _, _) = try await Self.sharedFile(m)
            let (read, target) = try await Self.atARival(m, link)
            try m.server.lock.withLock {
                var listing = try #require(m.server.manage.familyListing?.1 as? [String: Any])
                var links = try #require(listing["links"] as? [[String: Any]])
                switch missing {
                case "nothing": listing = [:]
                case "no links": listing["links"] = nil
                case "no record": links[0]["record"] = nil; listing["links"] = links
                default: links[0]["nodeId"] = nil; listing["links"] = links
                }
                m.server.manage.familyListing = (200, listing)
            }
            await #expect(throws: WalkStopped.listWaits) { _ = try await m.phone.vault.resumeItemRotation(target) }
            #expect(m.server.document(m.family.workspaceId, "family-shares")?.version == read.version + 1, "a list was signed by it")
            #expect(m.server.running(m.family.fileId))
            #expect(Self.ending(m).isEmpty)
        }

        /*
         * What this device still owes the list, kept but unreadable, is not "nothing owed": no list is signed without it, and
         * the shared item waits. Fails if the repair goes on: a share ended here, still served as live, would stay listed.
         */
        @Test func removalsOwedThatDoNotReadSignNoList() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, _, _) = try await Self.sharedFile(m)
            let (read, target) = try await Self.atARival(m, link)
            let pending = FamilySharesPending.shared(for: m.me)
            let file = pending.folder.appendingPathComponent("\(m.me.lowercased()).family-shares-pending.json")
            try Data("{".utf8).write(to: file)
            await #expect(throws: WalkStopped.listWaits) { _ = try await m.phone.vault.resumeItemRotation(target) }
            #expect(m.server.document(m.family.workspaceId, "family-shares")?.version == read.version + 1, "a list was signed without it")
            #expect(m.server.running(m.family.fileId))
            try FileManager.default.removeItem(at: file)
            #expect(try await m.phone.vault.resumeItemRotation(target) == FamilyCarryTotals(carried: 1))
        }

        /*
         * An answer for the folder's list without the list in it is no answer, on a phone that never saw one too: the walk stops
         * with nothing sent, a new share isn't signed over it, and Replace keys isn't built without the list. Fails if it reads
         * as "none yet": the link would end as listed nowhere.
         */
        @Test func anAnswerWithoutTheListEndsNothing() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, digest, _) = try await Self.sharedFile(m)
            let target = try Self.fileRunWithLink(m, link)
            try Self.forgetMarks(m)
            m.server.lock.withLock { m.server.manage.documentAnswer = [String: Any]() }
            await #expect(throws: (any Error).self) { _ = try await m.phone.vault.resumeItemRotation(target) }
            #expect(m.server.rotationBatches.isEmpty)
            await #expect(throws: (any Error).self) { _ = try await m.phone.vault.readList(m.family.workspaceId) }
            await #expect(throws: (any Error).self) { _ = try await m.phone.sync.areaRotation(m.family.groupId, workspaceId: m.family.workspaceId) }
            m.server.lock.withLock { m.server.manage.documentAnswer = nil }
            #expect(try await m.phone.vault.resumeItemRotation(target) == FamilyCarryTotals(carried: 1))
            #expect(try await Self.listed(m) == [digest])
        }

        /*
         * A phone that took a list at a version no list could have (from before those were refused) repairs the folder's list and
         * finishes the key change with it. Fails if the walk goes on judging by the row the repair let go of, which refuses
         * every list written since.
         */
        @Test func aPhoneThatTookAListOutOfReachFinishesTheWalkItRepairsIn() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, digest, _) = try await Self.sharedFile(m)
            let held = try #require(try Self.newestSeen(m))
            try Self.forgetMarks(m)
            try FamilySharesMarks.shared(for: m.me).write(m.family.workspaceId, FamilySharesMark(
                seen: [SeenList(rosterVersion: held.rosterVersion, listVersion: 1 << 52 - 1, digest: held.digest, records: [digest])], documentVersion: nil), seen: true)
            let target = try Self.fileRunWithLink(m, link)
            Self.serveLive(m)
            #expect(try await m.phone.vault.resumeItemRotation(target) == FamilyCarryTotals(carried: 1))
            #expect(try await Self.listed(m) == [digest])
            #expect(Self.ending(m).isEmpty)
        }

        /*
         * A key change met while the list is repaired is this phone's to catch up with: a share made then is listed after one
         * family check, and a walk waits, saying it finishes here. Fails if the repair swallows it: the share is left off the
         * list with nothing tried again, and the walk says it is another device's.
         */
        @Test func aKeyChangeMetWhileRepairingIsCaughtUpWith() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, link, digest, _) = try await Self.sharedFile(m)
            let (_, target) = try await Self.atARival(m, link)
            // At every page of the walk: one met once is made up for on the next.
            m.server.lock.withLock { m.server.manage.keyChangedPuts = 99 }
            await #expect(throws: WalkStopped.listWaitsHere) { _ = try await m.phone.vault.resumeItemRotation(target) }
            m.server.lock.withLock { m.server.manage.keyChangedPuts = 1 }
            // Throws when the new link couldn't be put on the list.
            _ = try await m.phone.vault.createLink(for: file, password: nil, expiresAt: nil)
            #expect(try await Self.listed(m).count == 2)
            #expect(try await Self.listed(m).contains(digest))
        }

        /*
         * The check with the app closed over a list that waits for a manager: a wait, no failure. The pass is done, for the
         * hourly check to ask again. Fails if it asks to come back at once, and again, for as long as no manager's device is on.
         */
        @Test func aBackgroundPassTakesAWaitingListForAWaitNotAFailure() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.sharedFile(m)
            let root = try #require(await m.phone.vault.familyFolder(m.family.rootId, in: m.family.workspaceId))
            let rootLink = try await m.phone.vault.createLink(for: root, password: nil, expiresAt: nil).link
            let read = try await m.phone.vault.readList(m.family.workspaceId)
            let seen = try await m.phone.vault.checkList(m.family.workspaceId, read: read)
            try m.server.replaceKeys()
            _ = try await Self.view(m)
            let rival = try await Self.elsewhere(m, after: nil, seen + [try Self.phantom(m)], version: read.version + 1)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: read.version + 1, envelope: rival.envelope)
            let served = try Self.workLink(m, rootLink)
            m.server.lock.withLock { m.server.rotations.workLinks = [m.family.fileId: [served]] }
            Self.serveLive(m, refused: true)
            #expect(await m.phone.sync.backgroundPass(current: { true }, checkStop: {}) == .done)
            #expect(m.server.running(m.family.rootId), "nothing waited: the pass proved nothing")
        }

        /*
         * This phone's mark kept on disk but unreadable never keeps a folder on its old keys. With only the document's number
         * unreadable the rows still judge, and the top folder's link is kept; with the rows unreadable the change lands and the
         * link ends. Fails if Replace keys stops, or takes the mark for none.
         */
        @Test(arguments: [false, true])
        func replaceKeysLandsOverAMarkThatDoesNotRead(rows: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.sharedFile(m)
            let root = try #require(await m.phone.vault.familyFolder(m.family.rootId, in: m.family.workspaceId))
            let rootLink = try await m.phone.vault.createLink(for: root, password: nil, expiresAt: nil).link
            try await m.phone.vault.keepSeen(m.family.workspaceId, try #require(try await m.phone.vault.checkedMark(m.family.workspaceId)))
            let marks = FamilySharesMarks.shared(for: m.me)
            try Data("{".utf8).write(to: marks.folder.appendingPathComponent("\(m.me.lowercased()).family-shares\(rows ? "" : "-number").json"))
            let rootServed = try Self.workLink(m, rootLink)
            m.server.lock.withLock { m.server.manage.rootLinks = [rootServed] }
            Self.serveLive(m)
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.replaceKeys(m.summary, workspaceId: m.family.workspaceId) } == .landed)
            let call = try #require(m.server.lock.withLock { m.server.manage.areaRotationCalls }.last)
            #expect(String(decoding: call, as: UTF8.self).contains("\"linkEnvelope\"") == !rows)
        }

        /*
         * A folder that never shared has no list to check, so a family check asks for none of the family's member lists over it.
         * Fails if every check of every family downloads them all again.
         */
        @Test func aCheckOfAFolderThatNeverSharedAsksForNoMemberLists() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.view(m)
            let before = m.server.traffic.count
            #expect(try await m.phone.vault.checkedMark(m.family.workspaceId) == nil)
            #expect(m.server.traffic.dropFirst(before).allSatisfy { !$0.url.contains("/rosters") })
        }

        /*
         * The same list where the server refuses this device the managers' list (a member's): nothing can be written again here,
         * so the items with a share or link wait, and everything else gets its new keys. The walk ends as a wait, not a failure,
         * and ends nothing. Fails if the whole walk stops, a shared item is re-keyed or its link ended, or it says so as a share
         * it couldn't check.
         */
        @Test func whileTheListWaitsForAManagerOnlyTheSharedItemsWait() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.sharedFile(m)
            let trips = try await m.phone.vault.createFolder(in: m.family.rootId, name: "Trips")
            _ = try await m.phone.vault.children(of: trips.id)
            let inner = try await m.phone.vault.createFolder(in: trips.id, name: "Inner")
            let plain = try await m.phone.vault.createFolder(in: trips.id, name: "Plain")
            let innerLink = try await m.phone.vault.createLink(for: try #require(try await m.phone.vault.children(of: trips.id).first { $0.id == inner.id }),
                                                               password: nil, expiresAt: nil).link
            let read = try await m.phone.vault.readList(m.family.workspaceId)
            // This phone's own writes keep the number they were stored at: else a list written out of turn next would pass for an older copy.
            #expect(try FamilySharesMarks.shared(for: m.me).read(m.family.workspaceId)?.documentVersion == UInt64(read.version))
            let seen = try await m.phone.vault.checkList(m.family.workspaceId, read: read)
            // Another list at the version seen: over another first version, so it names another as the one before it.
            let other = try await Self.elsewhere(m, after: nil, [try Self.phantom(m)], version: read.version + 1)
            let rival = try await Self.elsewhere(m, after: other.json, seen, version: read.version + 1)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: read.version + 1, envelope: rival.envelope)
            let innerServed = try Self.workLink(m, innerLink)
            let epoch = try #require(m.server.node(trips.id)).keyEpoch + 1
            m.server.lock.withLock {
                m.server.rotations.runs[trips.id] = RotationStub.Run(id: UUID().uuidString.lowercased(), workspaceId: m.family.workspaceId, target: epoch, applied: [])
                m.server.rotations.rotationBatch = 1
                m.server.rotations.workLinks = [inner.id: [innerServed]]
            }
            Self.serveLive(m, refused: true)
            let target = WalkTarget(workspaceId: m.family.workspaceId, rotationId: nil, nodeId: trips.id, targetEpoch: epoch)
            do {
                _ = try await m.phone.vault.resumeItemRotation(target)
                Issue.record("the walk finished without the list")
            } catch let stopped as WalkStopped {
                #expect(stopped == .listWaits)
                #expect(stopped.message == "A manager’s device needs to update this folder’s sharing first. Until then it can’t be shared, or a share ended, from here.")
            }
            #expect(Set(m.server.rotationBatches.flatMap { $0 }) == [trips.id, plain.id], "\(m.server.rotationBatches)")
            #expect(m.server.running(trips.id))
            #expect(m.server.document(m.family.workspaceId, "family-shares")?.version == read.version + 1, "a member wrote the list")
        }

        /*
         * A manager's phone whose every repair loses to someone else's write, itself out of turn: three repairs a read and no
         * more, then the shared item waits, said as this device's to finish. Fails if one person writing without end keeps the
         * walk repairing without end, or the wait is said as another device's.
         */
        @Test func aManagersPhoneWhoseRepairsKeepLosingWaitsAfterThree() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, _, _) = try await Self.sharedFile(m)
            let workspace = m.family.workspaceId
            let read = try await m.phone.vault.readList(workspace)
            let seen = try await m.phone.vault.checkList(workspace, read: read)
            var rivals: [Data] = []
            for next in 1 ... 40 { rivals.append(try await Self.elsewhere(m, after: nil, seen + [try Self.phantom(m)], version: read.version + next).envelope) }
            final class Writer: @unchecked Sendable {
                let (server, rivals, workspace, base): (FamilyServer, [Data], String, Int)
                var puts = 0
                init(_ server: FamilyServer, _ rivals: [Data], _ workspace: String, _ base: Int) { (self.server, self.rivals, self.workspace, self.base) = (server, rivals, workspace, base) }
                func write() {
                    guard puts + 1 < rivals.count else { return }
                    puts += 1
                    server.storeDocument(workspace, "family-shares", version: base + 1 + puts, envelope: rivals[puts])
                    server.beforeDocumentPut = { [self] in write() }
                }
            }
            m.server.storeDocument(workspace, "family-shares", version: read.version + 1, envelope: rivals[0])
            let writer = Writer(m.server, rivals, workspace, read.version)
            m.server.beforeDocumentPut = { writer.write() }
            let target = try Self.fileRunWithLink(m, link)
            Self.serveLive(m)
            do {
                _ = try await m.phone.vault.resumeItemRotation(target)
                Issue.record("the walk finished without the list")
            } catch let stopped as WalkStopped {
                #expect(stopped == .listWaitsHere && stopped.waiting)
                #expect(stopped.message == "HushOS tries again by itself.")
            }
            #expect(writer.puts == 3 * m.server.lock.withLock { m.server.rotations.workRequests })
            #expect(m.server.running(m.family.fileId))
        }

        /*
         * The list is read again for every page while the walk waits: once another device wrote one that follows, the items that
         * waited take their new keys in the same walk, their links with them. Fails if an item that waited once is passed over
         * for the rest of the walk.
         */
        @Test func aListWrittenAgainWhileTheWalkWaitsLetsItFinish() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, _, _) = try await Self.sharedFile(m)
            let workspace = m.family.workspaceId
            let read = try await m.phone.vault.readList(workspace)
            let seen = try await m.phone.vault.checkList(workspace, read: read)
            let rival = try await Self.elsewhere(m, after: nil, seen + [try Self.phantom(m)], version: read.version + 1)
            m.server.storeDocument(workspace, "family-shares", version: read.version + 1, envelope: rival.envelope)
            let again = try await Self.elsewhere(m, after: read.json, seen, version: read.version + 2)
            let target = try Self.fileRunWithLink(m, link)
            Self.serveLive(m, refused: true)
            m.server.lock.withLock {
                m.server.rotations.beforeWork = { [server = m.server] request in
                    if request == 2 { server.storeDocument(workspace, "family-shares", version: read.version + 2, envelope: again.envelope) }
                }
            }
            #expect(try await m.phone.vault.resumeItemRotation(target) == FamilyCarryTotals(carried: 1))
        }

        /*
         * What is below a folder that waits for the list waits with it, on its page of the work or a later one, and counts as
         * nothing else: here a file moved into the waiting folder once it had its new keys, which the core would refuse as added
         * under a key the change replaces. The rest of the folder gets its keys, and the walk ends as the wait alone. Fails if the
         * file below is tried (the walk then ends as stuck on an item only a manager can delete, an attempt counted).
         */
        @Test(arguments: [nil, 1])
        func whatIsBelowAWaitingFolderWaitsWithItAndIsNeverCountedAsStuck(page: Int?) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.sharedFile(m)
            let (workspace, root) = (m.family.workspaceId, m.family.rootId)
            let inner = try await m.phone.vault.createFolder(in: root, name: "Inner")
            let below = try await m.phone.vault.createFolder(in: inner.id, name: "Below")
            let plain = try await m.phone.vault.createFolder(in: root, name: "Plain")
            let innerLink = try await m.phone.vault.createLink(for: try #require(try await m.phone.vault.children(of: root).first { $0.id == inner.id }),
                                                               password: nil, expiresAt: nil).link
            let read = try await m.phone.vault.readList(workspace)
            let seen = try await m.phone.vault.checkList(workspace, read: read)
            try m.server.replaceKeys()
            _ = try await Self.view(m)
            // At the change's target already, under the waiting folder's key from before it.
            try m.server.lock.withLock {
                let (row, key, innerKey) = (try #require(m.server.tree[below.id]), try #require(m.server.keyOf(below.id)), try #require(m.server.keyOf(inner.id)))
                let wrapped = try nodeWrap(ctx: NodeKeyContext(workspaceId: workspace, nodeId: below.id, parentId: inner.id, parentKeyEpoch: row.parentKeyEpoch, keyEpoch: 100),
                                           parentKey: innerKey, nodeKey: key)
                m.server.change(below.id) { json in
                    json["keyEnvelope"] = base64urlEncode(bytes: wrapped)
                    json["keyEpoch"] = 100
                }
            }
            let rival = try await Self.elsewhere(m, after: nil, seen + [try Self.phantom(m)], version: read.version + 1)
            m.server.storeDocument(workspace, "family-shares", version: read.version + 1, envelope: rival.envelope)
            let innerServed = try Self.workLink(m, innerLink)
            m.server.lock.withLock {
                m.server.rotations.rotationBatch = page
                m.server.rotations.workLinks = [inner.id: [innerServed]]
            }
            Self.serveLive(m, refused: true)
            let target = WalkTarget(workspaceId: workspace, rotationId: nil, nodeId: root, targetEpoch: 100)
            await #expect(throws: WalkStopped.listWaits) { _ = try await m.phone.vault.walkFamilyFolder(target, progress: { _ in }, checkStop: {}) }
            let applied = m.server.applied(in: root)
            #expect(applied.contains(plain.id) && applied.contains(m.family.fileId), "the rest waited too")
            #expect(applied.isDisjoint(with: [inner.id, below.id]))
            #expect(m.server.running(root))
        }

        /*
         * An item with a link that waits for the folder's list, in a folder the server takes only from a newer version of the app: the
         * walk ends as the wait, so that it is walked again once the list stands. Fails if it ends as one only an update finishes,
         * which is left alone until then, the item with it.
         */
        @Test func theWaitForTheListIsSaidBeforeAnUpdate() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.sharedFile(m)
            let (workspace, root) = (m.family.workspaceId, m.family.rootId)
            let later = try await m.phone.vault.createFolder(in: root, name: "Later")
            let inner = try await m.phone.vault.createFolder(in: later.id, name: "Inner")
            let link = try await m.phone.vault.createLink(for: try #require(try await m.phone.vault.children(of: later.id, in: workspace).first { $0.id == inner.id }),
                                                          password: nil, expiresAt: nil).link
            let read = try await m.phone.vault.readList(workspace)
            let seen = try await m.phone.vault.checkList(workspace, read: read)
            try m.server.replaceKeys()
            _ = try await Self.view(m)
            let rival = try await Self.elsewhere(m, after: nil, seen + [try Self.phantom(m)], version: read.version + 1)
            m.server.storeDocument(workspace, "family-shares", version: read.version + 1, envelope: rival.envelope)
            let served = try Self.workLink(m, link)
            m.server.lock.withLock {
                m.server.rotations.workLinks = [inner.id: [served]]
                m.server.rotations.untaken = [later.id]
            }
            Self.serveLive(m, refused: true)
            let target = WalkTarget(workspaceId: workspace, rotationId: nil, nodeId: root, targetEpoch: 100)
            await #expect(throws: WalkStopped.listWaits) { _ = try await m.phone.vault.walkFamilyFolder(target, progress: { _ in }, checkStop: {}) }
        }

        /*
         * A share this phone ended and whose removal from the list it still owes stays off the list it writes again, and the
         * manager isn't told it ends: they ended it. Fails if the repair keeps it listed, or says it will end.
         */
        @Test func aRemovalThisPhoneStillOwesStaysOffTheRepairedListUnsaid() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, link, _, _) = try await Self.sharedFile(m)
            let read = try await m.phone.vault.readList(m.family.workspaceId)
            let seen = try await m.phone.vault.checkList(m.family.workspaceId, read: read)
            m.phone.vault.sharesPending.owe([FamilyEnd(FamilyGrant(nodeId: file.id, grantee: try linkGrantee(linkId: link.id)))], in: m.family.workspaceId)
            let rival = try await Self.elsewhere(m, after: nil, seen + [try Self.phantom(m)], version: read.version + 1)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: read.version + 1, envelope: rival.envelope)
            let target = try Self.fileRunWithLink(m, link)
            Self.serveLive(m)
            #expect(try await m.phone.vault.resumeItemRotation(target) == FamilyCarryTotals(ended: 1))
            #expect(try await Self.listed(m).isEmpty)
            #expect(Self.ending(m).isEmpty)
            #expect(m.phone.vault.sharesPending.of(m.family.workspaceId).isEmpty, "still owed once stored without it")
        }

        /*
         * The repair is stored and its answer lost: what is owed goes by the record it took off, so one listed for the same pair
         * later, elsewhere, stays at the next check. Fails if it is still owed open, and takes the later one off.
         */
        @Test func whatIsOwedGoesByItsRecordWhereTheAnswerToARepairWasLost() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, link, _, _) = try await Self.sharedFile(m)
            let grant = FamilyGrant(nodeId: file.id, grantee: try linkGrantee(linkId: link.id))
            let (read, _) = try await Self.atARival(m, link)
            let vault = m.phone.vault
            vault.sharesPending.owe([FamilyEnd(grant)], in: m.family.workspaceId)
            m.server.lock.withLock { m.server.manage.losePutAnswers = 1 }
            _ = try? await FamilySharesList.update(m.family.workspaceId, on: vault, change: FamilyListChange())
            #expect(m.server.document(m.family.workspaceId, "family-shares")?.version == read.version + 2, "not stored")
            #expect(try await Self.listed(m).isEmpty)
            // Listed for the same pair by another device since.
            let now = try await vault.readList(m.family.workspaceId)
            let phantom = try Self.phantom(m)
            let since = FamilyListEntry(digest: phantom.digest, nodeId: grant.nodeId, grantee: grant.grantee)
            let next = try await Self.elsewhere(m, after: now.json, [since], version: now.version + 1)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: now.version + 1, envelope: next.envelope)
            #expect(try await vault.retryPendingRemovals(try await Self.view(m)) == false)
            #expect(try await Self.listed(m) == [since.digest])
        }

        /*
         * A repair is sent only once what it takes off is kept by its record: with no room for that none is, until there is.
         * Fails if the list is written all the same.
         */
        @Test func aRepairWaitsUntilWhatItTakesOffIsKept() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, link, _, _) = try await Self.sharedFile(m)
            _ = try await Self.atARival(m, link)
            let (vault, workspace) = (m.phone.vault, m.family.workspaceId)
            let pending = vault.sharesPending
            pending.owe([FamilyEnd(FamilyGrant(nodeId: file.id, grantee: try linkGrantee(linkId: link.id)))], in: workspace)
            let read = try await vault.readList(workspace)
            let kept = pending.folder.appendingPathComponent("\(pending.userId.lowercased()).family-shares-pending.json").path
            try FileManager.default.setAttributes([.immutable: true], ofItemAtPath: kept)
            defer { try? FileManager.default.setAttributes([.immutable: false], ofItemAtPath: kept) }
            #expect(try await vault.repairList(workspace, read: read) == nil)
            #expect(m.server.document(workspace, "family-shares")?.version == read.version)
            try FileManager.default.setAttributes([.immutable: false], ofItemAtPath: kept)
            #expect(try await vault.repairList(workspace, read: read) == [])
            #expect(try await Self.listed(m).isEmpty)
        }

        /*
         * An end that meets a list written out of turn, whose repair another manager's beats with the ended entry kept on it and
         * one of their own listed for the pair: the ended entry comes off in that same end, theirs stays. Fails if the edit goes
         * by what was owed before its repair, and says done with the entry still listed, or takes theirs for what was ended.
         */
        @Test func anEndWhoseRepairWasBeatenStillTakesItsEntryOff() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, link, digest, _) = try await Self.sharedFile(m)
            let first = try await m.phone.vault.readList(m.family.workspaceId)
            let (read, _) = try await Self.atARival(m, link)
            let entry = FamilyListEntry(digest: digest, nodeId: file.id, grantee: try linkGrantee(linkId: link.id))
            m.phone.vault.sharesPending.owe([FamilyEnd(FamilyGrant(entry))], in: m.family.workspaceId)
            // Theirs follows the list this phone saw, at the version its own repair would have.
            let since = FamilyListEntry(digest: try Self.phantom(m).digest, nodeId: entry.nodeId, grantee: entry.grantee)
            let theirs = try await Self.elsewhere(m, after: first.json, [entry, since], version: read.version + 2)
            let (server, workspace) = (m.server, m.family.workspaceId)
            m.server.beforeDocumentPut = { server.storeDocument(workspace, "family-shares", version: read.version + 2, envelope: theirs.envelope) }
            try await FamilySharesList.update(m.family.workspaceId, on: m.phone.vault, change: FamilyListChange())
            #expect(try await Self.listed(m) == [since.digest])
            #expect(m.phone.vault.sharesPending.of(m.family.workspaceId).isEmpty)
        }

        /*
         * The same pair comes to be owed again while a repair is on its way: another end, for a later list. Fails if the repair
         * settles it, or loses it.
         */
        @Test func whatComesToBeOwedDuringARepairIsLeftAlone() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, link, _, _) = try await Self.sharedFile(m)
            let end = FamilyEnd(FamilyGrant(nodeId: file.id, grantee: try linkGrantee(linkId: link.id)))
            _ = try await Self.atARival(m, link)
            let (pending, workspace) = (m.phone.vault.sharesPending, m.family.workspaceId)
            pending.owe([end], in: workspace)
            let read = try await m.phone.vault.readList(workspace)
            m.server.beforeDocumentPut = { pending.owe([end], in: workspace) }
            #expect(try await m.phone.vault.repairList(workspace, read: read) == [])
            #expect(try await Self.listed(m).isEmpty)
            #expect(pending.of(workspace).ends == [end])
        }

        /*
         * An end that comes to be owed while a list written out of turn is read is not its repair's: it stays owed as it is, for a
         * later list. Fails if the repair goes by all that is owed when it is written, or once the list was read.
         */
        @Test func anEndOwedSinceTheListWasReadIsNotTheRepairs() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, link, digest, _) = try await Self.sharedFile(m)
            let end = FamilyEnd(FamilyGrant(nodeId: file.id, grantee: try linkGrantee(linkId: link.id)))
            _ = try await Self.atARival(m, link)
            let (pending, workspace) = (m.phone.vault.sharesPending, m.family.workspaceId)
            m.server.lock.withLock { m.server.manage.beforeDocumentGet = { _, _ in pending.owe([end], in: workspace) } }
            let read = try await m.phone.vault.readList(workspace)
            m.server.lock.withLock { m.server.manage.beforeDocumentGet = nil }
            #expect(pending.of(workspace).ends == [end])
            #expect(try await m.phone.vault.repairList(workspace, read: read) == [])
            #expect(try await Self.listed(m) == [digest])
            #expect(pending.of(workspace).ends == [end])
        }

        /*
         * What a share replaces goes by the list as this phone had seen it when the share was sent, and is owed as soon as it is
         * made, its list not asked yet; so is its look. A link replaces nothing. Fails if a list seen while the share was on its
         * way counts, or if an app closed before the list's turn leaves nothing to go by.
         */
        @Test func whatAShareReplacesIsOwedAsItIsMade() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, share, _) = try await Self.sharedWithGrace(m)
            let record = try #require(share.record).signed
            let (vault, workspace) = (m.phone.vault, m.family.workspaceId)
            let sent = try #require(try vault.sharesMarks.read(workspace))
            for grantee in [share.grantee.id, "link:l"] {
                _ = try await vault.grantInFamily(record, in: workspace, nodeId: file.id, grantee: grantee, kept: DriveAPI.Dispatch()) {
                    var at = try #require(try vault.sharesMarks.read(workspace))
                    at.seen = at.seen.map { SeenList(rosterVersion: $0.rosterVersion, listVersion: $0.listVersion + 1, digest: "since", records: $0.records) }
                    try vault.sharesMarks.write(workspace, at)
                }
            }
            #expect(try #require(try vault.sharesMarks.read(workspace)?.seen.last).listVersion > sent.seen.last!.listVersion)
            let (grant, owed) = (FamilyGrant(nodeId: file.id, grantee: share.grantee.id), vault.sharesPending.of(workspace))
            #expect(owed.ends == [FamilyEnd(grant, addedAt: sent.seen.last!.listVersion, except: try shareRecordDigest(record: record))])
            #expect(owed.looks.first.map { [$0.grant.grantee, $0.except] } == [grant.grantee, try shareRecordDigest(record: record)])
        }

        /*
         * The folder's list hangs as somebody ends a share: the end goes out all the same, and what this phone had seen of the list
         * is owed. Fails if the end waits for the list, or owes nothing.
         */
        @Test func anEndIsNeverHeldUpByTheList() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, share, shown) = try await Self.sharedWithGrace(m)
            var row = shown
            row.record = try #require(share.record)
            let grant = FamilyGrant(nodeId: row.nodeId, grantee: try #require(row.grantee?.id))
            let ends = await m.phone.vault.endsOf(grant, row, within: .zero)
            #expect(ends.ends == [FamilyEnd(grant, addedAt: 1)])
            #expect(ends.looks.map(\.grant) == [grant])
            #expect(await listWithin(.milliseconds(20)) { try await Task.sleep(for: .seconds(600)); return true } == nil)
        }

        /*
         * What the server says of a listed link's item: a link served without its record stands for what is listed; one gone takes
         * its entry off; and an answer with anything missing takes nothing off and leaves the look owed. Fails if a part answer is
         * taken for a whole one, and a live link leaves the list.
         */
        @Test(arguments: ["served", "no record", "gone", "no list", "no id", "empty record", "refused"])
        func aLookGoesByAWholeAnswerOnly(_ answer: String) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, link, digest, _) = try await Self.sharedFile(m)
            m.server.lock.withLock {
                var row = m.server.manage.nodeLinks[file.id]![0]
                switch answer {
                case "no record": row["record"] = NSNull()
                case "no id": row["id"] = nil
                case "empty record": row["record"] = ["statement": "", "signature": "", "granterMlDsaPublicKey": ""]
                default: break
                }
                m.server.manage.nodeLinks[file.id] = answer == "gone" ? [] : [row]
                if answer == "no list" { m.server.manage.linksAnswer = (200, [String: Any]()) }
                if answer == "refused" { m.server.manage.linksAnswer = (503, [String: Any]()) }
            }
            let pending = m.phone.vault.sharesPending
            let look = FamilyLook(grant: FamilyGrant(nodeId: file.id, grantee: try linkGrantee(linkId: link.id)))
            pending.pend(m.family.workspaceId) { $0.looks = [look] }
            let whole = ["served", "no record", "gone"].contains(answer)
            #expect(try await m.phone.vault.retryPendingRemovals(try await Self.view(m)) == !whole)
            #expect(try await Self.listed(m) == (answer == "gone" ? [] : [digest]))
            #expect(pending.of(m.family.workspaceId).looks.count == (whole ? 0 : 1))
        }

        /*
         * A new role whose own answer never came may have replaced what is listed: looked at later. So does one that ran out of
         * time, met a busy server, or a page of something in between; HushOS's own no owes nothing. Fails if nothing is owed for it.
         */
        @Test(arguments: [(503, ["code": "unavailable"], 1), (408, ["code": "limited"], 1), (429, ["code": "limited"], 1), (403, [:], 1), (400, [:], 1), (403, ["code": "forbidden"], 0), (403, ["code": "held"], 0)] as [(Int, [String: String], Int)])
        func aShareWithNoAnswerOwesALook(status: Int, code: [String: String], looks: Int) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, _, _) = try await Self.sharedWithGrace(m)
            let grace = try await Self.grace(m)
            m.server.lock.withLock { m.server.manage.shareAnswer = (status, code.merging(["message": "No."]) { $1 }) }
            await #expect(throws: (any Error).self) { try await m.phone.vault.share(file, with: grace, role: "editor") }
            #expect(m.phone.vault.sharesPending.of(m.family.workspaceId).looks.count == looks)
            #expect(m.phone.vault.sharesPending.of(m.family.workspaceId).ends.isEmpty)
        }

        /*
         * What the list and the row know of the ended share is what is owed: the version read, the row's record where the list doesn't
         * show it, and the pair alone with neither. Fails if one of them is left out (an ended share stays listed), or a pair is owed
         * open where more is known (a later share goes with it).
         */
        @Test func anEndOwesWhatTheListAndTheRowKnow() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, share, row) = try await Self.sharedWithGrace(m)
            let grant = FamilyGrant(nodeId: file.id, grantee: share.grantee.id)
            let digest = try shareRecordDigest(record: try #require(share.record).signed)
            var known = row
            known.record = share.record
            let vault = m.phone.vault
            #expect(await vault.endsOf(grant, known, within: .seconds(30)).ends == [FamilyEnd(grant, addedAt: 1)])
            // Off the list by now: the version it is off at, and the record, which may still be on its way there.
            try await FamilySharesList.update(m.family.workspaceId, on: vault, change: FamilyListChange(ends: [FamilyEnd(grant)]))
            #expect(await vault.endsOf(grant, known, within: .seconds(30)).ends == [FamilyEnd(grant, addedAt: 2), FamilyEnd(grant, digest: digest)])
            // A phone that never read the list, and can't now.
            try Self.forgetMarks(m)
            m.server.lock.withLock { m.server.manage.documentAnswer = [String: Any]() }
            #expect(await vault.endsOf(grant, known, within: .seconds(30)).ends == [FamilyEnd(grant, digest: digest)])
            #expect(await vault.endsOf(grant, row, within: .seconds(30)).ends == [FamilyEnd(grant)])
        }

        /*
         * What is owed, in a file that is there and doesn't read, stays there for the next look: an edit goes by its own ends alone and
         * writes none over it. Fails if the file is replaced by the edit's few.
         */
        @Test func whatDoesNotReadIsNotWrittenOver() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, _, row) = try await Self.sharedWithGrace(m)
            let pending = FamilySharesPending.shared(for: m.me)
            let file = pending.folder.appendingPathComponent("\(m.me.lowercased()).family-shares-pending.json")
            try Data("{".utf8).write(to: file)
            try await m.phone.vault.endFamilyShare(row)
            #expect(try await Self.listed(m).isEmpty)
            #expect(try Data(contentsOf: file) == Data("{".utf8))
        }

        /*
         * A phone whose marks a build from before the number kept can't tell a list written out of turn from an older copy, and
         * repairs neither: its items with a share or link wait for another device, the rest get their new keys. Fails if the walk
         * stops on the list for good, as it did before #676 for every list behind the mark.
         */
        @Test func aMarkKeptWithoutTheNumberWaitsRatherThanStops() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, _, _) = try await Self.sharedFile(m)
            let read = try await m.phone.vault.readList(m.family.workspaceId)
            let seen = try await m.phone.vault.checkList(m.family.workspaceId, read: read)
            try Self.forgetMarks(m, number: false)
            #expect(try FamilySharesMarks.shared(for: m.me).read(m.family.workspaceId)?.documentVersion == nil)
            let rival = try await Self.elsewhere(m, after: nil, seen + [try Self.phantom(m)], version: read.version + 1)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: read.version + 1, envelope: rival.envelope)
            let target = try Self.fileRunWithLink(m, link)
            Self.serveLive(m)
            await #expect(throws: WalkStopped.listWaits) { _ = try await m.phone.vault.resumeItemRotation(target) }
            #expect(m.server.running(m.family.fileId))
            #expect(m.server.document(m.family.workspaceId, "family-shares")?.version == read.version + 1, "a list it can't judge was written again")
            // The family's check and an ended share's own key change leave it running for the next check, as no failure.
            #expect(try await m.phone.vault.rekeyFamilyItem(m.family.fileId, in: m.family.workspaceId) == .busy)
            #expect(try await m.phone.sync.rekeyDueItems(try await Self.view(m)) == [m.family.workspaceId.lowercased(): [.busy]])
        }

        /*
         * Replace keys over a list written out of turn: the list is written again first, so the call vouches for the top folder's
         * link by it and seals it again. And over an older copy than this phone saw, which nothing writes again: the call still
         * lands, ending the link it can't vouch for. Fails if the call is refused over the list (the folder would keep a removed
         * member's key), or ends a link the repaired list holds.
         */
        @Test(arguments: [false, true])
        func replaceKeysLandsOverAListItCantTakeAsItIs(older: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.sharedFile(m)
            let root = try #require(await m.phone.vault.familyFolder(m.family.rootId, in: m.family.workspaceId))
            let rootLink = try await m.phone.vault.createLink(for: root, password: nil, expiresAt: nil).link
            let read = try await m.phone.vault.readList(m.family.workspaceId)
            let seen = try await m.phone.vault.checkList(m.family.workspaceId, read: read)
            // A family check since: the link is one this phone saw listed.
            try await m.phone.vault.keepSeen(m.family.workspaceId, try #require(try await m.phone.vault.checkedMark(m.family.workspaceId)))
            if older {
                // This phone read one more version; the server serves the one before it again.
                let next = try await Self.nextList(m, after: read.json, seen, version: read.version + 1)
                m.server.storeDocument(m.family.workspaceId, "family-shares", version: read.version + 1, envelope: next.envelope)
                _ = try await m.phone.vault.checkList(m.family.workspaceId, read: try await m.phone.vault.readList(m.family.workspaceId))
                m.server.storeDocument(m.family.workspaceId, "family-shares", version: read.version,
                                       envelope: try m.phone.vault.areaLedger.sealDocument(workspaceId: m.family.workspaceId, kind: "family-shares",
                                                                                           version: UInt64(read.version), json: try #require(read.json)).envelope)
            } else {
                let other = try await Self.elsewhere(m, after: nil, [try Self.phantom(m)], version: read.version + 1)
                let rival = try await Self.elsewhere(m, after: other.json, seen, version: read.version + 1)
                m.server.storeDocument(m.family.workspaceId, "family-shares", version: read.version + 1, envelope: rival.envelope)
            }
            let rootServed = try Self.workLink(m, rootLink)
            m.server.lock.withLock { m.server.manage.rootLinks = [rootServed] }
            Self.serveLive(m)
            let chain = m.server.lock.withLock { m.server.chain.count }
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.replaceKeys(m.summary, workspaceId: m.family.workspaceId) } == .landed)
            #expect(m.server.lock.withLock { m.server.chain.count } == chain + 1)
            let call = try #require(m.server.lock.withLock { m.server.manage.areaRotationCalls }.last)
            let sealedAgain = String(decoding: call, as: UTF8.self).contains("\"linkEnvelope\"")
            #expect(sealedAgain == !older, older ? "a link was sealed by a list older than this phone saw" : "the repaired list's link ended")
        }

        /*
         * The report counts a departed person's shares only where they are kept. Grace's link is listed and this phone never saw
         * a list from before she left, so it is kept and counted; with a secret that no longer opens it can't be sealed
         * again, and is neither. Fails if an ended one is said to be among those kept.
         */
        @Test(arguments: [true, false])
        func aDepartedPersonsLinkIsCountedOnlyWhenKept(secretOpens: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let d = try await Self.departed(m, secretOpens: secretOpens)
            let list = try await Self.nextList(m, after: d.list, [d.first, d.second], version: 10)
            try Self.forgetMarks(m)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: 10, envelope: list.envelope)
            let totals = try await m.phone.vault.walkFamilyFolder(d.target, progress: { _ in }, checkStop: {})
            #expect(totals == (secretOpens ? FamilyCarryTotals(carried: 2, fromRemoved: 1) : FamilyCarryTotals(carried: 1, ended: 1)))
            let sent = try #require(m.server.sent("/api/drive/nodes/\(m.family.rootId)/rotation/nodes").last?["nodes"] as? [[String: Any]])
            let rotated = try #require(sent.first?["rotated"] as? [String: Any])
            #expect((rotated["links"] as? [Any])?.count == (secretOpens ? 1 : 0))
            #expect((rotated["unsealableLinks"] as? [Any])?.count == (secretOpens ? 0 : 1))
            // Sealed twice, the item's key is the one sent: it opens under it.
            let listed = try await m.phone.vault.children(of: m.family.rootId).first { $0.id == d.second.nodeId }
            #expect(listed?.node.keyEpoch == 100)
        }

        /* The same family, this account managing nothing in it. */
        static func asPlainMember(_ view: FamilyView, _ me: String) -> FamilyView {
            FamilyView(groupId: view.groupId, rosterVersion: view.rosterVersion, rosterDigest: view.rosterDigest, groupKeyVersion: view.groupKeyVersion,
                       members: view.members.filter { $0.userId.lowercased() != me.lowercased() }, areas: view.areas, recordReset: view.recordReset,
                       ownEntryWrong: view.ownEntryWrong, ownEntryBehind: view.ownEntryBehind, foreign: view.foreign)
        }

        /* This phone's mark of the family folder, at its newest. */
        static func newestSeen(_ m: Managed) throws -> SeenList? { try FamilySharesMarks.shared(for: m.me).read(m.family.workspaceId)?.seen.last }

        /*
         * Grace shares after this phone last read the folder's list, and is removed on another device. The family check this
         * phone made in between saw it listed while she was in the family, so this phone's walk carries it. Fails if a check
         * reads no list, a plain member's included (any member's phone may walk): everything she shared since the last read
         * ends, though shares outlive their maker.
         */
        @Test(arguments: [true, false])
        func whatAFamilyCheckSawListedOutlivesItsMaker(manager: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let d = try await Self.departed(m, whileListed: { envelope, version in
                m.server.storeDocument(m.family.workspaceId, "family-shares", version: version, envelope: envelope)
                let view = try await Self.view(m)
                _ = try await m.phone.sync.rekeyDueItems(manager ? view : Self.asPlainMember(view, m.me))
            })
            // The removal sealed the same list again under the folder's new key.
            let sealed = try await m.phone.vault.areaLedger.sealDocument(workspaceId: m.family.workspaceId, kind: "family-shares", version: 10, json: d.list)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: 10, envelope: sealed.envelope)
            let totals = try await m.phone.vault.walkFamilyFolder(d.target, progress: { _ in }, checkStop: {})
            // Seen while she was in the family, so there is nothing for a manager to check: `fromRemoved` counts only what wasn't.
            #expect(totals == FamilyCarryTotals(carried: 2), "what Grace shared ended with her")
        }

        /*
         * A check moves the mark to the list as it is, except while someone has left and isn't marked left yet (or that can't
         * be asked): what they list from then on isn't taken as seen. Fails if the mark moves then, or stays once nobody is.
         */
        @Test func aFamilyCheckSeesTheListUnlessSomeoneWhoLeftIsNotMarkedSo() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.sharedFile(m)
            let before = try #require(try Self.newestSeen(m))
            let read = try await m.phone.vault.readList(m.family.workspaceId)
            let next = try await Self.nextList(m, after: read.json, [], version: read.version + 1)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: read.version + 1, envelope: next.envelope)
            let view = try await Self.view(m)
            m.server.lock.withLock { m.server.dueMarkLeft = [m.grace.userId.lowercased()] }
            _ = try await m.phone.sync.rekeyDueItems(view)
            #expect(try Self.newestSeen(m) == before)
            m.server.lock.withLock { m.server.dueMarkLeft = [] }
            _ = try await m.phone.sync.rekeyDueItems(view)
            #expect(try Self.newestSeen(m)?.listVersion == before.listVersion + 1)
        }

        /*
         * This phone shares something itself while Grace has left unmarked, so it reads and signs the list she added to. That
         * moves its mark's version, and her late record is not seen for it: the walk after she is marked left ends that share.
         * One a family check had seen listed before is carried, the phone's own edit since taking nothing from it. Fails if
         * an edit counts what it read as seen (whoever her record names gets the folder's next key), or forgets what was.
         */
        @Test(arguments: [false, true])
        func anEditCountsNothingItReadAsSeen(seenBefore: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            var json: String?
            let d = try await Self.departed(m, whileListed: { envelope, version in
                let view = try await Self.view(m)
                // The list without hers, seen whole.
                _ = try await m.phone.sync.rekeyDueItems(view)
                #expect(try Self.newestSeen(m)?.records?.count == 1)
                m.server.storeDocument(m.family.workspaceId, "family-shares", version: version, envelope: envelope)
                if seenBefore { _ = try await m.phone.sync.rekeyDueItems(view) }
                m.server.lock.withLock { m.server.departed = [m.grace.userId.lowercased()] }
                let docs = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.docs.id })
                _ = try await m.phone.vault.createLink(for: docs, password: nil, expiresAt: nil)
                json = try await m.phone.vault.readList(m.family.workspaceId).json
            })
            let list = try #require(json)
            #expect(try await Self.seen(m, list).seen.last?.listVersion == (try Self.newestSeen(m))?.listVersion, "the edit didn't move the mark")
            let sealed = try await m.phone.vault.areaLedger.sealDocument(workspaceId: m.family.workspaceId, kind: "family-shares", version: 10, json: list)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: 10, envelope: sealed.envelope)
            #expect(try await m.phone.vault.walkFamilyFolder(d.target, progress: { _ in }, checkStop: {})
                == (seenBefore ? FamilyCarryTotals(carried: 2) : FamilyCarryTotals(carried: 1, ended: 1)))
        }

        /*
         * A check that reads the version an edit already moved the mark to still sees the list whole: the core hands that row
         * back as it is. Fails if the edit's own share never counts as seen (it would end with whoever made it).
         */
        @Test func aCheckSeesWholeWhatAnEditAlreadyMovedTo() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (file, _, first, _) = try await Self.sharedFile(m)
            _ = try await m.phone.sync.rekeyDueItems(try await Self.view(m))
            _ = try await m.phone.vault.createLink(for: file, password: nil, expiresAt: nil)
            let moved = try #require(try Self.newestSeen(m))
            #expect(moved.records == [first])
            _ = try await m.phone.sync.rekeyDueItems(try await Self.view(m))
            let seen = try #require(try Self.newestSeen(m))
            #expect(seen.listVersion == moved.listVersion)
            #expect(try await Set(seen.records ?? []) == Set(Self.listed(m)) && seen.records?.count == 2)
        }

        /*
         * Grace left, the member list doesn't say so yet, and the server presents a list with a record she added since. A
         * check keeps no mark of it, whether the server says who is due (a manager), or only no longer lists her (a member),
         * or she left while the lists were read, or the second look gets no answer; so the walk after she is marked left ends
         * that share. Fails if the mark is kept on any of them: the walk would hand whoever it names the folder's next key.
         */
        @Test(arguments: ["due", "not listed", "left meanwhile", "no second answer"])
        func whatSomeoneListsAfterLeavingIsNeverTakenAsSeen(how: String) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let grace = m.grace.userId.lowercased()
            var (before, after): (SeenList?, SeenList?) = (nil, nil)
            let d = try await Self.departed(m, whileListed: { envelope, version in
                let view = try await Self.view(m)
                before = try Self.newestSeen(m)
                let server = m.server
                server.storeDocument(m.family.workspaceId, "family-shares", version: version, envelope: envelope)
                server.lock.withLock {
                    server.details = 0
                    switch how {
                    case "due": server.dueMarkLeft = [grace]
                    case "not listed": server.departed = [grace]
                    case "left meanwhile": server.beforeDetail = { look in if look == 2 { server.lock.withLock { server.departed = [grace] } } }
                    default: server.beforeDetail = { look in if look == 2 { server.lock.withLock { server.detailFails = true } } }
                    }
                }
                _ = try await m.phone.sync.rekeyDueItems(how == "due" ? view : Self.asPlainMember(view, m.me))
                server.lock.withLock { server.beforeDetail = nil; server.detailFails = false; server.dueMarkLeft = [] }
                after = try Self.newestSeen(m)
            })
            #expect(after == before)
            let sealed = try await m.phone.vault.areaLedger.sealDocument(workspaceId: m.family.workspaceId, kind: "family-shares", version: 10, json: d.list)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: 10, envelope: sealed.envelope)
            #expect(try await m.phone.vault.walkFamilyFolder(d.target, progress: { _ in }, checkStop: {}) == FamilyCarryTotals(carried: 1, ended: 1))
        }

        /*
         * Both looks at who is in the family, and each list, are held to the member list the check accepted. While the lists
         * are read, Grace leaves and another check here accepts the list marking her left; or she leaves and is let back in;
         * or the list itself is checked against one accepted since, whatever the server says of its version. Then nothing is
         * kept. Fails if the second look goes by whatever is accepted by then: all agree again, and what she listed after
         * leaving counts as seen before it.
         */
        @Test(arguments: ["marked left meanwhile", "let back in", "another list accepted"])
        func aReadCountsOnlyUnderTheMemberListItWasAskedAbout(how: String) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (server, workspace) = (m.server, m.family.workspaceId)
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.letIn(m.summary, try await m.waitingGrace()) } == .landed)
            _ = try await Self.sharedFile(m)
            let view = try await Self.view(m)
            _ = try await m.phone.sync.rekeyDueItems(view)
            let before = try #require(try Self.newestSeen(m))
            let read = try await m.phone.vault.readList(workspace)
            let next = try await Self.nextList(m, after: read.json, [], version: read.version + 1)
            server.storeDocument(workspace, "family-shares", version: read.version + 1, envelope: next.envelope)

            let group = "/api/groups/\(m.family.groupId)"
            let looks = ArchiveSessionsTests.Counter()
            let onList = how == "another list accepted"
            server.lock.withLock {
                server.holds = { request in
                    guard request.httpMethod == "GET", let path = request.url?.path else { return false }
                    return onList ? path.hasSuffix("/documents/family-shares") : path == group && looks.next() == 2
                }
            }
            let check = Task { try await m.phone.sync.rekeyDueItems(view) }
            try #require(await server.arrived(), "the request this holds was never sent")
            switch how {
            case "marked left meanwhile":
                try server.replaceKeys(leaving: m.grace.userId)
                #expect(try await Self.view(m).rosterVersion == view.rosterVersion + 1)
            case "let back in":
                try server.creatorChangesTheList()
                try server.creatorChangesTheList()
            default:
                try server.creatorChangesTheList()
                #expect(try await Self.view(m).rosterVersion == view.rosterVersion + 1)
                // Said to be the one asked about still.
                server.lock.withLock { server.headVersion = Int(view.rosterVersion) }
            }
            server.heldRelease.signal()
            _ = try await check.value
            #expect(try Self.newestSeen(m) == before)
        }

        /* A list that can't be read stops nothing: the check ends as it would have, its mark as it was. Fails if it throws. */
        @Test(arguments: [true, false])
        func aListThatCantBeReadDoesNotStopTheFamilyCheck(unreadable: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.sharedFile(m)
            let before = try Self.newestSeen(m)
            let view = try await Self.view(m)
            if unreadable {
                m.server.storeDocument(m.family.workspaceId, "family-shares", version: 9, envelope: Data(repeating: 7, count: 120))
            } else {
                m.server.lock.withLock { m.server.manage.failDocumentGets = 1 }
            }
            #expect(try await m.phone.sync.rekeyDueItems(view).isEmpty)
            #expect(try Self.newestSeen(m) == before)
        }

        /* Two folders, one in the other, each with a link of this account's; the outer's key change runs an item at a time. */
        struct Nested {
            let outer: FamilyListEntry
            let inner: FamilyListEntry
            let target: WalkTarget
            let json: String
            let version: Int
        }

        static func nested(_ m: Managed) async throws -> Nested {
            _ = try await Self.sharedFile(m)
            let trips = try await m.phone.vault.createFolder(in: m.family.rootId, name: "Trips")
            _ = try await m.phone.vault.children(of: trips.id)
            let inner = try await m.phone.vault.createFolder(in: trips.id, name: "Inner")
            let tripsLink = try await m.phone.vault.createLink(for: try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == trips.id }),
                                                               password: nil, expiresAt: nil).link
            let innerLink = try await m.phone.vault.createLink(for: try #require(try await m.phone.vault.children(of: trips.id).first { $0.id == inner.id }),
                                                               password: nil, expiresAt: nil).link
            let read = try await m.phone.vault.readList(m.family.workspaceId)
            let entries = try await m.phone.vault.checkList(m.family.workspaceId, read: read)
            let (tripsServed, innerServed) = (try Self.workLink(m, tripsLink), try Self.workLink(m, innerLink))
            let epoch = try #require(m.server.node(trips.id)).keyEpoch + 1
            m.server.lock.withLock {
                m.server.rotations.runs[trips.id] = RotationStub.Run(id: UUID().uuidString.lowercased(), workspaceId: m.family.workspaceId, target: epoch, applied: [])
                m.server.rotations.rotationBatch = 1
                m.server.rotations.workLinks = [trips.id: [tripsServed], inner.id: [innerServed]]
            }
            return Nested(outer: try #require(entries.first { $0.nodeId == trips.id }), inner: try #require(entries.first { $0.nodeId == inner.id }),
                          target: WalkTarget(workspaceId: m.family.workspaceId, rotationId: nil, nodeId: trips.id, targetEpoch: epoch),
                          json: try #require(read.json), version: read.version)
        }

        /*
         * Between two batches the server serves an older list than one this phone has read since: the walk stops there, and the
         * item the older list doesn't name is neither re-keyed nor its link ended. Fails if a batch is held only to the mark
         * the walk began from, which the older list still passes.
         */
        @Test func anOlderListServedMidWalkStopsItAndEndsNothing() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let n = try await Self.nested(m)
            let older = try await Self.nextList(m, after: n.json, [n.outer], version: n.version + 1)
            let newer = try await Self.nextList(m, after: older.json, [n.outer, n.inner], version: n.version + 2)
            try Self.forgetMarks(m)
            try FamilySharesMarks.shared(for: m.me).write(m.family.workspaceId, try await Self.seen(m, older.json), seen: true)
            m.server.storeDocument(m.family.workspaceId, "family-shares", version: n.version + 2, envelope: newer.envelope)
            let (server, workspace, trips, version) = (m.server, m.family.workspaceId, n.target.nodeId, n.version + 1)
            m.server.lock.withLock {
                server.rotations.beforeRotationSend = { ids in
                    if ids.contains(trips) { server.storeDocument(workspace, "family-shares", version: version, envelope: older.envelope) }
                }
            }
            await #expect(throws: CoreError.self) { _ = try await m.phone.vault.resumeItemRotation(n.target) }
            #expect(m.server.rotationBatches == [[trips]], "an item was re-keyed by an older list")
            #expect(m.server.running(trips))
        }

        /*
         * After the walk put an unreadable list back, empty, every later batch still moves this phone's mark. Another member
         * lists a share again two versions on, the next batch is judged by that list, and the mark is at it. Fails if the mark
         * is saved only until the repair: the server could then go back to any list since.
         */
        @Test func theMarkStillMovesAfterAnUnreadableListWasPutBack() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let n = try await Self.nested(m)
            var (json, newest) = (n.json, Data())
            // The repair is the next version; this one is two after it.
            for _ in 1 ... 3 { (json, newest) = try await Self.nextList(m, after: json, [n.inner], version: n.version + 2) }
            let (server, workspace, version, envelope) = (m.server, m.family.workspaceId, n.version + 2, newest)
            m.server.storeDocument(workspace, "family-shares", version: n.version, envelope: Data(repeating: 7, count: 120))
            m.server.lock.withLock {
                server.rotations.beforeWork = { page in if page == 2 { server.storeDocument(workspace, "family-shares", version: version, envelope: envelope) } }
            }
            #expect(try await m.phone.vault.resumeItemRotation(n.target) == FamilyCarryTotals(carried: 1, ended: 1, listUnreadable: true))
            let latest = try #require(try await Self.seen(m, json).seen.last)
            let moved = try #require(try Self.newestSeen(m))
            #expect((moved.rosterVersion, moved.listVersion, moved.digest) == (latest.rosterVersion, latest.listVersion, latest.digest))
        }

        /*
         * A list put back over an unreadable one follows the newest this phone has seen, not the one its walk began from: an edit
         * made here meanwhile. Fails if it is given a version at or below that one: this phone would refuse it as older, always.
         */
        @Test func aListPutBackFollowsTheNewestSeenSinceTheWalkBegan() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, _, _) = try await Self.sharedFile(m)
            let held = try #require(m.server.document(m.family.workspaceId, "family-shares"))
            let read = try await m.phone.vault.readList(m.family.workspaceId)
            var json = try #require(read.json)
            for _ in 1 ... 4 { json = try await Self.nextList(m, after: json, [], version: held.version + 1).json }
            let (seen, user, workspace) = (try await Self.seen(m, json), m.me, m.family.workspaceId)
            m.server.storeDocument(workspace, "family-shares", version: held.version, envelope: Data(repeating: 7, count: 120))
            let target = try Self.fileRunWithLink(m, link)
            m.server.lock.withLock { m.server.rotations.beforeRotationSend = { _ in try? FamilySharesMarks.shared(for: user).write(workspace, seen, seen: true) } }
            _ = try await m.phone.vault.resumeItemRotation(target)
            #expect(try await Self.listed(m).isEmpty)
        }

        /*
         * The same where the walk moved the mark itself: its first batch was judged by a list four versions on, and the second
         * batch's doesn't read. The empty list put back is above the first batch's. Fails if it follows the walk's starting mark.
         */
        @Test func aListThatStopsReadingMidWalkIsPutBackAboveTheBatchBefore() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let n = try await Self.nested(m)
            var (json, newer) = (n.json, Data())
            for _ in 1 ... 4 { (json, newer) = try await Self.nextList(m, after: json, [n.outer, n.inner], version: n.version + 1) }
            let reached = try #require(try await Self.seen(m, json).seen.last)
            let (server, workspace, version) = (m.server, m.family.workspaceId, n.version + 1)
            server.storeDocument(workspace, "family-shares", version: version, envelope: newer)
            server.lock.withLock {
                server.rotations.beforeWork = { page in
                    if page == 2 { server.storeDocument(workspace, "family-shares", version: version, envelope: Data(repeating: 7, count: 120)) }
                }
            }
            #expect(try await m.phone.vault.resumeItemRotation(n.target) == FamilyCarryTotals(carried: 1, ended: 1, listUnreadable: true))
            let written = try #require(try await m.phone.vault.readList(workspace).json)
            let put = try #require(try await Self.seen(m, written).seen.last)
            #expect(put.listVersion > reached.listVersion)
            // And this phone, whose mark is past the first batch's list, takes it as the next one.
            #expect(try await Self.listed(m).isEmpty)
        }

        /*
         * A batch's answer that comes after this phone stored a newer list (an End made meanwhile) leaves that one. Fails if the
         * batch's own mark replaces it: the next batch would take the list from before the End again.
         */
        @Test func aBatchesLateAnswerLeavesANewerMark() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, _, _) = try await Self.sharedFile(m)
            let read = try await m.phone.vault.readList(m.family.workspaceId)
            let next = try await Self.nextList(m, after: read.json, [], version: read.version + 1)
            let (seen, user, workspace) = (try await Self.seen(m, next.json), m.me, m.family.workspaceId)
            let target = try Self.fileRunWithLink(m, link)
            m.server.lock.withLock { m.server.rotations.beforeRotationSend = { _ in try? FamilySharesMarks.shared(for: user).write(workspace, seen, seen: true) } }
            #expect(try await m.phone.vault.resumeItemRotation(target).carried == 1)
            #expect(try FamilySharesMarks.shared(for: user).read(workspace)?.seen.last == seen.seen.last)
        }

        /*
         * A share listed just as the walk asks for its first items, and served on one of them, is judged by a list that names it.
         * Fails if the first batch is judged by a list read before its items were (the new share would end at once).
         */
        @Test func aShareListedAsTheWalkBeginsIsCarriedByItsFirstBatch() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, _, _) = try await Self.sharedFile(m)
            let read = try await m.phone.vault.readList(m.family.workspaceId)
            let entries = try await m.phone.vault.checkList(m.family.workspaceId, read: read)
            let without = try await Self.nextList(m, after: read.json, [], version: read.version + 1)
            let with = try await Self.nextList(m, after: without.json, entries, version: read.version + 2)
            let target = try Self.fileRunWithLink(m, link)
            let (server, workspace, version) = (m.server, m.family.workspaceId, read.version + 2)
            m.server.storeDocument(workspace, "family-shares", version: read.version + 1, envelope: without.envelope)
            m.server.lock.withLock {
                server.rotations.beforeWork = { page in if page == 1 { server.storeDocument(workspace, "family-shares", version: version, envelope: with.envelope) } }
            }
            #expect(try await m.phone.vault.resumeItemRotation(target) == FamilyCarryTotals(carried: 1))
        }

        /* A link of a derivation no version can be ends at a key change. Fails (the app stops) if its version is converted. */
        @Test(arguments: [-1, Int.max])
        func aLinkWhoseDerivationCantBeEnds(version: Int) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, _, _) = try await Self.sharedFile(m)
            let target = try Self.fileRunWithLink(m, link)
            m.server.lock.withLock { m.server.rotations.workLinks[m.family.fileId]?[0]["kdfVersion"] = version }
            #expect(try await m.phone.vault.resumeItemRotation(target) == FamilyCarryTotals(ended: 1))
        }

        /*
         * A top folder served at a change order below zero, or under the last key version there is, is refused as replacing the
         * folder's keys begins. Fails (the app stops) if the one is converted or the other added to.
         */
        @Test(arguments: [(-1, 1), (101, UInt64.max)])
        func aTopFolderServedAtNumbersThatCantBeIsRefused(changeSeq: Int, parentKeyEpoch: UInt64) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.view(m)
            m.server.lock.withLock {
                m.server.rotations.seq = changeSeq - 1
                m.server.change(m.family.rootId) { $0["parentKeyEpoch"] = NSNumber(value: parentKeyEpoch) }
            }
            do {
                _ = try await m.phone.sync.areaRotation(m.summary.id, workspaceId: m.family.workspaceId)
                Issue.record("not refused")
            } catch {
                #expect((error as? FamilyFailure)?.message == FamilyWords.couldntCheckKeys)
            }
        }

        /*
         * Another member shared the folder above with someone outside: what "Replace and delete the original?" reads names
         * them, though this account has shared nothing and its own ledger is empty. Fails if it asks for the item's grants
         * alone, or goes by what this account shared.
         */
        @Test func theReplaceWarningReadsWhatOtherMembersSharedAbove() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.view(m)
            let file = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            m.server.lock.withLock {
                m.server.manage.nodeShares[m.family.rootId] = [["id": UUID().uuidString.lowercased(), "role": "viewer", "keyEpoch": 1, "suite": 4,
                                                                "createdAt": "2026-12-01T10:00:00.000Z", "sharedBy": ["id": m.family.creator.userId, "name": "Maya"],
                                                                "grantee": ["id": UUID().uuidString.lowercased(), "name": "Priya Nair", "email": "priya@example.com"]]]
            }
            let reach = await m.phone.vault.familyReach(file, family: m.summary.name) { _ in nil }
            #expect(ImageClean.whoHadIt(reach) == "Everyone in \(m.summary.name) and Priya Nair could already have opened or kept it.")
        }

        /* The app's drive, the photo's bytes from the fixture (not the store) and a journal of its own: the real save path and purge. */
        struct PhoneClean: ImageClean.Drive {
            let real: VaultCleanDrive
            let journal = SaveRunJournal(url: FileManager.default.temporaryDirectory.appendingPathComponent("save-runs-\(UUID().uuidString).json"),
                                         epoch: SaveRunJournal.Epoch())
            func target(_ item: Opened) async throws -> (folder: Opened, file: Opened?) { try await real.target(item) }
            func clean(_ item: Opened, lease: ImagesPdf.Lease,
                       transform: @escaping @Sendable (Data, () throws -> Void) throws -> ImageConvert.Converted) async throws -> ImageConvert.Converted {
                try transform(ImageCleanTests.quadrants) {}
            }
            func requireMayShare(_ item: Opened) async throws { try await real.requireMayShare(item) }
            func openedToShare(_ item: Opened) async throws -> Opened { try await real.openedToShare(item) }
            func removeCopy(_ copy: Opened, whileOnly versionId: String, savedInto folder: String) async -> CopyRemoval {
                await real.removeCopy(copy, whileOnly: versionId, savedInto: folder)
            }
            func sources(of item: Opened) async throws -> SaveSources { try await real.sources(of: item) }
            func start(_ targets: [Opened], _ results: [PlannedResult]) async throws -> SaveRun {
                try await SaveRun.start(writer: real.vault, targets: targets, results: results, journal: journal, pause: { _ in })
            }
            func versionsNow(of item: Opened) async throws -> FileVersions? { try await real.versionsNow(of: item) }
            func history(of item: Opened) -> VersionHistory { real.history(of: item) }
        }

        /* A photo in the family folder, Sharing on for everyone, and Grace outside the family in this account's contacts. */
        static func photo(_ m: Managed) async throws -> (photo: Opened, drive: PhoneClean) {
            #expect(try await FamilyManageTests.quickly { try await m.phone.sync.changeSharing(m.summary, to: .everyone) } == .landed)
            _ = try await Self.view(m)
            let drive = PhoneClean(real: VaultCleanDrive(vault: m.phone.vault))
            let top = try await m.phone.vault.open(try await m.phone.vault.listChildren(of: m.family.rootId, in: m.family.workspaceId).folder, replacing: true)
            let run = try await drive.start([top], [])
            let made = try await run.file(ImageCleanTests.quadrants, name: "IMG.jpg", mime: "image/jpeg", sources: .ownWriting, in: top)
            _ = await TextSave.end(run)
            m.server.lock.withLock { m.server.keepsReplaced = true }
            return (try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == made.id }), drive)
        }

        static func cleaned(_ photo: Opened, _ drive: PhoneClean, _ mode: ImageClean.Mode) async throws -> ImageClean.Cleaned {
            try await ImageClean.make(drive, item: photo, mode: mode, startedFrom: try #require(photo.node.currentVersion?.id),
                                      asked: try await drive.versionsNow(of: photo)?.changes)
        }

        /*
         * A photo in a family folder shared without its location: the copy lands beside it through the family's write path,
         * and its share or link is held to that version, carries a record signed for the copy, and has an entry of its own
         * on the folder's list, which a key change of the copy carries. Fails if the record or the entry is missing or
         * names the original (the next key change would end the share).
         */
        @Test(arguments: [false, true])
        func aCleanedCopySharedFromAFamilyFolderHasItsOwnRecordAndEntry(asLink: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (photo, drive) = try await Self.photo(m)
            let vault = m.phone.vault
            let grace = try await vault.checkGrantee(try await Self.grace(m), for: photo)
            let cleaned = try await Self.cleaned(photo, drive, .copy)
            #expect(cleaned.item.id != photo.id)
            #expect(m.server.node(cleaned.item.id)?.parentId == m.family.rootId)
            let unlisted = try await cleaned.granting { target, version in
                if asLink {
                    _ = try await vault.createLink(for: target, password: nil, expiresAt: nil, expectedVersionId: version)
                } else {
                    _ = try await vault.share(target, to: grace, role: "viewer", expectedVersionId: version)
                }
            }
            #expect(unlisted == nil)
            let kind = asLink ? "links" : "shares"
            #expect(m.server.lock.withLock { m.server.manage.versionGrants } == ["\(cleaned.item.id)/\(cleaned.versionId)/\(kind)"])
            let post = try #require(m.server.sent("/api/drive/nodes/\(cleaned.item.id)/versions/\(cleaned.versionId)/\(kind)").first)
            let wire = try #require(post["record"] as? [String: Any])
            let record = SharedWithMeView.Record(statement: try #require(wire["statement"] as? String), signature: try #require(wire["signature"] as? String),
                                                 granterMlDsaPublicKey: try #require(wire["granterMlDsaPublicKey"] as? String))
            let linkId = post["linkId"] as? String
            let grantee = asLink ? try linkGrantee(linkId: try #require(linkId)) : m.grace.userId.lowercased()
            let entries = try await vault.checkList(m.family.workspaceId, read: try await vault.readList(m.family.workspaceId))
            #expect(entries == [FamilyListEntry(digest: try shareRecordDigest(record: record.signed), nodeId: cleaned.item.id, grantee: grantee, addedAt: 1)])

            // New keys for the copy: what it is shared with is sealed again, not ended.
            let epoch = try #require(m.server.node(cleaned.item.id)).keyEpoch + 1
            let served: [String: Any] = asLink
                ? ["id": linkId!, "hasPassword": false, "secretEnvelope": post["secretEnvelope"] ?? NSNull(), "kdfVersion": Int(linkKdfVersion()), "record": wire]
                : ["id": UUID().uuidString.lowercased(), "granteeUserId": grantee, "record": wire,
                   "grantee": try JSONSerialization.jsonObject(with: JSONEncoder().encode(ServedIdentity(
                       keyVersion: m.grace.keys.keyVersion, encryptionPublicKey: m.grace.keys.encryptionPublicKey, signingPublicKey: m.grace.keys.signingPublicKey,
                       mlDsaPublicKey: m.grace.keys.mlDsaPublicKey, kemPublicKey: m.grace.keys.kemPublicKey)))]
            m.server.lock.withLock {
                m.server.rotations.runs[cleaned.item.id] = RotationStub.Run(id: UUID().uuidString.lowercased(), workspaceId: m.family.workspaceId, target: epoch, applied: [])
                if asLink { m.server.rotations.workLinks[cleaned.item.id] = [served] } else { m.server.rotations.workShares[cleaned.item.id] = [served] }
            }
            let target = WalkTarget(workspaceId: m.family.workspaceId, rotationId: nil, nodeId: cleaned.item.id, targetEpoch: epoch)
            #expect(try await vault.resumeItemRotation(target) == FamilyCarryTotals(carried: 1))
        }

        /*
         * The share was made but the folder's list couldn't take it, even because the session ended by then: the copy stays,
         * and what comes back is what a plain share says. Fails if it is taken for a failed share (the copy deleted, the
         * person left with nothing).
         */
        @Test(arguments: [503, 401])
        func aCleanedCopySharedButNotListedStays(status: Int) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (photo, drive) = try await Self.photo(m)
            let vault = m.phone.vault
            let grace = try await vault.checkGrantee(try await Self.grace(m), for: photo)
            let cleaned = try await Self.cleaned(photo, drive, .copy)
            m.server.lock.withLock { m.server.manage.documentPutRefusal = (status, ["message": "Refused."]) }
            let unlisted = try await cleaned.granting { target, version in
                _ = try await vault.share(target, to: grace, role: "viewer", expectedVersionId: version)
            }
            #expect(unlisted?.localizedDescription == "Shared, but it may end by itself later. Share it again to fix that.")
            #expect(m.server.node(cleaned.item.id) != nil, "the shared copy was deleted")
            // The 401 suspended the session; signed in as it was again, the share is there.
            SessionVerdicts.lift(SessionVerdicts.suspensions(vault.api.session), vault.api.session)
            #expect(try await vault.shares(of: cleaned.item).count == 1)
            #expect(drive.journal.list().isEmpty)
        }

        /* A share the server refused deletes the copy, as in My files, and lists nothing. Fails if the copy is left in the family's folder. */
        @Test func aCleanedCopyWhoseShareIsRefusedGoes() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (photo, drive) = try await Self.photo(m)
            let vault = m.phone.vault
            let grace = try await vault.checkGrantee(try await Self.grace(m), for: photo)
            let cleaned = try await Self.cleaned(photo, drive, .copy)
            m.server.lock.withLock { m.server.manage.versionGrantRefusal = (409, ["code": "member", "message": "Refused."]) }
            await #expect(throws: DriveAPIError.self) {
                _ = try await cleaned.granting { target, version in _ = try await vault.share(target, to: grace, role: "viewer", expectedVersionId: version) }
            }
            #expect(m.server.node(cleaned.item.id) == nil)
            #expect(m.server.node(photo.id) != nil)
            #expect(try await Self.listed(m).isEmpty)
        }

        /*
         * The sheet closed once the server has the share: the copy stays and its entry still reaches the folder's list.
         * Fails if closing stops the list's write (what was shared is off the list, and the next key change ends it).
         */
        @Test func aSheetClosedAfterTheShareStillListsIt() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (photo, drive) = try await Self.photo(m)
            let vault = m.phone.vault
            let grace = try await vault.checkGrantee(try await Self.grace(m), for: photo)
            let cleaned = try await Self.cleaned(photo, drive, .copy)
            let work = Task {
                try await cleaned.granting { target, version in _ = try await vault.share(target, to: grace, role: "viewer", expectedVersionId: version) }
            }
            m.server.lock.withLock { m.server.beforeDocumentPut = { work.cancel() } }
            #expect(try await work.value == nil)
            #expect(m.server.node(cleaned.item.id) != nil)
            #expect(try await Self.listed(m).count == 1)
        }

        /*
         * Someone in the family saved to the copy, moved it or renamed it before its share was made, and the share is refused:
         * the copy stays, as they have it, said. Fails if it is deleted by its id or its version alone, their edit with it, or
         * from a folder whose people have it by now.
         */
        @Test(arguments: ["saved", "moved", "renamed"])
        func aCopySomeoneElseChangedIsKeptWhenItsShareIsRefused(how: String) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (photo, drive) = try await Self.photo(m)
            let vault = m.phone.vault
            let grace = try await vault.checkGrantee(try await Self.grace(m), for: photo)
            let cleaned = try await Self.cleaned(photo, drive, .copy)
            let mine = try #require(m.server.node(cleaned.item.id)?.currentVersion)
            m.server.put(m.family.docs)
            m.server.lock.withLock {
                if how == "saved" { m.server.earlier[cleaned.item.id] = [mine] } else { m.server.manage.versionGrantRefusal = (409, ["code": "member", "message": "No."]) }
                m.server.change(cleaned.item.id) { json in
                    switch how {
                    case "saved":
                        var version = json["currentVersion"] as? [String: Any] ?? [:]
                        version["id"] = UUID().uuidString.lowercased()
                        json["currentVersion"] = version
                    case "moved": json["parentId"] = m.family.docs.id
                    default: json["metadataVersion"] = 2
                    }
                }
            }
            do {
                _ = try await cleaned.granting { target, version in _ = try await vault.share(target, to: grace, role: "viewer", expectedVersionId: version) }
                Issue.record("shared")
            } catch {
                #expect(ErrorWords.say(error)?.hasSuffix(" “IMG (cleaned).jpg” was changed or shared meanwhile, so it was kept.") == true)
            }
            #expect(m.server.node(cleaned.item.id) != nil, "their save was deleted")
            #expect(!m.server.requested("/api/drive/nodes/\(cleaned.item.id)/trash", method: "POST"))
            #expect(!m.server.requested("/api/drive/nodes/\(cleaned.item.id)", method: "DELETE"))
        }

        /*
         * What the server answers a copy's held removal, and what that says became of it. A server from before (501, or a 404
         * of its own) removed nothing, and the plain trash and delete, which take whatever the file has become, are never
         * tried instead. It names the folder the copy was saved into, though a listing since shows it in another, and the
         * metadata it was made with. Fails if one is, an answer is taken for another, or the folder is the one shown now.
         */
        @Test(arguments: [(200, "", CopyRemoval.gone), (404, "not-found", .gone), (409, "stale", .changed), (409, "rotating", .left), (404, "", .left),
                          (501, "unsupported", .left), (403, "forbidden", .left), (503, "", .left)])
        func aCopysHeldRemovalSaysWhatBecameOfIt(status: Int, code: String, became: CopyRemoval) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (photo, _) = try await Self.photo(m)
            let version = try #require(photo.node.currentVersion?.id)
            m.server.clearRequests()
            m.server.lock.withLock { m.server.whileOnlyAnswer = (status, status == 200 ? ["removed": "trashed"] : ["code": code, "message": "No."]) }
            let shown = Opened(node: photo.node.with(parentId: .some(m.family.docs.id)), metadata: photo.metadata, nodeKey: nil)
            #expect(await m.phone.vault.removeCopy(shown, whileOnly: version, savedInto: m.family.rootId) == became)
            let path = "/api/drive/nodes/\(photo.id)/while-only/\(version)"
            #expect(m.server.writes == [path])
            let body = try #require(m.server.sent(path, method: "DELETE").first)
            #expect(body["parentId"] as? String == m.family.rootId)
            #expect((body["metadataVersion"] as? NSNumber)?.intValue == 1)
            #expect(body["workspaceId"] as? String == m.family.workspaceId)
        }

        /*
         * The sheet closed while the share's request is on its way: the server makes it, and what it answers is what counts.
         * Fails if closing gives the request up: the copy would be deleted under the person it was just shared with.
         */
        @Test(arguments: [false, true])
        func aGrantSentOutlivesTheSheet(asLink: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (photo, drive) = try await Self.photo(m)
            let vault = m.phone.vault
            let grace = try await vault.checkGrantee(try await Self.grace(m), for: photo)
            let cleaned = try await Self.cleaned(photo, drive, .copy)
            let work = Task {
                try await cleaned.granting { target, version in
                    if asLink {
                        _ = try await vault.createLink(for: target, password: nil, expiresAt: nil, expectedVersionId: version)
                    } else {
                        _ = try await vault.share(target, to: grace, role: "viewer", expectedVersionId: version)
                    }
                }
            }
            m.server.lock.withLock { m.server.manage.beforeVersionGrant = { work.cancel(); Thread.sleep(forTimeInterval: 0.2) } }
            #expect(try await work.value == nil)
            #expect(m.server.node(cleaned.item.id) != nil)
            #expect(try await Self.listed(m).count == 1)
        }

        /*
         * The sheet closed while the last check before the share's request still runs (a write gate held): nothing was sent
         * yet, so nothing is, and the copy goes by the held removal. Fails if the share is made after the sheet is gone, or
         * the stop is taken for a request that got no answer (the copy left, said to be maybe shared).
         */
        @Test(.timeLimit(.minutes(2)), arguments: [false, true])
        func aStopAtTheGateSendsNoGrant(asLink: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (photo, drive) = try await Self.photo(m)
            let vault = m.phone.vault
            let grace = try await vault.checkGrantee(try await Self.grace(m), for: photo)
            let cleaned = try await Self.cleaned(photo, drive, .copy)
            let (arrived, release) = (AsyncStream<Void>.makeStream(), AsyncStream<Void>.makeStream())
            let held = ArchiveSessionsTests.Counter()
            await vault.setBeforeGate { _ in
                guard held.next() == 1 else { return }
                arrived.continuation.yield()
                // Deaf to the stop, as a check under way is: what it lets go of is decided after it.
                await Task.detached { for await _ in release.stream { break } }.value
            }
            let work = Task {
                try await cleaned.granting { target, version in
                    if asLink {
                        _ = try await vault.createLink(for: target, password: nil, expiresAt: nil, expectedVersionId: version)
                    } else {
                        _ = try await vault.share(target, to: grace, role: "viewer", expectedVersionId: version)
                    }
                }
            }
            for await _ in arrived.stream { break }
            work.cancel()
            release.continuation.yield()
            await #expect(throws: CancellationError.self) { _ = try await work.value }
            await vault.setBeforeGate(nil)
            #expect(m.server.lock.withLock { m.server.manage.versionGrants }.isEmpty)
            #expect(!m.server.requested("/api/drive/nodes/\(cleaned.item.id)/versions/\(cleaned.versionId)/\(asLink ? "links" : "shares")", method: "POST"))
            #expect(m.server.node(cleaned.item.id) == nil, "the copy was left")
            #expect(try await Self.listed(m).isEmpty)
        }

        /*
         * A share or link held to a version that gets no definite answer may have been made: thrown as that, which keeps the
         * copy. Refused, it wasn't. One held to no version fails as it always has. Fails if either is taken for the other.
         */
        @Test(arguments: [(503, true), (408, true), (500, true), (200, true), (403, false), (404, false), (409, false), (429, false)])
        func aGrantWithNoDefiniteAnswerMayHaveBeenMade(status: Int, unknown: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (photo, _) = try await Self.photo(m)
            let vault = m.phone.vault
            let grace = try await vault.checkGrantee(try await Self.grace(m), for: photo)
            let version = try #require(photo.node.currentVersion?.id)
            // 200: an answer that doesn't read.
            m.server.lock.withLock { m.server.manage.versionGrantRefusal = (status, ["message": "No."]) }
            for grant in [{ @Sendable in _ = try await vault.share(photo, to: grace, role: "viewer", expectedVersionId: version) },
                          { @Sendable in _ = try await vault.createLink(for: photo, password: nil, expiresAt: nil, expectedVersionId: version) }] as [@Sendable () async throws -> Void] {
                do {
                    try await grant()
                    Issue.record("not refused")
                } catch {
                    #expect((error is GrantUnknown) == unknown, "\(error)")
                }
            }
            m.server.lock.withLock { m.server.manage.shareAnswer = (503, ["message": "No."]) }
            await #expect(throws: DriveAPIError.self) { _ = try await vault.share(photo, to: grace, role: "viewer") }
        }

        /*
         * Another manager turned Sharing off, or it can't be asked: a share without location, and the Replace question's
         * confirmation, check the family afresh and stop in the server's words, with nobody looked up and nothing made or
         * deleted. Fails if what this phone last accepted is taken for it (the original would be gone by the refusal).
         */
        @Test(arguments: [ImageClean.Mode.copy, .replace], [true, false])
        func anActChecksTheFamilyAfreshBeforeItMakesOrDeletesAnything(mode: ImageClean.Mode, answers: Bool) async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (photo, drive) = try await Self.photo(m)
            if answers { try m.server.creatorSetsSharing(.off) } else { m.server.lock.withLock { m.server.rostersFail = true } }
            m.server.clearRequests()
            var reached = false
            do {
                _ = try await ImageClean.act(drive, item: photo, mode: mode, before: { reached = true }) { _, _, _ in reached = true }
                Issue.record("not refused")
            } catch {
                if answers { #expect(ErrorWords.say(error) == "Your family’s managers haven’t turned on sharing for you.") }
            }
            #expect(!reached)
            #expect(m.server.writes.isEmpty)
            #expect(m.server.node(photo.id)?.currentVersion?.id == photo.node.currentVersion?.id)
        }

        /*
         * The Replace question reads the folders above and their grants as they are when it is asked. Since this phone listed
         * the photo, its folder was moved into another, which someone shared with Priya. Fails if either is read from what the
         * phone had: the question would name nobody outside the family.
         */
        @Test func theReplaceQuestionReadsThePathAndItsGrantsAsTheyAreNow() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.view(m)
            let vault = m.phone.vault
            let trips = try await vault.createFolder(in: m.family.rootId, name: "Trips")
            let album = try await vault.createFolder(in: m.family.rootId, name: "Album")
            _ = try await vault.children(of: album.id)
            let inner = try await vault.createFolder(in: album.id, name: "Inner")
            let shown = try #require(try await vault.children(of: album.id).first { $0.id == inner.id })
            _ = try await vault.children(of: trips.id)
            // Another device moves the album, and another member shares where it went. The move is made here, since it takes
            // the keys; then the phone reads the album back where it was, and the server moves on without it.
            let before = try #require(m.server.node(album.id))
            _ = try await vault.move(album.id, to: trips.id)
            let moved = try #require(m.server.node(album.id))
            #expect(moved.parentId == trips.id)
            m.server.put(before)
            await vault.forget(album.id)
            _ = try await vault.listChildren(of: m.family.rootId, in: m.family.workspaceId)
            m.server.put(moved)
            m.server.lock.withLock {
                m.server.manage.nodeShares[trips.id] = [["id": UUID().uuidString.lowercased(), "role": "viewer", "keyEpoch": 1, "suite": 4, "createdAt": "2026-12-01T10:00:00.000Z",
                                                         "grantee": ["id": UUID().uuidString.lowercased(), "name": "Priya Nair", "email": "priya@example.com"]]]
            }
            // By what this phone holds, the album is still under the top folder, shared with nobody.
            let held = await vault.familyReach(shown, family: "Lindqvist family") { _ in nil }
            #expect(held.people.isEmpty && held.complete)
            let now = await vault.reachNow(shown, family: "Lindqvist family")
            #expect(ImageClean.whoHadIt(now) == "Everyone in Lindqvist family and Priya Nair could already have opened or kept it.")
        }

        /*
         * Replace and delete the original in a family folder: the cleaned version becomes the file's, every earlier one is
         * deleted held to it, and the link made is held to it too. Fails if a version with the details is left behind, or
         * the family's write gate refuses either step.
         */
        @Test func replacingAFamilyPhotoLeavesOnlyTheCleanedVersion() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            try await m.phone.vault.useMirrorOfItsOwn()
            m.server.lock.withLock { m.server.keepsHistory = true }
            let (photo, drive) = try await Self.photo(m)
            let original = try #require(photo.node.currentVersion?.id)
            let cleaned = try await Self.cleaned(photo, drive, .replace)
            #expect(cleaned.item.id == photo.id)
            #expect(cleaned.versionId != original && m.server.requested("/api/drive/nodes/\(photo.id)/history/beneath/\(cleaned.versionId)", method: "DELETE"))
            #expect(m.server.lock.withLock { m.server.earlier[photo.id] ?? [] }.isEmpty)
            let vault = m.phone.vault
            #expect(try await cleaned.granting { target, version in
                _ = try await vault.createLink(for: target, password: nil, expiresAt: nil, expectedVersionId: version)
            } == nil)
            #expect(m.server.lock.withLock { m.server.manage.versionGrants } == ["\(photo.id)/\(cleaned.versionId)/links"])
        }

        /*
         * The family's setting doesn't let this account share: refused before anyone is looked up and before a photo would
         * be cleaned or its original deleted. Fails if it is refused only where the share is made.
         */
        @Test func aShareTheSettingDoesNotAllowIsRefusedBeforeAnythingIsDone() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let grace = try await Self.grace(m)
            _ = try await Self.view(m)
            let file = try #require(try await m.phone.vault.children(of: m.family.rootId).first { $0.id == m.family.fileId })
            m.server.clearRequests()
            await #expect(throws: DriveAPIError.self) { _ = try await m.phone.vault.checkGrantee(grace, for: file) }
            await #expect(throws: DriveAPIError.self) { try await m.phone.vault.requireMayShare(file) }
            #expect(m.server.writes.isEmpty)
            #expect(!m.server.requested("/api/auth/contacts/lookup", method: "POST"))
        }

        /*
         * My files: someone is taken out of this account's own list of shares before the End is sent. Refused (they were shared
         * with again since: 409 `conflict`, in the server's words), they go back, so the newer share is sealed at the next key
         * change; with no answer they stay out, since it may have ended; and one that wasn't there isn't put there.
         */
        @Test func aRefusedStopSharingInMyFilesPutsThemBack() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            _ = try await Self.view(m)
            let item = opened("0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e11", parent: m.family.personalRoot.id, workspace: m.family.personal)
            @Sendable func share(_ grantee: String) -> ShareView {
                ShareView(id: UUID().uuidString.lowercased(), role: "viewer", keyEpoch: 1, createdAt: "", suite: 4, grantee: .init(id: grantee, name: "Sam", email: "sam@example.com"))
            }
            let link = LinkView(id: "0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e12", keyEpoch: 1, secretEnvelope: nil, hasPassword: false, expiresAt: nil, useCount: 0, lastUsedAt: nil, createdAt: "")
            let vault = m.phone.vault
            try await vault.saveLedger(node: item.id, grantee: "sam", link: link.id)
            let words = "This was shared with them again. Refresh to see it."
            m.server.lock.withLock { m.server.manage.endRefusal = (409, ["code": "conflict", "message": words]) }
            for end in [{ @Sendable in try await vault.revokeShare(share("sam"), for: item) }, { @Sendable in try await vault.revokeLink(link, for: item) },
                        { @Sendable in try await vault.revokeShare(share("ana"), for: item) }] as [@Sendable () async throws -> Void] {
                do {
                    try await end()
                    Issue.record("not refused")
                } catch {
                    #expect(ErrorWords.say(error) == words)
                }
            }
            #expect(try await vault.savedLedger() == SharingLedger(shares: [item.id: ["sam"]], links: [link.id: item.id]))
            m.server.lock.withLock { m.server.manage.endRefusal = (503, ["message": "Down."]) }
            await #expect(throws: StopUnanswered.self) { try await vault.revokeShare(share("sam"), for: item) }
            await #expect(throws: StopUnanswered.self) { try await vault.revokeLink(link, for: item) }
            #expect(try await vault.savedLedger() == SharingLedger())
        }

        /*
         * A node the server didn't apply the first time (stale) and did the next is counted once in the report: only nodes
         * the server applied count. Fails if a refused batch's carry is counted too.
         */
        @Test func theReportCountsOnlyNodesTheServerApplied() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let (_, link, _, _) = try await Self.sharedFile(m)
            let target = try Self.fileRunWithLink(m, link)
            final class Once: @unchecked Sendable { var done = false }
            let once = Once()
            let server = m.server
            let file = m.family.fileId
            m.server.lock.withLock {
                server.rotations.beforeRotationSend = { _ in
                    guard !once.done else { return }
                    once.done = true
                    // Another change to the file lands first: this batch is stale for it.
                    server.lock.withLock { server.change(file) { $0["changeSeq"] = 9_999 } }
                }
            }
            let carried = try await m.phone.vault.resumeItemRotation(target)
            #expect(carried.carried == 1)
            #expect(!m.server.running(file))
        }

        /* A session that ended while a manager's device re-keys stops it and is said, never taken for an item left due. */
        @Test func aSessionThatEndsWhileReKeyingIsThrown() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let view = try await Self.view(m)
            m.server.lock.withLock { m.server.manage.rekeysAnswer = (401, ["message": "Sign in."]) }
            do {
                _ = try await m.phone.sync.rekeyDueItems(view)
                Issue.record("not thrown")
            } catch {
                #expect(endsSession(error))
            }
        }

        /* The server's refusals of a family share say what happened, in the owner's words; which cap on links was met is the server's to say. */
        @Test func aShareToAMemberOrOverAnothersIsSaidInItsWords() async throws {
            let m = try await FamilyManageTests.managed()
            defer { m.phone.done() }
            let elsewhere = "0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d0d"
            for (code, words) in [("member", "They’re in your family, so they can already open this."),
                                  ("shared-by-other", "Someone in your family already shared this with them. Only they or a family manager can change it."),
                                  ("too-many-shares", "It’s shared with as many people as it can be. Stop sharing with someone first."),
                                  ("too-many-links", "This family has 1,000 links that change files. Turn one off first.")] {
                let sent = code == "too-many-links" ? words : "Refused."
                m.server.lock.withLock { m.server.manage.shareAnswer = (409, ["code": code, "message": sent]) }
                do {
                    _ = try await m.phone.vault.api.createShare(nodeId: m.family.fileId, body: ["workspaceId": elsewhere], kept: DriveAPI.Dispatch())
                    Issue.record("not refused")
                } catch DriveAPIError.server(409, let said) {
                    #expect(said == words)
                }
            }
        }
    }
}

private extension Vault {
    func saveLedger(node: String, grantee: String, link: String) async throws {
        _ = try await updateSettings {
            $0.ledger.addShare(node: node, grantee: grantee)
            $0.ledger.addLink(link, node: node)
        }
    }

    func savedLedger() async throws -> SharingLedger { try await loadSettings().ledger }
}
