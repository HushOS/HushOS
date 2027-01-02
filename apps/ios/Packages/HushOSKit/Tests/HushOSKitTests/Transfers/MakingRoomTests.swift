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
    private func full(_ server: FakeDrive, _ times: Int, at route: String, seconds: Int = 60) -> HookLog<[String]> {
        let asked = HookLog<[String]>()
        server.intercept = { method, parts, _ in
            guard method == "POST", parts.last == route else { return nil }
            asked.add(parts)
            return asked.all.count > times ? nil : (503, ["code": "unavailable", "message": "HushOS is making room.", "data": ["retryInSeconds": seconds]])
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
            #expect(await QueuedFile.preview(of: content) { pictures.add(); return Data([7]) } == Data([7]))
            guard case .makingRoom(let room) = try await look(vault, content, in: server.b, again: time > 0) else { Issue.record("look \(time) didn't wait"); return }
            #expect(room.wait == 60)
        }
        guard case .sealed = try await look(vault, content, in: server.b, again: true) else { Issue.record("not sealed"); return }
        #expect(asked.all.count == 11 && server.begins.count == 1 && pictures.count == 1)
        // What only the looks needed doesn't stay with the sealed parts.
        let left = try FileManager.default.contentsOfDirectory(atPath: content.deletingLastPathComponent().path)
        #expect(!left.contains { $0.hasSuffix(".preview") })
    }

    /* Fails if a file without a picture, a video that takes half a minute to say so, is tried again at every look. */
    @Test func aFileWithoutAPictureIsTriedOnce() async throws {
        let content = try looks.file(), pictures = Tally()
        for _ in 0 ..< 3 { #expect(await QueuedFile.preview(of: content) { pictures.add(); return nil } == nil) }
        #expect(pictures.count == 1)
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
        try await happen(meanwhile, server, vault)
        if meanwhile == .keyChanged {
            guard case .sealed = try await look(vault, content, in: server.b, again: true) else { Issue.record("not sealed"); return }
            let node = try #require(server.begins.last?["node"] as? [String: Any])
            #expect(node["parentKeyEpoch"] as? NSNumber == server.nodes[server.b].map { NSNumber(value: $0.keyEpoch) })
        } else {
            await #expect(throws: (any Error).self) { _ = try await look(vault, content, in: server.b, again: true) }
            #expect(asked.all.count == 1)
        }
    }

    private func happen(_ meanwhile: Meanwhile, _ server: FakeDrive, _ vault: Vault) async throws {
        switch meanwhile {
        case .signedOut: vault.close()
        case .trashed: server.locked { _ = server.trashed.insert(server.b) }
        case .keyChanged: try server.locked { try server.rekeyHeld(server.b) }
        case .cancelled:
            // As Cancel on its row does.
            let pause = RoomPause()
            pause.end()
            try await pause.rest(60)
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
        #expect(asked.all.count == 3 && rests.all == [60, 60] && told.all == [true, true, false])
        #expect(Set(server.nodes.keys).subtracting(made) == [copied.id])
    }

    /* Fails if a copy goes on after the session, the folder or the person's wish for it ended in the wait, or under the folder's old key. */
    @Test(arguments: Meanwhile.allCases) func aCopyIsSealedAnewAfterTheWait(_ meanwhile: Meanwhile) async throws {
        let server = try FakeDrive(), vault = try await looks.launched(server), told = HookLog<Bool>()
        _ = try await vault.listChildren(of: server.b)
        let asked = full(server, 1, at: "copy")
        let drive = server
        let copying = Task { [self] in
            try await vault.copy(server.f, to: server.b, room: RoomWait(rest: { _ in try await happen(meanwhile, drive, vault) }, making: { told.add($0) }))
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
     * Cancel, pressed while the folders are looked at after the pause. Fails if that is only heard at the next pause: the file goes, and
     * the folder's other one after it.
     */
    @Test func cancelDuringTheLookSendsNothingMore() async throws {
        let server = try FakeDrive(sibling: true), vault = try await looks.launched(server)
        let asked = full(server, 1, at: "copy", seconds: 1), pause = RoomPause(), refuse = server.intercept
        server.intercept = { method, parts, body in
            if method == "GET", parts.last == "children", asked.all.count == 1 { pause.end() }
            return try refuse?(method, parts, body)
        }
        await #expect(throws: CancellationError.self) { _ = try await vault.copy(server.a, to: server.b, name: "A copy", room: RoomWait(pause)) }
        #expect(pause.isOver && asked.all.count == 1)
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
        let drive = server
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
        _ = try await vault.listChildren(of: server.b)
        await #expect { _ = try await vault.copy(server.g, to: server.a) } throws: { $0.localizedDescription == "Making room. Try again in a few minutes." }
        #expect(asked.all.count == 1)
    }

    /* A copy whose answer was lost may be there. Fails if it is sent again once there is room. */
    @Test func aCopyWithoutAnAnswerIsNotSentAgain() async throws {
        let server = try FakeDrive(), vault = try await looks.launched(server), asked = full(server, 1, at: "copy")
        _ = try await vault.listChildren(of: server.b)
        server.afterAnswer = { method, parts in if method == "POST", parts.last == "copy" { throw URLError(.networkConnectionLost) } }
        await #expect(throws: (any Error).self) { _ = try await vault.copy(server.g, to: server.a, room: RoomWait(rest: { _ in })) }
        #expect(asked.all.count == 2)
    }

    /*
     * When the next pass comes. Fails if a file that became due while the pass was busy with others waits until the app is opened again, or
     * if one that can't go (no network, locked) has a pass begin every second.
     */
    @Test func aFileDueDuringThePassIsLookedAtAgain() {
        let began = Date(timeIntervalSince1970: 1_000_000), now = began + 90
        #expect(MakingRoom.pause(until: [began + 60, began + 600], began: began, now: now) == 1)
        #expect(MakingRoom.pause(until: [now + 20], began: began, now: now) == 20 && MakingRoom.pause(until: [now + 600], began: began, now: now) == 60)
        #expect(MakingRoom.pause(until: [began, .distantPast], began: began, now: now) == nil)
    }

    /* A date the queue kept. Fails if a clock that was set back makes it wait for days. */
    @Test func aWaitWrittenByAnotherClockIsOver() {
        let now = Date(timeIntervalSince1970: 1_000_000)
        #expect(!MakingRoom.isDue(now + 60, now: now) && MakingRoom.isDue(now, now: now) && MakingRoom.isDue(now + 86_400, now: now))
    }
}
}

extension OnFakeDrive {
/* A file on its way into another drive, which is readable on this phone for as long as it waits. */
@Suite(.serialized) struct MakingRoomAcrossTests {
    private static var full: (Int, [String: Any]) { (503, ["code": "unavailable", "message": "HushOS is making room.", "data": ["retryInSeconds": 60]]) }

    /* The readable files of a copy or a move that are on the phone. */
    private static func readable() -> [String] {
        ((try? FileManager.default.contentsOfDirectory(atPath: AppGroup.temporary.path)) ?? []).filter { $0.hasPrefix("move-") || $0.hasPrefix("copy-") }
    }

    /* Every read of the photo's content. */
    private static func reads(_ family: FamilyFixture, _ server: FamilyServer) throws -> HookLog<String> {
        let reads = HookLog<String>(), content = "/" + (try #require(family.photo.currentVersion).id)
        server.lock.withLock { server.everything = { method, path in
            if method == "GET", path == content { reads.add(path) }
            return nil
        } }
        return reads
    }

    /* Fails if the photo is fetched again for every look, moved twice, or is still where it was. */
    @Test func aMoveGoesOnceThereIsRoom() async throws {
        try await DamagedItemTests().docs { family, server, vault in
            let reads = try Self.reads(family, server), before = HookLog<Int>()
            server.beginAnswers = [Self.full, Self.full]
            let moved = try await vault.relocate(family.photo.id, to: family.personalRoot.id, room: RoomWait(rest: { _ in before.add(reads.all.count) }))
            #expect(moved.across && moved.item?.name == "Beach.jpg" && server.allBegins.count == 1 && server.node(family.photo.id) == nil)
            #expect(before.all.count == 2 && before.all[0] > 0 && reads.all.count == before.all[0])
            #expect(Self.readable().isEmpty)
        }
    }

    enum Meanwhile: CaseIterable { case changed, trashed, signedOut, givenUp }

    /*
     * What happened while it waited. Fails if the photo goes from where it was all the same, if a sign-out or a Cancel is only heard
     * minutes later (the test runs out of time), or if the readable file stays.
     */
    @Test(.timeLimit(.minutes(1)), arguments: Meanwhile.allCases) func aWaitingMoveLeavesThePhoto(_ meanwhile: Meanwhile) async throws {
        try await DamagedItemTests().docs { family, server, vault in
            server.beginAnswers = [Self.full]
            let pause = RoomPause(), had = HookLog<Int>(), photo = try #require(server.node(family.photo.id))
            await #expect(throws: (any Error).self) {
                _ = try await vault.relocate(family.photo.id, to: family.personalRoot.id, room: RoomWait(rest: { _ in
                    had.add(Self.readable().count)
                    switch meanwhile {
                    case .changed: return server.put(photo.with())
                    case .trashed: return server.put(photo.with(trashedAt: .some("2027-01-02T10:00:00.000Z")))
                    case .signedOut: vault.close()
                    case .givenUp: pause.end()
                    }
                    try await pause.rest(600)
                }))
            }
            #expect(had.all == [1] && Self.readable().isEmpty)
            #expect(server.allBegins.isEmpty && server.node(family.photo.id) != nil)
        }
    }

    /* Nobody waits. Fails if the walk goes on through the rest of the folder, or if it is said that a file was damaged. */
    @Test func aFolderThatNobodyWaitsForSaysWhy() async throws {
        try await DamagedItemTests().docs { family, server, vault in
            server.beginAnswers = [Self.full]
            await #expect(throws: MakingRoom.self) { _ = try await vault.relocate(family.docs.id, to: family.personalRoot.id) }
            #expect(server.node(family.photo.id) != nil && server.node(family.docs.id)?.trashedAt == nil)
        }
    }

    enum InTheWait: CaseIterable { case nothing, proven, ended }

    /* What the server says of a file shared by itself. */
    private static func received(_ node: NodeView) throws -> [String: Any] {
        let node = try JSONSerialization.jsonObject(with: JSONEncoder().encode(node))
        return ["shares": [["id": "share-1", "workspaceId": (node as? [String: Any])?["workspaceId"] as? String ?? "", "role": "editor", "keyEpoch": 1, "shareEnvelope": "",
                            "createdAt": "", "granterId": "eve", "node": node] as [String: Any]],
                "people": [["id": "eve", "name": "Eve", "email": "eve@example.com", "encryptionPublicKey": ""]]]
    }

    /*
     * A file somebody shared, copied into one's own. Fails if it is given up, fetched again for the second look, or copied twice; or if it
     * still goes, or waits on for good, once its folder is proven a family's in the wait, or once it isn't shared any more (or is in the
     * other's Trash): its bytes are here from before.
     */
    @Test(.timeLimit(.minutes(1)), arguments: InTheWait.allCases) func aCopyFromAShareGoesOnceThereIsRoom(_ meanwhile: InTheWait) async throws {
        let family = try FamilyFixture()
        let server = family.server(chain: [family.r1, family.r2], pin: try family.pin(through: [family.r1, family.r2]))
        let phone = try await family.phone(server)
        defer { phone.done() }
        let (vault, sync, summary) = (phone.vault, phone.sync, family.summary)
        let photo = try await FamilyWriteTests().photoAsShare(family, server, vault)
        _ = try await vault.children(of: family.personalRoot.id)
        let reads = try Self.reads(family, server), before = HookLog<Int>(), ended = Tally()
        nonisolated(unsafe) let share = try Self.received(photo.node)
        let content = server.lock.withLock { server.everything }
        server.lock.withLock { server.everything = { method, path in
            path == "/api/drive/shares/received" ? (200, ended.count > 0 ? ["shares": [], "people": []] : share) : content?(method, path)
        } }
        _ = try await vault.mountShares()
        let itself = await vault.sharedItself(photo.ref)
        try #require(itself)
        server.beginAnswers = [Self.full]
        func copy() async throws {
            _ = try await vault.copyAcross(photo.id, to: family.personalRoot.id, room: RoomWait(rest: { _ in
                before.add(reads.all.count)
                switch meanwhile {
                case .nothing: break
                case .proven: _ = await sync.sync(summary)
                case .ended: ended.add()
                }
            }))
        }
        if meanwhile != .nothing { await #expect(throws: (any Error).self) { try await copy() } } else { try await copy() }
        #expect(before.all.count == 1 && before.all[0] > 0 && reads.all.count == before.all[0])
        #expect(server.allBegins.count == (meanwhile == .nothing ? 1 : 0) && Self.readable().isEmpty)
    }
}
}
