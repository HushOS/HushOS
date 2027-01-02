import Foundation
import HushOSCore
import Testing
@testable import HushOSKit

/* The stored state of a family (FamilyRecords.changeState, Android's FamilyStatesTest). What a state means is the core's, and tested there. */
@Suite struct FamilyStatesTests {
    let user = "0a0a0a0a-0000-4000-8000-000000000001"
    let group = "0b0b0b0b-0000-4000-8000-000000000002"
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("family-states-\(UUID().uuidString)", isDirectory: true)
    var records: FamilyRecords { FamilyRecords(folder: folder, activity: .expired) }
    let row = StoredFamily(envelope: "sealed", folders: ["photos", "files"], keys: [KeptArea(workspaceId: "files", keyVersion: 7, envelope: "key")])
    private var file: URL { folder.appendingPathComponent("\(user)_\(group).state") }

    @Test func aRowIsThereForTheNextLaunchWithItsFamilyListed() throws {
        #expect(try records.state(userId: user, groupId: group) == nil)
        try records.changeState(userId: user, groupId: group) { _ in row }
        #expect(try records.state(userId: user, groupId: group) == row)
        // No member list record beside it: a family whose cleanup was interrupted is still found, and isn't one that opens.
        #expect(records.stateGroups(userId: user.uppercased()) == [group])
        #expect(records.groups(userId: user) == [])
        // Closed on a locked phone: no state in it, the folders still named.
        let closed = StoredFamily(envelope: nil, folders: row.folders, keys: [])
        try records.changeState(userId: user, groupId: group) { _ in closed }
        #expect(try records.state(userId: user, groupId: group) == closed)
        try records.deleteState(userId: user, groupId: group)
        #expect(records.stateGroups(userId: user) == [])
        try records.deleteState(userId: user, groupId: group)
    }

    /* A record deleted with its family leaves the state: it says the cleanup isn't done. */
    @Test func deletingTheRecordLeavesTheState() throws {
        try records.changeState(userId: user, groupId: group) { _ in row }
        records.delete(userId: user, groupId: group)
        #expect(try records.state(userId: user, groupId: group) == row)
    }

    @Test func aRowThatCantBeReadIsNoAnswerAndADamagedOneShowsNothing() throws {
        try records.changeState(userId: user, groupId: group) { _ in row }
        try Data("{\"envelope\":\"sealed\"".utf8).write(to: file)
        #expect(try records.state(userId: user, groupId: group) == StoredFamily(envelope: nil, folders: [], keys: []))
        try FileManager.default.removeItem(at: file)
        try FileManager.default.createDirectory(at: file, withIntermediateDirectories: false)
        #expect(throws: (any Error).self) { try records.state(userId: user, groupId: group) }
        #expect(throws: (any Error).self) { try records.changeState(userId: user, groupId: group) { _ in Issue.record("changed unread"); return row } }
    }

    @Test func aChangeThatIsRefusedOrNotWrittenIsHeardAndLeavesTheRow() throws {
        try records.changeState(userId: user, groupId: group) { _ in row }
        struct Refused: Error {}
        #expect(throws: Refused.self) { try records.changeState(userId: user, groupId: group) { _ in throw Refused() } }
        #expect(try records.changeState(userId: user, groupId: group) { _ in nil } == row)
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: folder.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: folder.path) }
        #expect(throws: (any Error).self) { try records.changeState(userId: user, groupId: group) { _ in StoredFamily(envelope: nil, folders: [], keys: []) } }
        #expect(throws: (any Error).self) { try records.deleteState(userId: user, groupId: group) }
        #expect(try records.state(userId: user, groupId: group) == row)
    }

    /* A sync resumed after the sign-out: the folder is the next session's by then. */
    @Test func anEndedSessionWritesAndDeletesNothing() throws {
        let account = CopyEpoch()
        let old = records.bound(to: TemporaryCopies.session(account))
        try old.changeState(userId: user, groupId: group) { _ in row }
        TemporaryCopies.endAccount(account)
        #expect(throws: (any Error).self) { try old.changeState(userId: user, groupId: group) { _ in StoredFamily(envelope: nil, folders: [], keys: []) } }
        #expect(throws: (any Error).self) { try old.deleteState(userId: user, groupId: group) }
        // A kept call's store is the same one: said as the end, never as a phone with no room.
        #expect(throws: SessionOver.self) { try old.outboxNoteOperation(userId: user, groupId: group, outboxId: user, "member") }
        #expect(try records.state(userId: user, groupId: group) == row)
    }

    /* The app and an extension, or a leave beside a check: none of the changes is lost. */
    @Test func changesAtOnceAreAllKept() async throws {
        let (records, user, group) = (records, user, group)
        await withTaskGroup(of: Void.self) { tasks in
            for at in 0..<40 {
                tasks.addTask {
                    // The lock is tried once here (`.expired`), as in an extension out of time: said, and tried again.
                    while (try? records.changeState(userId: user, groupId: group) { StoredFamily(envelope: nil, folders: ($0?.folders ?? []) + ["\(at)"], keys: []) }) == nil {
                        try? await Task.sleep(for: .milliseconds(1))
                    }
                }
            }
        }
        #expect(try Set(records.state(userId: user, groupId: group)?.folders ?? []) == Set((0..<40).map(String.init)))
    }
}
