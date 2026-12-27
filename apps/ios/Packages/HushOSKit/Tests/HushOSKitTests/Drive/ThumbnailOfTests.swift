import Foundation
import HushOSCore
import SQLite3
import Testing
@testable import HushOSKit

/*
 * A row's thumbnail from the row a list holds (`Vault.thumbnail(of:)`), against the family stub:
 * a row a batch just forgot still shows its thumbnail without its folder being listed again, and
 * a row whose keys this phone dropped (a family it is no longer in) shows none. Each fails on its
 * defect: a lookup by id lists the folder; a key the wipe left behind would open what it was
 * meant to close.
 */
extension OnFakeDrive {
    @Suite struct ThumbnailOfTests {
        /* A photo with a sealed thumbnail trailer under the family's top folder, its object in the stub's store. */
        static func photo(_ family: FamilyFixture, _ server: FamilyServer, thumbnail: Data, bytes: Data = Data((0 ..< 2000).map { UInt8($0 % 241) })) throws -> String {
            let key = try randomBytes(length: 32)
            let id = try newId(kind: .node, scopeId: family.workspaceId).id
            let bare = try FamilyFixture.node(id: id, in: family.workspaceId, parent: family.rootId, parentKey: family.rootKey, key: key, kind: .file,
                                              name: "Dunes.jpg", writer: family.creator, keyEpoch: 4)
            let versionId = try newId(kind: .version, scopeId: family.workspaceId).id
            let objectId = try newId(kind: .object, scopeId: family.workspaceId).id
            let contentKey = try randomBytes(length: 32)
            let nonce = try randomBytes(length: 16)
            let suite = HushOSCore.contentSuite()
            let size = UInt64(bytes.count)
            let thumbnailBytes = UInt32(thumbnail.count)
            let content = Content(workspaceId: family.workspaceId, objectId: objectId, suite: suite, key: contentKey, nonce: nonce,
                                  plaintextSize: size, thumbnailBytes: thumbnailBytes)
            let layout = try contentLayout(suite: suite, plaintextSize: size, thumbnailBytes: thumbnailBytes)
            var object = Data()
            var at = 0
            for index in 0 ..< layout.chunkCount {
                let length = Int(chunkLength(plaintextSize: size, index: index))
                object.append(try chunkEncrypt(content: content, index: index, plaintext: bytes.subdata(in: at ..< at + length)))
                at += length
            }
            // As an upload seals it: the trailer after the last chunk.
            object.append(try thumbnailEncrypt(content: content, thumbnail: thumbnail))
            let context = VersionContext(workspaceId: family.workspaceId, nodeId: id, versionId: versionId, objectId: objectId)
            let sealed = try versionSeal(ctx: context, nodeKey: key, contentKey: contentKey, plaintextSize: size, thumbnailBytes: thumbnailBytes)
            let signature = try versionSign(signingSeed: family.creator.keys.signingSeed,
                                            statement: VersionStatement(workspaceId: family.workspaceId, nodeId: id, versionId: versionId, objectId: objectId,
                                                                        contentSuite: suite),
                                            contentKeyEnvelope: sealed.envelope)
            var version = VersionView(id: versionId, objectId: objectId, contentKeyEnvelope: base64urlEncode(bytes: sealed.envelope), status: "ready",
                                      contentSuite: suite, chunkCount: Int(layout.chunkCount), contentNonce: base64urlEncode(bytes: nonce), plaintextSize: nil,
                                      ciphertextSize: String(object.count), readyAt: "2026-10-18T10:00:00.000Z")
            version.signer = Signer(id: family.creator.userId)
            version.signature = base64urlEncode(bytes: signature)
            server.put(bare.with(version: version))
            server.objects[versionId] = object
            return id
        }

        /*
         * A batch forgets each row once the lists drop it; a row still on screen for a moment asks
         * for its thumbnail with the row the list holds. Fails if that looks the row up again (the
         * folder is listed once more, as it was a row at a time after the first 200 of a batch).
         */
        @Test func aRowABatchForgotStillShowsItsThumbnailWithoutListingItsFolder() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let thumbnail = Data((0 ..< 600).map { UInt8($0 % 199) })
            let id = try Self.photo(family, server, thumbnail: thumbnail)
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let vault = phone.vault
            _ = try await vault.children(of: family.rootId)
            let row = try #require(await vault.item(id))
            #expect(row.hasThumbnail)
            await vault.forget([id])
            server.clearRequests()

            #expect(try await vault.thumbnail(of: row) == thumbnail)
            #expect(server.count("/api/drive/nodes/\(family.rootId)/children") == 0)
        }

        /*
         * The family is gone from this phone (not a member any more: its keys were dropped), but a
         * list still holds a row of it. Fails if its thumbnail opens anyway: the row is the list's,
         * but the key must be the vault's, and the wipe dropped it.
         */
        @Test func aRowOfAFamilyThisPhoneDroppedHasNoThumbnail() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let id = try Self.photo(family, server, thumbnail: Data(repeating: 9, count: 400))
            let phone = try await family.phone(server)
            defer { phone.done() }
            guard case .accepted = await phone.sync.sync(family.summary) else { Issue.record("not accepted"); return }
            let vault = phone.vault
            _ = try await vault.children(of: family.rootId)
            let row = try #require(await vault.item(id))
            #expect(try await vault.thumbnail(of: row) != nil)

            _ = await vault.forgetWorkspaces([family.workspaceId])
            await #expect(throws: (any Error).self) { _ = try await vault.thumbnail(of: row) }
        }

        /* A phone in the family over the mirror at `file`, with the photo's row as its list holds it. */
        private func listed(_ family: FamilyFixture, _ server: FamilyServer, _ id: String, mirror file: URL, account: CopyEpoch = CopyEpoch())
            async throws -> (phone: FamilyFixture.Phone, row: Opened, version: String) {
            let phone = try await family.phone(server, account: account)
            await phone.vault.useMirror(try #require(Mirror(url: file)), page: 2)
            guard case .accepted = await phone.sync.sync(family.summary) else { throw FamilyFailure(message: "not accepted") }
            _ = try await phone.vault.children(of: family.rootId)
            let row = try #require(await phone.vault.item(id))
            return (phone, row, try #require(row.node.currentVersion?.id))
        }

        /*
         * The picture is on its way from the store when the account leaves the phone (a sign-out, another account signing in:
         * AccountStore.wipe ends the session, then empties the mirror), when another process hears the drive refused, or when
         * its family does: between the vault letting its folders go and the rest of the removal, or after it whole. Nothing of
         * it is on the phone once it lands. Fails if a fetch begun before writes after, or is shown.
         */
        enum Leaving: CaseIterable { case account, drive, family, familyFolders }
        @Test(arguments: Leaving.allCases) func aPictureThatLandsAfterItWentFromThePhoneIsNotKept(leaving: Leaving) async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let id = try Self.photo(family, server, thumbnail: Data(repeating: 9, count: 400))
            let (file, account) = (CatalogueFeedTests.newMirror(), CopyEpoch())
            let (phone, row, version) = try await listed(family, server, id, mirror: file, account: account)
            defer { phone.done() }
            let vault = phone.vault
            server.lock.withLock { server.holds = { $0.url?.host == "store.test" } }
            let late = Task { try await vault.thumbnail(of: row) }
            #expect(await server.arrived())
            switch leaving {
            case .account:
                TemporaryCopies.endAccount(account)
                Mirror(url: file)?.wipe()
            case .drive: #expect(Mirror(url: file)?.forgetDrive(family.personal, document: "workspace:") == true)
            case .familyFolders: _ = await vault.forgetWorkspaces([family.workspaceId])
            case .family:
                server.lock.withLock { server.notMember = true }
                #expect(await phone.sync.sync(family.summary) == .wiped)
            }
            server.heldRelease.signal()
            let answer = await late.result
            #expect(throws: (any Error).self) { try answer.get() }
            #expect(try #require(Mirror(url: file)?.thumbnails).sealed(version) == nil, "the picture is back on the phone")
        }

        /* The store of small pictures doesn't open, so nothing is kept. Fails if a picture asked for before a sign-out is handed on after it. */
        @Test func aPictureThatLandsAfterASignOutIsNotHandedOnWithNoStoreEither() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let id = try Self.photo(family, server, thumbnail: Data(repeating: 9, count: 400))
            let (file, account) = (CatalogueFeedTests.newMirror(), CopyEpoch())
            try FileManager.default.createDirectory(at: ThumbnailStore.file(beside: file), withIntermediateDirectories: true)
            let (phone, row, _) = try await listed(family, server, id, mirror: file, account: account)
            defer { phone.done() }
            let vault = phone.vault
            #expect(try #require(Mirror(url: file)).thumbnails == nil)
            #expect(try await vault.thumbnail(of: row) == Data(repeating: 9, count: 400))
            server.lock.withLock { server.holds = { $0.url?.host == "store.test" } }
            let late = Task { try await vault.thumbnail(of: row) }
            #expect(await server.arrived())
            TemporaryCopies.endAccount(account)
            server.heldRelease.signal()
            let answer = await late.result
            #expect(throws: (any Error).self) { try answer.get() }
        }

        /*
         * The app was closed since it kept the picture, and hears of the removal before it lists the folder again. Fails if
         * a removal leaves in the mirror what an earlier run of the app kept of the family; what is another drive's stays.
         */
        @Test func aPictureAnEarlierRunKeptGoesWithItsFamily() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let id = try Self.photo(family, server, thumbnail: Data(repeating: 9, count: 400))
            let file = CatalogueFeedTests.newMirror()
            let (before, row, version) = try await listed(family, server, id, mirror: file)
            defer { before.done() }
            #expect(try await before.vault.thumbnail(of: row) != nil)
            let store = try #require(Mirror(url: file)?.thumbnails)
            #expect(store.sealed(version) != nil)
            try store.keep("mine", of: family.personal, Data([1]), gate: TemporaryCopies.copyGate(familyWorkspace: nil, account: CopyEpoch()), asked: store.letGoes)

            let phone = try await family.phone(server, records: before.records, guards: before.guards)
            await phone.vault.useMirror(try #require(Mirror(url: file)), page: 2)
            server.lock.withLock { server.notMember = true }
            #expect(await phone.sync.sync(family.summary) == .wiped)
            #expect(store.sealed(version) == nil)
            #expect(store.sealed("mine") != nil)
        }

        /*
         * Many pictures at once while every turn is taken, as Files asks for a folder's. Fails if a picture's address waits for a
         * turn too (then they are asked for one by one, not together), or if its bytes don't.
         */
        @Test(.timeLimit(.minutes(10))) func addressesAreAskedForBeforeATurn() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let ids = try (0 ..< 5).map { try Self.photo(family, server, thumbnail: Data(repeating: UInt8($0), count: 400)) }
            let (phone, _, _) = try await listed(family, server, ids[0], mirror: CatalogueFeedTests.newMirror())
            defer { phone.done() }
            let vault = phone.vault
            server.clearRequests()
            let turns = Turns(1)
            let (open, gate) = AsyncStream.makeStream(of: Void.self)
            let holding = Task { try await turns.run { for await _ in open { break } } }
            while await turns.freeCount > 0 { try Task.checkCancellation(); await Task.yield() }
            let pictures = ids.map { id in Task { try await vault.thumbnail(id, turns: turns) } }
            while await turns.waitingCount < ids.count { try Task.checkCancellation(); try await Task.sleep(for: .milliseconds(5)) }
            #expect(server.count("/api/drive/thumbnails") > 0)
            #expect(!server.traffic.contains { $0.1.contains("store.test") })
            gate.yield()
            try await holding.value
            for (n, picture) in pictures.enumerated() { #expect(try await picture.value == Data(repeating: UInt8(n), count: 400)) }
        }

        /* The bytes kept on the phone were damaged. Fails if the picture stays away for good, though the server has it. */
        @Test func aKeptPictureThatDoesntOpenIsFetchedAgain() async throws {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let id = try Self.photo(family, server, thumbnail: Data(repeating: 9, count: 400))
            let file = CatalogueFeedTests.newMirror()
            let (phone, row, version) = try await listed(family, server, id, mirror: file)
            defer { phone.done() }
            let store = try #require(Mirror(url: file)?.thumbnails)
            try store.keep(version, of: family.workspaceId, Data(repeating: 1, count: 416), gate: TemporaryCopies.copyGate(familyWorkspace: nil, account: CopyEpoch()), asked: store.letGoes)
            #expect(try await phone.vault.thumbnail(of: row) == Data(repeating: 9, count: 400))
            server.clearRequests()
            #expect(try await phone.vault.thumbnail(of: row) == Data(repeating: 9, count: 400))
            #expect(server.count("/api/drive/thumbnails") == 0, "the good bytes weren't kept in the place of the damaged ones")
        }
    }
}
