import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * A node's attributes (a folder's colour, and keys a newer client added that this app doesn't
 * know) ride along whenever the phone seals its record again: a rename, a copy of a file or a
 * folder, a rotation, and a new version, finished here or by a later launch from the stored
 * upload. Against the fake Drive server with A, F and G sealed with attributes; each record the
 * phone writes is opened as a reader would and must carry its source's. Each test fails if its
 * path builds the record from the known fields alone.
 */
extension OnFakeDrive {
@Suite struct AttributesTests {
    func readyVault(_ server: FakeDrive) async throws -> Vault {
        FakeDrive.current = server
        Auth.testTransport = FakeDrive.configuration
        let vault = Vault(api: DriveAPI(session: server.session, configuration: FakeDrive.configuration), session: server.session, account: CopyEpoch())
        await vault.adopt(workspace: WorkspaceView(workspaceId: server.workspace, changeSeq: nil, grant: nil, root: server.nodes[server.root]), key: server.workspaceKey)
        await vault.adopt(identity: server.identity)
        await vault.adopt(signers: try server.ownerTrusts())
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.a)
        _ = try await vault.listChildren(of: server.b)
        return vault
    }

    /* The record the server holds for `id`, opened with the key the vault holds for it now. */
    func record(_ id: String, _ server: FakeDrive, _ vault: Vault) async throws -> NodeMetadata {
        let node = try #require(server.nodes[id])
        let key = try #require(await vault.nodeKey(id))
        return try metadataOpen(ctx: MetadataContext(workspaceId: node.workspaceId, nodeId: id, metadataVersion: node.metadataVersion), nodeKey: key,
                                envelope: try base64urlDecode(value: node.metadataEnvelope))
    }

    func file(_ bytes: Int = 300) throws -> URL {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("attributes-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = directory.appendingPathComponent("g.txt")
        try Data((0 ..< bytes).map { UInt8($0 % 251) }).write(to: url)
        return url
    }

    @Test func aRenameKeepsEveryAttribute() async throws {
        let server = try FakeDrive(attributed: true)
        let vault = try await readyVault(server)
        _ = try await vault.rename(server.a, to: "A renamed")
        let renamed = try await record(server.a, server, vault)
        #expect(renamed.name == "A renamed")
        #expect(renamed.attributes == FakeDrive.attributes["A"])
    }

    /*
     * A rename or colour aimed at another workspace's row with the same id as one of the own drive's (a share's top that the
     * server gave a colliding id) never lands on the own row: the vault finds exactly that row or refuses. Fails if the
     * write looks the row up by id alone, which prefers the own workspace.
     */
    @Test func aRenameOrColourForAnotherWorkspacesRowNeverChangesTheOwnRowOfTheSameId() async throws {
        let server = try FakeDrive(attributed: true)
        let vault = try await readyVault(server)
        let before = try #require(server.nodes[server.a]).metadataVersion
        let elsewhere = NodeRef(workspaceId: "00000000-0000-4000-8000-0000000000ee", nodeId: server.a)
        await #expect(throws: (any Error).self) { _ = try await vault.rename(elsewhere, to: "Hijacked") }
        await #expect(throws: (any Error).self) { _ = try await vault.recolour(elsewhere, to: "#7C5CBF") }
        #expect(try #require(server.nodes[server.a]).metadataVersion == before)
        #expect(try await record(server.a, server, vault).name == "A")
        // Its own ref renames it.
        let own = try #require(await vault.item(server.a)).ref
        _ = try await vault.rename(own, to: "A renamed")
        #expect(try await record(server.a, server, vault).name == "A renamed")
    }

    /*
     * A file shared on its own whose id is one of the own drive's files': its versions are asked of its owner's drive, and once
     * an earlier one is restored there the row handed back is the restored one, which still lists and opens its versions.
     * Nothing is asked of the own file. Fails if the list is found by id alone (the own file's history under the share's
     * name), or if what is shown after a restore is read through the owner's folder, which this account can't list. Nor does it
     * matter that this folder's row is still here from a share that ended: fails if the file's key is looked for in that.
     */
    @Test(arguments: [false, true]) func aReceivedFilesVersionsAreItsOwnersNeverTheOwnFilesOfTheSameId(folderHeld: Bool) async throws {
        let server = try FakeDrive(attributed: true)
        let vault = try await readyVault(server)
        let (owners, trips) = (UUID().uuidString.lowercased(), UUID().uuidString.lowercased())
        let key = try randomBytes(length: 32)
        func sealed(_ size: UInt64) throws -> VersionView {
            let id = UUID().uuidString.lowercased(), object = UUID().uuidString.lowercased()
            let envelope = try versionSeal(ctx: VersionContext(workspaceId: owners, nodeId: server.f, versionId: id, objectId: object), nodeKey: key,
                                           contentKey: try randomBytes(length: 32), plaintextSize: size, thumbnailBytes: 0).envelope
            return VersionView(id: id, objectId: object, contentKeyEnvelope: base64urlEncode(bytes: envelope), status: "ready", contentSuite: HushOSCore.contentSuite(),
                               chunkCount: 1, contentNonce: base64urlEncode(bytes: try randomBytes(length: 16)), plaintextSize: nil, ciphertextSize: nil, readyAt: nil)
        }
        let (now, earlier) = (try sealed(200), try sealed(100))
        let metadata = NodeMetadata(name: "Maya’s.pdf", mime: nil, size: 200, modified: nil, attributes: [:])
        let record = try metadataSeal(ctx: MetadataContext(workspaceId: owners, nodeId: server.f, metadataVersion: 1), nodeKey: key, metadata: metadata)
        func row(_ version: VersionView) -> NodeView {
            NodeView(id: server.f, workspaceId: owners, parentId: trips, kind: "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "",
                     metadataVersion: 1, metadataEnvelope: base64urlEncode(bytes: record), currentVersion: version, trashedAt: nil, changeSeq: nil, createdAt: nil, updatedAt: nil)
        }
        let top = try await vault.adopt(row(now), nodeKey: key, metadata: metadata, in: owners)
        if folderHeld {
            let (before, name) = (try randomBytes(length: 32), NodeMetadata(name: "Trips", mime: nil, size: nil, modified: nil, attributes: [:]))
            let record = try metadataSeal(ctx: MetadataContext(workspaceId: owners, nodeId: trips, metadataVersion: 1), nodeKey: before, metadata: name)
            let folder = NodeView(id: trips, workspaceId: owners, parentId: nil, kind: "folder", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "", metadataVersion: 1,
                                  metadataEnvelope: base64urlEncode(bytes: record), currentVersion: nil, trashedAt: nil, changeSeq: nil, createdAt: nil, updatedAt: nil)
            _ = try await vault.adopt(folder, nodeKey: before, metadata: name, in: owners)
            #expect(await vault.item(NodeRef(workspaceId: owners, nodeId: trips)) != nil)
            await vault.listed([owners: [server.f: "editor"]])
        }

        var asked: [String] = []
        server.onRequest = { request in
            let url = request.url!
            if url.path.hasSuffix("/versions") { asked.append(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "workspaceId" }?.value ?? "") }
        }
        server.intercept = { method, parts, body in
            if method == "GET", parts.last == "versions" {
                let listed = [FamilyWriteTests.listed(now, current: true), FamilyWriteTests.listed(earlier)]
                return (200, ["versions": try listed.map { try JSONSerialization.jsonObject(with: JSONEncoder().encode($0)) }])
            }
            if method == "POST", parts.last == "restore", parts.contains(earlier.id) {
                #expect(body["workspaceId"] as? String == owners)
                return (200, ["node": try JSONSerialization.jsonObject(with: JSONEncoder().encode(row(earlier)))])
            }
            return nil
        }
        #expect(try await vault.versions(of: top.ref).map(\.id) == [now.id, earlier.id])
        let restored = try await vault.restoreVersion(FamilyWriteTests.listed(earlier), of: top.ref)
        #expect(restored.ref == top.ref && restored.node.currentVersion?.id == earlier.id && restored.size == 100)
        #expect(try await vault.versions(of: restored.ref).count == 2)
        #expect(try await vault.openVersion(restored, version: FamilyWriteTests.listed(now)).content.plaintextSize == 200)
        // The list, the look before the restore, and the list after it.
        #expect(asked == [owners, owners, owners])
    }

    @Test func aColourChangeKeepsTheNameAndEveryOtherAttribute() async throws {
        let server = try FakeDrive(attributed: true)
        let vault = try await readyVault(server)
        let before = try #require(FakeDrive.attributes["A"])
        _ = try await vault.recolour(server.a, to: " #7C5CBF ")
        let coloured = try await record(server.a, server, vault)
        #expect(coloured.name == "A")
        var expected = before
        expected["colour"] = "#7c5cbf"
        #expect(coloured.attributes == expected)
        // Back to the plain folder colour: only the colour goes.
        _ = try await vault.recolour(server.a, to: nil)
        expected["colour"] = nil
        #expect(try await record(server.a, server, vault).attributes == expected)
    }

    @Test func aColourThatIsNotOneOrAFileIsRefusedBeforeAnythingIsWritten() async throws {
        let server = try FakeDrive(attributed: true)
        let vault = try await readyVault(server)
        let version = try #require(server.nodes[server.a]?.metadataVersion)
        for bad in ["#fff", "purple", ""] {
            await #expect(throws: (any Error).self) { _ = try await vault.recolour(server.a, to: bad) }
        }
        await #expect(throws: (any Error).self) { _ = try await vault.recolour(server.g, to: "#123456") }
        #expect(server.nodes[server.a]?.metadataVersion == version)
        #expect(try await record(server.a, server, vault).attributes == FakeDrive.attributes["A"])
    }

    @Test func aCopyOfAFileOrAFolderKeepsEachSourcesAttributes() async throws {
        let server = try FakeDrive(attributed: true)
        let vault = try await readyVault(server)
        let ofG = try await vault.copy(server.g, to: server.a)
        #expect(try await record(ofG.id, server, vault).attributes == FakeDrive.attributes["g.txt"])
        // A folder node by node: the folder made, and the file copied into it, each keep their own source's.
        let ofA = try await vault.copy(server.a, to: server.b, name: "A copy")
        #expect(try await record(ofA.id, server, vault).attributes == FakeDrive.attributes["A"])
        let inside = try await vault.children(of: ofA.id)
        let ofF = try #require(inside.first { $0.name == "f.txt" })
        #expect(try await record(ofF.id, server, vault).attributes == FakeDrive.attributes["f.txt"])
    }

    // What Paste asks before the first copy lands: two files of one name side by side can't be told apart.
    @Test func copiesAreNamedByWhatTheFolderHoldsNow() async throws {
        let server = try FakeDrive(attributed: true)
        let vault = try await readyVault(server)
        #expect(try await vault.copyNames(["g.txt", "f.txt"], in: server.a) == ["g.txt", "f (copy).txt"])
        _ = try await vault.copy(server.g, to: server.a)
        #expect(try await vault.copyNames(["G.txt", "G.mov"], in: server.a) == ["G (copy).txt", "G (copy).mov"])
    }

    @Test func aRotationReSealsEveryRecordWithItsAttributes() async throws {
        let server = try FakeDrive(attributed: true)
        let vault = try await readyVault(server)
        let before = try #require(server.nodes[server.a]?.metadataEnvelope)
        _ = try await vault.rotate(try await vault.resolve(server.a))
        #expect(server.nodes[server.a]?.keyEpoch == 2 && server.nodes[server.a]?.metadataEnvelope != before)
        // Read again under the fresh keys.
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.a)
        #expect(try await record(server.a, server, vault).attributes == FakeDrive.attributes["A"])
        #expect(try await record(server.f, server, vault).attributes == FakeDrive.attributes["f.txt"])
    }

    @Test func aNewVersionKeepsTheFilesAttributesHereAndAfterARelaunch() async throws {
        let server = try FakeDrive(attributed: true)
        let vault = try await readyVault(server)
        let g = try #require(await vault.item(server.g))
        _ = try await vault.upload(fileURL: try file(), name: "g.txt", mime: "text/plain", in: server.b, replacing: g)
        let replaced = try await record(server.g, server, vault)
        #expect(server.nodes[server.g]?.metadataVersion == 2)
        #expect(replaced.size == 300)
        #expect(replaced.attributes.filter { $0.key != photoAttribute() } == FakeDrive.attributes["g.txt"])

        // Sealed for the background queue, kept across a launch as JSON, finished by a fresh process.
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("sealed-" + UUID().uuidString, isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let again = try #require(await vault.item(server.g))
        let sealed = try await vault.sealUpload(fileURL: try file(500), name: "g.txt", mime: "text/plain", in: server.b, replacing: again,
                                                thumbnail: nil, into: directory)
        let kept = try JSONDecoder().decode(Vault.SealedUpload.self, from: JSONEncoder().encode(sealed))
        let relaunched = try await readyVault(server)
        let etags = Dictionary(uniqueKeysWithValues: (1 ... kept.partCount).map { ($0, "\"part\"") })
        _ = try await relaunched.finishUpload(kept, etags: etags)
        let finished = try await record(server.g, server, relaunched)
        #expect(server.nodes[server.g]?.metadataVersion == 3)
        #expect(finished.size == 500)
        #expect(finished.attributes.filter { $0.key != photoAttribute() } == FakeDrive.attributes["g.txt"])
    }
}
}

private extension Vault {
    func listed(_ roles: [String: [String: String]]) { shareRoles = roles }
}
