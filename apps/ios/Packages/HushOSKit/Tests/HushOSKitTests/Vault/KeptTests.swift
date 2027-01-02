import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * What the owner's phone does with the keys and names the server kept when someone else's move or rename replaced them
 * (Vault+Kept), with the real core against a fake server that keeps and numbers as the real one does (KeptShelf).
 */
extension OnFakeDrive {
@Suite struct KeptTests {
    static let carol = "c1c26e88-6ce1-4df7-8255-6541e9bc5bdc"
    static let dave = "db3965a1-151b-4107-8d6e-69e93070d0a9"

    /* Each request as it was sent, and its body. */
    final class Sent: @unchecked Sendable {
        private let lock = NSLock()
        private var held: [(path: [String], body: [String: Any])] = []
        func add(_ path: [String], _ body: [String: Any]) { lock.withLock { held.append((path, body)) } }
        var all: [(path: [String], body: [String: Any])] { lock.withLock { held } }
        func bodies(_ last: String) -> [[String: Any]] { all.filter { $0.path.last == last }.map(\.body) }
    }

    /* What the passes take the time from. */
    final class Clock: @unchecked Sendable {
        private let lock = NSLock()
        private var at = Date(timeIntervalSince1970: 1_800_000_000)
        var now: Date { lock.withLock { at } }
        func pass(_ seconds: TimeInterval) { lock.withLock { at += seconds } }
    }
    let clock = Clock()

    struct Bench {
        let server: FakeDrive
        let shelf: KeptShelf
        let vault: Vault
        let sent: Sent
        let folder: URL
    }

    func bench(sibling: Bool = false) async throws -> Bench {
        let server = try FakeDrive(sibling: sibling)
        let shelf = server.keeping()
        let sent = Sent()
        server.intercept = { method, path, body in
            if method == "POST" { sent.add(path, body) }
            return nil
        }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("kept-" + UUID().uuidString, isDirectory: true)
        return Bench(server: server, shelf: shelf, vault: try await phone(server, folder), sent: sent, folder: folder)
    }

    /* A phone of the owner's, with what it wrote down in `folder`: the same folder is the app opened again. */
    func phone(_ server: FakeDrive, _ folder: URL) async throws -> Vault {
        let vault = try await RotationTests().readyVault(server)
        await vault.writeDown(in: folder, clock: clock)
        return vault
    }

    /* One look after a sync that said what the server's feed says now, a minute after the last one unless it says otherwise. */
    @discardableResult
    func look(_ vault: Vault, _ shelf: KeptShelf, in workspace: String, after seconds: TimeInterval = 60) async -> [RestoredItem] {
        clock.pass(seconds)
        await vault.heard(kept: !shelf.isEmpty, head: shelf.head, of: workspace)
        return await pass(vault, in: workspace)
    }

    func pass(_ vault: Vault, in workspace: String) async -> [RestoredItem] {
        let restored = Restored()
        for ws in await vault.keptToCheck() {
            await vault.checkKept(in: ws, walk: { await vault.changeKeys(of: $0) }) { restored.add($0) }
        }
        return restored.all
    }

    final class Restored: @unchecked Sendable {
        private let lock = NSLock()
        private var held: [RestoredItem] = []
        func add(_ item: RestoredItem) { lock.withLock { held.append(item) } }
        var all: [RestoredItem] { lock.withLock { held } }
    }

    /* Every item opens from the workspace's key down, and nothing waits. */
    func isWhole(_ server: FakeDrive, _ shelf: KeptShelf) throws {
        for (id, _) in server.nodes { #expect(throws: Never.self) { try server.record(id) } }
        #expect(shelf.isEmpty)
    }

    /*
     * The whole way, from the drive's own feed: a sync hears that something is kept, the item is put right, and the next sync hears
     * there is nothing left. Fails if the feed's word isn't taken in, or if the drive's list keeps the row as it was broken.
     */
    @Test func aSyncHearsThatSomethingIsKept() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        await b.vault.useMirror(try #require(Mirror(url: b.folder.appendingPathExtension("sqlite"))), page: 500)
        #expect(await b.vault.buildCatalogue())
        #expect(await b.vault.keptToCheck().isEmpty)
        try server.movedBy(Self.carol, server.a, to: server.b, .garbage)
        _ = try await b.vault.sync()
        #expect(await b.vault.catalogueChildren(of: server.b)?.map(\.id).contains(server.a) != true)
        #expect(await b.vault.keptToCheck() == [server.workspace])
        #expect(await pass(b.vault, in: server.workspace).map(\.ref.nodeId) == [server.a])
        _ = try await b.vault.sync()
        #expect(await b.vault.keptToCheck().isEmpty)
        #expect(await b.vault.catalogueChildren(of: server.b)?.map(\.name).sorted() == ["A", "g.txt"])
        #expect(await b.vault.catalogueChildren(of: server.a)?.map(\.name) == ["f.txt"])
        try isWhole(server, shelf)
    }

    // MARK: Nothing to repair

    /* An honest move is confirmed at the number it was checked at, and nothing else is sent or said. */
    @Test func anHonestMoveIsConfirmedAndNothingIsSaid() async throws {
        let b = try await bench()
        try b.server.movedBy(Self.carol, b.server.f, to: b.server.b)
        let seq = try #require(b.server.nodes[b.server.f]?.changeSeq)
        #expect(await look(b.vault, b.shelf, in: b.server.workspace).isEmpty)
        #expect(b.shelf.confirmed.map { $0.map(\.id) } == [[b.server.f]])
        #expect(b.shelf.confirmed.first?.first?.changeSeq == seq)
        #expect(b.sent.bodies("parent").isEmpty && b.sent.bodies("metadata").isEmpty && !b.server.rotationStarted)
        try isWhole(b.server, b.shelf)
    }

    /*
     * An answer of the real server's (packages/drive's server.kept-reply.test.ts holds the fixture to it), as this app's client
     * reads it and hands it on. Fails if anything on the way changes an id, a number or an envelope: the core would refuse the
     * page, or open nothing.
     */
    @Test func aRealServersAnswerIsJudgedAsItCame() async throws {
        struct Real: Decodable {
            let workspaceId: String
            let workspaceKey: String
            let items: [String: String]
            let reply: String
        }
        let real = try JSONDecoder().decode(Real.self, from: Data(contentsOf: Checkout.file("crates/hushos-core/fixtures/kept-reply.json")))
        let b = try await bench()
        let reply = try JSONSerialization.jsonObject(with: Data(real.reply.utf8))
        b.server.intercept = { _, parts, _ in parts.last == "kept" ? (200, reply) : nil }
        let body = try await b.vault.api.kept(workspaceId: real.workspaceId)
        let rows = try JSONDecoder().decode(KeptRows.self, from: body)
        #expect(rows.items.count == 6)
        let judged = try judgeKept(workspaceId: real.workspaceId, workspaceKeys: [KeptWorkspaceKey(version: 1, key: try base64urlDecode(value: real.workspaceKey))],
                                   page: String(decoding: body, as: UTF8.self))
        let answers = Dictionary(uniqueKeysWithValues: judged.verdicts().map { ($0.id, $0.answer) })
        #expect(answers[try #require(real.items["honest"])] == .confirm)
        guard case .repair(let key, _, _, let by) = answers[try #require(real.items["lost"])] else { Issue.record("not repaired"); return }
        #expect(try key?.from == [#require(real.items["from"])] && by == real.items["by"])
        #expect(judged.nameOf(nodeId: try #require(real.items["renamed"]))?.name == "renamed.txt")
        // A name nothing opens is taken along by a key change, and once one has done that, marked, there is no more to do.
        guard case .repair(nil, nil, newKeys: true, _) = answers[try #require(real.items["unnamed"])] else { Issue.record("not to be carried"); return }
        #expect(answers[try #require(real.items["marked"])] == .confirm)
        let page = KeptPage(text: String(decoding: body, as: UTF8.self), rows: rows, judged: judged)
        #expect(Set(real.items.filter { page.isFrozen($0.value) }.keys) == ["frozen"])
    }

    /* The app may name a drive in capitals; the server's ids reach the core as they came, or it would refuse every page. */
    @Test func aDriveNamedInCapitalsIsStillLookedThrough() async throws {
        let b = try await bench()
        try b.server.movedBy(Self.carol, b.server.f, to: b.server.b)
        await b.vault.heard(kept: true, head: b.shelf.head, of: b.server.workspace.uppercased())
        await b.vault.checkKept(in: b.server.workspace.uppercased(), walk: { _ in .nothing }) { _ in }
        #expect(b.shelf.isEmpty)
    }

    /* Two thousand honest moves, as a folder emptied by someone: all confirmed in one pass, a page at a time. */
    @Test func twoThousandHonestMovesAreConfirmedInOnePass() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        let a = try #require(server.currentKey(server.a))
        for n in 0 ..< 2000 {
            let id = try server.addedBy(Self.dave, to: server.a, under: a, name: "\(n).txt")
            try server.movedBy(Self.carol, id, to: server.b)
        }
        let started = ContinuousClock.now
        #expect(await look(b.vault, shelf, in: server.workspace).isEmpty)
        print("2,000 honest moves: \(ContinuousClock.now - started)")
        #expect(shelf.isEmpty)
        #expect(shelf.asked.count == 10 && shelf.confirmed.map(\.count) == Array(repeating: 200, count: 10))
    }

    // MARK: Repairs

    /*
     * A move whose key opens for nobody: the kept one goes back by a move naming the row it was found wrong in and its epoch,
     * never as the same key, and the item gets new ones. Nobody is asked anything, and the app hears whose change it was.
     */
    @Test func aMoveThatOpensForNobodyIsPutRight() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.movedBy(Self.carol, server.f, to: server.b, .garbage)
        let seq = try #require(server.nodes[server.f]?.changeSeq)
        let restored = await look(b.vault, shelf, in: server.workspace)
        #expect(restored == [RestoredItem(ref: NodeRef(workspaceId: server.workspace, nodeId: server.f), by: Self.carol)])
        let move = try #require(b.sent.bodies("parent").first)
        #expect(move["parentId"] as? String == server.b && move["keyEpoch"] as? Int == 1 && move["changeSeq"] as? Int == seq)
        #expect(move["sameKey"] == nil)
        #expect(server.nodes[server.f]?.keyEpoch == 2)
        #expect(try server.record(server.f) == "f.txt")
        try isWhole(server, shelf)
    }

    /*
     * A folder's key swapped for another that opens, and a second device that saw the other puts a file in under it, and another
     * was there before. After the repair both open, under the folder's new key. Fails if the key change takes what only the kept
     * key opens for broken.
     */
    @Test func whatASecondDeviceWroteUnderASwappedKeyOpensAfterTheRepair() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        let other = try randomBytes(length: 32)
        try server.movedBy(Self.carol, server.a, to: server.b, .swapped(other))
        let late = try server.addedBy(Self.dave, to: server.a, under: other, name: "late.txt")
        let restored = await look(b.vault, shelf, in: server.workspace)
        #expect(restored.map(\.ref.nodeId) == [server.a])
        #expect(server.nodes[server.a]?.parentId == server.b)
        #expect(try server.record(late) == "late.txt" && server.record(server.f) == "f.txt" && server.record(server.a) == "A")
        try isWhole(server, shelf)
    }

    /* Swapped, and renamed under the other key: both the key and the name go back, and what is under either opens. */
    @Test func aSwappedKeyWithANameUnderItGivesBothBack() async throws {
        let b = try await bench()
        let other = try randomBytes(length: 32)
        try b.server.movedBy(Self.carol, b.server.a, to: b.server.b, .swapped(other))
        try b.server.renamedBy(Self.carol, b.server.a, to: "Mine now", under: other)
        await look(b.vault, b.shelf, in: b.server.workspace)
        #expect(try b.server.record(b.server.a) == "Mine now")
        try isWhole(b.server, b.shelf)
    }

    /* Only the name is lost: the last one that opens goes back, re-sealed, never as the owner's own; no keys change, and it is confirmed. */
    @Test func aNameThatOpensForNobodyGoesBackWithoutNewKeys() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.renamedBy(Self.carol, server.g, to: nil)
        let seq = try #require(server.nodes[server.g]?.changeSeq)
        let restored = await look(b.vault, shelf, in: server.workspace)
        #expect(restored.map(\.by) == [Self.carol])
        #expect(b.sent.bodies("metadata").first?["changeSeq"] as? Int == seq)
        #expect(try server.record(server.g) == "g.txt" && server.nodes[server.g]?.keyEpoch == 1 && !server.rotationStarted)
        #expect(shelf.confirmed.last?.map(\.id) == [server.g])
        // G's name was the owner's own and verified: it is theirs again. F's, a stranger's, isn't made theirs.
        #expect(server.statements["rename:" + server.g] == "ordinary")
        try server.renamedBy(Self.carol, server.f, to: nil)
        await look(b.vault, shelf, in: server.workspace)
        #expect(server.statements["rename:" + server.f] == "resealed")
        try isWhole(server, shelf)
    }

    /* One signed in version 2, whose other half nobody here has, goes back too, re-sealed. Fails if the item waits for it. */
    @Test func aNameInVersionTwoGoesBackReSealed() async throws {
        let b = try await bench()
        try b.server.inVersionTwo(b.server.g)
        try b.server.renamedBy(Self.carol, b.server.g, to: nil)
        await look(b.vault, b.shelf, in: b.server.workspace)
        #expect(try b.server.record(b.server.g) == "g.txt")
        #expect(b.server.statements["rename:" + b.server.g] == "resealed")
    }

    /*
     * A folder nobody can say the right key of: its first name never opened, its key was swapped, renamed under that, then replaced
     * by one that opens for nobody. Nothing is put back or said; the key change opens what is inside with whichever key it had.
     * Fails if a folder whose own row doesn't open can't have its keys changed.
     */
    @Test func aFolderWhoseRightKeyNothingSaysIsReKeyedWithEach() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        let other = try randomBytes(length: 32)
        try server.locked {
            let old = try #require(server.nodes[server.a])
            server.nodes[server.a] = old.placed(old.parentId, parentKeyEpoch: 1, keyEnvelope: old.keyEnvelope, changeSeq: shelf.next(),
                                                name: (1, base64urlEncode(bytes: try randomBytes(length: 300))))
        }
        try server.movedBy(Self.carol, server.a, to: server.b, .swapped(other))
        let late = try server.addedBy(Self.dave, to: server.a, under: other, name: "late.txt")
        try server.renamedBy(Self.carol, server.a, to: "Theirs", under: other)
        try server.movedBy(Self.carol, server.a, to: server.root, .garbage)
        #expect(await look(b.vault, shelf, in: server.workspace).isEmpty)
        #expect(b.sent.bodies("parent").isEmpty)
        #expect(try server.record(server.a) == "Theirs" && server.record(server.f) == "f.txt" && server.record(late) == "late.txt")
        try isWhole(server, shelf)
        // One change did it: none is owed any more, or a second would seal everything in the folder again, and one after that.
        #expect(await b.vault.rotationsOwed.entries(in: server.workspace).isEmpty)
        #expect(server.nodes[server.a]?.keyEpoch == 2)
    }

    /* The row held from before a repair is the one the server has after it, so the next write is made from that. */
    @Test func theRowHeldIsTheRepairedOne() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        for folder in [server.root, server.b] { _ = try await b.vault.listChildren(of: folder) }
        try server.renamedBy(Self.carol, server.g, to: nil)
        await look(b.vault, shelf, in: server.workspace)
        #expect(await b.vault.item(server.g)?.node.metadataVersion == 3)
        #expect(await b.vault.item(server.g)?.node.changeSeq == server.nodes[server.g]?.changeSeq)
    }

    /*
     * Moved into a folder whose own key never opened: out, to the top folder. Never back where it came from, which may be shared
     * with other people by now.
     */
    @Test func itComesOutOfAFolderThatNeverOpensToTheTop() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        // B never opened for anyone, with nothing kept of it.
        try server.locked {
            let old = try #require(server.nodes[server.b])
            server.nodes[server.b] = old.placed(server.root, parentKeyEpoch: 1, keyEnvelope: base64urlEncode(bytes: try randomBytes(length: 72)), changeSeq: shelf.next())
        }
        try server.movedBy(Self.carol, server.f, to: server.b, .garbage)
        await look(b.vault, shelf, in: server.workspace)
        #expect(server.nodes[server.f]?.parentId == server.root)
        #expect(try server.record(server.f) == "f.txt")
        #expect(shelf.isEmpty)
    }

    // MARK: Cut off

    /*
     * The app ends at each step of a repair, as the server did or didn't hear it. The next opening of the same phone finishes it,
     * and so does another device of the owner's that knows nothing of it but the server's rows.
     */
    @Test(arguments: ["parent", "rotation", "nodes"], [false, true]) func aRepairCutOffIsFinishedByTheNextOpening(at step: String, landed: Bool) async throws {
        for another in [false, true] {
            let b = try await bench()
            let (server, shelf) = (b.server, b.shelf)
            let other = try randomBytes(length: 32)
            try server.movedBy(Self.carol, server.a, to: server.b, .swapped(other))
            let late = try server.addedBy(Self.dave, to: server.a, under: other, name: "late.txt")
            let cut = Cut()
            server.intercept = { method, path, _ in
                if method == "POST", path.last == step, cut.now(landed ? .answer : .request) { throw URLError(.networkConnectionLost) }
                return cut.isDown ? (503, ["message": "Down"]) : nil
            }
            server.afterAnswer = { method, path in if method == "POST", path.last == step, cut.drop() { throw URLError(.networkConnectionLost) } }
            await look(b.vault, shelf, in: server.workspace)
            #expect(cut.isDown)
            #expect(!shelf.isEmpty)
            cut.up()
            let next = try await phone(server, another ? b.folder.appendingPathComponent("other") : b.folder)
            for _ in 0 ..< 3 {
                // As the app does after each sync: what is owed, then what is kept.
                for root in await next.keyChangesOwed() { _ = await next.changeKeys(of: root) }
                await look(next, shelf, in: server.workspace)
            }
            #expect(try server.record(server.a) == "A" && server.record(late) == "late.txt" && server.record(server.f) == "f.txt")
            try isWhole(server, shelf)
            #expect(await next.keyChangesOwed().isEmpty)
        }
    }

    /* The connection goes once, at a step: before the server heard, or after it acted. Nothing answers from then until `up`. */
    final class Cut: @unchecked Sendable {
        enum Where { case request, answer }
        private let lock = NSLock()
        private var state = 0 // 0 armed, 1 the answer is lost, 2 down, 3 over
        func now(_ where: Where) -> Bool {
            lock.withLock {
                guard state == 0 else { return false }
                state = `where` == .request ? 2 : 1
                return state == 2
            }
        }
        func drop() -> Bool { lock.withLock { if state == 1 { state = 2; return true } else { return false } } }
        var isDown: Bool { lock.withLock { state == 2 } }
        func up() { lock.withLock { state = 3 } }
    }

    // MARK: What a key change set aside

    /*
     * An item in a folder a key change set aside, whose key opens for nobody: left as it is. A key change of it would end at once
     * with nothing done, and the item be taken for put right. Fails if one is begun, anything is sent about the item, or it is
     * told of as restored.
     */
    @Test func anItemInAFolderAKeyChangeSetAsideIsLeftAlone() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.movedBy(Self.carol, server.f, to: server.b, .garbage)
        try server.mark(server.b) { $0.frozen = true }
        #expect(await look(b.vault, shelf, in: server.workspace).isEmpty)
        #expect(b.sent.all.isEmpty, "\(b.sent.all.map(\.path))")
        #expect(await b.vault.rotationsOwed.entries(in: server.workspace).isEmpty)
        #expect(server.nodes[server.f]?.keyEpoch == 1 && !shelf.isEmpty)
        // Nor asked about at every look: again after some hours, still with nothing sent.
        let asked = shelf.asked.count
        await look(b.vault, shelf, in: server.workspace)
        #expect(shelf.asked.count == asked)
        await look(b.vault, shelf, in: server.workspace, after: KeptLooks.setAside)
        #expect(shelf.asked.count > asked && b.sent.all.isEmpty)
    }

    /*
     * One set aside itself, a key kept for it opening: it gets that key and then new ones, by a change begun for a set-aside
     * item. Fails if an ordinary one is begun, which ends at once with the item as it was.
     */
    @Test func anItemAKeyChangeSetAsideIsPutRight() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.movedBy(Self.carol, server.f, to: server.b, .garbage)
        try server.mark(server.f) { $0.frozen = true }
        for _ in 0 ..< 2 { await look(b.vault, shelf, in: server.workspace) }
        #expect(server.starts.map(\.id) == [server.f] && server.starts.allSatisfy(\.frozen))
        #expect(server.nodes[server.f]?.frozen != true && server.nodes[server.f]?.keyEpoch == 2)
        #expect(await b.vault.rotationsOwed.entries(in: server.workspace).isEmpty)
        try isWhole(server, shelf)
    }

    /*
     * The same with its name written over too: the key goes back, and the name with the new keys, in one change. Fails if the name is
     * sent first, which the server refuses while the item is set aside: it would stay as it is for good.
     */
    @Test func anItemSetAsideGetsItsNameBackWithItsNewKeys() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.renamedBy(Self.carol, server.f, to: nil)
        try server.movedBy(Self.carol, server.f, to: server.b, .garbage)
        try server.mark(server.f) { $0.frozen = true }
        server.intercept = { method, path, body in
            if method == "POST" { b.sent.add(path, body) }
            let aside = path.last == "metadata" && server.nodes[server.f]?.frozen == true
            return aside ? (409, ["code": "frozen", "message": "This item can’t be changed right now."]) : nil
        }
        var restored: [RestoredItem] = []
        for _ in 0 ..< 2 { restored += await look(b.vault, shelf, in: server.workspace) }
        #expect(server.nodes[server.f]?.frozen != true && server.nodes[server.f]?.keyEpoch == 2)
        #expect(try server.record(server.f) == "f.txt")
        #expect(b.sent.bodies("metadata").isEmpty)
        #expect(restored == [RestoredItem(ref: NodeRef(workspaceId: server.workspace, nodeId: server.f), by: Self.carol)])
        try isWhole(server, shelf)
    }

    /*
     * The same, but the key is gone again as the change begins, so the change leaves the item as it was: nothing is said to be
     * back. Fails if it is said once the change ended, whatever that came to: its name is still written over.
     */
    @Test func anItemItsChangeSetsAsideAgainIsNotSaidToBeBack() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.renamedBy(Self.carol, server.f, to: nil)
        try server.movedBy(Self.carol, server.f, to: server.b, .garbage)
        try server.mark(server.f) { $0.frozen = true }
        let noise = base64urlEncode(bytes: try randomBytes(length: 72))
        server.intercept = { method, path, _ in
            guard method == "POST", path.last == "rotation", shelf.keys[server.f] != nil else { return nil }
            (shelf.keys[server.f], shelf.names[server.f]) = (nil, nil)
            try server.mark(server.f) { $0 = $0.at(epoch: $0.keyEpoch, parentKeyEpoch: $0.parentKeyEpoch, keyEnvelope: noise); $0.frozen = true }
            return nil
        }
        #expect(await look(b.vault, shelf, in: server.workspace).isEmpty)
        #expect(server.starts.contains { $0.id == server.f && $0.frozen } && server.running.isEmpty)
        #expect(server.freezes == [[server.f]])
        #expect(server.nodes[server.f]?.keyEpoch == 1)
    }

    /*
     * An item with a name nothing opens, moved so that its key doesn't either: the key goes back, and its key change takes the
     * name along as it is. Fails if the name holds up the item's change, and with it every other in the drive.
     */
    @Test func anItemWithNoNameThatOpensGetsItsKeyBackAndNewOnes() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.nameless(server.f)
        let name = server.nodes[server.f]?.metadataEnvelope
        try server.movedBy(Self.carol, server.f, to: server.b, .garbage)
        try server.movedBy(Self.carol, server.g, to: server.a, .garbage)
        for _ in 0 ..< 2 { await look(b.vault, shelf, in: server.workspace) }
        #expect(server.nodes[server.f]?.keyEpoch == 2 && server.currentKey(server.f) != nil)
        #expect(server.nodes[server.f]?.metadataUnopened == true && server.nodes[server.f]?.metadataEnvelope == name)
        #expect(try server.record(server.g) == "g.txt" && server.nodes[server.g]?.keyEpoch == 2)
        #expect(server.running.isEmpty && shelf.isEmpty)
        #expect(await b.vault.rotationsOwed.entries(in: server.workspace).isEmpty)
    }

    /*
     * A folder's key change meets a file whose name, or version, an earlier change took along since nothing opened it. It goes
     * along again, byte for byte, even where this app's key happens to open what is marked: sealed again it would be someone
     * else's, taken for the file's own.
     */
    @Test(arguments: [false, true]) func aKeyChangeTakesAlongWhatIsMarked(version: Bool) async throws {
        let b = try await bench()
        let server = b.server
        try server.mark(server.f) { row in
            if !version { row.metadataUnopened = true } else {
                var current = try #require(row.currentVersion)
                current.unopened = true
                row = row.with(version: .some(current))
            }
        }
        func envelope() -> String? { version ? server.nodes[server.f]?.currentVersion?.contentKeyEnvelope : server.nodes[server.f]?.metadataEnvelope }
        let before = envelope()
        _ = try await b.vault.listChildren(of: server.root)
        _ = try await b.vault.rotate(try await b.vault.resolve(server.a))
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[server.f]?.keyEpoch == 2)
        #expect(envelope() == before && server.running.isEmpty && server.looks.isEmpty)
    }

    /*
     * A link whose secret only a former key of its file opens, in a folder's key change. The drive's feed last said that nothing
     * is kept, and it is an old answer. The link goes on, under the file's new key. Fails if its end is sent before the file's
     * own page was read: a link ends for good, and nobody is told.
     */
    @Test func aLinkOnlyAKeptKeyOpensStandsAfterAKeyChange() async throws {
        let owed = OwedWritesTests()
        defer { owed.done() }
        let account = try await owed.account()
        let (server, vault) = (account.feed.drive, account.vault)
        let shelf = server.keeping()
        let link = UUID().uuidString.lowercased()
        var document = try account.contacts.document(root: account.root)
        document["sharing"] = ["shares": [String: Any](), "links": [link: server.f]]
        try account.contacts.replace(document, root: account.root)
        let other = try randomBytes(length: 32)
        let made = try linkCreate(ctx: LinkContext(workspaceId: server.workspace, nodeId: server.f, keyEpoch: 1, linkId: link), nodeKey: other, password: nil)
        try server.swappedAndBack(Self.carol, server.f, other)
        server.rotationLinks[server.f] = [["id": link, "hasPassword": false, "secretEnvelope": made.secretEnvelope, "kdfVersion": Int(linkKdfVersion())]]
        let sent = Sent()
        server.intercept = { method, path, body in
            if method == "POST" { sent.add(path, body) }
            return nil
        }
        await vault.heard(kept: false, head: shelf.head, of: server.workspace)
        _ = try await vault.rotate(try #require(await vault.item(server.a)))
        let ended = sent.bodies("nodes").flatMap { $0["nodes"] as? [[String: Any]] ?? [] }
            .flatMap { ($0["rotated"] as? [String: Any])?["unsealableLinks"] as? [String] ?? [] }
        #expect(ended.isEmpty)
        let sealed = try #require(server.linksSealed[link])
        #expect(sealed.epoch == 2 && server.nodes[server.f]?.keyEpoch == 2)
        #expect(throws: Never.self) {
            try linkSecretOpen(ctx: LinkContext(workspaceId: server.workspace, nodeId: server.f, keyEpoch: 2, linkId: link), nodeKey: try #require(server.currentKey(server.f)),
                               envelope: try base64urlDecode(value: sealed.secret))
        }
    }

    /*
     * What was kept of a file is read for one link that nothing opens. Before the batch is in, someone swaps the file's key,
     * makes a link under theirs, and the right key comes back: the batch is refused, and the file goes round again. The new link
     * goes on. Fails if what was read of the file before is taken for what is kept of it now: that link ends for good.
     */
    @Test func aLinkMadeSinceItsItemWasReadStandsAfterAKeyChange() async throws {
        let owed = OwedWritesTests()
        defer { owed.done() }
        let account = try await owed.account()
        let (server, vault) = (account.feed.drive, account.vault)
        _ = server.keeping()
        let (dead, link) = (UUID().uuidString.lowercased(), UUID().uuidString.lowercased())
        var document = try account.contacts.document(root: account.root)
        document["sharing"] = ["shares": [String: Any](), "links": [dead: server.f, link: server.f]]
        try account.contacts.replace(document, root: account.root)
        func row(_ id: String, under key: Data) throws -> [String: Any] {
            let made = try linkCreate(ctx: LinkContext(workspaceId: server.workspace, nodeId: server.f, keyEpoch: 1, linkId: id), nodeKey: key, password: nil)
            return ["id": id, "hasPassword": false, "secretEnvelope": made.secretEnvelope, "kdfVersion": Int(linkKdfVersion())]
        }
        server.rotationLinks[server.f] = [try row(dead, under: try randomBytes(length: 32))]
        let (sent, other) = (Sent(), try randomBytes(length: 32))
        let theirs = try row(link, under: other)
        var swapped = false
        server.intercept = { method, path, body in
            if method == "POST" { sent.add(path, body) }
            let batch = path.last == "nodes" ? (body["nodes"] as? [[String: Any]] ?? []).compactMap { $0["id"] as? String } : []
            if !swapped, batch.contains(server.f) {
                swapped = true
                try server.swappedAndBack(Self.carol, server.f, other)
                server.rotationLinks[server.f]?.append(theirs)
            }
            return nil
        }
        _ = try await vault.rotate(try #require(await vault.item(server.a)))
        #expect(swapped)
        let ended = sent.bodies("nodes").flatMap { $0["nodes"] as? [[String: Any]] ?? [] }
            .flatMap { ($0["rotated"] as? [String: Any])?["unsealableLinks"] as? [String] ?? [] }
        #expect(Set(ended) == [dead])
        #expect(server.linksSealed[link]?.epoch == 2 && server.nodes[server.f]?.keyEpoch == 2)
    }

    /*
     * A file only a former key of its folder opens, that folder some way down the change and past every page of kept items one
     * change reads. Its folder's own page has the key. Fails if what wasn't read is taken for what isn't there: the change would
     * run for good.
     */
    @Test func whatIsKeptPastThePagesReadStillOpens() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.movedBy(Self.carol, server.a, to: server.b)
        let (right, other) = (try #require(server.currentKey(server.a)), try randomBytes(length: 32))
        try server.movedBy(Self.carol, server.a, to: server.b, .swapped(other))
        let late = try server.addedBy(Self.dave, to: server.a, under: other, name: "late.txt")
        try server.movedBy(Self.carol, server.a, to: server.b, .swapped(right))
        _ = try server.keptInFront(26, in: server.root, by: Self.dave)
        shelf.page = 1
        _ = try await b.vault.listChildren(of: server.root)
        _ = try await b.vault.rotate(try await b.vault.resolve(server.b))
        #expect(server.running.isEmpty)
        #expect(try [server.b, server.a, server.f, late].map(server.record) == ["B", "A", "f.txt", "late.txt"])
    }

    /*
     * A file whose right key wasn't on the page of several items, which said it stops short, in its folder's key change; and the
     * server says once that too many questions were asked. The file's own page is read after a rest, and opens it. Fails if a page
     * that stops short counts as all there is, or if the change ends at the refusal.
     */
    @Test func whatThePageOfSeveralHadNoRoomForIsReadByItself() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        _ = try await b.vault.listChildren(of: server.root)
        try server.movedBy(Self.carol, server.f, to: server.a, .garbage)
        try server.movedBy(Self.carol, server.g, to: server.b)
        shelf.crowded = true
        await b.vault.restAfterTooMany(.milliseconds(1))
        var refused = false
        server.intercept = { _, path, _ in
            // A server from before looks: what is kept is all there is to go by.
            if path.last == "look" { return (501, ["code": "unsupported", "message": "This server needs an update first."]) }
            guard !refused, path.last == "kept", !shelf.asked.isEmpty else { return nil }
            refused = true
            return (429, ["message": "Too many requests"])
        }
        _ = try await b.vault.rotate(try await b.vault.resolve(server.a))
        #expect(refused && shelf.asked.filter { $0 != "item:" + server.a } == ["page:", "item:" + server.f])
        #expect(server.running.isEmpty)
        #expect(try [server.a, server.f].map(server.record) == ["A", "f.txt"])
    }

    /*
     * A name with a field this app can't show (a later app's, or a careless one's): the judge and the web read it, so a key change
     * goes through it, and it says word for word what it did. Fails if the change stops at a name it can't show, for good, or
     * writes it again in its own words.
     */
    @Test func aKeyChangeTakesANameItCantShowAsItIs() async throws {
        let b = try await bench()
        let server = b.server
        let words = #"{"name":"f.txt","mime":5,"later":{"x":[1]}}"#
        try server.worded(server.f, words)
        _ = try await b.vault.listChildren(of: server.root)
        _ = try await b.vault.rotate(try await b.vault.resolve(server.a))
        #expect(server.running.isEmpty)
        let node = try #require(server.nodes[server.f])
        #expect(node.keyEpoch == 2)
        let read = try metadataWordsOpen(ctx: MetadataContext(workspaceId: server.workspace, nodeId: server.f, metadataVersion: node.metadataVersion),
                                         nodeKey: try #require(server.currentKey(server.f)), envelope: try base64urlDecode(value: node.metadataEnvelope))
        #expect(String(decoding: read, as: UTF8.self) == words)
    }

    /*
     * A file whose key opens for nobody, and with it a version nothing opens any more, or that an earlier change marked as one.
     * Its key goes back and it gets new ones, the version taken along and marked. Fails if the change stops at the version: it would
     * run for good, and keep every other in the drive from beginning.
     */
    @Test(arguments: [false, true]) func aVersionNothingOpensGoesAlongWithItsFilesNewKeys(marked: Bool) async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.spoil(server.f, unopened: marked)
        try server.movedBy(Self.carol, server.f, to: server.b, .garbage)
        try server.movedBy(Self.carol, server.g, to: server.a, .garbage)
        await look(b.vault, shelf, in: server.workspace)
        #expect(try [server.f, server.g].map(server.record) == ["f.txt", "g.txt"])
        #expect([server.f, server.g].map { server.nodes[$0]?.keyEpoch } == [2, 2])
        #expect([server.f, server.g].map { server.nodes[$0]?.currentVersion?.unopened == true } == [true, false])
        #expect(server.running.isEmpty)
    }

    /*
     * The answer to a name put back comes after this phone read a newer row of the file, someone's rename since: the newer name
     * stays on the screen. Fails if a late answer replaces a row read since.
     */
    @Test func aLateAnswerNeverReplacesANewerRow() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        for folder in [server.root, server.b] { _ = try await b.vault.listChildren(of: folder) }
        let old = try #require(server.nodes[server.g])
        try server.renamedBy(Self.carol, server.g, to: nil)
        let key = try #require(server.currentKey(server.g))
        let metadata = NodeMetadata(name: "newer.txt", mime: nil, size: nil, modified: nil, attributes: [:])
        let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: server.workspace, nodeId: server.g, metadataVersion: 9), nodeKey: key, metadata: metadata)
        let newer = old.placed(old.parentId, parentKeyEpoch: old.parentKeyEpoch, keyEnvelope: old.keyEnvelope, changeSeq: shelf.head + 50,
                               name: (9, base64urlEncode(bytes: sealed)))
        _ = try await b.vault.adopt(newer, nodeKey: key, metadata: metadata, in: server.workspace)
        #expect(await b.vault.item(server.g)?.name == "newer.txt")
        await look(b.vault, shelf, in: server.workspace)
        #expect(try server.record(server.g) == "g.txt")
        let held = try #require(await b.vault.item(server.g))
        #expect(held.name == "newer.txt" && held.node.changeSeq == newer.changeSeq)
    }

    /*
     * As many repairs as a pass makes are refused each time for a reason that passes (another key change runs), at the front of what
     * is kept. The one behind them gets its turn at the next pass. Fails if every pass begins with the same ones.
     */
    @Test func repairsRefusedAgainAndAgainDontKeepTheOthersWaiting() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        let front = try server.keptInFront(Vault.keptRepairs, in: server.b, by: Self.dave, .garbage)
        try server.movedBy(Self.carol, server.f, to: server.b, .garbage)
        server.intercept = { _, path, _ in
            path.last == "parent" && front.contains(path[path.count - 2]) ? (409, ["code": "rotating", "message": "Keys are being rotated."]) : nil
        }
        for _ in 0 ..< 2 { await look(b.vault, shelf, in: server.workspace) }
        #expect((try? server.record(server.f)) == "f.txt")
        // And those are tried again once the look is through.
        server.intercept = nil
        for _ in 0 ..< 2 { await look(b.vault, shelf, in: server.workspace, after: KeptLooks.longRest) }
        #expect(try front.map(server.record) == (1 ... front.count).map { "\($0).txt" })
    }

    // MARK: Asking no more than it has to

    /* Nothing opens the item: what is kept stays, and it isn't asked about again until something in the drive changes, the app opened again or not. */
    @Test func anItemNothingOpensIsAskedAboutOncePerChange() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.locked {
            let old = try #require(server.nodes[server.f])
            server.nodes[server.f] = old.placed(server.a, parentKeyEpoch: 1, keyEnvelope: base64urlEncode(bytes: try randomBytes(length: 72)), changeSeq: shelf.next())
        }
        try server.movedBy(Self.carol, server.f, to: server.b, .garbage)
        await look(b.vault, shelf, in: server.workspace)
        #expect(shelf.asked.count == 1)
        await look(b.vault, shelf, in: server.workspace)
        await look(try await phone(server, b.folder), shelf, in: server.workspace)
        #expect(shelf.asked.count == 1 && !shelf.isEmpty && b.sent.bodies("parent").isEmpty)
        // A drive someone is at work in changes all the time: the same item isn't read again for that, until a rest is over.
        try server.movedBy(Self.carol, server.g, to: server.a)
        await look(b.vault, shelf, in: server.workspace)
        #expect(shelf.asked.count == 1)
        await look(b.vault, shelf, in: server.workspace, after: KeptLooks.longRest)
        #expect(shelf.asked.count == 2 && shelf.keys[server.g]?.isEmpty != false)
    }

    /*
     * One item's move fails each time, refused by the server or with no answer. The others are put right all the same, by this
     * pass or the next, and that one is tried again later, not at every look. Fails if an error ends the pass at that item.
     */
    @Test(arguments: [false, true]) func anItemThatFailsHoldsUpNoOther(unanswered: Bool) async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        let first = [server.f, server.g].sorted()[0], second = [server.f, server.g].sorted()[1]
        try server.movedBy(Self.carol, first, to: server.root, .garbage)
        try server.movedBy(Self.carol, second, to: server.root, .garbage)
        server.intercept = { method, path, body in
            if method == "POST" { b.sent.add(path, body) }
            guard path.suffix(2) == [first, "parent"] else { return nil }
            if unanswered { throw URLError(.networkConnectionLost) }
            return (500, ["message": "Broken"])
        }
        func tries() -> Int { b.sent.all.filter { $0.path.suffix(2) == [first, "parent"] }.count }
        await look(b.vault, shelf, in: server.workspace)
        if !unanswered { #expect(shelf.keys[second]?.isEmpty != false, "not in the same pass") }
        await look(b.vault, shelf, in: server.workspace)
        #expect(tries() == 1 && shelf.keys[second]?.isEmpty != false && shelf.keys[first]?.isEmpty == false)
        server.intercept = nil
        await look(b.vault, shelf, in: server.workspace, after: KeptLooks.longRest)
        for root in await b.vault.keyChangesOwed() { _ = await b.vault.changeKeys(of: root) }
        await look(b.vault, shelf, in: server.workspace)
        #expect(try server.record(first) != "" && server.record(second) != "")
        try isWhole(server, shelf)
    }

    /*
     * Refused because a key change was running, which ends with nothing about the item changed: tried again after the rest, though
     * nothing in the drive has moved. Fails if such an item is set aside, or the drive taken for one with nothing to do.
     */
    @Test(arguments: ["parent", "metadata"]) func whatPassesByItselfIsTriedAgain(on route: String) async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        // A key that opens for nobody goes back by a move; a name, by a rename.
        let item = route == "parent" ? server.f : server.g
        if route == "parent" { try server.movedBy(Self.carol, server.f, to: server.b, .garbage) } else { try server.renamedBy(Self.carol, server.g, to: nil) }
        server.intercept = { _, path, _ in path.last == route ? (409, ["code": "rotating", "message": "Keys are being changed."]) : nil }
        #expect(await look(b.vault, shelf, in: server.workspace).isEmpty)
        server.intercept = nil
        #expect(await look(b.vault, shelf, in: server.workspace).isEmpty && shelf.asked.count == 1)
        #expect(await look(b.vault, shelf, in: server.workspace, after: KeptLooks.longRest).map(\.ref.nodeId) == [item])
        try isWhole(server, shelf)
    }

    /*
     * The confirm gets no answer that says anything (a 500): the pass ends there, and the drive isn't taken for dealt with, so the
     * next look confirms it. Fails if a failed confirm reads as a look that found nothing to do.
     */
    @Test func aConfirmThatFailsIsAskedAgainAtTheNextLook() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.movedBy(Self.carol, server.f, to: server.b)
        server.intercept = { _, path, _ in path.last == "confirm" ? (500, ["message": "Broken"]) : nil }
        await look(b.vault, shelf, in: server.workspace)
        #expect(!shelf.isEmpty)
        server.intercept = nil
        await look(b.vault, shelf, in: server.workspace)
        #expect(shelf.isEmpty)
    }

    /* The same for an item read by itself. Fails if it counts as tried before its confirm was answered: the next look goes by it. */
    @Test func aConfirmThatFailsForAnItemReadAloneIsAskedAgain() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.movedBy(Self.carol, server.f, to: server.b)
        try server.movedBy(Self.carol, server.g, to: server.a)
        shelf.crowded = true
        server.intercept = { _, path, _ in path.last == "confirm" ? (500, ["message": "Broken"]) : nil }
        await look(b.vault, shelf, in: server.workspace)
        #expect(!shelf.isEmpty)
        server.intercept = nil
        await look(b.vault, shelf, in: server.workspace)
        #expect(shelf.isEmpty)
    }

    /*
     * More items to read by themselves than one pass may (a page too much to judge at once, each item a repair): the pass puts
     * right only so many, and the next goes on. Fails if what is read alone escapes the pass's limit.
     */
    @Test func itemsReadAloneCountToThePassesLimit() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        let key = try #require(server.currentKey(server.b))
        for n in 0 ..< Vault.keptRepairs + 5 { try server.renamedBy(Self.carol, try server.addedBy(Self.dave, to: server.b, under: key, name: "\(n)"), to: nil) }
        shelf.cut = true
        #expect(await look(b.vault, shelf, in: server.workspace).count == Vault.keptRepairs)
        shelf.cut = false
        #expect(await look(b.vault, shelf, in: server.workspace).count == 5)
        try isWhole(server, shelf)
    }

    /*
     * Too much on the page to judge, so each item is read by itself, which can be twenty thousand rows; and the server refuses the
     * key change that would settle it. Once, then, and not at every look of a busy drive: again after some hours.
     */
    @Test func anItemThatCantBeSettledIsntReadAtEveryLook() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.movedBy(Self.carol, server.f, to: server.b)
        try server.movedBy(Self.carol, server.g, to: server.a)
        shelf.cut = true
        server.intercept = { method, path, _ in method == "POST" && path.last == "rotation" ? (500, ["message": "Broken"]) : nil }
        func alone() -> Int { shelf.asked.filter { $0 == "item:" + server.f }.count }
        await look(b.vault, shelf, in: server.workspace)
        #expect(alone() == 1)
        // A busy drive: something outside f's folders changes (g, in A). f stays as it was, and isn't read again for that.
        let readG = shelf.asked.filter { $0 == "item:" + server.g }.count
        try server.renamedBy(Self.carol, server.g, to: "busy.txt")
        await look(b.vault, shelf, in: server.workspace, after: KeptLooks.longRest)
        #expect(alone() == 1 && shelf.asked.filter { $0 == "item:" + server.g }.count > readG)
        await look(b.vault, shelf, in: server.workspace, after: KeptLooks.setAside)
        #expect(alone() == 2)
    }

    /*
     * An item left as it was is free again once a folder above it changes (it may be put right by now), and not for a change to a
     * folder elsewhere on the page. Fails if what is left is known by its own change number alone, or by the whole page's.
     */
    @Test func aChangeToAFolderAboveFreesWhatWasLeft() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.movedBy(Self.carol, server.f, to: server.b)
        try server.movedBy(Self.carol, server.g, to: server.a)
        shelf.cut = true
        server.intercept = { method, path, _ in method == "POST" && path.last == "rotation" ? (500, ["message": "Broken"]) : nil }
        func alone() -> Int { shelf.asked.filter { $0 == "item:" + server.f }.count }
        func touched(_ id: String) {
            server.locked { server.nodes[id] = server.nodes[id].map { $0.placed($0.parentId, parentKeyEpoch: $0.parentKeyEpoch, keyEnvelope: $0.keyEnvelope, changeSeq: shelf.next()) } }
        }
        await look(b.vault, shelf, in: server.workspace)
        #expect(alone() == 1)
        // A, where f's kept key is and g is now: on the page, and no longer above f.
        touched(server.a)
        await look(b.vault, shelf, in: server.workspace, after: KeptLooks.longRest)
        #expect(alone() == 1)
        touched(server.b)
        await look(b.vault, shelf, in: server.workspace, after: KeptLooks.longRest)
        #expect(alone() == 2)
    }

    /*
     * A folder nothing here can put right, with more items under it than a pass reads by themselves, each waiting on it: they are
     * left for a while once read, so the pass gets past them, and an item on the next page is put right a few looks later. Fails
     * if an item that waits on its folder costs a read at every pass and is never left.
     */
    @Test func itemsWaitingOnAFolderDontHoldUpTheRest() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        let key = try #require(server.currentKey(server.b))
        for n in 0 ... Vault.keptAlone { try server.renamedBy(Self.carol, try server.addedBy(Self.dave, to: server.b, under: key, name: "\(n)"), to: nil) }
        try server.movedBy(Self.carol, server.b, to: server.root, .swapped(try randomBytes(length: 32)))
        let last = try server.addedBy(Self.dave, to: server.a, under: try #require(server.currentKey(server.a)), name: "last.txt", id: "ffffffff-ffff-4fff-bfff-ffffffffffff")
        try server.renamedBy(Self.carol, last, to: nil)
        // B and what waits on it on the first page, the last item alone on the next; and B's repair refused each time.
        (shelf.cut, shelf.page) = (true, Vault.keptAlone + 2)
        server.intercept = { method, path, _ in method == "POST" && (path.contains(server.b) || path.last == "rotation") ? (500, ["message": "Broken"]) : nil }
        for _ in 0 ..< 3 { await look(b.vault, shelf, in: server.workspace) }
        #expect(try server.record(last) == "last.txt")
    }

    /*
     * More keys and wraps on the page than the judge tries at once, with nothing left out by the server: each item is taken from
     * that page, not asked for by itself, and the file inside is put right once its folder is, not hours later.
     */
    @Test func aPageTooMuchAtOnceIsTakenApartHere() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        for _ in 0 ..< 143 { try server.movedBy(Self.carol, server.f, to: server.a, .garbage) }
        for _ in 0 ..< 143 { try server.movedBy(Self.carol, server.a, to: server.b, .swapped(try randomBytes(length: 32))) }
        // Up to the folder's key change, which reads for itself.
        var asked: [String]?
        server.intercept = { _, path, _ in
            if asked == nil, path.last == "rotation" { asked = shelf.asked }
            return nil
        }
        await look(b.vault, shelf, in: server.workspace)
        #expect(asked?.first == "page:" && asked?.contains("item:" + server.f) == false)
        #expect(try server.record(server.a) == "A")
        for _ in 0 ..< 2 { await look(b.vault, shelf, in: server.workspace) }
        #expect(try server.record(server.f) == "f.txt")
        try isWhole(server, shelf)
    }

    /* An answer the judge refuses (an item named twice) ends the pass: nothing is confirmed or repaired, and it isn't asked for again until the drive changes. */
    @Test func aPageTheJudgeRefusesEndsThePassAndIsNotAskedForAgain() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.movedBy(Self.carol, server.f, to: server.b, .garbage)
        server.intercept = { method, path, body in
            if method == "POST" { b.sent.add(path, body) }
            guard path.last == "kept" else { return nil }
            var request = URLRequest(url: URL(string: "https://drive.test/" + path.joined(separator: "/"))!)
            request.httpMethod = "GET"
            return server.locked {
                guard let (status, reply) = try? server.answerKept(request, parts: path, body: nil), var page = reply as? [String: Any],
                      let items = page["items"] as? [Any] else { return nil }
                page["items"] = items + items
                return (status, page)
            }
        }
        for _ in 0 ..< 3 { #expect(await look(b.vault, shelf, in: server.workspace).isEmpty) }
        #expect(shelf.asked.count == 1)
        #expect(b.sent.all.isEmpty && !shelf.isEmpty)
    }

    /* Too many questions: the pass ends there, and the next goes on from the page it was at, not from the first. */
    @Test func aPassToldToWaitGoesOnFromWhereItWas() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        shelf.page = 1
        try server.movedBy(Self.carol, server.f, to: server.b)
        try server.movedBy(Self.carol, server.g, to: server.a)
        server.intercept = { _, path, _ in path.last == "kept" && shelf.asked.count == 1 ? (429, ["message": "Too many requests"]) : nil }
        await look(b.vault, shelf, in: server.workspace)
        #expect(shelf.confirmed.count == 1)
        server.intercept = nil
        await pass(b.vault, in: server.workspace)
        let first = [server.f, server.g].sorted()[0]
        #expect(shelf.asked == ["page:", "page:" + first])
        #expect(shelf.isEmpty)
    }

    /* It changes each time it is confirmed (someone saving to it): looked at a few times, then left for the next pass with nothing dropped. */
    @Test func anItemThatGoesOnChangingIsLeftForLater() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.movedBy(Self.carol, server.f, to: server.b)
        server.intercept = { _, path, _ in
            if path.last == "confirm" { server.locked { server.nodes[server.f] = server.nodes[server.f].map { $0.placed($0.parentId, parentKeyEpoch: $0.parentKeyEpoch, keyEnvelope: $0.keyEnvelope, changeSeq: shelf.next()) } } }
            return nil
        }
        await look(b.vault, shelf, in: server.workspace)
        #expect(shelf.confirmed.count == 4 && !shelf.isEmpty)
        server.intercept = nil
        await look(b.vault, shelf, in: server.workspace)
        #expect(shelf.isEmpty)
    }

    /* A pass puts right only so many items; the next finds the rest. */
    @Test func aPassPutsRightOnlySoMany() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        let key = try #require(server.currentKey(server.b))
        for n in 0 ..< Vault.keptRepairs + 3 { try server.renamedBy(Self.carol, try server.addedBy(Self.dave, to: server.b, under: key, name: "\(n)"), to: nil) }
        #expect(await look(b.vault, shelf, in: server.workspace).count == Vault.keptRepairs)
        #expect(await look(b.vault, shelf, in: server.workspace).count == 3)
        try isWhole(server, shelf)
    }

    /* Signed out while a page was on its way: nothing of it is opened, and nothing more is sent. */
    @Test func nothingIsSentAfterASignOut() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        try server.movedBy(Self.carol, server.f, to: server.b, .garbage)
        try server.movedBy(Self.carol, server.g, to: server.a)
        server.afterAnswer = { _, path in if path.last == "kept" { b.vault.signOutHere() } }
        #expect(await look(b.vault, shelf, in: server.workspace).isEmpty)
        #expect(b.sent.all.isEmpty && shelf.confirmed.isEmpty)
    }

    // MARK: What the owner's own writes say

    /*
     * A new version saved, and its name sealed again with it: the write names the row it was made from, so the owner's own saving
     * leaves nothing kept. Fails if it doesn't, and every save of a shared file has it looked at again.
     */
    @Test func savingANewVersionLeavesNothingToLookAt() async throws {
        let b = try await bench()
        let server = b.server
        for folder in [server.root, server.b] { _ = try await b.vault.listChildren(of: folder) }
        let g = try #require(await b.vault.item(server.g))
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("saved-" + UUID().uuidString)
        try Data([1]).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        _ = try await b.vault.upload(fileURL: file, name: g.name, mime: nil, in: server.b, replacing: g)
        #expect(b.sent.bodies("metadata").count == 1 && b.sent.bodies("metadata").first?["changeSeq"] != nil)
        #expect(b.shelf.isEmpty)
    }

    /*
     * A new version's completion is answered late: another device gave the file new keys in between. The name goes with the new
     * version under the key the file has by then. Fails if it goes under the one the version was begun with: the file would have
     * no name anyone can open.
     */
    @Test(arguments: [false, true]) func aVersionAnsweredAfterAKeyChangeIsNamedUnderTheKeyTheFileHasNow(folderToo: Bool) async throws {
        let b = try await bench()
        let server = b.server
        for folder in [server.root, server.b] { _ = try await b.vault.listChildren(of: folder) }
        let g = try #require(await b.vault.item(server.g))
        let file = try saved()
        defer { try? FileManager.default.removeItem(at: file) }
        try rekeyWhileAnswering(server, folderToo ? [server.b, server.g] : [server.g])
        let item = try await b.vault.upload(fileURL: file, name: g.name, mime: nil, in: server.b, replacing: g)
        #expect(server.intercept == nil && item.metadata.size == 10)
        #expect(try name(server.g, server).size == 10)
    }

    /*
     * The same for an upload the queue finishes in another launch, which has the file's key only from a row it lists, before the
     * answer or after it. Fails if the key from before is taken for the later row's (with the folder's new keys the row alone
     * can't say otherwise), or if the name is left without its size for good: the queue counts the upload as done.
     */
    @Test(arguments: [false, true], [false, true]) func anUploadFinishedAfterAKeyChangeIsNamedUnderTheKeyTheFileHasNow(folderToo: Bool, listed: Bool) async throws {
        let b = try await bench()
        let server = b.server
        for folder in [server.root, server.b] { _ = try await b.vault.listChildren(of: folder) }
        let g = try #require(await b.vault.item(server.g))
        let file = try saved()
        let directory = file.deletingLastPathComponent().appendingPathComponent("sealed-" + UUID().uuidString, isDirectory: true)
        defer { for made in [file, directory] { try? FileManager.default.removeItem(at: made) } }
        let sealed = try await b.vault.sealUpload(fileURL: file, name: g.name, mime: nil, in: server.b, replacing: g, thumbnail: nil, into: directory)
        let later = try await phone(server, b.folder)
        if listed { for folder in [server.root, server.b] { _ = try await later.listChildren(of: folder) } }
        try rekeyWhileAnswering(server, folderToo ? [server.b, server.g] : [server.g])
        let item = try await later.finishUpload(sealed, etags: Dictionary(uniqueKeysWithValues: (1 ... sealed.partCount).map { ($0, "\"part\"") }))
        #expect(server.intercept == nil && item.metadata.size == 10)
        #expect(try name(server.g, server).size == 10)
    }

    /* Ten bytes to save as a new version. */
    func saved() throws -> URL {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("saved-" + UUID().uuidString)
        try Data(repeating: 1, count: 10).write(to: file)
        return file
    }

    /* The next completion lands, and is answered only after another device gave `ids` new keys, parents first. */
    func rekeyWhileAnswering(_ server: FakeDrive, _ ids: [String]) throws {
        server.intercept = { [unowned server] _, path, body in
            guard path.last == "complete" else { return nil }
            server.intercept = nil
            var request = URLRequest(url: URL(string: "https://drive.test/" + path.joined(separator: "/"))!)
            request.httpMethod = "POST"
            _ = try server.answer(request, body: try JSONSerialization.data(withJSONObject: body))
            for id in ids { try server.rekeyedBy(Self.carol, id) }
            return (200, ["status": "ready", "node": try KeptShelf.row(try #require(server.nodes[ids.last!]))])
        }
    }

    /* The name record as any device opens it, under the key the server's envelopes lead to. */
    func name(_ id: String, _ server: FakeDrive) throws -> NodeMetadata {
        let row = try #require(server.nodes[id])
        return try metadataOpen(ctx: MetadataContext(workspaceId: server.workspace, nodeId: id, metadataVersion: row.metadataVersion),
                                nodeKey: try #require(server.currentKey(id)), envelope: try base64urlDecode(value: row.metadataEnvelope))
    }

    /* A move and a rename name the number of the row whose key was opened, the move as the same key: the server keeps nothing. */
    @Test func theOwnersMoveAndRenameLeaveNothingToLookAt() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        for folder in [server.root, server.a, server.b] { _ = try await b.vault.listChildren(of: folder) }
        let seq = try #require(server.nodes[server.f]?.changeSeq)
        _ = try await b.vault.move(server.f, to: server.b)
        let move = try #require(b.sent.bodies("parent").first)
        #expect(move["changeSeq"] as? Int == seq && move["sameKey"] as? Bool == true)
        let moved = try #require(server.nodes[server.f]?.changeSeq)
        _ = try await b.vault.rename(server.f, to: "renamed.txt")
        #expect(b.sent.bodies("metadata").first?["changeSeq"] as? Int == moved)
        #expect(shelf.isEmpty)
    }

    /*
     * The row came with a swapped key and this phone still has the right one, at the same epoch. The move says neither that it saw
     * that row nor that its key is the same, so what it replaces is kept. Fails if the number of a row read later is sent beside a
     * key opened earlier, which would have the server drop the only copy of one of them.
     */
    @Test func aKeyFromAnEarlierRowIsNeverSaidToBeThisOnes() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        for folder in [server.root, server.a, server.b] { _ = try await b.vault.listChildren(of: folder) }
        let key = try #require(await b.vault.nodeKey(server.f))
        try server.movedBy(Self.carol, server.f, to: server.a, .swapped(try randomBytes(length: 32)))
        let row = try #require(server.nodes[server.f])
        let held = try #require(await b.vault.item(server.f))
        await b.vault.holdUnchecked(Opened(node: row, metadata: held.metadata, nodeKey: key), key: key)
        #expect(await b.vault.seen(row, under: key) == nil)
        _ = try await b.vault.move(server.f, to: server.b)
        let move = try #require(b.sent.bodies("parent").first)
        #expect(move["changeSeq"] == nil && move["sameKey"] == nil)
        #expect(shelf.keys[server.f]?.count == 2)
    }

    /* Someone else moved it since it was listed, its name untouched: the rename is made from it as it is now, not refused. */
    @Test func aRenameOfSomethingMovedMeanwhileGoes() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        await b.vault.useMirror(try #require(Mirror(url: b.folder.appendingPathExtension("sqlite"))), page: 500)
        #expect(await b.vault.buildCatalogue())
        try server.movedBy(Self.carol, server.f, to: server.b)
        let moved = try #require(server.nodes[server.f]?.changeSeq)
        #expect(try await b.vault.rename(server.f, to: "mine.txt").name == "mine.txt")
        // From the row as the server has it now, and said so: nothing more is kept for it.
        #expect(b.sent.bodies("metadata").last?["changeSeq"] as? Int == moved)
        #expect(try server.record(server.f) == "mine.txt")
        await look(b.vault, shelf, in: server.workspace)
        try isWhole(server, shelf)
    }

    /* Moved somewhere this phone doesn't look (Files has no feed): the rename and the move still go, naming nothing, and what they replace is kept. */
    @Test func aWriteThatCantFindTheRowAsItIsNamesNothing() async throws {
        let b = try await bench()
        let (server, shelf) = (b.server, b.shelf)
        for folder in [server.root, server.a, server.b] { _ = try await b.vault.listChildren(of: folder) }
        try server.movedBy(Self.carol, server.f, to: server.root)
        #expect(try await b.vault.rename(server.f, to: "mine.txt").name == "mine.txt")
        try server.movedBy(Self.carol, server.g, to: server.root)
        _ = try await b.vault.move(server.g, to: server.a)
        #expect(b.sent.bodies("metadata").map { $0["changeSeq"] != nil } == [true, false])
        #expect(b.sent.bodies("parent").last?["changeSeq"] == nil)
        #expect(server.nodes[server.g]?.parentId == server.a && shelf.keys[server.g]?.count == 2)
        await look(b.vault, shelf, in: server.workspace)
        try isWhole(server, shelf)
    }

    /* At its limit only the owner may move an item: anyone else is told so in the server's words, whole. */
    @Test func theLimitIsSaidInTheServersWords() async throws {
        let b = try await bench()
        for folder in [b.server.root, b.server.a] { _ = try await b.vault.listChildren(of: folder) }
        let words = "This can’t be moved or renamed again until its owner or a family manager opens the latest HushOS."
        b.server.intercept = { _, path, _ in path.last == "parent" ? (409, ["code": "owner-first", "message": words]) : nil }
        await #expect { try await b.vault.move(b.server.f, to: b.server.b) } throws: { ErrorWords.say($0) == words }
    }

    // MARK: The mark

    @Test func aRestoredItemSaysWhoseChangeItWasUntilItIsLookedAt() throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("marks-" + UUID().uuidString, isDirectory: true)
        let session = TemporaryCopies.session(CopyEpoch())
        let day: TimeInterval = 24 * 60 * 60
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        func ref(_ n: Int) -> NodeRef { NodeRef(workspaceId: "w", nodeId: "\(n)") }
        func words(_ marks: RestoredMarks, _ n: Int, above: [String] = [], at: Date? = nil) -> String? {
            marks.words(for: ref(n), above: above, me: "me", now: at ?? now) { $0 == Self.carol ? "Carol Jones" : nil }
        }
        var marks = RestoredMarks(session: session, folder: folder, now: now)
        for (n, by) in [(1, Self.carol), (2, nil), (3, "me"), (4, Self.dave)] as [(Int, String?)] { marks.add(RestoredItem(ref: ref(n), by: by), now: now) }
        #expect(words(marks, 1) == "Restored after Carol’s change")
        #expect(words(marks, 2) == "Restored after a change by someone else")
        #expect(words(marks, 3) == "Restored after a change")
        // Nobody this person has a name for.
        #expect(words(marks, 4) == "Restored after a change by someone else")
        // Nor one who goes by an address, or by nothing.
        for name in ["carol@example.org", "Someone", " "] {
            #expect(marks.words(for: ref(1), above: [String](), me: "me", now: now) { _ in name } == "Restored after a change by someone else")
        }
        // Inside a folder that says it itself, and after thirty days.
        #expect(words(marks, 1, above: ["9", "2"]) == nil)
        #expect(words(marks, 1, at: now + 31 * day) == nil)
        // Kept over a launch, gone once looked at.
        var again = RestoredMarks(session: session, folder: folder, now: now + day)
        #expect(words(again, 1) != nil)
        again.remove([ref(1)])
        #expect(words(again, 1) == nil && words(RestoredMarks(session: session, folder: folder, now: now), 1) == nil)
        // The Trash emptied. Fails if what was spared loses its mark: still there, standing elsewhere, or nobody can tell.
        again.emptied([ref(2), ref(3), ref(4)], still: [ref(3)], standings: [ref(2): .absent, ref(3): .removed, ref(4): .removed])
        #expect(words(again, 2) != nil && words(again, 3) != nil && words(again, 4) == nil)
        // Two thousand at most, the oldest first to go.
        for n in 10 ..< 10 + RestoredMarks.most { again.add(RestoredItem(ref: ref(n), by: nil), now: now) }
        #expect(words(again, 2) == nil && words(again, 10) != nil)
    }
}
}

extension Vault {
    func restAfterTooMany(_ rest: Duration) { keptRest = rest }

    /* As a sign-out on this phone ends its session. */
    nonisolated func signOutHere() { TemporaryCopies.forgetLock.withLock { copySession.account.value += 1 } }

    func writeDown(in folder: URL, clock: OnFakeDrive.KeptTests.Clock = .init()) {
        owedStore = RotationsOwed(session: copySession, folder: folder, memory: .init())
        keptLooksStore = KeptLooks(session: copySession, folder: folder, now: { clock.now })
    }
}
