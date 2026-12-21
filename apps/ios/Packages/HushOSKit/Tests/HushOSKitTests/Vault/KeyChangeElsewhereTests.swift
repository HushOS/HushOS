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

    /* What the queue's look at one file of its own came to (`Vault.sealQueued`); nil when it sealed it. */
    func look(_ vault: Vault, _ content: URL, in folder: String, replacing: String? = nil, since: Date?, now: Date) async throws -> Date? {
        switch try await vault.sealQueued(fileURL: content, name: "late.txt", mime: "text/plain", in: folder, replacingId: replacing, thumbnail: nil,
                                          into: content.deletingLastPathComponent(), since: since, now: { now }) {
        case .sealed: nil
        case .waits(let since): since
        }
    }

    /*
     * The queue looks at a file a key change holds: it comes back at once as waiting, its copy where it was, and the next file
     * goes meanwhile. Looked at again after the change landed, with the time it began waiting, it goes under the folder's new
     * key, begun once. Fails if the pass waits inside for it, loses its copy, or seals it under the key from before.
     */
    @Test func aQueuedFileHeldByAKeyChangeWaitsForALaterPassAndHoldsUpNothing() async throws {
        let server = try FakeDrive()
        let vault = try await RotationTests().readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.b)
        refusingOnce(server)
        let content = try file()
        let start = Date(timeIntervalSince1970: 1_000_000)
        let since = try await look(vault, content, in: server.b, since: nil, now: start)
        #expect(since == start)
        #expect(try FileManager.default.contentsOfDirectory(atPath: content.deletingLastPathComponent().path) == ["late.txt"])
        #expect(try Data(contentsOf: content) == Data("marker-late".utf8))
        #expect(try await look(vault, try file(), in: server.a, since: nil, now: start) == nil)

        try server.locked { try server.rekeyHeld(server.b) }
        let began = server.begins.count
        #expect(try await look(vault, content, in: server.b, since: since, now: start.addingTimeInterval(60)) == nil)
        #expect(server.begins.count == began + 1)
        let node = try #require(server.begins.last?["node"] as? [String: Any])
        #expect((node["parentKeyEpoch"] as? NSNumber)?.uint64Value == server.nodes[server.b]?.keyEpoch)
    }

    /* A new version held the same way goes under the file's new key. Fails if it is begun again under the key it had. */
    @Test func aQueuedNewVersionHeldByAKeyChangeGoesUnderTheNewKey() async throws {
        let server = try FakeDrive()
        let vault = try await RotationTests().readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        _ = try await vault.listChildren(of: server.a)
        refusingOnce(server)
        let content = try file()
        let start = Date(timeIntervalSince1970: 1_000_000)
        let since = try await look(vault, content, in: server.a, replacing: server.f, since: nil, now: start)
        #expect(since == start)
        try server.locked { try server.rekeyHeld(server.f) }
        #expect(try await look(vault, content, in: server.a, replacing: server.f, since: since, now: start.addingTimeInterval(60)) == nil)
        let node = try #require(server.begins.last?["node"] as? [String: Any])
        #expect(node["id"] as? String == server.f && (node["keyEpoch"] as? NSNumber)?.uint64Value == server.nodes[server.f]?.keyEpoch)
    }

    /*
     * The half hour runs from the first refusal, over every pass: just before it, it still waits, and says when it began, not
     * when it was looked at; at it, it gives up, its copy kept for Retry. Fails if each pass starts the half hour again.
     */
    @Test func aQueuedFileGivesUpHalfAnHourAfterItsFirstRefusal() async throws {
        let server = try FakeDrive()
        let vault = try await RotationTests().readyVault(server)
        _ = try await vault.listChildren(of: server.root)
        server.intercept = { method, parts, _ in method == "POST" && parts.last == "uploads" ? (409, ["code": "rotating", "message": "Later."]) : nil }
        let content = try file()
        let start = Date(timeIntervalSince1970: 1_000_000)
        #expect(try await look(vault, content, in: server.b, since: start, now: start.addingTimeInterval(1799)) == start)
        do {
            _ = try await look(vault, content, in: server.b, since: start, now: start.addingTimeInterval(1800))
            Issue.record("it still waits")
        } catch {
            #expect(error.localizedDescription == KeyChangeWait.gaveUpOwn)
        }
        #expect(FileManager.default.fileExists(atPath: content.path))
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
