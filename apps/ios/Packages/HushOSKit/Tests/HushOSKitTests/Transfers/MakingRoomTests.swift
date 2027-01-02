import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/*
 * What waits while the server makes room in this person's own drive (MakingRoom.swift), against the fake drive: an upload in the
 * queue and a copy somebody watches. The waits are played, and what changes meanwhile happens in them.
 */
extension OnFakeDrive {
@Suite struct MakingRoomTests {
    private let looks = KeyChangeElsewhereTests()

    /* No room for the first `times` of what begins at `route` ("uploads", "copy"); counts everything asked there. */
    private func full(_ server: FakeDrive, _ times: Int, at route: String) -> HookLog<[String]> {
        let asked = HookLog<[String]>()
        server.intercept = { method, parts, _ in
            guard method == "POST", parts.last == route else { return nil }
            asked.add(parts)
            return asked.all.count > times ? nil : (503, ["code": "unavailable", "message": "HushOS is making room.", "data": ["retryInSeconds": 60]])
        }
        return asked
    }

    private func look(_ vault: Vault, _ content: URL, in folder: String, again: Bool) async throws -> Vault.QueuedSeal {
        try await vault.sealQueued(fileURL: content, name: "late.txt", mime: "text/plain", in: folder, replacingId: nil, replacingVersionId: nil,
                                   goesOver: { _ in }, thumbnail: nil, into: content.deletingLastPathComponent(), since: nil, again: again)
    }

    /* Fails if a file that only waited is given up, goes twice, or has its picture made at every look. */
    @Test func aQueuedFileGoesOnceThereIsRoom() async throws {
        let server = try FakeDrive(), vault = try await looks.launched(server), content = try looks.file()
        let asked = full(server, 10, at: "uploads"), pictures = Tally()
        for time in 0 ..< 10 {
            #expect(await vault.preview(of: content) { pictures.add(); return nil } == nil)
            guard case .makingRoom(let room) = try await look(vault, content, in: server.b, again: time > 0) else { Issue.record("look \(time) didn't wait"); return }
            #expect(room.wait == 60)
        }
        guard case .sealed = try await look(vault, content, in: server.b, again: true) else { Issue.record("not sealed"); return }
        #expect(asked.all.count == 11 && server.begins.count == 1 && pictures.count == 1)
    }

    /* Fails if a version saved elsewhere while the file waited is replaced. */
    @Test func aVersionSavedDuringTheWaitIsNotReplaced() async throws {
        let server = try FakeDrive(), vault = try await looks.launched(server), content = try looks.file()
        let asked = full(server, 1, at: "uploads")
        func look(_ again: Bool) async throws {
            _ = try await vault.sealQueued(fileURL: content, name: "late.txt", mime: "text/plain", in: server.a, replacingId: server.f, replacingVersionId: server.fVersion,
                                           goesOver: { _ in }, thumbnail: nil, into: content.deletingLastPathComponent(), since: nil, again: again)
        }
        try await look(false)
        _ = try server.locked { try server.savedElsewhere(server.f) }
        await #expect { try await look(true) } throws: { $0.localizedDescription == KeyChangeWait.versionMoved }
        #expect(asked.all.count == 1 && server.begins.isEmpty)
    }

    enum Meanwhile: CaseIterable { case signedOut, trashed, keyChanged, cancelled }

    /* What happened while a queued file waited. Fails if it is offered where it may not go any more, or under the folder's old key. */
    @Test(arguments: [Meanwhile.signedOut, .trashed, .keyChanged]) func aQueuedFileIsLookedAtAnewAfterTheWait(_ meanwhile: Meanwhile) async throws {
        let server = try FakeDrive(), vault = try await looks.launched(server), content = try looks.file()
        _ = try await vault.listChildren(of: server.b)
        let asked = full(server, 1, at: "uploads")
        guard case .makingRoom = try await look(vault, content, in: server.b, again: false) else { Issue.record("didn't wait"); return }
        try happen(meanwhile, server, vault)
        if meanwhile == .keyChanged {
            guard case .sealed = try await look(vault, content, in: server.b, again: true) else { Issue.record("not sealed"); return }
            let node = try #require(server.begins.last?["node"] as? [String: Any])
            #expect(node["parentKeyEpoch"] as? NSNumber == server.nodes[server.b].map { NSNumber(value: $0.keyEpoch) })
        } else {
            await #expect(throws: (any Error).self) { _ = try await look(vault, content, in: server.b, again: true) }
            #expect(asked.all.count == 1)
        }
    }

    private func happen(_ meanwhile: Meanwhile, _ server: FakeDrive, _ vault: Vault) throws {
        switch meanwhile {
        case .signedOut: vault.close()
        case .trashed: server.locked { _ = server.trashed.insert(server.b) }
        case .keyChanged: try server.locked { try server.rekeyHeld(server.b) }
        case .cancelled: withUnsafeCurrentTask { $0?.cancel() }
        }
    }

    /*
     * Two waits of a copy, and another write in the first. Fails if the copy gives up, is made twice, or holds up everything else for as
     * long as it waits (then it never ends); or if whoever watches isn't told that it waits, and that it went on.
     */
    @Test(.timeLimit(.minutes(2))) func aCopyWaitsAndHoldsNothingUp() async throws {
        let server = try FakeDrive(), vault = try await looks.launched(server), made = Set(server.nodes.keys)
        _ = try await vault.listChildren(of: server.b)
        let asked = full(server, 2, at: "copy"), told = HookLog<Bool>(), rests = HookLog<TimeInterval>()
        let g = server.g
        let copied = try await vault.copy(server.g, to: server.a, room: RoomWait(rest: { wait in
            rests.add(wait)
            if rests.all.count == 1 { _ = try await Task.detached { try await vault.rename(g, to: "renamed.txt") }.value }
        }, making: { told.add($0) }))
        #expect(copied.name == "renamed.txt" && copied.node.parentId == server.a)
        #expect(asked.all.count == 3 && rests.all == [60, 60] && told.all == [true, false])
        #expect(Set(server.nodes.keys).subtracting(made) == [copied.id])
    }

    /* Fails if a copy goes on after the session, the folder or the person's wish for it ended in the wait, or under the folder's old key. */
    @Test(arguments: Meanwhile.allCases) func aCopyIsSealedAnewAfterTheWait(_ meanwhile: Meanwhile) async throws {
        let server = try FakeDrive(), vault = try await looks.launched(server), told = HookLog<Bool>()
        _ = try await vault.listChildren(of: server.b)
        let asked = full(server, 1, at: "copy")
        nonisolated(unsafe) let drive = server
        let copying = Task { [self] in
            try await vault.copy(server.f, to: server.b, room: RoomWait(rest: { _ in try happen(meanwhile, drive, vault) }, making: { told.add($0) }))
        }
        if meanwhile == .keyChanged {
            let copied = try await copying.value
            #expect(copied.node.parentKeyEpoch == server.nodes[server.b]?.keyEpoch && copied.node.parentKeyEpoch > 1)
        } else {
            await #expect(throws: (any Error).self) { _ = try await copying.value }
            #expect(asked.all.count == 1)
        }
        #expect(told.all == [true, false])
    }

    /*
     * A folder's first file waits, and it or the other one goes to the Trash meanwhile. Fails if what is gone is copied, if it ends the
     * copy of the rest, or if nobody is told of it; or if the folder is made a second time.
     */
    @Test(arguments: [true, false]) func aFolderGoesOnWithWhatIsStillInIt(itself: Bool) async throws {
        let server = try FakeDrive(sibling: true), vault = try await looks.launched(server), made = Set(server.nodes.keys)
        let asked = full(server, 1, at: "copy"), refuse = server.intercept
        server.intercept = { method, parts, body in
            if method == "POST", parts.last == "copy", server.trashed.contains(parts[parts.count - 2]) { return (409, ["code": "trashed", "message": "This item is in the trash."]) }
            return try refuse?(method, parts, body)
        }
        nonisolated(unsafe) let drive = server
        await #expect(throws: ItemsLeftOut(of: "A", count: 1)) {
            _ = try await vault.copy(server.a, to: server.b, name: "A copy", room: RoomWait(rest: { _ in
                let waiting = asked.all[0][asked.all[0].count - 2]
                drive.locked { _ = drive.trashed.insert((waiting == drive.f) == itself ? drive.f : drive.f2) }
            }))
        }
        let new = server.nodes.values.filter { !made.contains($0.id) }
        #expect(new.filter(\.isFolder).count == 1 && new.count == 2)
    }

    /* Fails if somebody who doesn't wait is kept waiting, or is told of a server in trouble. */
    @Test func withNobodyWaitingItIsSaid() async throws {
        let server = try FakeDrive(), vault = try await looks.launched(server), asked = full(server, 9, at: "copy")
        await #expect { _ = try await vault.copy(server.g, to: server.a) } throws: { $0.localizedDescription == "Making room. Try again in a few minutes." }
        #expect(asked.all.count == 1)
    }

    /* A copy whose answer was lost may be there. Fails if it is sent again once there is room. */
    @Test func aCopyWithoutAnAnswerIsNotSentAgain() async throws {
        let server = try FakeDrive(), vault = try await looks.launched(server), asked = full(server, 1, at: "copy")
        server.afterAnswer = { method, parts in if method == "POST", parts.last == "copy" { throw URLError(.networkConnectionLost) } }
        await #expect(throws: (any Error).self) { _ = try await vault.copy(server.g, to: server.a, room: RoomWait(rest: { _ in })) }
        #expect(asked.all.count == 2)
    }

    /* A date the queue kept. Fails if a clock that was set back makes it wait for days. */
    @Test func aWaitWrittenByAnotherClockIsOver() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        #expect(!MakingRoom.isDue(now + 60, now: now) && MakingRoom.isDue(now, now: now) && MakingRoom.isDue(now + 86_400, now: now))
    }
}
}
