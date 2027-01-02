import Foundation
import HushOSCore
import os
import Testing
@testable import HushOSKit

/*
 * A family manager's phone and what the server kept of a family folder's items when someone else's move or rename replaced it
 * (Vault+Kept): as in the owner's drive, with every key in the core's ledger. The family server keeps by KeptShelf's rules.
 */
extension OnFakeDrive {
    @Suite struct KeptFamilyTests {
        let clock = KeptTests.Clock()
        /* The server refuses an item's key change as another one runs. */
        let refuseRotation = Flag()
        /* Pages are served with the top folder under a key other than the one the member list names. */
        let otherTop = Flag()
        /* This account is a member of the family and no manager. */
        let notManager = Flag()

        final class Flag: @unchecked Sendable {
            private let lock = NSLock()
            private var on = false
            func set(_ value: Bool) { lock.withLock { on = value } }
            var value: Bool { lock.withLock { on } }
        }

        /* The shelf is read and written under the server's lock, or while nothing is asked. */
        struct Bench: @unchecked Sendable {
            let family: FamilyFixture
            let server: FamilyServer
            let shelf: KeptShelf
            let phone: FamilyFixture.Phone
            let deep: NodeView
            /* Another family the member is in, its server beside this one's. */
            let other: FamilyFixture?
        }

        /* The family of the walk tests, its phone in and the folder's rows opened, and the server keeping from here on. */
        func bench(inAnother: Bool = false) async throws -> Bench {
            let (family, server, deep) = try await FamilyWalkTests.walkable()
            var other: FamilyFixture?
            if inAnother {
                let member = family.member
                let its = try await onLargeStack { try FamilyFixture.$joining.withValue(member) { try FamilyFixture() } }
                let pin = try its.pin(through: [its.r1, its.r2])
                server.beside = its.server(chain: [its.r1, its.r2], pin: pin)
                try server.editSettings { $0.setGroupPin(its.groupId, pin) }
                other = its
            }
            let shelf = KeptShelf()
            let phone = try await family.phone(server)
            guard case .accepted = await phone.sync.sync(family.summary) else { throw FamilyFailure(message: "not accepted") }
            await phone.vault.writeDown(in: FileManager.default.temporaryDirectory.appendingPathComponent("kept-" + UUID().uuidString, isDirectory: true), clock: clock)
            let me = family.member.userId
            let refuseRotation = self.refuseRotation
            let (otherTop, notManager) = (self.otherTop, self.notManager)
            server.keptRoute = { [unowned server] method, rest, sent, query in
                func asked(_ name: String) -> String? { query.first { $0.name == name }?.value }
                return server.lock.withLock {
                    switch (method, rest) {
                    case ("GET", ["workspaces", family.workspaceId, "kept"]):
                        if !server.rotations.runs.values.contains(where: { !$0.finished }) { server.tree.values.forEach(shelf.rekeyed) }
                        var page = (try? shelf.page(of: server.tree, after: asked("after"), item: asked("item"))) ?? [:]
                        if otherTop.value, var above = page["above"] as? [[String: Any]] {
                            for (n, row) in above.enumerated() {
                                guard var node = row["node"] as? [String: Any], node["id"] as? String == family.rootId,
                                      let under = (node["parentKeyEpoch"] as? NSNumber)?.uint64Value, let epoch = (node["keyEpoch"] as? NSNumber)?.uint64Value,
                                      let wrapped = try? nodeWrap(ctx: NodeKeyContext(workspaceId: family.workspaceId, nodeId: family.rootId, parentId: family.workspaceId,
                                                                                      parentKeyEpoch: under, keyEpoch: epoch), parentKey: family.areaKey, nodeKey: try randomBytes(length: 32))
                                else { continue }
                                node["keyEnvelope"] = base64urlEncode(bytes: wrapped)
                                above[n]["node"] = node
                            }
                            page["above"] = above
                        }
                        return (200, page)
                    case ("POST", ["workspaces", family.workspaceId, "kept", "look"]):
                        server.rotations.looks += 1
                        if notManager.value { return (403, ["code": "forbidden", "message": "Only the owner can do this."]) }
                        return (200, (try? shelf.look(at: sent["items"] as? [String] ?? [], of: server.tree)) ?? [:])
                    case ("POST", ["workspaces", family.workspaceId, "epochs"]):
                        // Past every epoch of a change that runs.
                        server.rotations.fresh += 1
                        return (200, ["from": 300 + server.rotations.fresh, "to": 300 + server.rotations.fresh])
                    case ("POST", let rest) where rest.count == 4 && rest[0] == "nodes" && rest[2] == "rotation" && rest[3] == "items":
                        if server.rotations.past != nil, asked("pastKeys") != "1" { return (426, ["code": "unsupported", "message": "Update HushOS to finish this."]) }
                        return (200, ["nodes": (sent["items"] as? [String] ?? []).compactMap { server.tree[$0] }.filter { !server.setAside($0.id) }.map(server.work)])
                    case ("POST", let rest) where rest.count == 4 && rest[0] == "nodes" && rest[2] == "rotation" && rest[3] == "freeze":
                        let items = sent["nodes"] as? [[String: Any]] ?? []
                        server.rotations.freezes.append(items.compactMap { $0["id"] as? String })
                        if notManager.value { return (403, ["code": "forbidden", "message": "Only the owner can do this."]) }
                        return (200, ["results": items.map { item -> [String: Any] in
                            let id = item["id"] as? String ?? ""
                            guard let old = server.tree[id], (item["changeSeq"] as? NSNumber)?.intValue == old.changeSeq else { return ["id": id, "status": "stale"] }
                            if let answer = server.rotations.freezeAnswer { return ["id": id, "status": answer] }
                            let above = KeptShelf.ancestors(of: id, in: server.tree)
                            // The key it had before a batch gave it another goes back, with the name (freezeNodeIn in packages/db).
                            if let envelope = old.prevKeyEnvelope, let epoch = old.prevKeyEpoch, let under = old.prevParentKeyEpoch {
                                shelf.keepSteps(above + [old])
                                let named = server.rotations.namesBefore.removeValue(forKey: id)
                                server.change(id) {
                                    ($0["keyEnvelope"], $0["keyEpoch"], $0["parentKeyEpoch"]) = (envelope, epoch, under)
                                    for name in ["prevKeyEnvelope", "prevKeyEpoch", "prevParentKeyEpoch"] { $0[name] = NSNull() }
                                    if let named { ($0["metadataEnvelope"], $0["metadataSignature"]) = (named.metadataEnvelope, named.metadataSignature ?? NSNull()) }
                                }
                            }
                            shelf.keepFrozen(server.tree[id]!, above: above)
                            server.change(id) { $0["frozen"] = true }
                            return ["id": id, "status": "ok", "changeSeq": server.tree[id]!.changeSeq ?? 0]
                        }])
                    case ("POST", ["workspaces", family.workspaceId, "kept", "confirm"]):
                        return (200, shelf.confirm(sent["items"] as? [[String: Any]] ?? [], of: server.tree))
                    case ("POST", let rest) where rest.count == 3 && rest[0] == "nodes" && rest[2] == "rotation" && refuseRotation.value:
                        return (409, ["code": "rotating", "message": "Keys are being rotated for this folder."])
                    case ("POST", let rest) where rest.count == 3 && rest[0] == "nodes" && rest[2] == "rotation":
                        let run = server.rotations.runs[rest[1]].flatMap { $0.finished ? nil : $0 }
                            ?? RotationStub.Run(id: "kept", workspaceId: family.workspaceId, target: max(200, (server.tree[rest[1]]?.keyEpoch ?? 0) + 1), applied: [], frozen: sent["frozen"] as? Bool == true)
                        server.rotations.runs[rest[1]] = run
                        return (200, ["rotation": ["nodeId": rest[1], "targetEpoch": run.target]])
                    case ("POST", let rest) where rest.count == 3 && rest[0] == "nodes" && (rest[2] == "parent" || rest[2] == "metadata"):
                        guard let old = server.tree[rest[1]] else { return nil }
                        if let named = (sent["changeSeq"] as? NSNumber)?.intValue, named != old.changeSeq { return (409, ["code": "stale", "message": "This item changed."]) }
                        let seen = sent["changeSeq"] != nil
                        if rest[2] == "parent" {
                            shelf.keepKey(old, by: me, owner: true, seen: seen, sameKey: sent["sameKey"] as? Bool == true, above: KeptShelf.ancestors(of: old.id, in: server.tree))
                            server.change(old.id) { for name in ["parentId", "parentKeyEpoch", "keyEnvelope"] { $0[name] = sent[name] } }
                        } else {
                            shelf.keepName(old, by: me, owner: true, seen: seen)
                            server.change(old.id) {
                                ($0["metadataVersion"], $0["metadataEnvelope"], $0["metadataSignature"]) = (old.metadataVersion + 1, sent["metadataEnvelope"], sent["metadataSignature"])
                                $0["metadataSigner"] = ["id": me]
                            }
                        }
                        return (200, ["node": server.node(json: server.tree[old.id]!)])
                    default: return nil
                    }
                }
            }
            return Bench(family: family, server: server, shelf: shelf, phone: phone, deep: deep, other: other)
        }

        /* Another member with edit access moves `id` within the folder, under an envelope of their choosing. */
        func moved(_ b: Bench, _ id: String, under key: Data?) throws {
            try b.server.lock.withLock {
                let old = try #require(b.server.tree[id])
                let parent = try #require(old.parentId.flatMap { b.server.tree[$0] })
                let under = try #require(b.server.keyOf(parent.id))
                let envelope = try key.map {
                    try nodeWrap(ctx: NodeKeyContext(workspaceId: b.family.workspaceId, nodeId: id, parentId: parent.id, parentKeyEpoch: parent.keyEpoch, keyEpoch: old.keyEpoch),
                                 parentKey: under, nodeKey: $0)
                } ?? randomBytes(length: 72)
                b.shelf.keepKey(old, by: b.family.creator.userId, owner: false, seen: false, sameKey: false, above: KeptShelf.ancestors(of: id, in: b.server.tree))
                b.server.change(id) { $0["keyEnvelope"] = base64urlEncode(bytes: envelope) }
            }
        }

        /* A name record of `id`, sealed under `key`. */
        func named(_ b: Bench, _ id: String, _ name: String, at version: UInt64, under key: Data) throws -> String {
            let ctx = MetadataContext(workspaceId: b.family.workspaceId, nodeId: id, metadataVersion: version)
            return base64urlEncode(bytes: try metadataSeal(ctx: ctx, nodeKey: key, metadata: NodeMetadata(name: name, mime: nil, size: nil, modified: nil, attributes: [:])))
        }

        /* Another member moves `id` under a key of their own and names it under that: its right key and its name are both to go back. */
        func swapped(_ b: Bench, _ id: String) throws {
            let other = try randomBytes(length: 32)
            try moved(b, id, under: other)
            try b.server.lock.withLock {
                let old = try #require(b.server.tree[id])
                b.shelf.keepName(old, by: b.family.creator.userId, owner: false, seen: false)
                let sealed = try named(b, id, "Theirs.txt", at: old.metadataVersion + 1, under: other)
                b.server.change(id) { ($0["metadataVersion"], $0["metadataEnvelope"], $0["metadataSignature"]) = (old.metadataVersion + 1, sealed, NSNull()) }
            }
        }

        func look(_ b: Bench, after seconds: TimeInterval = 60) async -> [RestoredItem] {
            clock.pass(seconds)
            let restored = KeptTests.Restored()
            await b.phone.vault.heard(kept: !b.shelf.isEmpty, head: b.server.lock.withLock { b.server.rotations.seq }, of: b.family.workspaceId)
            for ws in await b.phone.vault.keptToCheck() { await b.phone.vault.checkKept(in: ws, walk: { _ in .nothing }) { restored.add($0) } }
            return restored.all
        }

        /*
         * A folder's key swapped, and a file put in it by a phone that saw the other: the manager's phone puts the right key back
         * through the ledger and gives the folder new ones, and both files open under them. Fails if the family's walk calls what
         * only the kept key opens broken, or if the ledger goes on answering with the swapped key, which has the same epoch.
         */
        @Test func aSwappedFolderIsPutRightWithWhatWasPutInIt() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (family, server) = (b.family, b.server)
            let other = try randomBytes(length: 32)
            try moved(b, family.docs.id, under: other)
            let late = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: family.docs.id, parentKey: other,
                                              key: try randomBytes(length: 32), kind: .file, name: "Late.txt", writer: family.creator, parentKeyEpoch: family.docs.keyEpoch)
            server.put(late)
            #expect(await look(b) == [RestoredItem(ref: family.docs.ref, by: family.creator.userId)])
            #expect(server.node(family.docs.id)?.keyEpoch == 200)
            #expect(server.name(of: family.docs.id) == "Docs" && server.name(of: b.deep.id) == "Packing.txt" && server.name(of: late.id) == "Late.txt")
            #expect(b.phone.vault.areaLedger.rotateDropAll(workspaceId: family.workspaceId) == 0)
            #expect(await look(b).isEmpty && b.shelf.isEmpty)
        }

        /*
         * While a file's right key goes back, another process lets go of the folder, and another device gives the file new keys,
         * which this phone reads. Fails if the name's turn after that drops the file's new key, for a folder that isn't the
         * repair's any more: the file would stay in sight, and nothing could change it.
         */
        @Test func aRepairTakesNoKeyReadSinceItsFolderWasLetGoOf() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (server, vault, id, folder, ws) = (b.server, b.phone.vault, b.deep.id, try #require(b.deep.parentId), b.family.workspaceId)
            let mirror = FamilyIndexTests.mirrorFile()
            await vault.useMirror(try #require(Mirror(url: mirror)), page: 50)
            _ = try await vault.children(of: folder, in: ws)
            try swapped(b, id)
            server.lock.withLock { server.holdsReply = { $0.url?.path.hasSuffix("/parent") == true } }
            async let looked = look(b)
            #expect(await server.arrived())
            #expect(try #require(Mirror(url: mirror)).letGo(of: [ws], rows: false))
            let fresh = try randomBytes(length: 32)
            try server.lock.withLock {
                let old = try #require(server.tree[id])
                let wrapped = try nodeWrap(ctx: NodeKeyContext(workspaceId: ws, nodeId: id, parentId: folder, parentKeyEpoch: old.parentKeyEpoch, keyEpoch: old.keyEpoch + 1),
                                           parentKey: try #require(server.keyOf(folder)), nodeKey: fresh)
                let sealed = try named(b, id, "Later.txt", at: old.metadataVersion, under: fresh)
                server.change(id) { ($0["keyEnvelope"], $0["keyEpoch"], $0["metadataEnvelope"]) = (base64urlEncode(bytes: wrapped), old.keyEpoch + 1, sealed) }
            }
            #expect(try await vault.children(of: folder, in: ws).contains { $0.name == "Later.txt" })
            server.heldRelease.signal()
            _ = await looked
            #expect(vault.areaLedger.nodeKey(workspaceId: ws, nodeId: id)?.key == fresh)
            #expect(server.name(of: id) == "Later.txt")
        }

        /* `id`'s name signed in version 2 by `who`, as a newer app's: of no use here without its other half. */
        func inVersionTwo(_ b: Bench, _ id: String, by who: String) throws {
            let signature = base64urlEncode(bytes: Data([2, 1, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0]) + (try randomBytes(length: 64)))
            b.server.lock.withLock { b.server.change(id) { ($0["metadataSigner"], $0["metadataSignature"]) = (["id": who], signature) } }
        }

        /*
         * A name signed in version 2, whose other half nobody here has, goes back by itself and within a key change, once one that
         * opens for nobody took its place, whoever is named beside it: a member, or somebody nobody here knows. Fails if either stops at it, as a person's rename does.
         */
        @Test(arguments: [true, false], [true, false]) func aNameInVersionTwoGoesBackWhoeverWroteIt(known: Bool, inAChange: Bool) async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (server, id, ws) = (b.server, b.deep.id, b.family.workspaceId)
            for folder in [b.family.rootId, b.family.docs.id] { _ = try await b.phone.vault.listChildren(of: folder, in: ws) }
            try inVersionTwo(b, id, by: known ? b.family.creator.userId : "99999999-9999-4999-8999-999999999999")
            try renamed(b, id, to: "Theirs.txt", under: try randomBytes(length: 32))
            if inAChange {
                guard case .rekeyed = try await b.phone.vault.rekeyFamilyItem(b.family.docs.id, in: ws) else { Issue.record("the change stopped"); return }
            } else {
                #expect(await look(b).map(\.ref) == [b.deep.ref])
            }
            #expect(server.name(of: id) == "Packing.txt")
            #expect(!server.running(b.family.docs.id) && !server.running(id))
            #expect(b.phone.vault.areaLedger.rotateDropAll(workspaceId: ws) == 0)
        }

        /* A person's rename of the same record is refused. Fails if it goes through as nobody's. */
        @Test(arguments: [true, false]) func aPersonsRenameOfOneInVersionTwoIsRefused(known: Bool) async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (id, ws) = (b.deep.id, b.family.workspaceId)
            try inVersionTwo(b, id, by: known ? b.family.creator.userId : "99999999-9999-4999-8999-999999999999")
            for folder in [b.family.rootId, b.family.docs.id] { _ = try await b.phone.vault.listChildren(of: folder, in: ws) }
            await #expect(throws: DriveAPIError.self) { try await b.phone.vault.rename(NodeRef(workspaceId: ws, nodeId: id), to: "Mine.txt") }
            #expect(b.server.name(of: id) == "Packing.txt")
        }

        /*
         * A file's right key and its name go back, and the server answers one of the two with a file of another family, under
         * a key that isn't that file's. Fails if the answer is taken for the file asked about: the other one would be out of
         * sight, or its key gone, and nothing could change it.
         */
        @Test(arguments: ["parent", "metadata"]) func anAnswerNamingAnotherItemTouchesNothingOfIt(to write: String) async throws {
            let b = try await bench(inAnother: true)
            defer { b.phone.done() }
            let (server, vault, other) = (b.server, b.phone.vault, try #require(b.other))
            guard case .accepted = await b.phone.sync.sync(other.summary) else { Issue.record("the other family wasn't accepted"); return }
            _ = try await vault.children(of: other.rootId, in: other.workspaceId)
            func its() -> Data? { vault.areaLedger.nodeKey(workspaceId: other.workspaceId, nodeId: other.fileId)?.key }
            #expect(its() == other.fileKey)
            let answer = try FamilyFixture.node(id: other.fileId, in: other.workspaceId, parent: other.rootId, parentKey: other.rootKey, key: try randomBytes(length: 32),
                                                kind: .file, name: "Theirs.txt", writer: other.creator)
            try swapped(b, b.deep.id)
            let (served, answered) = (server.keptRoute, Flag())
            server.keptRoute = { [unowned server] method, rest, sent, query in
                let own = served?(method, rest, sent, query)
                guard let own, own.0 == 200, rest.count == 3, rest[0] == "nodes", rest[2] == write else { return own }
                answered.set(true)
                return (200, ["node": server.node(json: answer)])
            }
            _ = await look(b)
            #expect(answered.value)
            #expect(await vault.trustedRow(other.file.ref) != nil)
            #expect(its() == other.fileKey)
            // Nor where the ledger lets go of a key, whoever asks it to.
            await #expect(throws: DriveAPIError.self) { try await vault.openByLedger(answer, afreshFor: b.deep.ref) }
            #expect(its() == other.fileKey)
        }

        /* The folder's own feed says something is kept, as its index reads it. */
        @Test func theFoldersFeedSaysThatSomethingIsKept() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let keeping = try #require(b.server.keptRoute)
            b.server.keptRoute = { [unowned server = b.server] method, rest, sent, query in
                guard method == "GET", rest.last == "changes" else { return keeping(method, rest, sent, query) }
                return (200, ["changes": [Any](), "nextCursor": 7, "hasMore": false, "resync": false, "head": server.lock.withLock { server.rotations.seq },
                              "droppedThrough": 0, "kept": !b.shelf.isEmpty])
            }
            await b.phone.vault.indexFamilyAreas([b.family.workspaceId])
            #expect(await b.phone.vault.keptToCheck().isEmpty)
            try moved(b, b.family.docs.id, under: nil)
            await b.phone.vault.indexFamilyAreas([b.family.workspaceId])
            #expect(await b.phone.vault.keptToCheck() == [b.family.workspaceId])
        }

        /* The same member renames `id`, under a key of their choosing. */
        func renamed(_ b: Bench, _ id: String, to name: String, under key: Data) throws {
            try b.server.lock.withLock {
                let old = try #require(b.server.tree[id])
                let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: b.family.workspaceId, nodeId: id, metadataVersion: old.metadataVersion + 1), nodeKey: key,
                                              metadata: NodeMetadata(name: name, mime: nil, size: nil, modified: nil, attributes: [:]))
                b.shelf.keepName(old, by: b.family.creator.userId, owner: false, seen: false)
                b.server.change(id) { ($0["metadataVersion"], $0["metadataEnvelope"], $0["metadataSignature"]) = (old.metadataVersion + 1, base64urlEncode(bytes: sealed), NSNull()) }
            }
        }

        /* `id` given new keys by another member's key change, its name with them. Under the lock. */
        func rekeyed(_ server: FamilyServer, _ id: String) {
            let (old, before) = (server.tree[id]!, server.keyOf(id)!)
            let (parent, fresh) = (old.parentId!, Data((0 ..< 32).map { _ in UInt8.random(in: 0 ... 255) }))
            let above = server.tree[parent]
            let epoch = above?.keyEpoch ?? old.parentKeyEpoch
            let named = MetadataContext(workspaceId: old.workspaceId, nodeId: id, metadataVersion: old.metadataVersion)
            let name = try! metadataOpen(ctx: named, nodeKey: before, envelope: base64urlDecode(value: old.metadataEnvelope))
            let wrap = try! nodeWrap(ctx: NodeKeyContext(workspaceId: old.workspaceId, nodeId: id, parentId: parent, parentKeyEpoch: epoch, keyEpoch: old.keyEpoch + 1),
                                     parentKey: server.keyOf(parent)!, nodeKey: fresh)
            server.rotations.previousKeys["\(id)@\(old.keyEpoch)"] = before
            server.change(id) {
                ($0["keyEpoch"], $0["parentKeyEpoch"], $0["keyEnvelope"]) = (old.keyEpoch + 1, epoch, base64urlEncode(bytes: wrap))
                ($0["metadataEnvelope"], $0["metadataSignature"]) = (base64urlEncode(bytes: try! metadataSeal(ctx: named, nodeKey: fresh, metadata: name)), NSNull())
            }
        }

        /*
         * A new version's completion is answered late: another member's phone gave the file new keys in between. Its name goes under
         * those, and a key that isn't the row's is never said to be. Fails if the name goes under the key from before: with the row's
         * number the server would drop the last name that opens.
         */
        @Test(arguments: [false, true]) func aVersionAnsweredAfterAKeyChangeIsNamedUnderTheKeyTheFileHasNow(folderToo: Bool) async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (server, vault, id, workspace) = (b.server, b.phone.vault, b.deep.id, b.family.workspaceId)
            let folder = b.family.docs.id
            for listed in [b.family.rootId, folder] { _ = try await vault.children(of: listed) }
            let held = try #require(await vault.item(b.deep.ref))
            let key = try #require(server.lock.withLock { server.keyOf(id) })
            #expect(await vault.seen(held.node, under: key) == held.node.changeSeq)
            #expect(await vault.seen(held.node, under: try randomBytes(length: 32)) == nil)
            let late = Flag()
            let route = server.keptRoute
            server.keptRoute = { [unowned server] method, rest, sent, query in
                guard !late.value, rest.last == "complete" else { return route?(method, rest, sent, query) }
                late.set(true)
                var request = URLRequest(url: URL(string: "https://family.test/api/drive/" + rest.joined(separator: "/"))!)
                request.httpMethod = method
                _ = server.answer(request, body: try? JSONSerialization.data(withJSONObject: sent))
                return server.lock.withLock {
                    for changed in folderToo ? [folder, id] : [id] { rekeyed(server, changed) }
                    return (200, ["status": "complete", "node": server.node(json: server.tree[id]!)])
                }
            }
            let file = FileManager.default.temporaryDirectory.appendingPathComponent("saved-" + UUID().uuidString)
            try Data(repeating: 1, count: 10).write(to: file)
            defer { try? FileManager.default.removeItem(at: file) }
            _ = try await vault.upload(fileURL: file, name: held.name, mime: held.metadata.mime, in: folder, replacing: held)
            #expect(late.value)
            let (row, now) = try server.lock.withLock { (try #require(server.tree[id]), try #require(server.keyOf(id))) }
            let named = try metadataOpen(ctx: MetadataContext(workspaceId: workspace, nodeId: id, metadataVersion: row.metadataVersion), nodeKey: now,
                                         envelope: try base64urlDecode(value: row.metadataEnvelope))
            #expect(named.name == held.name && named.size == 10)
        }

        /*
         * A folder nothing says the right key of, its row held here from before: its first name never opened, its key was swapped and
         * it was renamed under that, then moved with a key that opens for nobody. Its key change goes to its end with what is kept,
         * and another item's after it. Fails if the walk stops at its row once the change has begun: no other of the family's could.
         */
        @Test func aFolderWhoseRightKeyNothingSaysIsReKeyedAndTheOthersAfterIt() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (family, server) = (b.family, b.server)
            for folder in [family.rootId, family.docs.id] { _ = try await b.phone.vault.children(of: folder) }
            let other = try randomBytes(length: 32)
            try server.lock.withLock {
                let garbage = base64urlEncode(bytes: try randomBytes(length: 300))
                server.change(family.docs.id) { $0["metadataEnvelope"] = garbage }
            }
            try moved(b, family.docs.id, under: other)
            let late = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: family.docs.id, parentKey: other,
                                              key: try randomBytes(length: 32), kind: .file, name: "Late.txt", writer: family.creator, parentKeyEpoch: family.docs.keyEpoch)
            server.put(late)
            try renamed(b, family.docs.id, to: "Theirs", under: other)
            try moved(b, family.docs.id, under: nil)
            try moved(b, family.fileId, under: nil)
            _ = await look(b)
            _ = await look(b, after: KeptLooks.longRest)
            #expect(server.name(of: family.docs.id) == "Theirs" && server.name(of: b.deep.id) == "Packing.txt" && server.name(of: late.id) == "Late.txt")
            #expect(!server.running(family.docs.id) && !server.running(family.fileId))
            #expect(server.node(family.fileId)?.keyEpoch == 200)
            _ = await look(b)
            #expect(b.shelf.isEmpty)
        }

        /* An honest move is confirmed under the ledger's keys, and a key that opens for nobody put back, its name with it. */
        @Test func honestMovesAreConfirmedAndGarbageIsPutRight() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            try moved(b, b.family.fileId, under: try #require(b.server.lock.withLock { b.server.keyOf(b.family.fileId) }))
            try moved(b, b.family.docs.id, under: nil)
            #expect(await look(b).map(\.ref) == [b.family.docs.ref])
            #expect(b.shelf.confirmed.first?.map(\.id) == [b.family.fileId])
            #expect(b.server.node(b.family.fileId)?.keyEpoch != 200 && b.server.node(b.family.docs.id)?.keyEpoch == 200)
            #expect(b.server.name(of: b.deep.id) == "Packing.txt")
            _ = await look(b)
            #expect(b.shelf.isEmpty)
        }

        /*
         * The page's top folder opens to another key than the member list held here names (someone changed the family's keys, and
         * this phone hasn't caught up): the judge refuses it, and that passes once the phone has. So the page is asked for again
         * after the rest, nothing in the drive changed. Fails if the refusal reads as a page no honest server sends.
         */
        @Test func aFamilysKeysChangingWhileJudgingIsAskedAgain() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            try moved(b, b.family.docs.id, under: nil)
            otherTop.set(true)
            #expect(await look(b).isEmpty)
            let asked = b.shelf.asked.count
            #expect(asked == 1)
            _ = await look(b, after: KeptLooks.longRest)
            #expect(b.shelf.asked.count == 2)
            otherTop.set(false)
            _ = await look(b, after: KeptLooks.longRest)
            #expect(b.server.node(b.family.docs.id)?.keyEpoch == 200)
        }

        /*
         * The item's key change is refused as another one runs (`rotating`), its key already back: it is given new keys at a later
         * look though nothing about it changed. Fails if such a refusal sets the item aside.
         */
        @Test func aKeyChangeRefusedAsAnotherRunsIsTriedAgain() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            try moved(b, b.family.docs.id, under: nil)
            refuseRotation.set(true)
            #expect(await look(b).map(\.ref) == [b.family.docs.ref])
            _ = await look(b, after: KeptLooks.longRest)
            refuseRotation.set(false)
            _ = await look(b, after: KeptLooks.longRest)
            #expect(b.server.node(b.family.docs.id)?.keyEpoch == 200)
            _ = await look(b)
            #expect(b.shelf.isEmpty)
        }

        /* The family's keys changed on another device: the phone's walk of it. */
        private func walk(_ b: Bench) async throws -> WalkOutcome {
            let target = try await FamilyWalkTests.dueWalk(b.phone, b.family)
            return try await b.phone.sync.walk(b.family.groupId, target)
        }

        /*
         * The family's keys changed, and a member's device gave the folder one that opens for nobody: the manager's phone gives it
         * another, at an epoch past the change's, from the one it had before, and what is inside goes under that. Fails if the folder
         * is set aside, or its file left under the dead key; or if the key it had before, still held by a phone that had the folder
         * open, is taken for its key now.
         */
        @Test(arguments: [false, true]) func aFolderGivenADeadKeyInTheChangeGetsAnother(held: Bool) async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (server, docs) = (b.server, b.family.docs.id)
            if held { for folder in [b.family.rootId, docs] { _ = try await b.phone.vault.listChildren(of: folder, in: b.family.workspaceId) } }
            try server.replaceKeys()
            server.rekeyedElsewhere(b.family.rootId, docs, member: true)
            let dead = base64urlEncode(bytes: try randomBytes(length: 72))
            server.lock.withLock { server.change(docs) { $0["keyEnvelope"] = dead } }
            #expect(try await walk(b) == .walked())
            let epoch = try #require(server.node(docs)?.keyEpoch)
            #expect(epoch > 300 && server.node(b.deep.id)?.parentKeyEpoch == epoch)
            #expect([docs, b.deep.id].map(server.name) == ["Docs", "Packing.txt"])
            #expect(server.lock.withLock { server.rotations.freezes.isEmpty } && !server.running(b.family.rootId))
            #expect(b.phone.vault.areaLedger.rotateDropAll(workspaceId: b.family.workspaceId) == 0)
        }

        /*
         * The same, and that device gave a file in the folder new keys too, wrapped under the one nobody else has. Once the folder has
         * another, the file gets another as well, from the keys it had before. Fails if the file waits: the change would never end.
         */
        @Test(arguments: [false, true]) func whatWasWrappedUnderTheDeadKeyGetsAnotherToo(held: Bool) async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (server, family, docs) = (b.server, b.family, b.family.docs.id)
            // Not reached by that device: what says that the folder's key opens for nobody.
            let old = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: docs, parentKey: family.docsKey,
                                             key: try randomBytes(length: 32), kind: .file, name: "Old.txt", writer: family.creator, parentKeyEpoch: family.docs.keyEpoch)
            server.put(old)
            if held { for folder in [family.rootId, docs] { _ = try await b.phone.vault.listChildren(of: folder, in: family.workspaceId) } }
            try server.replaceKeys()
            for id in [docs, b.deep.id] { server.rekeyedElsewhere(family.rootId, id, member: true) }
            let dead = base64urlEncode(bytes: try randomBytes(length: 72))
            server.lock.withLock { server.change(docs) { $0["keyEnvelope"] = dead } }
            #expect(try await walk(b) == .walked())
            #expect([docs, b.deep.id, old.id].map(server.name) == ["Docs", "Packing.txt", "Old.txt"])
            #expect([b.deep.id, old.id].allSatisfy { (server.node($0)?.keyEpoch ?? 0) >= 100 } && !server.running(family.rootId))
        }

        /*
         * The folder changes as this phone's batch with its other key arrives, so the server refuses it: it is looked at again and
         * given one, whether or not there is other work left (`alone`: there is none). Fails if
         * the folder is let go of, as no work of the change's names it.
         */
        @Test(arguments: [false, true]) func aFolderWhoseOtherKeyIsRefusedIsGivenOneAgain(alone: Bool) async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (server, family, docs, deep) = (b.server, b.family, b.family.docs.id, b.deep.id)
            // Unless it is alone, another folder the same was done to, whose file keeps the change going.
            let plansKey = try randomBytes(length: 32)
            let plans = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: family.rootId, parentKey: family.rootKey,
                                               key: plansKey, kind: .folder, name: "Plans", writer: family.creator, parentKeyEpoch: family.docs.parentKeyEpoch)
            let later = try FamilyFixture.node(id: try newId(kind: .node, scopeId: family.workspaceId).id, in: family.workspaceId, parent: plans.id, parentKey: plansKey,
                                               key: try randomBytes(length: 32), kind: .file, name: "Later.txt", writer: family.creator, parentKeyEpoch: plans.keyEpoch)
            if !alone { for node in [plans, later] { server.put(node) } }
            let dead = alone ? [docs] : [docs, plans.id]
            try server.replaceKeys()
            for folder in dead {
                server.rekeyedElsewhere(family.rootId, folder, member: true)
                let noise = base64urlEncode(bytes: try randomBytes(length: 72))
                server.lock.withLock { server.change(folder) { $0["keyEnvelope"] = noise } }
            }
            let refused = Flag()
            server.lock.withLock {
                server.rotations.beforeRotationSend = { [unowned server] ids in
                    guard ids.contains(docs), !refused.value else { return }
                    refused.set(true)
                    server.lock.withLock {
                        server.change(docs) { _ in }
                        // And what was in it goes elsewhere, so nothing there fails for the folder's key.
                        server.tree[deep] = nil
                    }
                }
            }
            #expect(try await walk(b) == .walked())
            #expect(refused.value)
            #expect(dead.allSatisfy { (server.node($0)?.keyEpoch ?? 0) > 300 })
            #expect((alone ? dead : dead + [later.id]).map(server.name) == (alone ? ["Docs"] : ["Docs", "Plans", "Later.txt"]))
        }

        /*
         * The server refuses the folder's other key each time, though nothing about the folder changed: it is sent once, and the walk
         * ends, its change left for a later one. Fails if it is given another for ever.
         */
        @Test func aFolderWhoseOtherKeyIsRefusedEachTimeEndsTheWalk() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (server, docs) = (b.server, b.family.docs.id)
            try server.replaceKeys()
            server.rekeyedElsewhere(b.family.rootId, docs, member: true)
            let noise = base64urlEncode(bytes: try randomBytes(length: 72))
            server.lock.withLock {
                server.change(docs) { $0["keyEnvelope"] = noise }
                server.rotations.refuses = [docs]
            }
            // Stopped in the end, so that a walk that never lets go of it fails here.
            let target = try await FamilyWalkTests.dueWalk(b.phone, b.family)
            let asked = OSAllocatedUnfairLock(initialState: 0)
            await #expect(throws: (any Error).self) {
                _ = try await b.phone.sync.walk(b.family.groupId, target, checkStop: {
                    if asked.withLock({ $0 += 1; return $0 }) > 99 { throw CancellationError() }
                })
            }
            #expect(asked.withLock { $0 } <= 99)
            #expect(server.lock.withLock { server.rotations.batches.filter { $0.contains(docs) }.count } == 1)
            #expect(server.running(b.family.rootId) && server.node(b.deep.id)?.frozen != true)
        }

        /*
         * A folder that opens, and whose new key the server doesn't take, with what is in it on a later page of the work: it is
         * neither looked at nor set aside, the change stays open, and a member's phone, which gets no look, says as a manager's does
         * that an update finishes it where that is so. Fails if a key the server didn't take counts as a folder that doesn't open.
         */
        @Test(arguments: [false, true], [false, true]) func aFolderThatOpensWaitsForItsKeyToBeTaken(newer: Bool, manages: Bool) async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (server, docs) = (b.server, b.family.docs.id)
            try server.replaceKeys()
            notManager.set(!manages)
            server.lock.withLock {
                server.rotations.rotationBatch = 1
                if newer { server.rotations.untaken = [docs] } else { server.rotations.refuses = [docs] }
            }
            let target = try await FamilyWalkTests.dueWalk(b.phone, b.family)
            await #expect(throws: newer ? WalkStopped.outdated : .couldNotFinish) { _ = try await b.phone.sync.walk(b.family.groupId, target) }
            #expect(server.lock.withLock { server.rotations.looks == 0 && server.rotations.freezes.isEmpty })
            #expect(server.node(docs)?.frozen != true && server.running(b.family.rootId))
        }

        /* The folder given a dead key, its other one refused each time it is sent, and nothing left in it once that began. */
        private func emptied(_ b: Bench) throws {
            let (server, docs, deep) = (b.server, b.family.docs.id, b.deep.id)
            try server.replaceKeys()
            server.rekeyedElsewhere(b.family.rootId, docs, member: true)
            let noise = base64urlEncode(bytes: try randomBytes(length: 72))
            server.lock.withLock {
                server.change(docs) { $0["keyEnvelope"] = noise }
                server.rotations.refuses = [docs]
                server.rotations.beforeRotationSend = { [unowned server] ids in if ids.contains(docs) { server.lock.withLock { server.tree[deep] = nil } } }
            }
        }

        /*
         * Such a folder is given a key once more, then set aside with the one it had, and the change ends; a later look gives it new
         * ones. Nothing offers to delete it for good: that look never said it opens for nobody. Fails if the change is ended without
         * it, or is left open for ever.
         */
        @Test func aFolderThatCantHaveAnotherKeyIsSetAsideWithTheOneItHad() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (server, docs) = (b.server, b.family.docs.id)
            try emptied(b)
            guard case .walked(let totals) = try await walk(b) else { Issue.record("not walked"); return }
            #expect(!totals.aside)
            #expect(server.lock.withLock { server.rotations.batches.filter { $0.contains(docs) }.count } == 2)
            #expect(server.lock.withLock { server.rotations.freezes } == [[docs]] && !server.running(b.family.rootId))
            let aside = try #require(server.node(docs))
            #expect(aside.frozen == true && aside.keyEpoch == b.family.docs.keyEpoch)
            #expect(await !b.phone.vault.opensNowhere(aside))
            server.lock.withLock { server.rotations.refuses = [] }
            _ = await look(b, after: KeptLooks.longRest)
            #expect(server.node(docs)?.frozen != true && server.name(of: docs) == "Docs")
        }

        /*
         * The server doesn't set it aside, or the phone is a member's who may not ask: the walk stops and the change stays open, the
         * key the folder had before with it. One that changed since the look is looked at once more. Fails if the walk asks for work
         * in a way that ends the change.
         */
        @Test(arguments: ["stale", "not-found", "parent-not-ready", nil]) func theChangeStaysOpenForAFolderThatIsNotSetAside(answer: String?) async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (server, docs, deep) = (b.server, b.family.docs.id, b.deep.id)
            try emptied(b)
            notManager.set(answer == nil)
            server.lock.withLock {
                server.rotations.freezeAnswer = answer
                // A member's phone sends no other key: what is in the folder goes once the phone found it.
                if answer == nil { server.rotations.beforeWork = { [unowned server] page in if page == 2 { server.lock.withLock { server.tree[deep] = nil } } } }
            }
            await #expect(throws: (any Error).self) { _ = try await walk(b) }
            #expect(server.running(b.family.rootId) && server.node(docs)?.prevKeyEnvelope != nil && server.node(deep) == nil)
            #expect(server.lock.withLock { server.rotations.freezes.count } == (answer == nil ? 0 : answer == "stale" ? 2 : 1))
        }

        /*
         * A file in the family's folder that nothing opens: a manager's phone sets it aside and the change ends. Any other member's
         * goes past it, sets nothing aside, and leaves the change open for a manager's.
         */
        @Test(arguments: [false, true]) func onlyAManagersPhoneSetsAsideWhatNothingOpens(manages: Bool) async throws {
            let b = try await bench()
            defer { b.phone.done() }
            let (server, deep) = (b.server, b.deep.id)
            notManager.set(!manages)
            let dead = base64urlEncode(bytes: try randomBytes(length: 72))
            server.lock.withLock { server.change(deep) { $0["keyEnvelope"] = dead } }
            try server.replaceKeys()
            if manages { #expect(try await walk(b) == .walked()) } else { await #expect(throws: (any Error).self) { _ = try await walk(b) } }
            #expect(server.node(b.family.docs.id)?.keyEpoch == 100 && server.node(b.family.fileId)?.keyEpoch == 100)
            #expect(server.node(deep)?.frozen == (manages ? true : nil) && server.running(b.family.rootId) == !manages)
            #expect(server.lock.withLock { server.rotations.freezes } == (manages ? [[deep]] : []))
        }

        /* A folder this phone may not write now (its family let go of meanwhile) is neither read nor written, and waits for its check. */
        @Test func aFolderThatIsHeldBackWaits() async throws {
            let b = try await bench()
            defer { b.phone.done() }
            try moved(b, b.family.docs.id, under: nil)
            b.phone.vault.areaLedger.uncommit(groupId: b.family.groupId, fork: false)
            #expect(await look(b).isEmpty)
            #expect(b.shelf.asked.isEmpty)
            guard case .accepted = await b.phone.sync.sync(b.family.summary) else { Issue.record("not accepted again"); return }
            #expect(await look(b).map(\.ref) == [b.family.docs.ref])
        }
    }
}
