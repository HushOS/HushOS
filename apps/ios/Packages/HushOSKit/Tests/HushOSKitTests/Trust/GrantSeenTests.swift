import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * What a person shares is what they saw. A share or a link names the item's change number as the sheet showed it, and the
 * server refuses another (packages/db createShare, createLink): a name or contents put there since, under the same key, would
 * otherwise go out as the ones the person looked at. The number moves with every share and link too, so one refused over
 * nothing the person saw goes once more. Against the in-memory Drive server, which takes a request that names none.
 */
extension OnFakeDrive {
    @Suite struct GrantSeenTests {
        private final class Granted: @unchecked Sendable {
            /* The change number each request named, and the key epoch of each share or link made, in order. */
            var named: [Int?] = []
            var made: [UInt64] = []
            /* How many more requests someone else's share lands just ahead of. */
            var others = 0
        }

        /* A vault that listed G, the sheet's row of it, and Sam as checked. The settings can't be read, so a grant made is said unrecorded. */
        private func sheet(_ server: FakeDrive) async throws -> (vault: Vault, shown: Opened, sam: CheckedGrantee, granted: Granted) {
            let vault = try await RotationTests().readyVault(server)
            _ = try await vault.listChildren(of: server.root)
            _ = try await vault.listChildren(of: server.b)
            let root = try randomBytes(length: 32)
            let keys = try identityOpen(userId: "sam", accountKey: root, envelope: try identityCreate(userId: "sam", accountKey: root, keyVersion: 1))
            let contact = Contact(userId: "sam", name: "Sam", email: "sam@example.com", identityVersion: 2, encryptionPublicKey: keys.encryptionPublicKey,
                                  signingPublicKey: keys.signingPublicKey, mlDsaPublicKey: keys.mlDsaPublicKey, kemPublicKey: keys.kemPublicKey,
                                  keysSignature: nil, upgraded: false, fingerprint: nil)
            let sam = CheckedGrantee(contact: contact, publicKey: try base64urlDecode(value: keys.encryptionPublicKey),
                                     kem: try base64urlDecode(value: try #require(keys.kemPublicKey)), trustChanged: false)
            let granted = Granted()
            server.intercept = { method, parts, sent in
                guard method == "POST", let kind = parts.last, kind == "shares" || kind == "links" else { return nil }
                return server.locked {
                    let named = (sent["changeSeq"] as? NSNumber)?.intValue
                    granted.named.append(named)
                    if granted.others > 0 {
                        granted.others -= 1
                        server.nodes[parts[3]] = server.nodes[parts[3]]?.with()
                    }
                    guard let node = server.nodes[parts[3]], let epoch = (sent["keyEpoch"] as? NSNumber)?.uint64Value else { return (404, ["message": "Not here"]) }
                    if (named != nil && named != node.changeSeq) || epoch != node.keyEpoch { return (409, ["code": "stale", "message": "This item changed."]) }
                    granted.made.append(epoch)
                    let moved = node.with()
                    server.nodes[parts[3]] = moved
                    let seq = moved.changeSeq ?? 0
                    return (200, kind == "shares"
                        ? ["share": ["id": "share-1", "role": "viewer", "keyEpoch": epoch, "createdAt": "2026-12-02T00:00:00.000Z", "suite": 4,
                                     "grantee": ["id": "sam", "name": "Sam", "email": "sam@example.com"]], "changeSeq": seq] as [String: Any]
                        : ["link": ["id": sent["linkId"] ?? "", "keyEpoch": epoch, "hasPassword": false, "expiresAt": NSNull(), "useCount": 0,
                                    "createdAt": "2026-12-02T00:00:00.000Z", "secretEnvelope": sent["secretEnvelope"] ?? NSNull(), "kdfVersion": 1], "changeSeq": seq] as [String: Any])
                }
            }
            return (vault, try #require(await vault.item(server.g)), sam, granted)
        }

        private func share(_ vault: Vault, _ shown: Opened, _ sam: CheckedGrantee) async throws {
            do { _ = try await vault.share(shown, to: sam, role: "viewer") } catch is GrantUnrecorded<SharedWith> {}
        }

        private func link(_ vault: Vault, _ shown: Opened) async throws {
            do { _ = try await vault.createLink(for: shown, password: nil, expiresAt: nil) } catch is GrantUnrecorded<MadeLink> {}
        }

        /* Fails if the number is left out of either, or a second one from the same sheet is refused first over this phone's own share. */
        @Test func eachNamesTheItemAsShownAndASecondFromTheSameSheetNamesWhatTheFirstLeft() async throws {
            let server = try FakeDrive()
            let (vault, shown, sam, granted) = try await sheet(server)
            try await share(vault, shown, sam)
            try await link(vault, shown)
            let first = try #require(shown.node.changeSeq)
            #expect(granted.named == [first, first + 1])
            #expect(granted.made.count == 2)
        }

        /* Made, and only its note failed: said, with what the share found of whom to trust. Fails if either is lost with the error. */
        @Test(arguments: [true, false]) func aShareWhoseNoteFailedStillSaysWhetherTrustMoved(_ moved: Bool) async throws {
            let server = try FakeDrive()
            let (vault, shown, sam, granted) = try await sheet(server)
            let said = try await vault.shareSaying(shown, to: CheckedGrantee(contact: sam.contact, keys: sam.keys, trustChanged: moved), role: "viewer")
            #expect(said.trustChanged == moved && said.unrecorded != nil)
            #expect(granted.made.count == 1)
        }

        /* Someone else shares it at the same moment, again and again: theirs moves the number too. Fails if one refusal is the end, or there is none. */
        @Test(arguments: [(others: 3, goes: true), (others: 4, goes: false)]) func othersSharingItAtOnceNeverReadsAsAChange(_ race: (others: Int, goes: Bool)) async throws {
            let server = try FakeDrive()
            let (vault, shown, _, granted) = try await sheet(server)
            granted.others = race.others
            if race.goes { try await link(vault, shown) } else { await #expect(throws: DriveAPIError.self) { try await link(vault, shown) } }
            #expect(granted.named.count == 4)
            #expect(granted.made.count == (race.goes ? 1 : 0))
        }

        /*
         * Others share the item at the same moment, and then it is the person's keys that moved: the look at those is one of the
         * item's own tries. Fails if it is made while the item still explains the refusal, or if it starts the tries over.
         */
        @Test(arguments: [(others: 3, helps: true, looks: 0), (others: 2, helps: true, looks: 1), (others: 2, helps: false, looks: 1)])
        func aLookAtTheirKeysIsOneOfTheItemsTriesAndNotANewStart(_ race: (others: Int, helps: Bool, looks: Int)) async throws {
            let server = try FakeDrive()
            let (vault, shown, _, _) = try await sheet(server)
            let sends = HookLog<Int?>(), looks = HookLog<Bool>()
            @Sendable func send(_ now: Opened) throws {
                sends.add(now.node.changeSeq)
                guard sends.all.count < 10 else { throw CancellationError() }
                if sends.all.count <= race.others { server.locked { server.nodes[server.g] = server.nodes[server.g]?.with() } }
                if looks.all.isEmpty || !race.helps { throw DriveAPIError.stale("This item changed.") }
            }
            let goes = race.helps && race.looks > 0
            do {
                try await vault.asShown(shown, unexplained: { looks.add(true); return true }) { try send($0) }
                #expect(goes)
            } catch is DriveAPIError {
                #expect(!goes)
            }
            #expect(sends.all.count == 4 && looks.all.count == race.looks)
        }

        /*
         * The refusal is what a share came to, whatever becomes of the questions after it. Fails if one that got no answer
         * takes its place, which reads as a share that may have been made, and keeps what it went to.
         */
        @Test(arguments: [true, false]) func aQuestionWithoutAnAnswerLeavesTheRefusal(_ listing: Bool) async throws {
            let server = try FakeDrive()
            let (vault, shown, _, _) = try await sheet(server)
            await #expect {
                try await vault.asShown(shown, unexplained: { throw DriveAPIError.server(503, "No.") }) { _ in
                    if listing { server.locked { server.failListings = true } }
                    throw DriveAPIError.stale("This item changed.")
                }
            } throws: { if case DriveAPIError.stale = $0 { true } else { false } }
            // The end of the session stays that.
            server.locked { server.failListings = false }
            await #expect {
                try await vault.asShown(shown, unexplained: { throw DriveAPIError.notAuthenticated() }) { _ in throw DriveAPIError.stale("This item changed.") }
            } throws: { if case DriveAPIError.notAuthenticated = $0 { true } else { false } }
        }

        /* Re-keyed on another device, its name and contents as shown: sealed under the key it has now. */
        @Test func anItemOnlyReKeyedSinceGoesUnderItsNewKey() async throws {
            let server = try FakeDrive()
            let (vault, shown, sam, granted) = try await sheet(server)
            try server.locked { try server.rekeyHeld(server.g) }
            try await share(vault, shown, sam)
            try await link(vault, shown)
            #expect(granted.made == [2, 2])
        }

        /*
         * Fails if a file someone renamed, or replaced, under the same key while the sheet was open is shared all the same, or if the
         * refusal over it sends the phone looking at the person (whom this server doesn't know) instead.
         */
        @Test(arguments: ["renamed", "replaced"]) func anItemRenamedOrReplacedSinceIsNotShared(_ how: String) async throws {
            let server = try FakeDrive()
            let (vault, shown, sam, granted) = try await sheet(server)
            try server.locked {
                if how == "renamed" { try server.renamedElsewhere(server.g, to: "Everything.zip") } else {
                    let old = try #require(server.nodes[server.g])
                    server.nodes[server.g] = old.with(version: .some(server.nodes[server.f]?.currentVersion))
                }
            }
            await #expect(throws: DriveAPIError.self) { try await share(vault, shown, sam) }
            await #expect(throws: DriveAPIError.self) { try await link(vault, shown) }
            #expect(granted.named.count == 2 && granted.made.isEmpty)
        }

        /*
         * The row this phone held stays when the new listing doesn't bring the item: it was moved elsewhere, or doesn't open any
         * more (the top folder, by its own listing). Fails if that row stands for the item as it is now: the person would be
         * looked up again, and it would go once more, over something nobody has seen.
         */
        @Test(arguments: ["moved", "damaged", "top"]) func anItemTheNewListingDoesntBringIsRefusedWithNobodyLookedUpAgain(_ how: String) async throws {
            let server = try FakeDrive()
            let (vault, file, _, _) = try await sheet(server)
            let shown = how == "top" ? try #require(await vault.item(server.root)) : file
            try server.locked { if how == "moved" { try server.movedElsewhere(server.g, to: server.a) } else { server.damage(shown.id) } }
            let sends = HookLog<Bool>(), looks = HookLog<Bool>()
            await #expect(throws: DriveAPIError.self) {
                try await vault.asShown(shown, unexplained: { looks.add(true); return true }) { _ in
                    sends.add(true)
                    if sends.all.count == 1 { throw DriveAPIError.stale("This item changed.") }
                }
            }
            #expect(sends.all.count == 1 && looks.all.isEmpty)
        }
    }
}
