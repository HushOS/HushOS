import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * A record signed with keys its writer replaced, whose account was deleted since: the links that would place those
 * keys went with it (docs/groups-design.md 2.8). It is no reason to refuse the item for good.
 */
extension OnFakeDrive {
    @Suite struct WriterGoneTests {
        enum Act: CaseIterable { case rename, colour, copy, save, moveOut }

        /* Signed again by whoever wrote it now, as something nobody vouches for: no other mark, and never none. */
        static let resealed = ["Re-locked by you; HushOS couldn’t confirm who wrote it before."]

        struct Bench {
            let family: FamilyFixture
            let server: FamilyServer
            let phone: FamilyFixture.Phone
            func row(_ id: String) async throws -> Opened { try #require(try await phone.vault.children(of: family.rootId).first { $0.id == id }) }
            func mark(_ id: String) async throws -> FamilyMark? { await phone.sync.verdict(of: try await row(id).node, groupId: family.groupId).mark }
        }

        /* `sam`: what route 6 says of Sam, who wrote both. */
        func bench(sam: @escaping @Sendable (inout [String: Any]) -> Void) async throws -> Bench {
            let family = try FamilyFixture()
            let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
            let first = try await family.phone(server)
            guard case .accepted = await first.sync.sync(family.summary) else { throw CancellationError() }
            first.done()
            // Sam wrote these with keys Sam has replaced since, a key change went over them, and Sam's account is gone.
            let earlier = try FamilyPerson()
            func rekeyed(_ node: NodeView, _ kind: NodeKind, key: Data, by writer: FamilyPerson) throws -> NodeView {
                let ctx = MetadataContext(workspaceId: node.workspaceId, nodeId: node.id, metadataVersion: node.metadataVersion)
                let statement = MetadataStatement(workspaceId: node.workspaceId, nodeId: node.id, kind: kind, metadataVersion: node.metadataVersion)
                let before = try randomBytes(length: 32)
                let origin = try metadataSeal(ctx: ctx, nodeKey: before, metadata: try metadataOpen(ctx: ctx, nodeKey: key, envelope: try base64urlDecode(value: node.metadataEnvelope)))
                let signed = try metadataSign(signingSeed: writer.keys.signingSeed, statement: statement, metadataEnvelope: origin)
                let now = try metadataRekey(ctx: ctx, oldKey: before, newKey: key, envelope: origin)
                let wrapped = try originKeyWrap(
                    ctx: OriginKeyContext(workspaceId: node.workspaceId, nodeId: node.id, keyEpoch: node.keyEpoch,
                                          record: .metadata(metadataVersion: node.metadataVersion), originEnvelope: origin),
                    nodeKey: key, originKey: try originOpeningKey(originEnvelope: origin, nodeKey: before))
                let rekey = try metadataRekeySign(
                    signingSeed: family.member.keys.signingSeed, statement: statement, keyEpoch: node.keyEpoch, metadataEnvelope: now,
                    origin: RecordOrigin(envelope: origin, signerId: family.creator.userId, signature: signed, keyEnvelope: wrapped))
                var out = node.with(metadataEnvelope: base64urlEncode(bytes: now), signature: .some(nil))
                out.metadataSigner = Signer(id: family.member.userId)
                out.metadataRekey = RekeyView(origin: .init(envelope: base64urlEncode(bytes: origin), signer: Signer(id: family.creator.userId),
                                                            signature: base64urlEncode(bytes: signed), keyEnvelope: base64urlEncode(bytes: wrapped)),
                                              signature: base64urlEncode(bytes: rekey))
                return out
            }
            server.put(try rekeyed(family.photo, .file, key: family.photoKey, by: earlier), try rekeyed(family.docs, .folder, key: family.docsKey, by: earlier))
            server.objects[try #require(family.photo.currentVersion).id] = family.photoObject
            server.creatorRow = sam
            let phone = try await family.phone(server, records: first.records)
            guard case .accepted = await phone.sync.sync(family.summary) else { throw CancellationError() }
            return Bench(family: family, server: server, phone: phone)
        }

        /* Only an explicit null says the account is gone: anything else that is no identity is no answer, and what they wrote waits. */
        @Test(arguments: ["left out", "a word", "a key left out", "links left out"]) func anAnswerThatIsNoIdentityWaits(what: String) async throws {
            let bench = try await self.bench { row in
                switch what {
                case "left out": row["identity"] = nil
                case "a word": row["identity"] = "none"
                case "a key left out":
                    var keys = row["identity"] as! [String: Any]
                    keys["mlDsaPublicKey"] = nil
                    row["identity"] = keys
                default: row["links"] = nil
                }
            }
            defer { bench.phone.done() }
            let photo = bench.family.photo.id
            #expect(try await bench.mark(photo)?.retry == true)
            await #expect(throws: (any Error).self) { _ = try await bench.phone.vault.rename(photo, to: "Shore.jpg") }
            #expect(try await bench.row(photo).name != "Shore.jpg")
        }

        // Each on a record of its own: the first of them signs it anew.
        @Test(arguments: Act.allCases) func aDeletedWritersItemIsNotRefusedForGood(act: Act) async throws {
            let bench = try await self.bench { $0["identity"] = NSNull() }
            defer { bench.phone.done() }
            let family = bench.family, server = bench.server, vault = bench.phone.vault
            let photo = try await bench.row(family.photo.id)
            // Never clean, before or after: its mark stays.
            #expect(try await bench.mark(photo.id) != nil)
            #expect(try await bench.mark(family.docs.id) != nil)
            switch act {
            case .rename:
                _ = try await vault.rename(photo.id, to: "Shore.jpg")
                #expect(try await bench.row(photo.id).name == "Shore.jpg")
                #expect(try await bench.mark(photo.id)?.lines == Self.resealed)
            case .colour:
                _ = try await vault.recolour(family.docs.id, to: "#0071e3")
                #expect(folderColour(attributes: try await bench.row(family.docs.id).metadata.attributes) == "#0071e3")
                #expect(try await bench.mark(family.docs.id)?.lines == Self.resealed)
            case .copy:
                let copied = try await vault.copy(photo.id, to: family.rootId, name: "Copy.jpg")
                #expect(try await bench.mark(copied.id)?.lines == Self.resealed)
            case .save:
                let file = FileManager.default.temporaryDirectory.appendingPathComponent("save-\(UUID().uuidString)")
                try Data("new bytes".utf8).write(to: file)
                _ = try await vault.upload(fileURL: file, name: photo.name, mime: "image/jpeg", in: family.rootId, replacing: photo)
                #expect(try await bench.row(photo.id).node.currentVersion?.id != photo.node.currentVersion?.id)
            case .moveOut:
                _ = try await vault.relocate(photo.id, to: family.personalRoot.id)
                #expect(server.node(photo.id) == nil)
            }
        }
    }
}
