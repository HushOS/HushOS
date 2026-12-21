import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * An upload into this person's own drive that the server refuses while a key change there hasn't reached the folder (409
 * `rotating`, another device walking it): it waits, as a family's does, and goes under the key the change gave the folder.
 * Against the fake drive, the change landing "elsewhere" during the wait, as the hand check of #674 met it on a device.
 */
extension OnFakeDrive {
@Suite struct KeyChangeElsewhereTests {
    func file() throws -> URL { try temporaryFile("late.txt", Data("marker-late".utf8)) }

    /* The first begin refused for a key change, as while another device walks it. */
    func refusingOnce(_ server: FakeDrive) {
        let refused = Tally()
        server.intercept = { method, parts, _ in
            guard method == "POST", parts.last == "uploads", refused.count == 0 else { return nil }
            refused.add()
            return (409, ["code": "rotating", "message": "HushOS is finishing a key change for this folder. Try again in a moment."])
        }
    }

    /*
     * Refused once while another device walks B's key change, which lands during the wait: the upload waits, then goes under
     * B's new key at its new epoch. Fails if an upload into the own drive fails at the first `rotating`, or is sealed again
     * under the folder's key from before (refused as stale until the wait gives up).
     */
    @Test func anUploadRefusedForAKeyChangeWaitsAndGoesUnderTheNewKey() async throws {
        let server = try FakeDrive()
        let vault = try await RotationTests().readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.b)
        refusingOnce(server)
        let clock = Clock(Date())
        let pauses = Tally()
        let sealed = try await vault.sealUpload(
            fileURL: try file(), name: "late.txt", mime: "text/plain", in: server.b, replacing: nil, thumbnail: nil, into: try temporaryFolder(),
            waiting: KeyChangeWait.Policy(pause: { _ in
                pauses.add()
                clock.advance(10 * 60)
                if pauses.count == 1 { try server.locked { try server.rekeyHeld(server.b) } }
            }, now: { clock.now })
        )
        #expect(pauses.count == 1)
        let node = try #require(server.begins.last?["node"] as? [String: Any])
        let epoch = try #require(server.nodes[server.b]?.keyEpoch)
        #expect((node["parentKeyEpoch"] as? NSNumber)?.uint64Value == epoch)
        let key = try nodeOpen(ctx: NodeKeyContext(workspaceId: server.workspace, nodeId: sealed.nodeId, parentId: server.b, parentKeyEpoch: epoch,
                                                   keyEpoch: try #require((node["keyEpoch"] as? NSNumber)?.uint64Value)),
                               parentKey: try #require(server.currentKey(server.b)), keyEnvelope: try base64urlDecode(value: try #require(node["keyEnvelope"] as? String)))
        #expect(key.count == 32)
    }

    /* Waited half an hour, it fails saying what it waited for, in words for the own drive. Fails if it names a family or a change elsewhere. */
    @Test func anUploadThatWaitsTooLongSaysWhy() async throws {
        let server = try FakeDrive()
        let vault = try await RotationTests().readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        server.intercept = { method, parts, _ in
            method == "POST" && parts.last == "uploads" ? (409, ["code": "rotating", "message": "HushOS is finishing a key change for this folder. Try again in a moment."]) : nil
        }
        let clock = Clock(Date())
        do {
            _ = try await vault.sealUpload(fileURL: try file(), name: "late.txt", mime: "text/plain", in: server.b, replacing: nil, thumbnail: nil,
                                           into: try temporaryFolder(), waiting: KeyChangeWait.Policy(pause: { _ in clock.advance(10 * 60) }, now: { clock.now }))
            Issue.record("it went")
        } catch {
            #expect(error.localizedDescription == KeyChangeWait.gaveUpOwn)
        }
    }
}
}
