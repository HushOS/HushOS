import Foundation
import HushOSCore
import Synchronization
import Testing
@testable import HushOSKit

/*
 * What a key change on the owner's phone does with items that don't open in it (Vault+Looks), with the real core against a fake
 * server that looks, sets aside and takes carried parts as the real one does. The rules themselves are the core's
 * (look-cases.json). Android's twin is LooksTest.kt.
 */
extension OnFakeDrive {
    @Suite struct LooksTests {
        static let carol = KeptTests.carol
        let kept = KeptTests()

        private func noise(_ size: UInt32) throws -> String { base64urlEncode(bytes: try randomBytes(length: size)) }

        /* `id` under an envelope that opens for nobody, and nothing kept of the one before. */
        private func shut(_ server: FakeDrive, _ id: String) throws {
            let envelope = try noise(72)
            try server.mark(id) { $0 = $0.at(epoch: $0.keyEpoch, parentKeyEpoch: $0.parentKeyEpoch, keyEnvelope: envelope) }
        }

        @discardableResult
        private func changeKeys(_ b: KeptTests.Bench, of id: String? = nil) async throws -> RotationOutcome {
            _ = try await b.vault.listChildren(of: b.server.root)
            return try await b.vault.rotate(try await b.vault.resolve(id ?? b.server.a))
        }

        private func row(_ b: KeptTests.Bench, _ id: String) async throws -> UnreadableItem {
            let node = try #require(b.server.locked { b.server.nodes[id] })
            return UnreadableItem(node, opensNowhere: await b.vault.opensNowhere(node))
        }

        private func nothingOwed(_ b: KeptTests.Bench) async -> Bool { await b.vault.rotationsOwed.entries(in: b.server.workspace).isEmpty }

        /*
         * A file nothing opens: it is set aside as it is, the rest of the folder gets new keys, and the change ends and is owed no
         * more. This phone knows the file opens nowhere. Fails if the change stays open, which would hold up every later one.
         */
        @Test func aFileNothingOpensIsSetAsideAndTheChangeEnds() async throws {
            let b = try await kept.bench(sibling: true)
            let server = b.server
            try shut(server, server.f)
            let envelope = server.nodes[server.f]?.keyEnvelope
            #expect(try await changeKeys(b).aside == false)
            #expect(server.freezes == [[server.f]])
            let left = try #require(server.nodes[server.f])
            #expect(left.frozen == true && left.keyEpoch == 1 && left.keyEnvelope == envelope)
            #expect(server.nodes[server.f2]?.keyEpoch == server.nodes[server.a]?.keyEpoch)
            #expect(server.running.isEmpty)
            #expect(await nothingOwed(b))
            #expect(try await row(b, server.f).opensNowhere)
            // Changed since by anybody, it is not the row this phone tried.
            try server.mark(server.f) { _ in }
            #expect(try await !row(b, server.f).opensNowhere)
        }

        /* When only an update finishes a key change: the cases the web and Android run too. */
        @Test func onlyAnUpdateFinishesTheSharedCases() throws {
            struct Shared: Decodable {
                struct Case: Decodable { let name: String; let left: [LeftItem]; let unsupported: [String: Int]; let update: Bool }
                let cases: [Case]
            }
            let file = Checkout.file("crates/hushos-core/fixtures/update-finishes-cases.json")
            for each in try JSONDecoder().decode(Shared.self, from: Data(contentsOf: file)).cases {
                #expect(updateFinishes(each.left, unsupported: each.unsupported) == each.update, "\(each.name)")
            }
        }

        /*
         * A folder the server takes only from a newer version of the app: what is inside it isn't sent, and the folder isn't set aside.
         * Once it is taken, the change ends. Fails if what is inside it, on a page of its own, has the folder said not to open here.
         */
        @Test(arguments: [nil, 1]) func aFolderOnlyANewerAppCanSendIsNotSetAside(batch: Int?) async throws {
            let b = try await kept.bench()
            let server = b.server
            server.batchSize = batch
            server.untaken[server.a] = .max
            await #expect(throws: RotationError.outdated) { try await changeKeys(b, of: server.root) }
            #expect([server.b, server.g].allSatisfy { server.nodes[$0]?.keyEpoch == 2 } && [server.a, server.f].allSatisfy { server.nodes[$0]?.keyEpoch == 1 })
            #expect(!server.rotationBatches.joined().contains(server.f))
            #expect(server.freezes.isEmpty)

            server.untaken[server.a] = 1
            try await changeKeys(b, of: server.root)
            #expect([server.a, server.f].allSatisfy { server.nodes[$0]?.keyEpoch == 2 })
        }

        /* The same for the folder the change is of, so that what is inside it comes right after the refusal. Fails as the one above. */
        @Test func theChangesOwnFolderOnlyANewerAppCanSendIsNotSetAside() async throws {
            let b = try await kept.bench()
            let server = b.server
            server.batchSize = 1
            server.untaken[server.a] = .max
            await #expect(throws: RotationError.outdated) { try await changeKeys(b) }
            #expect(Set(server.rotationBatches) == [[server.a]])
            #expect(server.freezes.isEmpty)
        }

        /* A file someone's move broke, its right key kept: it gets new keys in the same change. Fails if what a kept key opens is set aside. */
        @Test func aFileAKeptKeyOpensGetsNewKeysInTheSameChange() async throws {
            let b = try await kept.bench()
            let server = b.server
            try server.movedBy(Self.carol, server.f, to: server.a, .garbage)
            try await changeKeys(b)
            #expect(server.freezes.isEmpty && server.running.isEmpty)
            #expect(try server.record(server.f) == "f.txt" && server.nodes[server.f]?.keyEpoch == 2)
            // The look had the key: what is kept is not read over again for each such item.
            #expect(b.shelf.asked.isEmpty)
        }

        /*
         * The same, with a version nothing opens: the kept key is the file's, so it gets a new one and the version goes along. Fails if
         * the file waits because its present envelope doesn't open: the change would stay open for good.
         */
        @Test func aVersionGoesAlongWithAFileAKeptKeyOpens() async throws {
            let b = try await kept.bench()
            let server = b.server
            try server.spoil(server.f, unopened: false)
            try server.movedBy(Self.carol, server.f, to: server.a, .garbage)
            try await changeKeys(b)
            #expect(try server.record(server.f) == "f.txt" && server.nodes[server.f]?.keyEpoch == 2)
            #expect(server.nodes[server.f]?.currentVersion?.unopened == true)
            #expect(server.freezes.isEmpty && server.running.isEmpty)
        }

        /*
         * A version whose key decrypts, though this app can't read the file by it (no size on its row): it is sealed again like any
         * other, as the look says it opens. Fails if the walk asks more of it than the look: the change would never end.
         */
        @Test func aVersionThatOnlyDecryptsIsSealedAgain() async throws {
            let b = try await kept.bench()
            let server = b.server
            let old = try #require(server.nodes[server.f]?.currentVersion)
            let ctx = VersionContext(workspaceId: server.workspace, nodeId: server.f, versionId: old.id, objectId: old.objectId)
            let content = try randomBytes(length: 32)
            let envelope = try versionReseal(ctx: ctx, suite: 1, nodeKey: try #require(server.currentKey(server.f)), content: ContentKey(key: content, plaintextSize: 0, thumbnailBytes: 0))
            try server.mark(server.f) {
                $0 = $0.with(version: .some(VersionView(id: old.id, objectId: old.objectId, contentKeyEnvelope: base64urlEncode(bytes: envelope), status: old.status, contentSuite: 1,
                                                        chunkCount: old.chunkCount, contentNonce: old.contentNonce, plaintextSize: nil, ciphertextSize: nil, readyAt: nil)))
            }
            try await changeKeys(b)
            let now = try #require(server.nodes[server.f]?.currentVersion)
            #expect(now.unopened != true && server.nodes[server.f]?.keyEpoch == 2 && server.running.isEmpty)
            #expect(try versionOpen(ctx: ctx, suite: 1, nodeKey: try #require(server.currentKey(server.f)), envelope: try base64urlDecode(value: now.contentKeyEnvelope), rowSize: 1).key == content)
        }

        /*
         * A change another device began and left: a folder has its new key and so has one in it, each with a name nothing opens, and
         * what they hold still has the old ones. A phone that never saw any of it, told only which item is owed, finishes it by the
         * keys the server has beside each other. Fails if a folder's key counts as unknown because its name doesn't open.
         */
        @Test func aChangeIsFinishedUnderFoldersWhoseNamesDontOpen() async throws {
            let b = try await kept.bench()
            let server = b.server
            try server.movedBy(server.session.userId, server.b, to: server.a)
            b.shelf.keys = [:]
            for (folder, under) in [(server.a, UInt64(1)), (server.b, 2)] {
                let before = try #require(server.nodes[folder])
                try server.locked {
                    if folder == server.a { server.startedElsewhere(folder) }
                    try server.rekeyedElsewhere(folder, parentEpoch: under)
                }
                try server.nameless(folder)
                try server.mark(folder) {
                    $0.metadataUnopened = true
                    ($0.prevKeyEnvelope, $0.prevKeyEpoch, $0.prevParentKeyEpoch) = (before.keyEnvelope, before.keyEpoch, before.parentKeyEpoch)
                }
            }
            let fresh = try await kept.phone(server, b.folder)
            _ = await fresh.rotationsOwed.add(server.a, in: server.workspace, quietly: true)
            guard case .done = await fresh.changeKeys(of: await fresh.root(of: server.a, in: server.workspace)) else { Issue.record("the change wasn't finished"); return }
            #expect([server.f, server.g].allSatisfy { server.nodes[$0]?.keyEpoch == server.nodes[server.a]?.keyEpoch })
            #expect(try [server.f, server.g].map(server.record) == ["f.txt", "g.txt"])
            // Every key was there to be had: nothing had to be looked at.
            #expect(server.running.isEmpty && server.looks.isEmpty)
        }

        /*
         * A folder this phone had open got new keys on another device, and its name doesn't open since. What is in it can still have
         * its own keys changed here. Fails if the key this phone held is taken for the folder's: the change would never end.
         */
        @Test func anItemInAFolderHeldFromBeforeAndNamelessSinceGetsNewKeys() async throws {
            let b = try await kept.bench()
            let server = b.server
            try server.movedBy(server.session.userId, server.b, to: server.a)
            b.shelf.keys = [:]
            for folder in [server.root, server.a, server.b] { _ = try await b.vault.listChildren(of: folder) }
            let item = try #require(await b.vault.item(server.b))
            try server.locked {
                server.startedElsewhere(server.a)
                try server.finishedElsewhere(server.a)
            }
            try server.nameless(server.a)
            try server.mark(server.a) { $0.metadataUnopened = true }
            #expect(try await !b.vault.rotate(item).aside)
            #expect(server.nodes[server.b]?.keyEpoch == 3 && server.nodes[server.b]?.parentKeyEpoch == 2 && server.running.isEmpty)
            #expect(try server.record(server.g) == "g.txt")
        }

        /*
         * A folder that another device gave its new key is in a later format, whose bytes happen to open as this one's: what is in it
         * waits for an app that reads it. Fails if a key is taken from a row this app can't read.
         */
        @Test func whatIsInAFolderInALaterFormatWaits() async throws {
            let b = try await kept.bench()
            let server = b.server
            let before = try #require(server.nodes[server.a])
            try server.locked {
                server.startedElsewhere(server.a)
                try server.rekeyedElsewhere(server.a, parentEpoch: 1)
            }
            try server.mark(server.a) {
                $0.envelopeSuite = 2
                ($0.prevKeyEnvelope, $0.prevKeyEpoch, $0.prevParentKeyEpoch) = (before.keyEnvelope, before.keyEpoch, before.parentKeyEpoch)
            }
            let inside = server.nodes[server.f]
            let fresh = try await kept.phone(server, b.folder)
            _ = await fresh.rotationsOwed.add(server.a, in: server.workspace, quietly: true)
            if case .done = await fresh.changeKeys(of: await fresh.root(of: server.a, in: server.workspace)) { Issue.record("the change was finished") }
            #expect(server.nodes[server.f] == inside && !server.running.isEmpty)
        }

        /*
         * The same of a folder further up, that this phone held from before: the folder below it has had new keys since, and they are
         * not looked for past it. Fails if they are taken through it.
         */
        @Test func whatIsBelowAFolderInALaterFormatWaitsToo() async throws {
            let b = try await kept.bench()
            let server = b.server
            try server.movedBy(server.session.userId, server.b, to: server.a)
            b.shelf.keys = [:]
            for folder in [server.root, server.a, server.b] { _ = try await b.vault.listChildren(of: folder) }
            let item = try #require(await b.vault.item(server.g))
            try server.locked {
                server.startedElsewhere(server.b)
                try server.finishedElsewhere(server.b)
            }
            try server.nameless(server.b)
            try server.mark(server.b) { $0.metadataUnopened = true }
            try server.mark(server.a) { $0.envelopeSuite = 2 }
            let inside = server.nodes[server.g]
            await #expect(throws: (any Error).self) { _ = try await b.vault.rotate(item) }
            #expect(server.nodes[server.g] == inside && inside?.frozen != true && !server.running.isEmpty)
        }

        /*
         * The change's own item opens for nobody, on a phone that knows it only as owed: set aside in one turn, the change is found
         * ended in the next, and is said to have set it aside. Fails if it is said to have its new keys.
         */
        @Test func anItemSetAsideInAnEarlierTurnIsSaidToBe() async throws {
            let b = try await kept.bench()
            let server = b.server
            try shut(server, server.f)
            let fresh = try await kept.phone(server, b.folder)
            _ = await fresh.rotationsOwed.add(server.f, in: server.workspace, quietly: true)
            guard case .done(let outcome) = await fresh.changeKeys(of: await fresh.root(of: server.f, in: server.workspace)) else { Issue.record("the change wasn't finished"); return }
            #expect(outcome.aside && server.nodes[server.f]?.frozen == true && server.running.isEmpty)
            #expect(await fresh.rotationsOwed.entries(in: server.workspace).isEmpty)
        }

        /*
         * A name nothing opens, and a version: each goes along byte for byte, marked, while the item gets a new key. Fails if either
         * is sealed again (someone else's bytes would be taken for the owner's), or holds the item back.
         */
        @Test func aNameAndAVersionNothingOpensGoAlongAsTheyAre() async throws {
            let b = try await kept.bench(sibling: true)
            let server = b.server
            try server.nameless(server.f)
            let content = try noise(72)
            try server.mark(server.f2) { row in
                let old = try #require(row.currentVersion)
                row = row.with(version: .some(VersionView(id: old.id, objectId: old.objectId, contentKeyEnvelope: content, status: old.status, contentSuite: old.contentSuite,
                                                          chunkCount: old.chunkCount, contentNonce: old.contentNonce, plaintextSize: nil, ciphertextSize: nil, readyAt: nil)))
            }
            let name = server.nodes[server.f]?.metadataEnvelope
            try await changeKeys(b)
            #expect(server.nodes[server.f]?.metadataUnopened == true && server.nodes[server.f]?.metadataEnvelope == name)
            #expect(server.nodes[server.f2]?.currentVersion?.unopened == true && server.nodes[server.f2]?.currentVersion?.contentKeyEnvelope == content)
            #expect(try server.record(server.f2) == "f2.txt")
            #expect(server.nodes[server.f]?.keyEpoch == 2 && server.nodes[server.f2]?.keyEpoch == 2)
            #expect(server.freezes.isEmpty && server.running.isEmpty)
            // The next change takes them along again, with no need of another look.
            let looks = server.looks.count
            try await changeKeys(b)
            #expect(server.looks.count == looks)
            #expect(server.nodes[server.f]?.metadataEnvelope == name && server.nodes[server.f]?.keyEpoch == 3)
        }

        /* A name written over with noise, the one before kept: that goes back, a version later, as the item gets its new key. */
        @Test func aKeptNameGoesBackWithTheNewKey() async throws {
            let b = try await kept.bench()
            let server = b.server
            try server.renamedBy(Self.carol, server.f, to: nil)
            let version = try #require(server.nodes[server.f]?.metadataVersion)
            try await changeKeys(b)
            #expect(try server.record(server.f) == "f.txt")
            #expect(server.nodes[server.f]?.metadataVersion == version + 1 && server.nodes[server.f]?.metadataUnopened == nil)
            #expect(b.shelf.isEmpty)
        }

        /*
         * A file whose name and version are signed in version 2: nobody here has the other half, so they read as not checked, and the
         * change signs them re-sealed and ends. Fails if it stops at them, or if they are called bad.
         */
        @Test func aRecordInVersionTwoGoesOnReSealed() async throws {
            let b = try await kept.bench()
            let server = b.server
            try server.inVersionTwo(server.f)
            let reader = try server.ownerTrusts()
            let served = try #require(server.nodes[server.f])
            #expect(reader.metadata(of: served) == .unchecked)
            #expect(try reader.version(#require(served.currentVersion), of: served) == .unchecked)
            try await changeKeys(b)
            #expect(server.nodes[server.f]?.keyEpoch == 2 && server.running.isEmpty)
            #expect(server.statements[server.f] == "resealed" && server.statements["version:" + server.fVersion] == "resealed")
        }

        /* The same of the name that goes back in a change. Fails if the change stops for want of who wrote it. */
        @Test func aKeptNameInVersionTwoGoesBackReSealed() async throws {
            let b = try await kept.bench()
            let server = b.server
            try server.inVersionTwo(server.f)
            try server.renamedBy(Self.carol, server.f, to: nil)
            try await changeKeys(b)
            #expect(try server.record(server.f) == "f.txt")
            #expect(server.statements[server.f] == "resealed" && server.running.isEmpty)
        }

        /* Told there were too many looks: a rest, and the same ones again. Fails if the item is passed over. */
        @Test func tooManyLooksIsARestAndNotAnEnd() async throws {
            let b = try await kept.bench()
            let server = b.server
            try shut(server, server.f)
            await b.vault.rest(.milliseconds(20))
            let asked = KeptTests.Sent()
            server.intercept = { _, path, body in
                guard path.last == "look" else { return nil }
                asked.add(path, body)
                return asked.all.count <= 2 ? (429, ["message": "Too many requests"]) : nil
            }
            try await changeKeys(b)
            #expect(asked.all.count == 3 && asked.all.allSatisfy { $0.body["items"] as? [String] == [server.f] })
            #expect(server.nodes[server.f]?.frozen == true && server.running.isEmpty)
        }

        /*
         * Not this account's to look at (403), or a server without it (404, 501): the rest is done, nothing is set aside or taken
         * along, and the change stays open and owed.
         */
        @Test(arguments: [(403, "forbidden"), (404, "not-found"), (501, "unsupported")]) func withoutLooksItWaits(status: Int, code: String) async throws {
            let b = try await kept.bench(sibling: true)
            let server = b.server
            try server.nameless(server.f)
            // As a stopped share leaves it: owed until the change is done.
            _ = await b.vault.rotationsOwed.add(server.a, in: server.workspace, quietly: true)
            server.intercept = { _, path, _ in path.last == "look" ? (status, ["code": code, "message": "No"]) : nil }
            await #expect { try await changeKeys(b) } throws: { !FamilySync.unanswered($0) }
            let left = try #require(server.nodes[server.f])
            #expect(left.keyEpoch == 1 && left.frozen != true && left.metadataUnopened != true)
            #expect(server.nodes[server.f2]?.keyEpoch == 2 && server.running[server.a] == 2 && server.freezes.isEmpty)
            #expect(await !nothingOwed(b))
        }

        /* The same status from something in front of the server is no answer: nothing is given up on, and once a look is served the change ends. */
        @Test(arguments: [403, 404, 501]) func aProxysNoIsNoAnswerToALook(status: Int) async throws {
            let b = try await kept.bench(sibling: true)
            let server = b.server
            try server.nameless(server.f)
            server.intercept = { _, path, _ in path.last == "look" ? (status, ["message": "No"]) : nil }
            await #expect { try await changeKeys(b) } throws: { FamilySync.unanswered($0) }
            #expect(server.nodes[server.f]?.frozen != true && server.running[server.a] == 2 && server.freezes.isEmpty)
            server.intercept = nil
            _ = try await changeKeys(b)
            #expect(server.running.isEmpty && server.nodes[server.f]?.keyEpoch == server.nodes[server.a]?.keyEpoch)
        }

        /*
         * The folder above the change's own item opens for nobody: the item is set aside itself, so the change ends. Fails if it stays
         * open: that folder's own change could never begin.
         */
        @Test func anItemWhoseFolderDoesntOpenIsSetAsideItself() async throws {
            let b = try await kept.bench()
            let server = b.server
            for folder in [server.root, server.a] { _ = try await b.vault.listChildren(of: folder) }
            let item = try #require(await b.vault.item(server.f))
            try shut(server, server.a)
            // A phone that never held the folder's key.
            let fresh = try await kept.phone(server, b.folder)
            // A stop is owed for it, as when someone's access to it ended: set aside, it owes nothing more here.
            _ = await fresh.rotationsOwed.add(server.f, in: server.workspace, quietly: true)
            #expect(try await fresh.rotate(item).aside)
            #expect(server.nodes[server.f]?.frozen == true && server.nodes[server.f]?.keyEpoch == 1)
            #expect(server.nodes[server.a]?.frozen != true && server.running.isEmpty)
            #expect(await fresh.rotationsOwed.entries(in: server.workspace).isEmpty)
        }

        /*
         * The same, but another device's batch of this change gave the item its new key already: it is not set aside, which would put
         * its old key back and lose what was sealed under the new one since. The change stays open.
         */
        @Test func anItemWithItsNewKeyIsNotSetAsideForTheFolderAboveIt() async throws {
            let b = try await kept.bench()
            let server = b.server
            try server.movedBy(server.session.userId, server.b, to: server.a)
            b.shelf.keys = [:]
            for folder in [server.root, server.a, server.b] { _ = try await b.vault.listChildren(of: folder) }
            let item = try #require(await b.vault.item(server.b))
            try server.locked {
                server.startedElsewhere(server.b)
                try server.rekeyedElsewhere(server.b)
            }
            try shut(server, server.a)
            let fresh = try await kept.phone(server, b.folder)
            await #expect(throws: (any Error).self) { try await fresh.rotate(item) }
            #expect(!server.freezes.contains([server.b]) && server.nodes[server.b]?.frozen != true)
            #expect(server.nodes[server.b]?.keyEpoch == 2 && server.running[server.b] == 2)
        }

        /*
         * A look that left something out finds an earlier name, and nothing for the version: the name goes back, and the server is told
         * to keep what it has of the item, since what was left out may open the version. Fails if it isn't told: it would drop it all
         * as the change ends.
         */
        @Test func whatIsKeptStaysAfterALookThatWasCut() async throws {
            let b = try await kept.bench()
            let server = b.server
            try server.renamedBy(Self.carol, server.f, to: nil)
            try server.spoil(server.f, unopened: false)
            b.shelf.cut = true
            try await changeKeys(b)
            #expect(server.nodes[server.f]?.keyEpoch == 2 && server.running.isEmpty)
            #expect(b.shelf.names[server.f]?.isEmpty == false)
        }

        /*
         * An earlier name of the owner's goes back, and between the look at it and the change's next turn the account's keys are
         * replaced on another device: the new ones vouch for nothing the old ones signed. Fails if what the look said is kept.
         */
        @Test func aLookFromBeforeTheAccountsNewKeysIsTakenAgain() async throws {
            let b = try await kept.bench()
            let (server, vault) = (b.server, b.vault)
            let (me, old, root) = (server.session.userId, server.identity, try randomBytes(length: 32))
            let new = try identityOpen(userId: me, accountKey: root, envelope: try identityCreate(userId: me, accountKey: root, keyVersion: 2))
            try server.renamedBy(Self.carol, server.g, to: nil)
            let trusted = try TrustedSigners(userId: me, identities: [new, old], pins: [])
            let looked = Mutex(false)
            server.meanwhile = { path in
                if path.hasSuffix("/look") { looked.withLock { $0 = true } }
                guard looked.withLock({ $0 }), path.hasSuffix("/rotation"), server.identity.keyVersion == 1 else { return }
                server.identity = new
                await vault.adopt(identity: new, earlier: [old])
                await vault.adopt(signers: trusted)
            }
            try await changeKeys(b, of: server.b)
            #expect(server.identity.keyVersion == 2)
            #expect(try server.record(server.g) == "g.txt" && server.nodes[server.g]?.keyEpoch == 2)
            #expect(server.statements[server.g] == "resealed")
        }

        /*
         * A folder with newer keys than the change gives, and an old file in it: the file gets the change's keys, wrapped under the
         * folder's own. Fails if it is wrapped as under the change's, which the server refuses: it would keep the key someone was
         * just stopped from using.
         */
        @Test func anOldFileInAFolderWithNewerKeysGetsItsNewKey() async throws {
            let b = try await kept.bench()
            let server = b.server
            let me = server.session.userId
            try server.movedBy(me, server.b, to: server.a)
            server.locked { server.nodes[server.g] = nil }
            for _ in 1 ... 2 { try server.rekeyedBy(me, server.b) }
            try server.movedBy(me, server.f, to: server.b)
            b.shelf.keys = [:]
            for folder in [server.root, server.a, server.b] { _ = try await b.vault.listChildren(of: folder) }
            try await changeKeys(b)
            #expect(server.nodes[server.b]?.keyEpoch == 3)
            #expect(server.nodes[server.f]?.keyEpoch == 2 && server.nodes[server.f]?.parentKeyEpoch == 3)
            #expect(try server.record(server.f) == "f.txt" && server.running.isEmpty)
        }

        /*
         * A file whose name and version an earlier change took along unopened, its own key broken since: with no look to be had it
         * waits as it is. Fails if it is taken along again, under a new key: the old one, which may open them yet, would be gone.
         */
        @Test func whatWasTakenAlongIsNotTakenWithAKeyNothingOpens() async throws {
            let b = try await kept.bench(sibling: true)
            let server = b.server
            try server.mark(server.f) {
                $0.metadataUnopened = true
                var version = try #require($0.currentVersion)
                version.unopened = true
                $0 = $0.with(version: .some(version))
            }
            try shut(server, server.f)
            server.intercept = { _, path, _ in path.last == "look" ? (404, ["code": "not-found", "message": "No"]) : nil }
            await #expect(throws: (any Error).self) { try await changeKeys(b) }
            #expect(server.nodes[server.f]?.keyEpoch == 1 && server.nodes[server.f2]?.keyEpoch == 2)
            #expect(server.running[server.a] == 2)
        }

        // MARK: Trying a set-aside item again

        /* As an earlier change left `f`: set aside, broken by someone's move, its key kept or not. */
        private func aside(_ b: KeptTests.Bench, keyKept: Bool) async throws -> UnreadableItem {
            if keyKept { try b.server.movedBy(Self.carol, b.server.f, to: b.server.a, .garbage) } else { try shut(b.server, b.server.f) }
            try b.server.mark(b.server.f) { $0.frozen = true }
            return try await row(b, b.server.f)
        }

        private func tryAgain(_ b: KeptTests.Bench, _ item: UnreadableItem) async throws -> TriedAgain {
            let vault = b.vault
            return try await vault.tryAgain(item) { await vault.changeKeys(of: $0) }
        }

        /* It opens by now, and only a newer version of the app gives it new keys. Fails if it is said still not to open. */
        @Test func oneThatOpensAndTakesAnUpdateIsSaidSo() async throws {
            let b = try await kept.bench()
            let item = try await aside(b, keyKept: true)
            b.server.untaken[b.server.f] = .max
            #expect(try await tryAgain(b, item) == .outdated)
        }

        /* A key opens it by now: it gets new keys, by a change begun for a set-aside item. Fails if an ordinary one is begun, which ends with nothing done. */
        @Test func oneThatOpensByNowGetsItsKeysBack() async throws {
            let b = try await kept.bench()
            let server = b.server
            let item = try await aside(b, keyKept: true)
            // Too many looks just now: a rest, and once more, never an answer about the item.
            await b.vault.rest(.milliseconds(20))
            let asked = KeptTests.Sent()
            server.intercept = { _, path, body in
                guard path.last == "look" else { return nil }
                asked.add(path, body)
                return asked.all.count == 1 ? (429, ["message": "Too many requests"]) : nil
            }
            #expect(try await tryAgain(b, item) == .opened)
            // Each turn of the change begins as one of a set-aside item.
            #expect(Set(server.starts.map(\.id)) == [server.f] && server.starts.allSatisfy(\.frozen))
            #expect(server.nodes[server.f]?.frozen != true && server.nodes[server.f]?.keyEpoch == 2 && server.running.isEmpty)
            #expect(try server.record(server.f) == "f.txt")
            #expect(await nothingOwed(b))
        }

        /* Nothing opens it still: no key change is begun, and only now may this phone delete it. */
        @Test func oneNothingOpensStaysAndMayThenBeDeleted() async throws {
            let b = try await kept.bench()
            let server = b.server
            let item = try await aside(b, keyKept: false)
            let sent = KeptTests.Sent()
            server.intercept = { method, path, body in
                if method != "GET" { sent.add(path, body) }
                return nil
            }
            // A server's word that it is set aside is not enough.
            #expect(!item.opensNowhere)
            await #expect(throws: (any Error).self) { try await b.vault.deleteForever(item, allowed: { true }) }
            #expect(sent.all.isEmpty)
            #expect(try await tryAgain(b, item) == .shut)
            #expect(server.starts.isEmpty)
            let now = try await row(b, server.f)
            #expect(now.opensNowhere)
            #expect(try await b.vault.deleteForever(now, allowed: { true }) == .gone)
            // Asked for as it is in the Trash: set aside, at that change number.
            let asked = try #require(sent.bodies("purge-batch").first?["frozen"] as? [[String: Any]])
            #expect(asked.count == 1 && asked.first?["id"] as? String == server.f && (asked.first?["changeSeq"] as? Int ?? 0) > (now.changeSeq ?? 0))
            #expect(server.nodes[server.f] == nil && server.nodes[server.a] != nil)
        }

        /*
         * Between the Trash and the delete another device gives the item its keys back: the server deletes nothing, and it is put
         * back. Changed in between and still set aside, it stays in the Trash and is not said to be gone. Fails if it is deleted
         * whatever became of it.
         */
        @Test func oneChangedAsItIsDeletedStays() async throws {
            let b = try await kept.bench()
            let server = b.server
            let envelope = try #require(server.nodes[server.f]?.keyEnvelope)
            let item = try await aside(b, keyKept: false)
            #expect(try await tryAgain(b, item) == .shut)
            let opens = Raced()
            server.intercept = { _, path, _ in
                guard path.last == "purge-batch" else { return nil }
                try server.mark(server.f) {
                    guard opens.value else { return }
                    $0 = $0.at(epoch: $0.keyEpoch, parentKeyEpoch: $0.parentKeyEpoch, keyEnvelope: envelope)
                    $0.frozen = nil
                }
                return nil
            }
            let first = try await row(b, server.f)
            // Said as where it is now.
            await #expect { try await b.vault.deleteForever(first, allowed: { true }) } throws: { Self.isInTheTrash($0) }
            #expect(server.nodes[server.f]?.trashedAt != nil && server.nodes[server.f]?.frozen == true)
            try await b.vault.restore(first)
            #expect(try await tryAgain(b, try await row(b, server.f)) == .shut)
            opens.value = true
            #expect(try await b.vault.deleteForever(try await row(b, server.f), allowed: { true }) == .opens)
            #expect(server.nodes[server.f] != nil && server.nodes[server.f]?.trashedAt == nil)
        }

        /*
         * More files came in to it through links than was told. Put in the Trash for this alone, it is back where it was before they
         * are asked again. Fails if it stays in the Trash, if the next answer is about it as it was before, and so deletes nothing, or if
         * that one doesn't send what it was asked with.
         */
        @Test func oneThatGotMoreFilesIsBackWhereItWas() async throws {
            let b = try await kept.bench()
            let server = b.server
            let item = try await aside(b, keyKept: false)
            #expect(try await tryAgain(b, item) == .shut)
            let first = WaitingTold(linkId: "l1", files: 2, until: "2026-12-30T10:11:12.123456Z"), second = WaitingTold(linkId: "l1", files: 3, until: "2026-12-30T10:11:12.123457Z")
            let sent = KeptTests.Sent()
            server.intercept = { _, path, body in
                guard path.last == "purge-batch" else { return nil }
                sent.add(path, body)
                return sent.all.count == 1 ? (409, ["code": "files-waiting", "message": "More files came in.", "data": ["waiting": [second].wire]]) : nil
            }
            let listed = try await row(b, server.f)
            let asked = await #expect(throws: WaitsInside.self) { try await b.vault.deleteForever(listed, waiting: [first], allowed: { true }) }
            #expect(server.nodes[server.f] != nil && server.nodes[server.f]?.trashedAt == nil)
            #expect(asked?.refusal.waiting == [second])
            let again = try #require(asked?.item)
            #expect(try await b.vault.deleteForever(again, waiting: [second], allowed: { true }) == .gone)
            #expect(sent.bodies("purge-batch").map { $0["waiting"] as? NSArray } == [[first].wire as NSArray, [second].wire as NSArray])
        }

        private final class Raced: @unchecked Sendable { var value = false }

        /* The words a delete that came to nothing is said with. */
        private static func isInTheTrash(_ error: any Error) -> Bool {
            if case DriveAPIError.stale("It’s in the Trash.") = error { true } else { false }
        }

        /*
         * The look in the Trash leaves something out, though the one before found that nothing opens it: it isn't asked for, and
         * stays in the Trash. Fails if anything but a look that is certain is taken for a yes.
         */
        @Test func oneTheLookInTheTrashCantJudgeStaysThere() async throws {
            let b = try await kept.bench()
            let server = b.server
            let item = try await aside(b, keyKept: false)
            #expect(try await tryAgain(b, item) == .shut)
            let listed = try await row(b, server.f)
            b.shelf.cut = true
            let deletes = KeptTests.Sent()
            server.intercept = { method, path, body in
                if method == "DELETE" || path.last == "purge-batch" { deletes.add(path, body) }
                return nil
            }
            await #expect { try await b.vault.deleteForever(listed, allowed: { true }) } throws: { Self.isInTheTrash($0) }
            #expect(deletes.all.isEmpty && server.nodes[server.f]?.trashedAt != nil)
        }

        /*
         * By then another device put it back, or in the Trash itself: it stays there, as they meant it to. Fails if it is taken out
         * of the Trash whoever put it there.
         */
        @Test(arguments: [nil, "2026-12-02T10:00:00.000Z"]) func oneSomeoneElseMovedMeanwhileStaysThere(trashedAt: String?) async throws {
            let b = try await kept.bench()
            let server = b.server
            let envelope = try #require(server.nodes[server.f]?.keyEnvelope)
            let item = try await aside(b, keyKept: false)
            #expect(try await tryAgain(b, item) == .shut)
            let restores = KeptTests.Sent()
            server.intercept = { _, path, body in
                if path.last == "restore" { restores.add(path, body) }
                guard path.last == "purge-batch" else { return nil }
                try server.mark(server.f) {
                    $0 = $0.at(epoch: $0.keyEpoch, parentKeyEpoch: $0.parentKeyEpoch, keyEnvelope: envelope).with(trashedAt: .some(trashedAt))
                }
                return nil
            }
            #expect(try await b.vault.deleteForever(try await row(b, server.f), allowed: { true }) == (trashedAt == nil ? .opens : .inTrash))
            #expect(server.nodes[server.f] != nil && server.nodes[server.f]?.trashedAt == trashedAt)
            #expect(restores.all.isEmpty)
        }

        /*
         * Another device gave the item a key that opens after this phone listed it, by a key change or by moving it, which leaves it
         * set aside: it is never deleted. It stays where it was, or in the Trash if it was put there elsewhere. Fails if the listed
         * row, or the server's word that it is set aside, is taken for a look.
         */
        @Test(arguments: [true, false]) func oneThatOpensAgainSinceItWasListedIsNeverDeleted(moved: Bool) async throws {
            let b = try await kept.bench()
            let server = b.server
            let envelope = try #require(server.nodes[server.f]?.keyEnvelope)
            let item = try await aside(b, keyKept: false)
            #expect(try await tryAgain(b, item) == .shut)
            let listed = try await row(b, server.f)
            try server.mark(server.f) {
                $0 = $0.at(epoch: $0.keyEpoch, parentKeyEpoch: $0.parentKeyEpoch, keyEnvelope: envelope)
                $0.frozen = moved ? true : nil
            }
            let deletes = KeptTests.Sent()
            server.intercept = { method, path, body in
                if method == "DELETE" || path.last == "purge-batch" { deletes.add(path, body) }
                return nil
            }
            #expect(try await b.vault.deleteForever(listed, allowed: { true }) == .opens)
            #expect(server.trashed.isEmpty && server.nodes[server.f]?.trashedAt == nil)
            _ = try await b.vault.listChildren(of: server.a)
            #expect(await b.vault.item(server.f)?.name == "f.txt")
            // Trashed elsewhere, while this phone still has the list from before.
            server.locked { server.nodes[server.f] = server.nodes[server.f]?.with(trashedAt: .some("2026-12-01T00:00:00.000Z")) }
            #expect(try await b.vault.deleteForever(listed, allowed: { true }) == .inTrash)
            #expect(deletes.all.isEmpty)
        }

        /* Something was left out of the answer: not said to open nowhere, so not to be deleted. */
        @Test func aLookThatWasCutSaysNothingForCertain() async throws {
            let b = try await kept.bench()
            let item = try await aside(b, keyKept: false)
            b.shelf.cut = true
            #expect(try await tryAgain(b, item) == .unsure)
            #expect(try await !row(b, b.server.f).opensNowhere)
        }

        /* Another key change runs in the drive: said, and the item left as it was. */
        @Test func anotherChangeInTheWayIsSaid() async throws {
            let b = try await kept.bench()
            let server = b.server
            let item = try await aside(b, keyKept: true)
            server.intercept = { method, path, _ in
                method == "POST" && path.last == "rotation" ? (409, ["code": "rotating", "message": "Keys are being changed."]) : nil
            }
            #expect(try await tryAgain(b, item) == .busy)
            #expect(server.nodes[server.f]?.frozen == true)
        }
    }
}

extension Vault {
    func rest(_ rest: Duration) { lookRest = rest }
}
