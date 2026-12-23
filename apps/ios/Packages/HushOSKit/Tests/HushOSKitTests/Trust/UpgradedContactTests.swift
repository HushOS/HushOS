import Foundation
import HushOSCore
import Testing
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
        func known(verified: Bool = true) async throws -> Vault {
            let vault = await trust.phone(server).vault
            let before = try contact("second")
            let pin = try before.pin(verified: verified, firstSeen: "added")
            try edit { $0.setPin(pin) }
            _ = try await vault.trustGrantee(before, follow: true)
            return vault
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
            #expect(base64urlEncode(bytes: sealing.publicKey) == now.encryptionPublicKey)
            #expect(base64urlEncode(bytes: sealing.kem) == now.kemPublicKey)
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
            #expect(base64urlEncode(bytes: try await vault.trustGrantee(now, follow: false).publicKey) == now.encryptionPublicKey)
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
            let envelope = IdentityEnvelope(
                version: 3, keyVersion: try #require(served.keyVersion), wrappingSalt: "", encryptionPublicKey: served.encryptionPublicKey,
                encryptionPrivateKeyNonce: "", encryptedEncryptionPrivateKey: "", signingPublicKey: served.signingPublicKey, signingSeedNonce: "",
                encryptedSigningSeed: "", kem: IdentityKem(publicKey: try #require(served.kemPublicKey), seedNonce: "", encryptedSeed: "", signature: nil),
                mlDsa: IdentityMlDsa(publicKey: try #require(served.mlDsaPublicKey), seedNonce: "", encryptedSeed: ""), keysSignature: served.keysSignature
            )
            server.people["maya@example.com"] = (fixture.userId, "Maya Lind", envelope)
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
    }
}
