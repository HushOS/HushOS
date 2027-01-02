import Foundation
import HushOSCore
import Testing
import os
@testable import HushOSKit

/*
 * The keys of a contact that never signed in version 1 (docs/identity-v3-design.md 4), noted in their pin and this phone's
 * guard: with the note, what the older form says under such a key is nobody's. The newcomer of the web's fixture began on
 * version 3; the fourth identity replaced a version 3 one.
 */
extension OnFakeDrive.UpgradedContactTests {
    /* Her pin as an app from before the field saved it. */
    private func unnoted(_ name: String = "newcomer", verified: Bool = true) throws -> ContactPin {
        var pin = try contact(name).pin(verified: verified, firstSeen: "added")
        pin.onlyVersion2 = nil
        return pin
    }

    private func key(_ name: String) throws -> String { try fixture.served(name).signingPublicKey }

    /* What an app from before the field does to it in the settings. */
    private func forgetNote() throws {
        try edit { settings in
            var contacts = try #require(settings.document["contacts"] as? [String: Any])
            for id in contacts.keys { contacts[id] = (contacts[id] as? [String: Any])?.filter { $0.key != "onlyVersion2" } }
            settings.document["contacts"] = contacts
        }
        #expect(try stored() != nil && stored()?.onlyVersion2 == nil)
    }

    /* A file signed in version 1 under the key of one of her identities, as Drive judges it now. */
    private func verdict(_ vault: Vault, signedBy name: String) async throws -> Provenance? {
        let node = try IntegrityDecisionTests().file(signedBy: try fixture.keys(name), as: Signer(id: fixture.userId))
        return try TrustedSigners(userId: trust.me, identities: [], pins: try await vault.effectivePins()).provenance(of: node)
    }

    private func isBad(_ verdict: Provenance?) -> Bool { if case .badSignature = verdict { true } else { false } }

    @Test func somebodyAddedWhoBeganOnVersion3IsNotedAndNothingInVersion1IsTheirs() async throws {
        defer { done() }
        let vault = await trust.phone(server).vault
        server.people["maya@example.com"] = (fixture.userId, "Maya Lind", try fixture.envelope("newcomer"))
        guard case .added = try await vault.addContact(email: "maya@example.com") else { Issue.record("Not added"); return }
        #expect(try stored()?.onlyVersion2 == [try key("newcomer")])
        #expect(try await vault.contactGuard.entry(fixture.userId)?.onlyVersion2 == [try key("newcomer")])
        #expect(isBad(try await verdict(vault, signedBy: "newcomer")))
    }

    /* Fails if only new pins are noted, if nothing of hers is readable for want of a note, or if a note has her shares sealed again. */
    @Test func aPinFromBeforeTheFieldIsNotedAtTheNextLook() async throws {
        defer { done() }
        let vault = await trust.phone(server).vault
        // As an earlier change of hers left it: this phone sealed again what it had to, long ago.
        var before = try unnoted()
        before.resealShares = true
        try edit { $0.setPin(before) }
        #expect(try await verdict(vault, signedBy: "newcomer") == nil)
        let puts = server.puts
        _ = try await vault.trustGrantee(try contact("newcomer"), follow: false)
        before.onlyVersion2 = [try key("newcomer")]
        #expect(try stored() == before)
        #expect(!ResealTo.contains(fixture.userId))
        #expect(isBad(try await verdict(vault, signedBy: "newcomer")))
        // Noted once: no further look saves again.
        _ = try await vault.trustGrantee(try contact("newcomer"), follow: false)
        #expect(server.puts == puts + 1)
    }

    /* An upgrade keeps its Ed25519 key, which signed version 1 before it; a replacement of version 3 keys makes one that never did. Fails if what she signed before her upgrade is called somebody else's. */
    @Test func followedToAReplacementOnlyTheNewKeyIsNoted() async throws {
        defer { done() }
        let vault = try await known()
        _ = try await vault.trustGrantee(try contact("third", upgrade: "upgrade"), follow: false)
        #expect(try stored()?.onlyVersion2 == nil)
        #expect(try await verdict(vault, signedBy: "second") == nil)
        server.links[fixture.userId.lowercased()] = [try fixture.link("succession"), try fixture.link("upgrade"), try fixture.link("replacement")]
        _ = try await vault.trustGrantee(try contact("fourth", upgrade: "upgrade"), follow: true)
        #expect(try stored()?.onlyVersion2 == [try key("fourth")])
        #expect(isBad(try await verdict(vault, signedBy: "fourth")))
        #expect(try await !isBad(verdict(vault, signedBy: "second")))
    }

    /* The same replacement, followed first on another device whose app doesn't know the field. Fails if this phone's guard takes the new keys without what the chain shows. */
    @Test func keysAnotherDeviceFollowedToAreNotedFromTheChain() async throws {
        defer { done() }
        let vault = try await known()
        _ = try await vault.trustGrantee(try contact("third", upgrade: "upgrade"), follow: false)
        try edit { $0.setPin(try unnoted("fourth")) }
        server.links[fixture.userId.lowercased()] = [try fixture.link("succession"), try fixture.link("upgrade"), try fixture.link("replacement")]
        _ = try await vault.trustGrantee(try contact("fourth"), follow: true)
        #expect(try await vault.contactGuard.entry(fixture.userId)?.onlyVersion2 == [try key("fourth")])
        #expect(isBad(try await verdict(vault, signedBy: "fourth")))
        // And for her other devices.
        #expect(try stored()?.onlyVersion2 == [try key("fourth")])
    }

    /* Fails if settings that lost the note are believed over this phone's guard, or never get it back. */
    @Test func anOlderAppsSaveCostsNothingHere() async throws {
        defer { done() }
        let vault = await trust.phone(server).vault
        try edit { $0.setPin(try unnoted()) }
        _ = try await vault.trustGrantee(try contact("newcomer"), follow: false)
        try forgetNote()
        #expect(isBad(try await verdict(vault, signedBy: "newcomer")))
        #expect(try await vault.contactGuard.entry(fixture.userId)?.onlyVersion2 == [try key("newcomer")])
        _ = try await vault.trustGrantee(try contact("newcomer"), follow: false)
        #expect(try stored()?.onlyVersion2 == [try key("newcomer")])
    }

    /* Another device noted it. Fails if this phone's guard, which holds her already, doesn't take it: the next older save would undo it here. */
    @Test func aNoteFromTheSettingsReachesTheGuardThatHoldsHer() async throws {
        defer { done() }
        let phone = await trust.phone(server)
        try edit { $0.setPin(try unnoted()) }
        _ = try await phone.vault.effectivePins()
        #expect(try await phone.vault.contactGuard.entry(fixture.userId)?.onlyVersion2 == [])
        try edit { $0.setPin(try contact("newcomer").pin(verified: true, firstSeen: "added")) }
        _ = try await phone.vault.effectivePins()
        #expect(try await phone.vault.contactGuard.entry(fixture.userId)?.onlyVersion2 == [try key("newcomer")])
        try forgetNote()
        #expect(isBad(try await verdict(phone.vault, signedBy: "newcomer")))
    }

    /* A server that calls her upgraded keys her first. Fails if that alone makes what she signed before read as somebody else's. */
    @Test func aServerCannotHaveAKeyNotedByCallingItTheFirst() async throws {
        defer { done() }
        let vault = try await known()
        _ = try await vault.trustGrantee(try contact("third", upgrade: "upgrade"), follow: false)
        let hers = try fixture.served("third", upgrade: "upgrade")
        let first = ServedIdentity(keyVersion: 1, identityVersion: 3, encryptionPublicKey: hers.encryptionPublicKey, signingPublicKey: hers.signingPublicKey,
                                   mlDsaPublicKey: hers.mlDsaPublicKey, kemPublicKey: hers.kemPublicKey, keysSignature: hers.keysSignature, upgrade: hers.upgrade)
        _ = try? await vault.trustGrantee(contact(first), follow: false)
        #expect(try stored()?.onlyVersion2 == nil)
        #expect(try await vault.contactGuard.entry(fixture.userId)?.onlyVersion2 == [])
    }

    /* Fails if nothing can be shared with her for want of room, or if each look tries again to save it. */
    @Test func withContactsFullTheGuardAloneKeepsTheNote() async throws {
        defer { done() }
        let vault = await trust.phone(server).vault
        try edit { settings in
            settings.setPin(try unnoted())
            settings.document["padding"] = ""
            settings.document["padding"] = String(repeating: "x", count: Settings.maxBytes - (try settings.bytes()) - 10)
        }
        let before = try stored()
        let now = try contact("newcomer")
        #expect(base64urlEncode(bytes: try await vault.trustGrantee(now, follow: false).encryptionPublicKey) == now.encryptionPublicKey)
        let reads = server.settingsReads
        for _ in 0..<3 { _ = try await vault.trustGrantee(now, follow: false) }
        #expect(server.settingsReads <= reads + 3)
        #expect(try stored() == before)
        #expect(isBad(try await verdict(vault, signedBy: "newcomer")))
        try edit { $0.document["padding"] = nil }
        _ = try await vault.trustGrantee(now, follow: false)
        #expect(try stored()?.onlyVersion2 == [try key("newcomer")])
    }

    /* Her pin moves on another device while the note is saved. Fails if the note goes over it, or if something is sealed to keys she no longer has there. */
    @Test func whatMovedWhileTheNoteWasSavedIsDecidedAgain() async throws {
        defer { done() }
        let vault = await trust.phone(server).vault
        try edit { $0.setPin(try unnoted(verified: false)) }
        let asked = OSAllocatedUnfairLock(initialState: 0)
        func meanwhile(_ change: @escaping @Sendable () throws -> Void) {
            asked.withLock { $0 = 0 }
            server.meanwhile = { path in
                guard path == "/api/auth/settings", asked.withLock({ $0 += 1; return $0 }) == 2 else { return }
                do { try change() } catch { Issue.record(error) }
            }
        }
        nonisolated(unsafe) let suite = self
        // Checked there: the check stays, with the note.
        meanwhile { try suite.edit { $0.setPin(try suite.unnoted()) } }
        _ = try await vault.trustGrantee(try contact("newcomer"), follow: false)
        #expect(try stored()?.trust == .verified)
        #expect(try stored()?.onlyVersion2 == [try key("newcomer")])
        // Of other keys there.
        try forgetNote()
        let others = try contact("stranger").pin(verified: false, firstSeen: "added")
        meanwhile { try suite.edit { $0.setPin(others) } }
        await #expect(throws: AccountChangedError.self) { _ = try await vault.trustGrantee(try contact("newcomer"), follow: false) }
        #expect(try stored() == others)
    }

    /* The note's save gets no answer. Fails if sharing with her waits for it, or if the next look, which settles it, has her shares sealed again. */
    @Test func aNoteThatCantBeSavedStopsNothing() async throws {
        defer { done() }
        let vault = await trust.phone(server).vault
        var before = try unnoted()
        before.resealShares = true
        try edit { $0.setPin(before) }
        _ = try await vault.effectivePins()
        server.loseNextSettingsAnswer = true
        let now = try contact("newcomer")
        #expect(base64urlEncode(bytes: try await vault.trustGrantee(now, follow: false).encryptionPublicKey) == now.encryptionPublicKey)
        #expect(!server.loseNextSettingsAnswer)
        #expect(try await vault.contactGuard.pending(fixture.userId) != nil)
        _ = try await vault.trustGrantee(now, follow: false)
        #expect(try await vault.contactGuard.entry(fixture.userId)?.onlyVersion2 == [try key("newcomer")])
        #expect(!ResealTo.contains(fixture.userId))
    }

    /* Settings with room for her new keys and none for the note, also where the save's answer is lost. Fails if what the chain showed is gone: no later look shows it. */
    @Test(arguments: [false, true]) func aReplacementWithNoRoomForItsNoteIsNotedOnThisPhone(answerLost: Bool) async throws {
        defer { done() }
        let vault = try await known()
        _ = try await vault.trustGrantee(try contact("third", upgrade: "upgrade"), follow: false)
        let (fourth, chain) = (try contact("fourth"), [try fixture.link("succession"), try fixture.link("upgrade"), try fixture.link("replacement")])
        let links = try identityLinksRead(json: String(decoding: JSONSerialization.data(withJSONObject: chain), as: UTF8.self))
        guard case .followed(var next, _) = try #require(try stored()).follow(fourth.served, links: links) else { Issue.record("Not followed"); return }
        next.onlyVersion2 = nil
        try edit { settings in
            var after = settings
            after.setPin(next)
            after.document["padding"] = ""
            settings.document["padding"] = String(repeating: "x", count: Settings.maxBytes - (try after.bytes()) - 10)
        }
        server.links[fixture.userId.lowercased()] = chain
        server.loseNextSettingsAnswer = answerLost
        if answerLost { await #expect(throws: (any Error).self) { _ = try await vault.trustGrantee(fourth, follow: true) } }
        _ = try await vault.trustGrantee(fourth, follow: !answerLost)
        #expect(try stored()?.commitment == fourth.commitment && stored()?.onlyVersion2 == nil)
        #expect(try await vault.contactGuard.entry(fixture.userId)?.onlyVersion2 == [try key("fourth")])
        #expect(isBad(try await verdict(vault, signedBy: "fourth")))
    }

    /* A note came with the settings, and this phone has no room to write. Fails if nobody's records can be checked for it, if she can't be shared with, or if what was judged without it stands. */
    @Test func aNoteThisPhoneCantKeepStopsNothing() async throws {
        defer { done() }
        let phone = await trust.phone(server)
        try edit { $0.setPin(try unnoted()) }
        let file = try IntegrityDecisionTests().file(signedBy: try fixture.keys("newcomer"), as: Signer(id: fixture.userId))
        #expect(try await phone.vault.signers().provenance(of: file) == nil)
        try edit { $0.setPin(try contact("newcomer").pin(verified: true, firstSeen: "added")) }
        phone.writes.writable = false
        _ = try await phone.vault.trustGrantee(try contact("newcomer"), follow: false)
        #expect(isBad(try await phone.vault.signers().provenance(of: file)))
        #expect(try await phone.vault.contactGuard.entry(fixture.userId)?.onlyVersion2 == [])
        phone.writes.writable = true
        _ = try await phone.vault.effectivePins()
        #expect(try await phone.vault.contactGuard.entry(fixture.userId)?.onlyVersion2 == [try key("newcomer")])
    }

    /* Keys accepted with no link to them. Fails if the keys they leave lose their note. */
    @Test func keysAcceptedKeepTheNotesOfTheOnesTheyLeave() async throws {
        defer { done() }
        let vault = await trust.phone(server).vault
        try edit { $0.setPin(try unnoted()) }
        _ = try await vault.trustGrantee(try contact("newcomer"), follow: false)
        // Somebody else's in the settings, so that only this phone knows them.
        try edit { $0.setPin(try unnoted("stranger")) }
        _ = try await vault.theyMatch(Lookup(contact: try contact("fourth"), pinned: try stored(), changed: true))
        #expect(try stored()?.commitment == contact("fourth").commitment)
        #expect(try stored()?.onlyVersion2 == [try key("newcomer")])
        #expect(isBad(try await verdict(vault, signedBy: "newcomer")))
    }

    /* Fails if an odd value costs the contact, or any note at all is taken for a key. */
    @Test func whatIsNoListOfKeysNotesNothingAndKeepsTheContact() throws {
        defer { done() }
        let hers = try key("newcomer")
        let odds: [(Any, [String])] = [("odd", []), (7, []), (NSNull(), []), ([1, NSNull(), hers, "no key"] as [Any], [hers])]
        for (odd, notes) in odds {
            try edit { $0.setPin(try unnoted()) }
            try edit { settings in
                var contacts = try #require(settings.document["contacts"] as? [String: Any])
                var pin = try #require(contacts[fixture.userId] as? [String: Any])
                pin["onlyVersion2"] = odd
                contacts[fixture.userId] = pin
                settings.document["contacts"] = contacts
            }
            let pin = try #require(try stored(), "\(odd)")
            #expect(pin.trust == .verified)
            #expect(onlyVersion2With(held: pin.onlyVersion2 ?? [], more: []) == notes, "\(odd)")
        }
    }

    /* Two devices noted a key each. Fails if the later save takes the other's away. */
    @Test func aSaveJoinsWhatAnotherDeviceNoted() throws {
        defer { done() }
        var mine = try unnoted()
        mine.onlyVersion2 = [try key("newcomer")]
        // Checked there, which is kept, or only seen, which this check replaces.
        for checked in [true, false] {
            var theirs = try unnoted(verified: checked)
            theirs.onlyVersion2 = [try key("fourth")]
            try edit { $0.setPin(theirs) }
            try edit { try $0.setPin(mine, ifOver: mine, verify: true) }
            #expect(try stored()?.onlyVersion2 == [try key("fourth"), try key("newcomer")])
        }
    }
}
