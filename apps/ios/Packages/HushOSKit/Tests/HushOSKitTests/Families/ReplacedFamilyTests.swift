import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * What the server keeps of a family folder's items when someone else's batch of a key change replaced it, until a manager's
 * phone has compared it (packages/db/src/rotations.ts): the row as it was, for each of these, and who sent the batch.
 */
final class ReplacedShelf: @unchecked Sendable {
    private let lock = NSLock()
    private var rows: [String: (was: NodeView, by: String)] = [:]
    private var said: [(path: String, sent: [String: Any])] = []

    func keep(_ was: NodeView, by: String) { lock.withLock { if rows[was.id] == nil { rows[was.id] = (was, by) } } }
    func was(_ id: String) -> NodeView? { lock.withLock { rows[id]?.was } }
    /* The past keys of the files it has, once a test sets them. */
    var past: PastShelf?
    var isEmpty: Bool { lock.withLock { rows.isEmpty } }
    func note(_ path: String, _ sent: [String: Any] = [:]) { lock.withLock { said.append((path, sent)) } }
    func asked(_ path: String) -> [[String: Any]] { lock.withLock { said.filter { $0.path == path }.map(\.sent) } }

    private func json(_ value: some Encodable) -> Any { (try? JSONSerialization.jsonObject(with: JSONEncoder().encode(value))) ?? NSNull() }
    private func person(_ signer: Signer?) -> Any { signer.map { ["id": $0.id] } ?? NSNull() }

    func page(of tree: [String: NodeView], items: [String]? = nil) -> [String: Any] {
        lock.withLock {
            let ids = rows.keys.filter { tree[$0] != nil && items?.contains($0) ?? true }.sorted()
            var above: [String: NodeView] = [:]
            for id in ids { for folder in KeptShelf.ancestors(of: id, in: tree) where !ids.contains(folder.id) { above[folder.id] = folder } }
            func view(_ node: NodeView) -> [String: Any] { ["node": (try? KeptShelf.row(node)) ?? [:], "needsNewKeys": false, "keys": [Any](), "names": [Any]()] }
            let sent = ids.map { id -> [String: Any] in
                let (now, (was, by)) = (tree[id]!, rows[id]!)
                func part(_ version: String?, _ envelope: String, _ signer: Signer?, _ signature: String?, _ rekey: RekeyView?) -> [String: Any] {
                    ["metadataVersion": version == nil ? was.metadataVersion as Any : NSNull(), "versionId": version ?? NSNull(), "keyEpoch": was.keyEpoch,
                     "envelope": envelope, "signer": person(signer), "signature": signature ?? NSNull(), "rekey": rekey.map(json) ?? NSNull(), "replacedBy": [["id": by]]]
                }
                var item = view(now)
                let past = past?.compared(id)
                item["past"] = past?.past
                item["versions"] = ([now.currentVersion].compactMap(\.self) + (past?.earlier ?? [])).map { version -> [String: Any] in
                    ["earlier": version.id != now.currentVersion?.id, "id": version.id, "objectId": version.objectId, "contentSuite": version.contentSuite, "contentKeyEnvelope": version.contentKeyEnvelope,
                     "plaintextSize": NSNull(), "contentNonce": version.contentNonce, "signer": person(version.signer), "signature": version.signature ?? NSNull(),
                     "rekey": version.rekey.map(json) ?? NSNull()]
                }
                let versions = [was.currentVersion].compactMap(\.self).map { part($0.id, $0.contentKeyEnvelope, $0.signer, $0.signature, $0.rekey) }
                item["replaced"] = ["keys": [["keyEpoch": was.keyEpoch, "keyEnvelope": was.keyEnvelope, "parentId": was.parentId ?? "", "parentKeyEpoch": was.parentKeyEpoch]],
                                    "parts": [part(nil, was.metadataEnvelope, was.metadataSigner, was.metadataSignature, was.metadataRekey)] + versions]
                return item
            }
            return ["items": sent, "above": above.values.map(view), "steps": [Any](), "replacedSteps": [Any](), "grants": [Any](), "cut": false, "nextCursor": NSNull()]
        }
    }

    /* `knowing`: the app says that it compared past keys; nothing with some is confirmed for one that doesn't. */
    func confirm(_ items: [[String: Any]], of tree: [String: NodeView], knowing: Bool = false) -> [String: Any] {
        lock.withLock {
            ["results": items.map { item -> [String: Any] in
                let id = item["id"] as? String ?? ""
                guard rows[id] != nil, knowing || past?.compared(id) == nil, (item["changeSeq"] as? NSNumber)?.intValue == tree[id]?.changeSeq else { return ["id": id, "status": "refused", "reason": "stale"] }
                rows[id] = nil
                return ["id": id, "status": "confirmed"]
            }]
        }
    }
}

/*
 * A family manager's phone and what someone else's batch of a key change replaced (Vault+Replaced), with the real core: compared,
 * confirmed where it is the same, and put back in a key change where it isn't.
 */
extension OnFakeDrive {
    @Suite struct ReplacedFamilyTests {
        final class Switch<T: Sendable>: @unchecked Sendable {
            private let lock = NSLock()
            private var held: T
            init(_ value: T) { held = value }
            var value: T { get { lock.withLock { held } } set { lock.withLock { held = newValue } } }
        }

        struct Bench {
            let kept: KeptFamilyTests
            let family: FamilyFixture
            let server: FamilyServer
            let phone: FamilyFixture.Phone
            let shelf: ReplacedShelf
            let deep: NodeView
            /* The same family as the tests of what moves and renames left have it. */
            let moves: KeptFamilyTests.Bench
            /* The answer instead of the server's own, for a path that ends so. */
            let refusing = Switch<[String: Int]>([:])
            /* The code beside it; none for a page of something in front of the server. */
            let refusingCode = Switch<String?>("forbidden")
            /* Another key change runs. */
            let busy = Switch(false)
            /* Run as each key change here ends. */
            let afterChange = Switch<(@Sendable () -> Void)?>(nil)
        }

        func bench() async throws -> Bench {
            let kept = KeptFamilyTests()
            let under = try await kept.bench()
            let b = Bench(kept: kept, family: under.family, server: under.server, phone: under.phone, shelf: ReplacedShelf(), deep: under.deep, moves: under)
            let (server, shelf, ws, route) = (b.server, b.shelf, b.family.workspaceId, b.server.keptRoute)
            let (refusing, code, busy, changes) = (b.refusing, b.refusingCode, b.busy, Switch(0))
            server.rotations.replaced = shelf
            await b.phone.vault.fetches(at: false)
            server.keptRoute = { [unowned server] method, rest, sent, query in
                if let (path, status) = refusing.value.first(where: { "/\(rest.joined(separator: "/"))".hasSuffix("/\($0.key)") }) {
                    shelf.note(path, sent)
                    return (status, code.value.map { ["code": $0, "message": "Not now."] } ?? ["message": "Not now."])
                }
                switch (method, rest) {
                case ("GET", ["workspaces", ws, "replaced"]):
                    shelf.note("page")
                    return (200, server.lock.withLock { shelf.page(of: server.tree) })
                case ("POST", ["workspaces", ws, "replaced", "look"]):
                    shelf.note("look", sent)
                    return (200, server.lock.withLock { shelf.page(of: server.tree, items: sent["items"] as? [String]) })
                case ("POST", ["workspaces", ws, "replaced", "confirm"]):
                    shelf.note("confirm", sent)
                    return (200, server.lock.withLock { shelf.confirm(sent["items"] as? [[String: Any]] ?? [], of: server.tree, knowing: sent["pastKeys"] as? Bool == true) })
                case ("GET", let rest) where rest.count == 3 && rest[0] == "versions":
                    shelf.note("file")
                    return nil
                case ("POST", let rest) where rest.count == 3 && rest[0] == "nodes" && rest[2] == "rotation":
                    if busy.value { return (409, ["code": "rotating", "message": "Keys are being rotated for this folder."]) }
                    shelf.note("change", sent)
                    changes.value += 1
                    return server.lock.withLock {
                        let run = RotationStub.Run(id: "back-\(changes.value)", workspaceId: ws, target: UInt64(200 + 100 * changes.value), applied: [], frozen: false)
                        server.rotations.runs[rest[1]] = run
                        return (200, ["rotation": ["nodeId": rest[1], "targetEpoch": run.target]])
                    }
                default: return route?(method, rest, sent, query)
                }
            }
            return b
        }

        /*
         * Another member's device gave `id` new keys in a key change that has ended, and what it had is kept. Its name comes out as
         * `name`, and its file's key as `contentKey`: as they were, without either. `who`: Sam, without one.
         */
        func batch(_ b: Bench, _ id: String, by who: FamilyPerson? = nil, name: String? = nil, contentKey: Data? = nil) throws {
            try b.server.lock.withLock {
                let old = try #require(b.server.tree[id])
                let (before, fresh) = (try #require(b.server.keyOf(id)), try randomBytes(length: 32))
                let (parent, epoch) = (try #require(old.parentId), old.keyEpoch + 1)
                b.shelf.keep(old, by: (who ?? b.family.creator).userId)
                b.server.rotations.previousKeys["\(id)@\(old.keyEpoch)"] = before
                let names = MetadataContext(workspaceId: old.workspaceId, nodeId: id, metadataVersion: old.metadataVersion)
                var metadata = try metadataOpen(ctx: names, nodeKey: before, envelope: base64urlDecode(value: old.metadataEnvelope))
                metadata.name = name ?? metadata.name
                let wrapped = try nodeWrap(ctx: NodeKeyContext(workspaceId: old.workspaceId, nodeId: id, parentId: parent, parentKeyEpoch: old.parentKeyEpoch, keyEpoch: epoch),
                                           parentKey: try #require(b.server.keyOf(parent)), nodeKey: fresh)
                let sealed = try metadataSeal(ctx: names, nodeKey: fresh, metadata: metadata)
                try b.server.change(id) { row in
                    (row["keyEnvelope"], row["keyEpoch"]) = (base64urlEncode(bytes: wrapped), epoch)
                    (row["metadataEnvelope"], row["metadataSignature"], row["metadataSigner"]) = (base64urlEncode(bytes: sealed), NSNull(), NSNull())
                    row["metadataRekey"] = NSNull()
                    guard let version = old.currentVersion, var current = row["currentVersion"] as? [String: Any] else { return }
                    let at = VersionContext(workspaceId: old.workspaceId, nodeId: id, versionId: version.id, objectId: version.objectId)
                    let held = try versionOpen(ctx: at, suite: version.contentSuite, nodeKey: before, envelope: base64urlDecode(value: version.contentKeyEnvelope), rowSize: nil)
                    let again = try versionSeal(ctx: at, nodeKey: fresh, contentKey: contentKey ?? held.key, plaintextSize: held.plaintextSize, thumbnailBytes: held.thumbnailBytes)
                    (current["contentKeyEnvelope"], current["signature"], current["signer"]) = (base64urlEncode(bytes: again.envelope), NSNull(), NSNull())
                    row["currentVersion"] = current
                }
            }
        }

        /* One look after a sync that said what the server's feed says now. */
        @discardableResult
        func look(_ b: Bench, after seconds: TimeInterval = KeptLooks.longRest) async -> [RestoredItem] {
            b.kept.clock.pass(seconds)
            let restored = KeptTests.Restored()
            let vault = b.phone.vault
            await vault.heard(kept: false, replaced: !b.shelf.isEmpty, head: b.server.lock.withLock { b.server.rotations.seq }, of: b.family.workspaceId)
            for ws in await vault.keptToCheck() { await vault.checkKept(in: ws, walk: { _ in .nothing }) { restored.add($0) } }
            return restored.all
        }

        /*
         * A name that isn't the one its writer sealed goes back, in a key change that says it puts something back, and is said to
         * have been restored after the change of whoever replaced it. Fails if the present name is taken for the item's, or the
         * record isn't said to come from the kept one: the server would keep the writer of the wrong one beside it. Sam wrote it, and
         * it is the other member's batch: nobody else's name passes for either.
         */
        @Test func aNameThatIsNotItsWritersGoesBack() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            #expect(b.deep.metadataSigner?.id == b.family.creator.userId)
            try batch(b, b.deep.id, by: b.family.member, name: "Theirs.txt")
            #expect(b.server.name(of: b.deep.id) == "Theirs.txt")
            #expect(await look(b) == [RestoredItem(ref: b.deep.ref, by: b.family.member.userId)])
            #expect(b.server.name(of: b.deep.id) == "Packing.txt" && b.shelf.isEmpty)
            #expect(b.shelf.asked("change").map { $0["repair"] as? Bool } == [true])
            let row = try #require(b.server.node(b.deep.id))
            #expect(row.metadataRekey?.origin.signer?.id == b.family.creator.userId && row.metadataVersion == b.deep.metadataVersion)
            guard case .accepted = await b.phone.sync.sync(b.family.summary) else { Issue.record("not accepted"); return }
            #expect(await b.phone.sync.verdict(of: row, groupId: b.family.groupId).mark == nil)
            #expect(await look(b).isEmpty && b.shelf.asked("change").count == 1)
        }

        /* A batch that sealed everything as it was: confirmed, with no change of keys and nothing said. */
        @Test func whatIsTheSameIsConfirmedAndNothingElse() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            for id in [b.deep.id, b.family.photo.id] { try batch(b, id) }
            #expect(await look(b).isEmpty && b.shelf.isEmpty)
            #expect(b.shelf.asked("change").isEmpty && b.shelf.asked("file").isEmpty)
        }

        /*
         * Two keys for one file, both of which open: the stored file says which is its own. Not over a connection that costs the
         * person, and as soon as it doesn't. Fails if a signature decides, if a phone on cellular reads the store, or if it isn't
         * looked at again off it though nothing in the folder changed.
         */
        @Test func theStoredFileSaysWhichKeyIsItsOwn() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let photo = b.family.photo.id
            try batch(b, photo, contentKey: try randomBytes(length: 32))
            await b.phone.vault.fetches(at: true)
            #expect(await look(b).isEmpty && b.shelf.asked("file").isEmpty && !b.shelf.isEmpty)
            let pages = b.shelf.asked("page").count
            #expect(await look(b).isEmpty && b.shelf.asked("page").count == pages)
            await b.phone.vault.fetches(at: false)
            #expect(await look(b).map(\.ref) == [b.family.photo.ref])
            #expect(b.shelf.isEmpty && b.shelf.asked("file").count == 1)
            for folder in [b.family.rootId, b.family.docs.id] { _ = try await b.phone.vault.listChildren(of: folder, in: b.family.workspaceId) }
            let copy = FileManager.default.temporaryDirectory.appendingPathComponent("replaced-" + UUID().uuidString)
            defer { try? FileManager.default.removeItem(at: copy) }
            try await b.phone.vault.download(photo, ref: b.family.photo.ref, to: copy)
            #expect(try Data(contentsOf: copy) == b.family.photoBytes)
        }

        /* A store that can't be reached decides nothing, and the item is looked at again: neither key is taken for the file's. */
        @Test func aFileOutOfReachDecidesNothing() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            try batch(b, b.family.photo.id, contentKey: try randomBytes(length: 32))
            b.refusing.value = ["url": 503]
            #expect(await look(b).isEmpty && !b.shelf.isEmpty)
            #expect(b.shelf.asked("change").isEmpty && b.shelf.asked("confirm").isEmpty)
            b.refusing.value = [:]
            #expect(await look(b).count == 1 && b.shelf.isEmpty)
        }

        /*
         * A name signed in version 2, with nothing here to check it with: neither is chosen, and the next look takes it up again, as
         * nothing in the folder changes once it can be told. Fails if it is left as what nothing could be done about is.
         */
        @Test func aNameNobodyCanCheckNowIsLeftForTheNextLook() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let signature = base64urlEncode(bytes: Data([2, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0]) + Data(repeating: 9, count: 64))
            b.server.lock.withLock { b.server.change(b.deep.id) { $0["metadataSignature"] = signature } }
            try batch(b, b.deep.id, by: b.family.member, name: "Theirs.txt")
            #expect(await look(b).isEmpty)
            #expect(b.shelf.asked("page").count == 1 && b.shelf.asked("change").isEmpty && !b.shelf.isEmpty)
            #expect(await b.phone.vault.replacedLooks.left(in: b.family.workspaceId).isEmpty)
        }

        /*
         * An item replaced again after every change here is left as it is after three; times nobody answered, or that found another key
         * change running, are none of them. Fails if an outage uses them up, or if the phone goes on for good.
         */
        @Test func anItemReplacedAgainAndAgainIsLeftAfterThree() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            try batch(b, b.deep.id, name: "Theirs.txt")
            b.busy.value = true
            for _ in 0 ..< 4 { await look(b) }
            b.busy.value = false
            b.refusing.value = ["rotation": 503]
            for _ in 0 ..< 4 { await look(b) }
            b.refusing.value = [:]
            for time in 1 ... 5 {
                let restored = await look(b)
                #expect(restored.count == (time > 3 ? 0 : 1), "\(time)")
                if time < 4 { try batch(b, b.deep.id, name: "Theirs \(time).txt") }
            }
            #expect(b.shelf.asked("change").count == 3 && !b.shelf.isEmpty)
        }

        /*
         * What nothing could be done about isn't asked for again while the folder and what this phone can open are the same. Fails if
         * every sync judges the folder's page once more, for good.
         */
        @Test func whatIsLeftIsNotLookedAtAgainAsItWas() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            // The stored file is gone, so neither key is its own.
            try batch(b, b.family.photo.id, contentKey: try randomBytes(length: 32))
            let object = b.server.lock.withLock { b.server.objects.removeValue(forKey: b.family.photo.currentVersion!.id) }
            #expect(await look(b).isEmpty && b.shelf.asked("page").count == 1)
            #expect(await look(b).isEmpty && b.shelf.asked("page").count == 1)
            #expect(object != nil && !b.shelf.isEmpty)
            // With more this phone can open, or another member list, it is.
            let looks = await b.phone.vault.replacedLooks
            looks.reaches(b.family.workspaceId, "another")
            _ = await look(b)
            #expect(b.shelf.asked("page").count == 2 && b.shelf.asked("file").count == 2)
        }

        /* A check of the family that never ends to store its guard holds back what would be put right. That is none of the three times either. */
        @Test func aGuardStillBeingStoredUsesNoneOfThemUp() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let vault = b.phone.vault
            try batch(b, b.deep.id, name: "Theirs.txt")
            await vault.setGuardWait(.milliseconds(20))
            let debt = await vault.oweFamilyGuard(b.family.groupId)
            for _ in 0 ..< 4 { #expect(await look(b).isEmpty) }
            #expect(b.shelf.asked("page").count == 4 && b.shelf.asked("change").isEmpty)
            await vault.familyGuardKept(debt)
            #expect(await look(b).map(\.ref) == [b.deep.ref] && b.shelf.isEmpty)
        }

        /*
         * With a guard that couldn't be stored nothing could go back, so nothing is asked for either, page or file: a full phone
         * would read all of it again at every rest. Looked at as soon as the guard is no longer owed, with nothing in the folder changed.
         */
        @Test func whileAGuardIsLeftOwedNothingIsRead() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (vault, family) = (b.phone.vault, b.family)
            try batch(b, family.photo.id, contentKey: try randomBytes(length: 32))
            let debt = await vault.oweFamilyGuard(family.groupId)
            await vault.familyGuardLeft(debt, try family.pin(through: [family.r1, family.r2]), of: try family.chain(through: [family.r1, family.r2]).pinHistory())
            for _ in 0 ..< 3 { #expect(await look(b).isEmpty) }
            #expect(b.shelf.asked("page").isEmpty && b.shelf.asked("file").isEmpty)
            await vault.familyGuardsForgotten(family.groupId)
            #expect(await look(b, after: 0).map(\.ref) == [family.photo.ref] && b.shelf.isEmpty)
        }

        /*
         * What the server says of one item's key change is that item's: the folder is looked at again after a rest, and not before
         * it, whatever the feed says meanwhile. Fails if it is taken for the folder's: every sync would read its pages once more.
         */
        @Test func aNoToOneItemsChangeIsNotTheFolders() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            try batch(b, b.deep.id, name: "Theirs.txt")
            b.refusingCode.value = "not-found"
            b.refusing.value = ["rotation": 404]
            for _ in 0 ..< 3 { #expect(await look(b, after: 0).isEmpty) }
            #expect(b.shelf.asked("page").count == 1 && b.shelf.asked("rotation").count == 1)
            b.refusing.value = [:]
            #expect(await look(b).map(\.ref) == [b.deep.ref])
        }

        /* Nor does a walk go by what it was to compare for it: the guard is stored in a moment, and the walk is tried again. */
        @Test func aWalkHeldBackByTheGuardIsNotOneThatMayNotCompare() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            for held in [GuardError.late, .unsaved, .unreadable, .raced] { #expect(await !b.phone.vault.goesUncompared(held), "\(held)") }
            #expect(await b.phone.vault.goesUncompared(KeptUnjudged(reason: GuardError.raced)))
        }

        /*
         * Not this account's to see, or not there, in the server's own words: the phone asks once and waits for its feed. The same from
         * something in front of the server is no answer, and it asks again at the next sync. So for what moves and renames replaced too.
         */
        @Test(arguments: ["kept", "replaced"], [(403, "forbidden"), (404, "not-found"), (501, "unsupported")])
        func onlyTheServersOwnNoIsWaitedOutTillTheFeedSaysSo(page: String, own: (Int, String)) async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (vault, ws) = (b.phone.vault, b.family.workspaceId)
            try batch(b, b.deep.id, name: "Theirs.txt")
            b.refusing.value = [page: own.0]
            for code in [nil, own.1] {
                b.refusingCode.value = code
                b.kept.clock.pass(KeptLooks.longRest)
                let before = b.shelf.asked(page).count
                await vault.heard(kept: page == "kept", replaced: page == "replaced", head: b.server.lock.withLock { b.server.rotations.seq }, of: ws)
                for ws in await vault.keptToCheck() { await vault.checkKept(in: ws, walk: { _ in .nothing }) { _ in } }
                #expect(b.shelf.asked(page).count == before + 1)
                #expect(await vault.keptToCheck() == (code == nil ? [ws] : []), "\(code ?? "none")")
            }
            b.refusing.value = [:]
            #expect(await look(b).map(\.ref) == [b.deep.ref])
        }

        /*
         * The family's keys change, and a file in it has a key from another member's batch that opens for nobody. The manager's phone
         * walks the change, and the file's own key goes back in it; a member's phone, told nothing and shown nothing, goes by it and
         * says what is left. Fails if the file is set aside, or if the member's walk stops at the first no.
         */
        @Test(arguments: [true, false]) func aKeyThatOpensForNobodyGoesBackInTheChangeThatMeetsIt(manager: Bool) async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (server, id) = (b.server, b.deep.id)
            let dead = try deadKeyDue(b)
            if !manager { b.refusing.value = ["look": 403] }
            let target = try await FamilyWalkTests.dueWalk(b.phone, b.family)
            let walked: Result<WalkOutcome, any Error>
            do { walked = .success(try await b.phone.sync.walk(b.family.groupId, target)) } catch { walked = .failure(error) }
            #expect(server.lock.withLock { server.rotations.freezes.isEmpty })
            #expect(server.node(b.family.docs.id)?.keyEpoch == 100)
            if manager {
                #expect(try walked.get() == .walked() && server.name(of: id) == "Packing.txt" && server.node(id)?.keyEpoch == 100)
            } else {
                #expect(throws: WalkStopped.self) { try walked.get() }
                #expect(server.node(id)?.keyEnvelope == dead && b.shelf.asked("look").count == 2)
            }
            #expect(b.phone.vault.areaLedger.rotateDropAll(workspaceId: b.family.workspaceId) == 0)
        }

        /* The family's keys change, and the file has a dead one from another member's batch, which is returned. */
        func deadKeyDue(_ b: Bench) throws -> String {
            try batch(b, b.deep.id)
            let dead = base64urlEncode(bytes: try randomBytes(length: 72))
            b.server.lock.withLock { b.server.change(b.deep.id) { $0["keyEnvelope"] = dead } }
            try b.server.replaceKeys(target: 100)
            return dead
        }

        /*
         * The server doesn't take what goes back, with the file as it was: it is looked at as if nothing of it were kept, so the change
         * ends around it, and what is kept stays for a later pass. Fails if it is put back again and again, or never looked at.
         */
        @Test func whatTheServerDoesNotTakeBackHoldsNoChangeUp() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            _ = try deadKeyDue(b)
            b.server.lock.withLock { b.server.rotations.refusesBack = "stale" }
            let target = try await FamilyWalkTests.dueWalk(b.phone, b.family)
            #expect(try await b.phone.sync.walk(b.family.groupId, target) == .walked())
            #expect(b.server.lock.withLock { b.server.rotations.refusedBack } == 1)
            #expect(b.server.lock.withLock { b.server.rotations.freezes } == [[b.deep.id]])
            #expect(!b.shelf.isEmpty)
            #expect(b.phone.vault.areaLedger.rotateDropAll(workspaceId: b.family.workspaceId) == 0)
        }

        /* So too where the file's key opens and only its record doesn't: it goes along as it is. Fails if the kept one is sealed again after the look. */
        @Test func whatItDoesNotTakeBackOfAFileThatOpensGoesAlongAsItIs() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let photo = b.family.photo.id
            try batch(b, photo)
            let noise = base64urlEncode(bytes: try randomBytes(length: 84))
            try b.server.lock.withLock {
                try b.server.change(photo) { row in
                    var version = try #require(row["currentVersion"] as? [String: Any])
                    version["contentKeyEnvelope"] = noise
                    row["currentVersion"] = version
                }
                b.server.rotations.refusesBack = "stale"
            }
            try b.server.replaceKeys(target: 100)
            let target = try await FamilyWalkTests.dueWalk(b.phone, b.family)
            #expect(try await b.phone.sync.walk(b.family.groupId, target) == .walked())
            #expect(b.server.lock.withLock { b.server.rotations.refusedBack } == 1)
            #expect(b.server.lock.withLock { b.server.rotations.freezes.isEmpty })
            #expect(b.server.node(photo)?.keyEpoch == 100 && b.server.node(photo)?.currentVersion?.contentKeyEnvelope == noise)
            #expect(!b.shelf.isEmpty)
        }

        /*
         * Which answers a walk goes on without comparing for: that it isn't this account's to see, and that the server has no such
         * thing, in its own words. It is asked once, the look that is served then finds that nothing opens the file, and the change
         * ends around it. After any other answer it stops, with nothing set aside, and the next one puts the file's key back.
         */
        @Test(arguments: [(403, "forbidden"), (404, "not-found"), (501, "unsupported")]) func aServerWithoutItHoldsNoChangeUp(status: Int, code: String) async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let dead = try deadKeyDue(b)
            b.refusingCode.value = code
            b.refusing.value = ["replaced/look": status]
            let target = try await FamilyWalkTests.dueWalk(b.phone, b.family)
            #expect(try await b.phone.sync.walk(b.family.groupId, target) == .walked())
            #expect(b.shelf.asked("replaced/look").count == 1 && b.server.lock.withLock { b.server.rotations.freezes } == [[b.deep.id]])
            #expect(b.server.node(b.deep.id)?.keyEnvelope == dead && b.server.node(b.family.docs.id)?.keyEpoch == 100)
            // What is kept stays for a pass that may compare it.
            #expect(!b.shelf.isEmpty)
        }
        @Test(arguments: [(400, "invalid"), (403, "held"), (403, nil), (404, nil), (501, nil)] as [(Int, String?)])
        func anyOtherAnswerStopsTheWalkAndTheNextOnePutsItBack(status: Int, code: String?) async throws {
            let b = try await bench()
            defer { b.phone.done() }
            _ = try deadKeyDue(b)
            b.refusingCode.value = code
            b.refusing.value = ["replaced/look": status]
            await #expect(throws: (any Error).self) {
                try await b.phone.sync.walk(b.family.groupId, FamilyWalkTests.dueWalk(b.phone, b.family))
            }
            #expect(b.shelf.asked("replaced/look").count == 1 && b.server.lock.withLock { b.server.rotations.freezes.isEmpty })
            b.refusing.value = [:]
            let target = try await FamilyWalkTests.dueWalk(b.phone, b.family)
            #expect(try await b.phone.sync.walk(b.family.groupId, target) == .walked())
            #expect(b.server.name(of: b.deep.id) == "Packing.txt" && b.server.node(b.deep.id)?.keyEpoch == 100)
        }
    }
}

extension Vault {
    /* Whether what is fetched costs the person. */
    func fetches(at cost: Bool) { filesCost = { cost } }
}
