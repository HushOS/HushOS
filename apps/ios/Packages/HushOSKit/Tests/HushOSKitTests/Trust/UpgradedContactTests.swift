import Foundation
import HushOSCore
import Testing
import os
@testable import HushOSKit

/* The web's version 3 identities (crates/hushos-core/fixtures/web-identity-v3.json): one person's four, and a stranger's. */
struct IdentityV3Fixture {
    let json: [String: Any]

    init() throws {
        let data = try Data(contentsOf: Checkout.file("crates/hushos-core/fixtures/web-identity-v3.json"))
        json = try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    var userId: String { json["userId"] as? String ?? "" }

    func link(_ name: String) throws -> [String: Any] {
        try #require((json["links"] as? [String: Any])?[name] as? [String: Any])
    }

    func envelope(_ name: String) throws -> IdentityEnvelope {
        Auth.identityEnvelope(from: try #require((json["envelopes"] as? [String: Any])?[name] as? [String: Any]))
    }

    /* One of the identities, opened under her account key. */
    func keys(_ name: String) throws -> IdentityKeys {
        let root = try base64urlDecode(value: json["accountKey"] as? String ?? "")
        let envelope = try envelope(name)
        return envelope.version == 3 ? try identityOpenV3(userId: userId, accountKey: root, envelope: envelope)
            : try identityOpen(userId: userId, accountKey: root, envelope: envelope)
    }

    func person(_ name: String) throws -> FamilyPerson {
        FamilyPerson(userId: userId, root: try base64urlDecode(value: json["accountKey"] as? String ?? ""), keys: try keys(name), envelope: try envelope(name))
    }

    /* One of the identities as the server serves it, with the link of an upgrade beside it. */
    func served(_ name: String, upgrade: String? = nil) throws -> ServedIdentity {
        var identity = try #require((json["identities"] as? [String: Any])?[name] as? [String: Any])
        identity["identityVersion"] = ["first", "second"].contains(name) ? 2 : 3
        if let upgrade { identity["upgrade"] = try link(upgrade) }
        return try JSONDecoder().decode(ServedIdentity.self, from: JSONSerialization.data(withJSONObject: identity))
    }
}

extension OnFakeDrive {
    /*
     * A contact's own upgrade to larger keys (docs/identity-v3-design.md 2), through the real vault: somebody whose words
     * were compared stays Verified with nobody comparing them again, followed on sight without a word; a server that lies
     * about any part of it moves no pin and gets nothing sealed. The web's twin is contacts.upgrade.test.ts.
     */
    @Suite struct UpgradedContactTests {
        let trust: ContactTrustTests
        let fixture: IdentityV3Fixture
        let server: ContactServer

        init() throws {
            trust = try ContactTrustTests()
            fixture = try IdentityV3Fixture()
            server = ContactServer(me: trust.me, identity: trust.own)
        }

        func contact(_ served: ServedIdentity) -> Contact {
            Contact(userId: fixture.userId, served: served, name: "Maya Lind", email: "maya@example.com")
        }

        func contact(_ name: String, upgrade: String? = nil) throws -> Contact { contact(try fixture.served(name, upgrade: upgrade)) }

        func done() {
            trust.done()
            ResealTo.remove([fixture.userId])
        }

        func stored() throws -> ContactPin? {
            try Settings(json: String(decoding: JSONSerialization.data(withJSONObject: try server.document(root: trust.root)), as: UTF8.self),
                         version: server.settingsVersion).pin(of: fixture.userId)
        }

        /* The settings as another device of this account saves them. */
        func edit(_ change: (inout Settings) throws -> Void) throws {
            let now = try server.document(root: trust.root)
            var settings = now.isEmpty ? Settings(version: 0)
                : try Settings(json: String(decoding: JSONSerialization.data(withJSONObject: now), as: UTF8.self), version: server.settingsVersion)
            try change(&settings)
            try server.replace(try reread(settings), root: trust.root)
        }

        /* A phone that holds her keys from before the upgrade, checked (or first-seen) and used once, so its guard has them. */
        func known(verified: Bool = true) async throws -> Vault { try await knownPhone(verified: verified).vault }

        func knownPhone(verified: Bool = true) async throws -> ContactTrustTests.Phone {
            let phone = await trust.phone(server)
            let before = try contact("second")
            let pin = try before.pin(verified: verified, firstSeen: "added")
            try edit { $0.setPin(pin) }
            _ = try await phone.vault.trustGrantee(before, follow: true)
            return phone
        }

        func replaced(_ name: String) throws -> ReplacedIdentity {
            let served = try fixture.served(name)
            return ReplacedIdentity(ReplacedKeys(keyVersion: try #require(served.keyVersion), signingPublicKey: served.signingPublicKey,
                                                 mlDsaPublicKeyHash: try #require(digestOf(served.mlDsaPublicKey))))
        }

        @Test func aCheckedContactStaysVerifiedOnSightAndIsToldToNobody() async throws {
            defer { done() }
            let vault = try await known()
            let now = try contact("third", upgrade: "upgrade")
            let sealing = try await vault.trustGrantee(now, follow: false)
            #expect(base64urlEncode(bytes: sealing.encryptionPublicKey) == now.encryptionPublicKey)
            #expect(base64urlEncode(bytes: sealing.kemPublicKey) == now.kemPublicKey)
            let pin = try #require(try stored())
            #expect(pin.trust == .verified && pin.commitment == now.commitment)
            #expect(pin.keysUpgradedAt != nil && pin.keysChangedAt != nil)
            #expect(pin.keysReplacedAt == nil, "People would say she replaced her keys")
            // The signing key is the one she keeps; the identity it was part of is noted.
            #expect((pin.previousSigningKeys ?? []).isEmpty)
            #expect(pin.replacedKeys == [try replaced("second")])
            #expect(pin.resealShares == true)
            #expect(try await vault.contactGuard.entry(fixture.userId)?.verified == true)
        }

        @Test func aFirstSeenContactFollowsAndStaysFirstSeen() async throws {
            defer { done() }
            let vault = try await known(verified: false)
            let now = try contact("third", upgrade: "upgrade")
            _ = try await vault.trustGrantee(now, follow: false)
            #expect(try stored()?.trust == .seen)
            #expect(try stored()?.commitment == now.commitment)
        }

        @Test func aServerThatLiesAboutTheUpgradeMovesNothingAndGetsNothingSealed() async throws {
            defer { done() }
            let vault = try await known()
            let before = try stored()
            let hers = try fixture.served("third", upgrade: "upgrade")
            let planted = try fixture.served("stranger", upgrade: "strangerUpgrade")
            func lie(version: Int = 3, kem: String? = nil, mlDsa: String? = nil, of base: ServedIdentity, upgrade: ServedUpgrade?) -> ServedIdentity {
                ServedIdentity(keyVersion: base.keyVersion, identityVersion: version, encryptionPublicKey: base.encryptionPublicKey,
                               signingPublicKey: base.signingPublicKey, mlDsaPublicKey: mlDsa ?? base.mlDsaPublicKey,
                               kemPublicKey: kem ?? base.kemPublicKey, keysSignature: base.keysSignature, upgrade: upgrade)
            }
            let lies = [
                ("no link", lie(of: hers, upgrade: nil)),
                ("its own keys and its own link", planted),
                ("its own keys beside her link", lie(of: planted, upgrade: hers.upgrade)),
                ("its own ML-KEM key in her identity", lie(kem: planted.kemPublicKey, of: hers, upgrade: hers.upgrade)),
                ("its own ML-DSA key in her identity", lie(mlDsa: planted.mlDsaPublicKey, of: hers, upgrade: hers.upgrade)),
                ("her larger keys, called version 1", lie(version: 1, of: hers, upgrade: hers.upgrade)),
            ]
            for (name, served) in lies {
                let asked = server.linksAsked
                await #expect(throws: (any Error).self, "\(name)") { _ = try await vault.trustGrantee(contact(served), follow: false) }
                #expect(try stored() == before, "\(name)")
                // A link that came and doesn't hold is no reason to ask for the rest: that says whom this phone pinned.
                if served.upgrade != nil { #expect(server.linksAsked == asked, "\(name)") }
            }
            // And back to the smaller keys once the larger ones are held.
            _ = try await vault.trustGrantee(contact(hers), follow: false)
            await #expect(throws: AccountChangedError.self) { _ = try await vault.trustGrantee(try contact("second"), follow: false) }
        }

        /* The person's own act over keys no link leads to, and over an unanswered question. Fails if one decision asks for the same links again, or takes no answer for none. */
        @Test func oneDecisionAsksForTheLinksOnce() async throws {
            defer { done() }
            let vault = try await known()
            let third = try contact("third")
            var asked = server.linksAsked
            server.links[fixture.userId.lowercased()] = [try fixture.link("strangerUpgrade")]
            await #expect(throws: AccountChangedError.self) { _ = try await vault.trustGrantee(third, follow: true) }
            #expect(server.linksAsked == asked + 1)
            // Her link came since: the next decision asks for itself, and finds it.
            server.links[fixture.userId.lowercased()] = [try fixture.link("succession"), try fixture.link("upgrade")]
            asked = server.linksAsked
            #expect(try await vault.trustGrantee(third, follow: true).keyVersion == third.keyVersion)
            #expect(server.linksAsked == asked + 1)
        }

        @Test func aDecisionWithNoAnswerAboutTheLinksIsNoVerdict() async throws {
            defer { done() }
            let vault = try await known()
            let asked = server.linksAsked
            server.linksAnswer = (503, ["message": "Try again."])
            do {
                _ = try await vault.trustGrantee(try contact("third"), follow: true)
                Issue.record("sealed to keys no link leads to")
            } catch { #expect(!(error is AccountChangedError)) }
            #expect(server.linksAsked == asked + 1)
        }

        /* The same with "none" from a moment ago still kept. Fails if that stands for the answer this decision didn't get. */
        @Test func noneFromAnEarlierDecisionIsNoAnswerToThisOne() async throws {
            defer { done() }
            let vault = try await known()
            await #expect(throws: (any Error).self) { _ = try await vault.trustGrantee(try contact("third"), follow: false) }
            #expect(await vault.upgradesAsked.count == 1)
            server.linksAnswer = (503, ["message": "Try again."])
            do {
                _ = try await vault.trustGrantee(try contact("third"), follow: true)
                Issue.record("sealed to keys no link leads to")
            } catch { #expect(!(error is AccountChangedError)) }
        }

        @Test func aReplacementAfterItWaitsForThePersonsActAndIsSaid() async throws {
            defer { done() }
            let vault = try await known()
            _ = try await vault.trustGrantee(try contact("third", upgrade: "upgrade"), follow: false)
            server.links[fixture.userId.lowercased()] = [try fixture.link("succession"), try fixture.link("upgrade"), try fixture.link("replacement")]
            let now = try contact("fourth", upgrade: "upgrade")
            await #expect(throws: (any Error).self) { _ = try await vault.trustGrantee(now, follow: false) }
            _ = try await vault.trustGrantee(now, follow: true)
            let pin = try #require(try stored())
            #expect(pin.trust == .verified && pin.commitment == now.commitment)
            #expect(pin.keysReplacedAt != nil)
            #expect(pin.replacedKeys == [try replaced("second"), try replaced("third")])
            #expect(pin.previousSigningKeys == [try fixture.served("third").signingPublicKey])
        }

        @Test func keysAcceptedWithNoLinkToThemNoteTheOnesTheyLeave() async throws {
            defer { done() }
            let vault = try await known()
            _ = try await vault.trustGrantee(try contact("third", upgrade: "upgrade"), follow: false)
            // Her words compared again, over keys no link leads to: accepted by the person's act alone.
            let now = try contact("fourth")
            _ = try await vault.theyMatch(Lookup(contact: now, pinned: try stored(), changed: true))
            let pin = try #require(try stored())
            #expect(pin.commitment == now.commitment)
            #expect(pin.replacedKeys == [try replaced("second"), try replaced("third")])
        }

        @Test func withContactsFullTheUpgradeIsUsedAndSavedOnceThereIsRoom() async throws {
            defer { done() }
            let vault = try await known()
            try edit { settings in
                settings.document["padding"] = ""
                settings.document["padding"] = String(repeating: "x", count: Settings.maxBytes - (try settings.bytes()) - 40)
            }
            let before = try stored()
            let now = try contact("third", upgrade: "upgrade")
            #expect(base64urlEncode(bytes: try await vault.trustGrantee(now, follow: false).encryptionPublicKey) == now.encryptionPublicKey)
            // For each further item the settings are read to judge by, and not a second time to fail at saving it again.
            let reads = server.settingsReads
            for _ in 0..<3 { _ = try await vault.trustGrantee(now, follow: false) }
            #expect(server.settingsReads <= reads + 3)
            #expect(try stored() == before)
            // Room again: followed.
            try edit { $0.document["padding"] = nil }
            _ = try await vault.trustGrantee(now, follow: false)
            #expect(try stored()?.commitment == now.commitment)
            #expect(try stored()?.trust == .verified)
        }

        @Test func someoneRemovedWhoUpgradedSinceIsAddedAgainWithoutTheNotice() async throws {
            defer { done() }
            let vault = try await known()
            try edit { $0.document["contacts"] = [String: Any]() }
            let served = try contact("third")
            server.people["maya@example.com"] = (fixture.userId, "Maya Lind", try fixture.envelope("third"))
            // Without the link her keys are a change; with it they are what her own made of the ones this phone's guard holds.
            guard case .changed = try await vault.addContact(email: "maya@example.com") else { Issue.record("Added over other keys"); return }
            server.upgrades["maya@example.com"] = try fixture.link("upgrade")
            guard case .added(let pin) = try await vault.addContact(email: "maya@example.com") else { Issue.record("Not added again"); return }
            #expect(pin.trust == .seen && pin.commitment == served.commitment)
        }

        @Test func aPinFromBeforeMlDsaFollowsToFirstSeenOnly() async throws {
            defer { done() }
            let vault = await trust.phone(server).vault
            let legacy = pinnedBeforeTheRelease(try contact("second").pin(verified: true, firstSeen: nil))
            try edit { $0.setPin(legacy) }
            await #expect(throws: (any Error).self) { _ = try await vault.trustGrantee(try contact("stranger", upgrade: "strangerUpgrade"), follow: false) }
            #expect(try stored() == legacy)
            // Called version 1 by the server, with all four keys beside it.
            let hers = try fixture.served("third", upgrade: "upgrade")
            let one = ServedIdentity(keyVersion: hers.keyVersion, identityVersion: 1, encryptionPublicKey: hers.encryptionPublicKey,
                                     signingPublicKey: hers.signingPublicKey, mlDsaPublicKey: hers.mlDsaPublicKey,
                                     kemPublicKey: hers.kemPublicKey, keysSignature: hers.keysSignature, upgrade: hers.upgrade)
            await #expect(throws: (any Error).self) { _ = try await vault.trustGrantee(contact(one), follow: false) }
            #expect(try stored() == legacy)
            let now = try contact("third", upgrade: "upgrade")
            _ = try await vault.trustGrantee(now, follow: false)
            let pin = try #require(try stored())
            #expect(pin.trust == .seen && pin.commitment == now.commitment)
            // What was shared with her is still sealed to the old keys.
            #expect(pin.keysUpgradedAt != nil && pin.resealShares == true)
        }

        /*
         * A folder of hers, shared under one of her identities and listed with her keys as they are now: whether it opens. `named`:
         * whether the list names her at all.
         */
        func opens(_ vault: Vault, sharedBy name: String, now: Contact, upgrade: String?, bytes: Int, named: Bool = true, times: Int = 1, more: Bool = false) async throws -> Bool {
            let (workspace, nodeId) = (UUID().uuidString.lowercased(), UUID().uuidString.lowercased())
            let key = try randomBytes(length: 32)
            let metadata = try metadataSeal(ctx: MetadataContext(workspaceId: workspace, nodeId: nodeId, metadataVersion: 1), nodeKey: key,
                                            metadata: NodeMetadata(name: "Hut weekend", mime: nil, size: nil, modified: nil, attributes: [:]))
            let me = try ownIdentityOpen(userId: trust.me, accountKey: trust.root, envelope: server.identity)
            let envelope = try shareSealTo(
                ctx: ShareContext(workspaceId: workspace, nodeId: nodeId, keyEpoch: 1, granteeUserId: trust.me, granterUserId: fixture.userId),
                nodeKey: key, granter: try fixture.keys(name),
                grantee: SealTo(keyVersion: me.keyVersion, encryptionPublicKey: try base64urlDecode(value: me.encryptionPublicKey),
                                kemPublicKey: try base64urlDecode(value: try #require(me.kemPublicKey)))
            )
            #expect(envelope.count == bytes)
            let other = base64urlEncode(bytes: envelope.dropLast(20) + Data(repeating: 0, count: 20))
            let person: [String: Any] = [
                "id": fixture.userId, "name": "Maya Lind", "email": "maya@example.com", "keyVersion": try #require(now.keyVersion),
                "identityVersion": now.identityVersion, "encryptionPublicKey": now.encryptionPublicKey, "signingPublicKey": now.signingPublicKey,
                "mlDsaPublicKey": now.mlDsaPublicKey as Any, "kemPublicKey": now.kemPublicKey as Any, "keysSignature": now.keysSignature as Any,
                "upgrade": try upgrade.map(fixture.link) as Any,
            ]
            let row: [String: Any] = [
                "id": "share-1", "workspaceId": workspace, "role": "viewer", "keyEpoch": 1, "shareEnvelope": base64urlEncode(bytes: envelope),
                "createdAt": "2026-12-20T00:00:00Z", "granterId": fixture.userId,
                "node": ["id": nodeId, "workspaceId": workspace, "kind": "folder", "keyEpoch": 1, "parentKeyEpoch": 1, "keyEnvelope": "k",
                         "metadataVersion": 1, "metadataEnvelope": base64urlEncode(bytes: metadata)],
            ]
            server.routes = { method, path, _ in
                guard method == "GET", path == "/api/drive/shares/received" else { return nil }
                return (200, ["people": named ? [person] : [], "shares": more ? [row, row.merging(["id": "share-2", "shareEnvelope": other]) { $1 }] : [row]])
            }
            await vault.adopt(workspace: WorkspaceView(workspaceId: UUID().uuidString.lowercased(), changeSeq: nil, grant: nil, root: nil), key: try randomBytes(length: 32))
            for _ in 1 ..< times { _ = try await vault.mountShares() }
            return try await vault.mountShares().first?.root != nil
        }

        /*
         * What she shared is itself read again, after a change, from the list of what is shared: the folder it is in is hers. Fails
         * if this phone keeps the row it had, or asks for her folder.
         */
        @Test func whatIsItselfSharedIsReadAgainFromTheShares() async throws {
            defer { done() }
            let vault = try await known()
            #expect(try await opens(vault, sharedBy: "third", now: try contact("third"), upgrade: "upgrade", bytes: 5883))
            let shared = try #require(try await vault.mountShares().first?.root)
            // Its folder's row is still here, from a share that ended.
            let (trips, key) = ("0b6f8f0e-6d0a-4c53-9d0b-2f6b1f7f4a11", try randomBytes(length: 32))
            let name = NodeMetadata(name: "Trips", mime: nil, size: nil, modified: nil, attributes: [:])
            let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: shared.node.workspaceId, nodeId: trips, metadataVersion: 1), nodeKey: key, metadata: name)
            let folder = NodeView(id: trips, workspaceId: shared.node.workspaceId, parentId: nil, kind: "folder", keyEpoch: 1, parentKeyEpoch: 1,
                                  keyEnvelope: "k", metadataVersion: 1, metadataEnvelope: base64urlEncode(bytes: sealed), currentVersion: nil, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
            _ = try await vault.adopt(folder, nodeKey: key, metadata: name, in: folder.workspaceId, fromShare: true)
            #expect(await vault.item(folder.ref) != nil)
            let answer = try #require(server.routes)
            for changed in 2 ... 3 {
                server.routes = { method, path, body in
                    guard let (status, said) = answer(method, path, body), var rows = said["shares"] as? [[String: Any]],
                          var node = rows[0]["node"] as? [String: Any] else { return nil }
                    (node["changeSeq"], node["parentId"]) = (changed, trips)
                    rows[0]["node"] = node
                    return (status, said.merging(["shares": rows]) { $1 })
                }
                #expect(try await vault.readAgain(shared.ref)?.node.changeSeq == changed)
                #expect(await vault.item(folder.ref) != nil)
            }
        }

        /* And what is in it: the shares first, which bring the key its folder opens with after a change. Fails if the folder is listed alone. */
        @Test func whatIsInAShareIsReadAgainAfterTheSharesAreListed() async throws {
            defer { done() }
            let vault = try await known()
            #expect(try await opens(vault, sharedBy: "third", now: try contact("third"), upgrade: "upgrade", bytes: 5883))
            let shared = try #require(try await vault.mountShares().first?.root)
            let (id, key) = (UUID().uuidString.lowercased(), try randomBytes(length: 32))
            let menu = NodeMetadata(name: "Menu", mime: nil, size: nil, modified: nil, attributes: [:])
            let sealed = try metadataSeal(ctx: MetadataContext(workspaceId: shared.node.workspaceId, nodeId: id, metadataVersion: 1), nodeKey: key, metadata: menu)
            let file = NodeView(id: id, workspaceId: shared.node.workspaceId, parentId: shared.id, kind: "file", keyEpoch: 1, parentKeyEpoch: 1,
                                keyEnvelope: "k", metadataVersion: 1, metadataEnvelope: base64urlEncode(bytes: sealed), currentVersion: nil, trashedAt: nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
            _ = try await vault.adopt(file, nodeKey: key, metadata: menu, in: file.workspaceId, fromShare: true)
            let answer = try #require(server.routes)
            let asked = OSAllocatedUnfairLock<[String]>(initialState: [])
            server.routes = { method, path, body in
                if path.contains("/drive/") { asked.withLock { $0.append(String(path.split(separator: "/").last ?? "")) } }
                return answer(method, path, body)
            }
            _ = try? await vault.readAgain(file.ref)
            #expect(asked.withLock { Array($0.prefix(2)) } == ["received", "children"])
        }

        @Test func whatSheSharedBeforeHerUpgradeStillOpensByTheLinkAndByNothingElse() async throws {
            defer { done() }
            let vault = try await known()
            let now = try contact("third")
            #expect(try await opens(vault, sharedBy: "second", now: now, upgrade: "upgrade", bytes: 4565), "her share from before is gone")
            // Her pin holds the larger keys now. Without the link nothing says whose the older signature is.
            #expect(try stored()?.commitment == now.commitment)
            #expect(try await !opens(vault, sharedBy: "second", now: now, upgrade: nil, bytes: 4565))
            // Nor by a link that isn't hers.
            #expect(try await !opens(vault, sharedBy: "second", now: now, upgrade: "strangerUpgrade", bytes: 4565))
            #expect(try await opens(vault, sharedBy: "third", now: now, upgrade: "upgrade", bytes: 5883), "what she shares with the larger keys doesn't open")
        }

        @Test func aShareOfSomebodyTheListDoesntNameFailsTheListAndSaysNothingIsShared() async throws {
            defer { done() }
            let vault = try await known()
            await #expect(throws: (any Error).self) {
                _ = try await opens(vault, sharedBy: "second", now: try contact("second"), upgrade: nil, bytes: 4565, named: false)
            }
        }

        /*
         * A phone updated before the server it is signed in to: both lists come from the ones that server has. Fails if either is
         * left empty or unread, or if any other failure is taken for "I don't have that list".
         */
        @Test func aServerFromBeforeTheListsByPersonIsAskedForItsOwn() async throws {
            defer { done() }
            let phone = try await knownPhone()
            server.people["maya@example.com"] = (fixture.userId, "Maya Lind", try fixture.envelope("second"))
            let (item, _) = try await trust.sharedFile(phone, server, with: fixture.userId)
            let node = try JSONSerialization.jsonObject(with: JSONEncoder().encode(item.node))
            let now = try fixture.served("second")
            let person: [String: Any] = ["id": fixture.userId, "name": "Maya Lind", "email": "maya@example.com", "encryptionPublicKey": now.encryptionPublicKey]
            server.sharesMine = [["id": "given", "role": "viewer", "keyEpoch": 1, "createdAt": "2026-10-30T00:00:00Z", "suite": 4, "grantee": person, "node": node]]
            let received: [String: Any] = ["id": "received", "workspaceId": item.node.workspaceId, "role": "viewer", "keyEpoch": 1, "shareEnvelope": "",
                                           "createdAt": "2026-10-30T00:00:00Z", "granter": person, "node": node]
            let list = OSAllocatedUnfairLock<(Int, [String: Any])>(uncheckedState: noSuchList)
            let older = HookLog<String>()
            server.listsPeople = false
            server.routes = { method, path, _ in
                guard method == "GET" else { return nil }
                switch path {
                case "/api/drive/shares/received", "/api/drive/shares/given": return list.withLockUnchecked { $0 }
                case "/api/drive/shares":
                    older.add(path)
                    return (200, ["shares": [received]])
                default: return nil
                }
            }
            let api = phone.vault.api
            #expect(try await api.sharedWithMe().map(\.id) == ["received"])
            #expect(try await api.sharedByMe().shares.map(\.id) == ["given"])
            for answer: (Int, [String: Any]) in [(501, ["message": "Not implemented"]), (404, ["message": "Not found"]), (503, ["message": "Unavailable."])] {
                list.withLockUnchecked { $0 = answer }
                await #expect(throws: DriveAPIError.self, "\(answer)") { _ = try await api.sharedWithMe() }
                await #expect(throws: DriveAPIError.self, "\(answer)") { _ = try await api.sharedByMe() }
            }
            #expect(older.all.count == 1)
        }

        /* A key change's work names people without the link of their upgrade. The server ends the share of whoever it leaves out. */
        @Test func aKeyChangeKeepsSomebodyWhoUpgradedByAskingForTheirLinkOnce() async throws {
            defer { done() }
            let phone = try await knownPhone()
            server.people["maya@example.com"] = (fixture.userId, "Maya Lind", try fixture.envelope("third"))
            let (item, sent) = try await trust.sharedFile(phone, server, with: fixture.userId)
            // No answer (a server error, a page that isn't HushOS's, a link this app can't read) is no verdict on her: nothing is
            // sent, nobody is left out, and none of it is remembered.
            for answer: (Int, [String: Any]) in [(503, ["message": "Try again."]), (200, [:]), (200, ["links": [["kind": "later"]]])] {
                server.linksAnswer = answer
                await #expect(throws: (any Error).self, "\(answer)") { _ = try await phone.vault.rotate(item) }
                #expect(sent.nodes.isEmpty, "\(answer)")
            }
            server.linksAnswer = nil
            server.links[fixture.userId.lowercased()] = [try fixture.link("succession"), try fixture.link("upgrade")]
            let asked = server.linksAsked
            let outcome = try await phone.vault.rotate(item)
            #expect(trust.sealedShares(sent) == ["share-1"] && outcome.skipped.isEmpty)
            let shares = try #require((sent.nodes.first?["rotated"] as? [String: Any])?["shares"] as? [[String: Any]])
            // The form between a version 2 and a version 3 identity, which is the one the server takes.
            #expect(try base64urlDecode(value: try #require(shares.first?["shareEnvelope"] as? String)).count == 5045)
            #expect(try await phone.vault.trustGrantee(try contact("third"), follow: false).keyVersion == contact("third").keyVersion)
            #expect(server.linksAsked == asked + 1)
        }

        @Test func aKeyChangeLeavesOutWhoeverHasNoLinkToTheirKeys() async throws {
            defer { done() }
            let phone = try await knownPhone()
            server.people["maya@example.com"] = (fixture.userId, "Maya Lind", try fixture.envelope("third"))
            let (item, sent) = try await trust.sharedFile(phone, server, with: fixture.userId)
            server.links[fixture.userId.lowercased()] = [try fixture.link("strangerUpgrade")]
            let asked = server.linksAsked
            let outcome = try await phone.vault.rotate(item)
            #expect(trust.sealedShares(sent).isEmpty && outcome.skipped.count == 1)
            // The next item shared with her asks nothing more: a link that came is an answer, and stands for the session.
            await phone.vault.ageUpgradesAsked(by: 3600)
            await #expect(throws: (any Error).self) { _ = try await phone.vault.trustGrantee(try contact("third"), follow: false) }
            #expect(server.linksAsked == asked + 1)
        }

        /* Her new keys are served a moment before the link to them. Fails if "there is none" stands for the whole session, or a link found is asked for again. */
        @Test func aLinkThatComesAfterTheKeysIsFoundInTheSameSession() async throws {
            defer { done() }
            let vault = try await known()
            let third = try contact("third")
            let asked = server.linksAsked
            await #expect(throws: (any Error).self) { _ = try await vault.trustGrantee(third, follow: false) }
            server.links[fixture.userId.lowercased()] = [try fixture.link("succession"), try fixture.link("upgrade")]
            // Whatever was asked for, as if that many seconds ago.
            await vault.ageUpgradesAsked(by: 5)
            await #expect(throws: (any Error).self) { _ = try await vault.trustGrantee(third, follow: false) }
            #expect(server.linksAsked == asked + 1)
            await vault.ageUpgradesAsked(by: 5)
            #expect(try await vault.trustGrantee(third, follow: false).keyVersion == third.keyVersion)
            #expect(server.linksAsked == asked + 2)
            await vault.ageUpgradesAsked(by: 3600)
            _ = try await vault.trustGrantee(third, follow: false)
            #expect(server.linksAsked == asked + 2)
        }

        /* The session ends after a key change asked for her link. Fails if the link stays, or if she reads as somebody without keys. */
        @Test func theLinksItAskedForGoWithTheSession() async throws {
            defer { done() }
            let vault = try await known()
            server.links[fixture.userId.lowercased()] = [try fixture.link("succession"), try fixture.link("upgrade")]
            _ = try await vault.trustGrantee(try contact("third"), follow: false)
            #expect(await vault.upgradesAsked.count == 1)
            vault.close()
            for _ in 0 ..< 500 {
                if await vault.upgradesAsked.isEmpty { break }
                try await Task.sleep(for: .milliseconds(10))
            }
            #expect(await vault.upgradesAsked.isEmpty)
            await #expect(throws: SessionOver.self) { _ = try await vault.trustGrantee(try contact("third"), follow: false) }
        }

        /* A server that takes only another form than between two version 2 identities, and the size of each share sent. */
        func shareRoutes(_ item: Opened, listed: Any) -> HookLog<Int> {
            let sent = HookLog<Int>()
            server.routes = { method, path, body in
                // The item as it was shown, listed again after a refusal.
                if method == "GET", path == "/api/drive/nodes/\(item.id)/children" {
                    return (200, ["folder": listed, "ancestors": [Any](), "children": [Any](), "nextCursor": NSNull()])
                }
                guard method == "POST", path == "/api/drive/nodes/\(item.id)/shares" else { return nil }
                let bytes = (try? base64urlDecode(value: body["shareEnvelope"] as? String ?? ""))?.count ?? 0
                sent.add(bytes)
                guard bytes != 4565 else { return (409, ["code": "stale", "message": "This changed since you last saw it."]) }
                return (200, ["share": ["id": UUID().uuidString, "role": "viewer", "keyEpoch": 1, "createdAt": "2026-12-20T00:00:00Z", "suite": 5,
                                        "grantee": ["id": body["granteeUserId"] as? String ?? "", "name": "Maya Lind", "email": "maya@example.com"]]])
            }
            return sent
        }

        @Test func aShareToSomebodyWhoUpgradedMeanwhileGoesOnceMoreToTheirNewKeys() async throws {
            defer { done() }
            let phone = try await knownPhone()
            server.people["maya@example.com"] = (fixture.userId, "Maya Lind", try fixture.envelope("second"))
            let (item, _) = try await trust.sharedFile(phone, server, with: fixture.userId)
            let sent = shareRoutes(item, listed: try JSONSerialization.jsonObject(with: JSONEncoder().encode(item.node)))
            let checked = try await phone.vault.checkGrantee(try #require(try stored()), for: item)
            // Refused with her keys as they were: said, and not sent twice.
            await #expect(throws: DriveAPIError.self) { _ = try await phone.vault.share(item, to: checked, role: "viewer") }
            #expect(sent.all == [4565])
            server.people["maya@example.com"]?.identity = try fixture.envelope("third")
            server.upgrades["maya@example.com"] = try fixture.link("upgrade")
            #expect(!checked.trustChanged)
            // The look at her keys on the way moved whom this phone trusts, which the share says and the check before it didn't.
            #expect(try await phone.vault.shareSaying(item, to: checked, role: "viewer").trustChanged)
            #expect(sent.all == [4565, 4565, 5045])
        }

        /* This account upgraded to larger keys on another device. */
        func upgradeMine() async throws {
            let (me, root, old) = (trust.me, trust.root, server.identity)
            server.identity = try await onLargeStack { try identityUpgradeV3(userId: me, accountKey: root, envelope: old).identity }
            server.history = [old]
        }

        /*
         * This account upgraded on another device while this phone is open: its signing key stays, so nothing refuses the
         * phone's writes and says so. A share goes again under the new keys. Fails if it stays refused.
         */
        @Test func aShareAfterThisAccountUpgradedElsewhereGoesOnceMoreUnderItsNewKeys() async throws {
            defer { done() }
            let phone = try await knownPhone()
            server.people["maya@example.com"] = (fixture.userId, "Maya Lind", try fixture.envelope("second"))
            let (item, _) = try await trust.sharedFile(phone, server, with: fixture.userId)
            let sent = shareRoutes(item, listed: try JSONSerialization.jsonObject(with: JSONEncoder().encode(item.node)))
            let checked = try await phone.vault.checkGrantee(try #require(try stored()), for: item)
            // It has just signed something, so it doesn't ask for its own keys again by itself.
            _ = try await phone.vault.signMetadata(workspaceId: UUID().uuidString.lowercased(), nodeId: UUID().uuidString.lowercased(), kind: .file, version: 1, envelope: Data([1]))
            try await upgradeMine()
            _ = try await phone.vault.share(item, to: checked, role: "viewer")
            #expect(sent.all == [4565, 5883])
        }

        /* A key change seals what it carries under the account's keys as they are now. Fails if it uses those from before, which the server doesn't take. */
        @Test func aKeyChangeAfterThisAccountUpgradedElsewhereSealsUnderItsNewKeys() async throws {
            defer { done() }
            let phone = try await knownPhone()
            server.people["maya@example.com"] = (fixture.userId, "Maya Lind", try fixture.envelope("second"))
            let (item, sent) = try await trust.sharedFile(phone, server, with: fixture.userId)
            _ = try await phone.vault.identityKeys()
            try await upgradeMine()
            #expect(try await phone.vault.rotate(item).skipped.isEmpty)
            let shares = try #require((sent.nodes.first?["rotated"] as? [String: Any])?["shares"] as? [[String: Any]])
            #expect(try base64urlDecode(value: try #require(shares.first?["shareEnvelope"] as? String)).count == 5883)
        }

        /*
         * The upgrade elsewhere lands while a key change is under way, and the server refuses what was sealed under the keys from
         * before. Fails if the change goes on with those, or stops there.
         */
        @Test func aKeyChangeThisAccountUpgradesDuringGoesOnWithItsNewKeys() async throws {
            defer { done() }
            let phone = try await knownPhone()
            server.people["maya@example.com"] = (fixture.userId, "Maya Lind", try fixture.envelope("second"))
            let (item, sent) = try await trust.sharedFile(phone, server, with: fixture.userId)
            let (me, root, old) = (trust.me, trust.root, server.identity)
            let upgraded = try await onLargeStack { try identityUpgradeV3(userId: me, accountKey: root, envelope: old).identity }
            let (server, routes) = (server, server.routes)
            server.routes = { method, path, body in
                guard method == "POST", path.hasSuffix("/rotation/nodes"), server.identity.version == 2 else { return routes?(method, path, body) }
                (server.identity, server.history) = (upgraded, [old])
                return (200, ["results": [["id": item.id, "status": "stale"]]])
            }
            #expect(try await phone.vault.rotate(item).rotated == 1)
            let shares = try #require((sent.nodes.first?["rotated"] as? [String: Any])?["shares"] as? [[String: Any]])
            #expect(try base64urlDecode(value: try #require(shares.first?["shareEnvelope"] as? String)).count == 5883)
        }

        /*
         * The same, and nothing is said of the new keys for now: the change is owed as one that waits for an answer. Fails if it goes on
         * sending what is refused until it counts as stuck, which isn't tried again before the next start.
         */
        @Test func aKeyChangeWaitsForAnAnswerAboutThisAccountsNewKeys() async throws {
            defer { done() }
            let phone = try await knownPhone()
            server.people["maya@example.com"] = (fixture.userId, "Maya Lind", try fixture.envelope("second"))
            let (item, _) = try await trust.sharedFile(phone, server, with: fixture.userId)
            let (server, routes) = (server, server.routes)
            server.routes = { method, path, body in
                guard method == "POST", path.hasSuffix("/rotation/nodes") else { return routes?(method, path, body) }
                server.identityAnswer = (503, ["message": "Unavailable."])
                return (200, ["results": [["id": item.id, "status": "stale"]]])
            }
            await #expect { try await phone.vault.rotate(item) } throws: { OwedRetry.passes($0) }
        }

        /*
         * The question about this account's keys a key change begins with gets no answer, or says signed out: thrown as just that,
         * and nothing begins. Fails if either is said as not knowing whom to trust, which no connection mends.
         */
        @Test(arguments: [503, 401])
        func aKeyChangeThatCantAskAboutThisAccountsKeysSaysWhy(status: Int) async throws {
            defer { done() }
            let phone = try await knownPhone()
            server.people["maya@example.com"] = (fixture.userId, "Maya Lind", try fixture.envelope("second"))
            let (item, sent) = try await trust.sharedFile(phone, server, with: fixture.userId)
            server.identityAnswer = (status, ["message": "Unavailable."])
            await #expect { try await phone.vault.rotate(item) } throws: { status == 401 ? endsSession($0) : OwedRetry.passes($0) && !($0 is RotationError) }
            #expect(sent.nodes.isEmpty)
        }

        /*
         * The app is locked as a key change begins, while it asks for this account's keys or for those from before: it ends as
         * that and is owed, and nothing was sent. Fails if it is said as not knowing whom to trust, or goes on.
         */
        @Test(arguments: ["identity", "identity/history"])
        func aKeyChangeTheAppIsLockedUnderEndsAsThat(asked: String) async throws {
            defer { done() }
            let phone = try await knownPhone()
            server.people["maya@example.com"] = (fixture.userId, "Maya Lind", try fixture.envelope("second"))
            let (item, sent) = try await trust.sharedFile(phone, server, with: fixture.userId)
            _ = try await phone.vault.identityKeys()
            try await upgradeMine()
            let vault = phone.vault
            server.meanwhile = { if $0 == "/api/auth/\(asked)" { vault.close(locked: true) } }
            await #expect { try await vault.rotate(item) } throws: { ($0 as? SessionOver)?.locked == true && OwedRetry.passes($0) }
            #expect(sent.nodes.isEmpty)
        }

        /* The same, and this phone has read its new keys for something else while the change's work was on its way. Fails if the change goes on with those it began with. */
        @Test func aKeyChangeThatMeetsNewKeysOfThisAccountBeginsAgainWithThem() async throws {
            defer { done() }
            let phone = try await knownPhone()
            server.people["maya@example.com"] = (fixture.userId, "Maya Lind", try fixture.envelope("second"))
            let (item, sent) = try await trust.sharedFile(phone, server, with: fixture.userId)
            let (me, root, old) = (trust.me, trust.root, server.identity)
            let upgraded = try await onLargeStack { try identityUpgradeV3(userId: me, accountKey: root, envelope: old).identity }
            let (server, vault) = (server, phone.vault)
            server.meanwhile = { path in
                guard path.hasSuffix("/rotation/work"), server.identity.version == 2 else { return }
                (server.identity, server.history) = (upgraded, [old])
                _ = try? await vault.servedIdentityKeys()
            }
            #expect(try await vault.rotate(item).rotated == 1)
            let shares = try #require((sent.nodes.first?["rotated"] as? [String: Any])?["shares"] as? [[String: Any]])
            #expect(try base64urlDecode(value: try #require(shares.first?["shareEnvelope"] as? String)).count == 5883)
        }

        /*
         * This account's keys were replaced on another device. What the old ones signed isn't vouched for again by the new.
         * Fails if a key change reads it as this account's own.
         */
        @Test func aKeyChangeAfterKeysWereReplacedElsewhereVouchesForNothingTheOldOnesSigned() async throws {
            defer { done() }
            let phone = try await knownPhone()
            server.people["maya@example.com"] = (fixture.userId, "Maya Lind", try fixture.envelope("second"))
            let (item, sent) = try await trust.sharedFile(phone, server, with: fixture.userId)
            let mine = try await phone.vault.identityKeys()
            func statement(_ version: UInt64) -> MetadataStatement { MetadataStatement(workspaceId: item.node.workspaceId, nodeId: item.id, kind: .file, metadataVersion: version) }
            let signature = base64urlEncode(bytes: try metadataSign(signingSeed: mine.signingSeed, statement: statement(1), metadataEnvelope: try base64urlDecode(value: item.node.metadataEnvelope)))
            let (me, routes, old) = (trust.me, server.routes, server.identity)
            server.routes = { method, path, body in
                guard var (status, answer) = routes?(method, path, body) else { return nil }
                if var nodes = answer["nodes"] as? [[String: Any]], !nodes.isEmpty {
                    nodes[0]["metadataSigner"] = ["id": me]
                    nodes[0]["metadataSignature"] = signature
                    answer["nodes"] = nodes
                }
                return (status, answer)
            }
            let next = try identitySucceed(userId: me, accountKey: trust.root, current: old).identity
            (server.identity, server.history) = (next, [old])
            #expect(try await phone.vault.rotate(item).rotated == 1)
            let rotated = try #require(sent.nodes.first?["rotated"] as? [String: Any])
            let envelope = try base64urlDecode(value: try #require(rotated["metadataEnvelope"] as? String))
            let signed = try base64urlDecode(value: try #require(rotated["metadataSignature"] as? String))
            let key = try base64urlDecode(value: next.signingPublicKey)
            #expect(metadataResealedVerify(signingPublicKey: key, statement: statement(1), metadataEnvelope: envelope, signature: signed))
        }

        /* Shared to the keys this account got on another device. Fails if it stays shut until the app starts again, or a share that never opens asks each time. */
        @Test func whatIsSharedToKeysThisAccountGotElsewhereOpens() async throws {
            defer { done() }
            let vault = try await known()
            let now = try contact("second")
            _ = try await vault.identityKeys()
            try await upgradeMine()
            #expect(try await opens(vault, sharedBy: "second", now: now, upgrade: nil, bytes: 5045))
            let before = server.identityReads
            #expect(try await !opens(vault, sharedBy: "third", now: now, upgrade: nil, bytes: 6363, times: 3, more: true))
            #expect(server.identityReads == before + 1)
            // Signed out meanwhile: said as that, not as shares that don't open.
            server.identityAnswer = (401, ["message": "Sign in again."])
            await #expect { try await opens(vault, sharedBy: "third", now: now, upgrade: nil, bytes: 6363, more: true) } throws: { endsSession($0) }
        }

        /* The app is locked while a listing asks for those keys. Fails if the shares are said not to open. */
        @Test func aListingTheAppIsLockedUnderEndsAsThat() async throws {
            defer { done() }
            let vault = try await known()
            let now = try contact("second")
            _ = try await vault.identityKeys()
            try await upgradeMine()
            server.meanwhile = { if $0 == "/api/auth/identity" { vault.close(locked: true) } }
            await #expect { try await opens(vault, sharedBy: "second", now: now, upgrade: nil, bytes: 5045) } throws: { ($0 as? SessionOver)?.locked == true }
        }

        /* The keys from before can't be had for now: asked for once a listing, however many shares are shut. Fails if each asks again. */
        @Test func theKeysFromBeforeAreAskedForOnceAListing() async throws {
            defer { done() }
            let vault = try await known()
            _ = try await vault.allIdentities()
            try await upgradeMine()
            server.historyAnswer = (503, ["message": "Unavailable."])
            let asked = HookLog<Int>()
            server.onHistory = { asked.add(1) }
            #expect(try await !opens(vault, sharedBy: "second", now: try contact("second"), upgrade: nil, bytes: 5045, more: true))
            #expect(asked.all.count == 1)
            server.historyAnswer = nil
        }

        /* Between somebody on the larger keys and somebody on the smaller, a share is in another form, and as good. */
        @Test func aShareInTheLargerKeysFormIsNotSealedAgainOnSight() async throws {
            defer { done() }
            let phone = try await knownPhone()
            server.people["maya@example.com"] = (fixture.userId, "Maya Lind", try fixture.envelope("second"))
            let (item, _) = try await trust.sharedFile(phone, server, with: fixture.userId)
            let served = try fixture.served("second")
            func listed(_ suite: Int) throws -> [String: Any] {
                ["id": "share-\(suite)", "role": "viewer", "keyEpoch": 1, "createdAt": "2026-12-20T00:00:00Z", "suite": suite,
                 "grantee": ["id": fixture.userId, "name": "Maya Lind", "email": "maya@example.com"],
                 "granteeIdentity": try JSONSerialization.jsonObject(with: JSONEncoder().encode(served)),
                 "node": try JSONSerialization.jsonObject(with: JSONEncoder().encode(item.node))]
            }
            server.sharesMine = [try listed(3), try listed(5)]
            _ = try await phone.vault.upgradeShares()
            #expect(Array(server.resealed.keys) == ["share-3"])
        }
    }
}

extension Vault {
    /* What `withUpgrade` was told, as if that much longer ago. */
    fileprivate func ageUpgradesAsked(by seconds: TimeInterval) { upgradesAsked = upgradesAsked.mapValues { ($0.link, $0.at.addingTimeInterval(-seconds)) } }
}
