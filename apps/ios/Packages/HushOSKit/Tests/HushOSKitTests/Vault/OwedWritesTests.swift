import Foundation
import HushOSClient
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * Writes asked for while the own drive catches up with the server, against the fake drive and its change feed: each waits
 * its turn and goes, or says what it didn't do. A stopped share or link whose keys couldn't change then is remembered, and
 * they change later.
 */
extension OnFakeDrive {
@Suite struct OwedWritesTests {
    func vault(_ feed: FeedServer) async throws -> Vault { try await CatalogueFeedTests().vault(feed) }

    /* The catalogue built, then a sync that broke off: the rows are behind the server until the next pull. */
    func behind(_ feed: FeedServer) async throws -> Vault {
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        try await fallBehind(vault, feed)
        return vault
    }

    func fallBehind(_ vault: Vault, _ feed: FeedServer) async throws {
        feed.failing = [feed.asked.count + 1]
        await #expect(throws: (any Error).self) { try await vault.sync() }
        #expect(await vault.rowsAheadOfServer)
    }

    /*
     * A sync just failed when a share's keys are to change (the share is already revoked). The change pulls first, as every
     * write does, and goes. Fails if it is refused at the gate for rows it never tried to bring up to date.
     */
    @Test func keysChangeThoughTheLastSyncBrokeOff() async throws {
        let feed = try FeedServer()
        let vault = try await behind(feed)
        let outcome = try await vault.rotate(try #require(await vault.item(feed.drive.a)))
        #expect(outcome.rotated == 2)
        #expect(feed.drive.nodes[feed.drive.a]?.keyEpoch == 2 && feed.drive.nodes[feed.drive.f]?.keyEpoch == 2)
    }

    /*
     * The first batch of a key change stops the catalogue, and a sync asked for then (the Files app, a transfer that landed)
     * builds it again. The change's next batch still goes. Fails if a build waiting for the write's turn counts the write's
     * own rows as behind, and a subtree is left with half its keys changed.
     */
    @Test func aBuildAskedForBetweenItsBatchesDoesNotStopAKeyChange() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        server.batchSize = 1
        let syncs = HookLog<Task<Void, Never>>()
        await vault.setBeforeGate { _ in
            guard server.rotationBatches.count == 1, syncs.all.isEmpty else { return }
            // As another caller asks: never inside the turn the key change holds.
            syncs.add(Task.detached { _ = try? await vault.sync() })
            while await vault.catalogueState != .building { await Task.yield() }
        }
        let outcome = try await vault.rotate(try #require(await vault.item(server.a)))
        #expect(syncs.all.count == 1)
        #expect(outcome.rotated == 2)
        await syncs.all.first?.value
        #expect(await vault.catalogueState == .ready)
    }

    /*
     * The server is out of reach as the keys are to change, and the app ends. The next launch finds what is owed, changes the
     * keys, and owes nothing. Fails if a change that couldn't run is forgotten, or asked for again for ever.
     */
    @Test func aKeyChangeOutOfReachIsMadeAtTheNextLaunch() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await behind(feed)
        let item = try #require(await vault.item(server.a))
        _ = await vault.rotationsOwed.add(item.id, in: server.workspace)
        feed.failing = [feed.asked.count + 1]
        await #expect(throws: CatchingUp.self) { try await vault.rotate(item) }
        #expect(server.nodes[server.a]?.keyEpoch == 1)

        let next = try await self.vault(feed)
        #expect(await next.buildCatalogue())
        #expect(await next.hasRotationsToFinish())
        let owed = try await next.rotationsToFinish()
        #expect(owed.map(\.id) == [server.a])
        for item in owed { _ = try await next.rotate(item) }
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[server.f]?.keyEpoch == 2)
        #expect(await !next.hasRotationsToFinish())
    }

    /*
     * A second share of the folder is stopped while the keys change for the first: that person may hold the very keys being
     * given out, so another change is still owed. Fails if a change crosses off a stop it began before.
     */
    @Test func aShareStoppedWhileTheKeysChangeIsStillOwedItsOwn() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        let owed = await vault.rotationsOwed
        _ = owed.add(server.a, in: server.workspace)
        server.beforeRotationSend = { ids in if ids.contains(server.a) { _ = owed.add(server.a, in: server.workspace) } }
        _ = try await vault.rotate(try #require(await vault.item(server.a)))
        server.beforeRotationSend = nil
        #expect(owed.entries(in: server.workspace).count == 1)
        _ = try await vault.rotate(try await vault.resolve(server.a))
        #expect(owed.entries(in: server.workspace).isEmpty)
    }

    /* An item deleted for good owes nothing; one in the trash, which may come back, still does. */
    @Test func onlyAnItemDeletedForGoodIsLetGoOf() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        let owed = await vault.rotationsOwed
        _ = owed.add(server.f, in: server.workspace)
        _ = owed.add(server.g, in: server.workspace)
        feed.bury(server.f, at: 7)
        feed.trash(server.g, at: 8)
        _ = try await vault.sync()
        _ = try await vault.rotationsToFinish()
        #expect(owed.entries(in: server.workspace).map(\.nodeId) == [server.g])
    }

    /*
     * Another device began folder B's key change and never came back; the server runs one at a time, so A's is refused. A's
     * stop walks B's to its end first, then its own. Fails if a change left by a device that is gone keeps every later one
     * waiting.
     */
    @Test func aKeyChangeLeftByAnotherDeviceIsFinishedFirst() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        server.intercept = { method, parts, _ in
            let left = (server.nodes[server.b]?.keyEpoch ?? 0) < 2 || (server.nodes[server.g]?.keyEpoch ?? 0) < 2
            if method == "POST", parts.suffix(3) == ["nodes", server.a, "rotation"], left {
                return (409, ["code": "rotating", "message": "Another rotation is still running in this workspace. Let it finish first."])
            }
            if method == "GET", parts == ["api", "drive", "workspace"] {
                return (200, ["workspaceId": server.workspace, "changeSeq": 6, "grant": NSNull(), "root": NSNull(),
                              "rotation": ["id": "r", "nodeId": server.b, "targetEpoch": 2]])
            }
            return nil
        }
        let outcome = try await vault.rotate(try #require(await vault.item(server.a)))
        #expect(outcome.rotated == 2)
        #expect([server.a, server.f, server.b, server.g].allSatisfy { server.nodes[$0]?.keyEpoch == 2 })
    }

    /*
     * A sync breaks off while an upload's bytes are on their way to the store. The completion waits for a pull of its own and
     * goes. Fails if it is refused with every byte already sent, and the file is thrown away.
     */
    @Test func anUploadWhoseSyncBrokeOffMeanwhileCompletes() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await vault(feed)
        #expect(await vault.buildCatalogue())
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("part-\(UUID().uuidString).txt")
        try Data("a file on its way".utf8).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        let held = FeedServer.Held()
        feed.partHold = held
        let uploading = Task { try await vault.upload(fileURL: file, name: "notes.txt", mime: "text/plain", in: server.b, replacing: nil) }
        await held.arrived()
        try await fallBehind(vault, feed)
        held.release()
        #expect(try await uploading.value.name == "notes.txt")
        #expect(server.aborted.isEmpty && server.completed.count == 1)
    }

    /*
     * The server answers 404 to the pull before a cleaned copy is removed. Nothing was asked of the copy, which is still
     * there: said as left, and still listed. Fails if any 404 is taken for the copy's, and the person is told it is gone.
     */
    @Test func aPullThatFindsNothingIsNotTheCopyBeingGone() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await behind(feed)
        let copy = try #require(await vault.item(server.f))
        let deletes = HookLog<String>()
        server.intercept = { method, parts, _ in
            if method == "DELETE" { deletes.add(parts.joined(separator: "/")) }
            return nil
        }
        feed.refusal = 404
        let version = try #require(copy.node.currentVersion?.id)
        #expect(await vault.removeCopy(copy, whileOnly: version, savedInto: server.a) == .left)
        #expect(deletes.all.isEmpty)
        #expect(await vault.item(server.f) != nil)
    }

    /*
     * A server too old for this app (or that finds this app too old) answers a pull with 426. Writes and the drive say what
     * the server said, not that HushOS is catching up, which would never end. Fails if 426 reads as a network to wait for.
     */
    @Test func aServerThatNeedsAnUpdateIsSaidAsThat() async throws {
        let feed = try FeedServer()
        let vault = try await behind(feed)
        feed.refusal = 426
        do {
            _ = try await vault.move(feed.drive.f, to: feed.drive.b)
            Issue.record("moved on rows the server wouldn't bring up to date")
        } catch {
            #expect(ErrorWords.say(error) == "refused 426", "\(error)")
        }
        #expect(await vault.catalogueBlocked == "refused 426")
    }

    /*
     * A refused pull takes the catalogue away. Each write after it says the server's refusal, and goes once the server serves
     * this account again, with no build in between. Fails if the first refusal leaves every later write "catching up".
     */
    @Test func aWriteAfterARefusalSaysItAndGoesOnceServedAgain() async throws {
        let feed = try FeedServer()
        let server = feed.drive
        let vault = try await behind(feed)
        feed.refusal = 403
        await #expect(throws: (any Error).self) { try await vault.sync() }
        do {
            _ = try await vault.move(server.f, to: server.b)
            Issue.record("moved on rows the server refused to bring up to date")
        } catch {
            #expect(!(error is CatchingUp), "a refusal said as catching up")
        }
        feed.refusal = nil
        #expect(try await vault.move(server.f, to: server.b).node.parentId == server.b)
    }

    // MARK: With the account's settings

    /* The fake drive's account with settings of its own, kept by the contacts' stub: folder A shared with Maya, a contact. */
    struct Account {
        let feed: FeedServer
        let contacts: ContactServer
        let root: Data
        let maya: String
        let identity: IdentityEnvelope
        let vault: Vault

        /* Whom the sharing ledger says folder A is shared with. */
        func shared() throws -> [String] {
            let sharing = try contacts.document(root: root)["sharing"] as? [String: Any]
            return (sharing?["shares"] as? [String: [String]])?[feed.drive.a] ?? []
        }
    }

    func account() async throws -> Account {
        let feed = try FeedServer()
        let me = feed.drive.session.userId
        let root = try randomBytes(length: 32)
        let maya = UUID().uuidString.lowercased()
        let identity = try makeIdentity(maya).envelope
        let contacts = ContactServer(me: me, identity: try identityCreate(userId: me, accountKey: root, keyVersion: 1))
        contacts.people["maya@example.com"] = (maya, "Maya Lind", identity)
        ContactServer.current = contacts
        Auth.testSession = feed.drive.session
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ContactServerProtocol.self]
        Auth.testTransport = configuration
        let vault = try await vault(feed)
        await vault.adopt(accountKey: root)
        await vault.adopt(guard: guardStore(guardFolder(), AccountOwner(feed.drive.session), writes: GuardSwitch(), key: nil))
        _ = try await vault.addContact(email: "maya@example.com")
        var document = try contacts.document(root: root)
        document["sharing"] = ["shares": [feed.drive.a: [maya]], "links": [String: Any]()]
        try contacts.replace(document, root: root)
        #expect(await vault.buildCatalogue())
        return Account(feed: feed, contacts: contacts, root: root, maya: maya, identity: identity, vault: vault)
    }

    func done() { Auth.testSession = nil; Auth.testTransport = nil; ContactServer.current = nil }

    /*
     * Stopping a share while the last sync had broken off: it waits for its pull and goes, and the key change it owes is on
     * disk before the request is, so an app that ends right after still makes it. One the server refuses leaves the share as
     * it was, owing nothing; one whose answer was lost may have landed, and stays owed. Fails if a stop is refused at once,
     * if the keys it owes are forgotten with the app, or if a refused one re-keys a folder still shared.
     */
    @Test(arguments: ["ended", "refused", "lost"]) func stoppingAShareOwesItsKeysFromBeforeItIsSent(answer: String) async throws {
        defer { done() }
        let account = try await account()
        let server = account.feed.drive
        let vault = account.vault
        try await fallBehind(vault, account.feed)
        let owed = await vault.rotationsOwed
        let atSend = HookLog<[String]>()
        server.intercept = { method, parts, _ in
            guard method == "DELETE", parts.suffix(2) == ["shares", "share-1"] else { return nil }
            atSend.add(owed.entries(in: server.workspace).map(\.nodeId))
            switch answer {
            case "ended": return (200, ["revoked": true])
            case "refused": return (409, ["code": "conflict", "message": "Shared again since."])
            default: throw URLError(.networkConnectionLost)
            }
        }
        let share = ShareView(id: "share-1", role: "viewer", keyEpoch: 1, createdAt: "2026-12-01T00:00:00Z", suite: 4,
                              grantee: ShareView.Grantee(id: account.maya, name: "Maya Lind", email: "maya@example.com"))
        let item = try #require(await vault.item(server.a))
        if answer == "ended" { try await vault.revokeShare(share, for: item) } else {
            await #expect(throws: (any Error).self) { try await vault.revokeShare(share, for: item) }
        }
        #expect(atSend.all == [[server.a]])
        #expect(owed.entries(in: server.workspace).map(\.nodeId) == (answer == "refused" ? [] : [server.a]))
        #expect(try account.shared() == (answer == "refused" ? [account.maya] : []))
    }

    /*
     * The launch's pass over shares still in an older suite runs before the drive could catch up, and the server is out of
     * reach: nothing is sealed. Once the server answers, the pass is made again, waits for its pull, and the share is sealed
     * under the folder's key as the server has it; and then nothing is owed. Fails if a reseal is refused at the gate, or if
     * one that couldn't run is left for another launch.
     */
    @Test func sharesThatCouldNotBeSealedAgainAreSealedOnceTheServerAnswers() async throws {
        defer { done() }
        let account = try await account()
        let server = account.feed.drive
        let vault = account.vault
        try await fallBehind(vault, account.feed)
        let sent = HookLog<UInt64>()
        let served = account.identity
        let node = try JSONSerialization.jsonObject(with: JSONEncoder().encode(try #require(server.nodes[server.a])))
        server.intercept = { method, parts, body in
            if method == "GET", parts.suffix(2) == ["shares", "mine"] {
                return (200, ["links": [Any](), "shares": [[
                    "id": "share-1", "role": "viewer", "keyEpoch": 1, "createdAt": "2026-10-30T00:00:00Z", "suite": 3,
                    "grantee": ["id": account.maya, "name": "Maya Lind", "email": "maya@example.com"], "node": node,
                    "granteeIdentity": [
                        "keyVersion": served.keyVersion, "identityVersion": Int(served.version), "encryptionPublicKey": served.encryptionPublicKey,
                        "signingPublicKey": served.signingPublicKey, "mlDsaPublicKey": served.mlDsa!.publicKey, "kemPublicKey": served.kem!.publicKey,
                        "keysSignature": served.keysSignature!,
                    ] as [String: Any],
                ] as [String: Any]]])
            }
            if method == "PUT", parts.suffix(3) == ["shares", "share-1", "envelope"] {
                sent.add((body["keyEpoch"] as? NSNumber)?.uint64Value ?? 0)
                return (200, [:])
            }
            return nil
        }
        account.feed.failing = [account.feed.asked.count + 1]
        #expect(try await vault.upgradeShares().rotated == 0)
        #expect(sent.all.isEmpty)
        // Elsewhere, meanwhile: the folder got a new key.
        try server.locked { try server.rekeyHeld(server.a) }
        account.feed.show(server.a, at: 7)
        await vault.finishReseals()
        #expect(sent.all == [2])
        await vault.finishReseals()
        #expect(sent.all == [2])
    }
}
}
