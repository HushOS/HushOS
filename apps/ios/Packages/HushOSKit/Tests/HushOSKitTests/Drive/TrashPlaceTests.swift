import Foundation
import Testing
@testable import HushOSKit

/*
 * How a run in the Trash goes (restore many, delete many, Delete All) and what is said, for My files and the family folders
 * alike: what is asked for, in what order, when it stops and what is counted as gone. Delete forever can't be undone, so
 * "gone" is only ever what a request that answered took.
 */
@MainActor
@Suite struct TrashPlaceTests {
    private func opened(_ id: String, folder: Bool = false, trashed: Bool = true, at: String = "2026-12-01T10:00:00.000Z") -> Opened {
        let node = NodeView(id: id, workspaceId: "ws", parentId: "top", kind: folder ? "folder" : "file", keyEpoch: 1, parentKeyEpoch: 1, keyEnvelope: "",
                            metadataVersion: 1, metadataEnvelope: "", currentVersion: nil, trashedAt: trashed ? at : nil, changeSeq: 1, createdAt: nil, updatedAt: nil)
        return Opened(node: node, metadata: NodeMetadata(name: id, mime: nil, size: 3, modified: nil, attributes: [:]), nodeKey: nil)
    }

    private func row(_ id: String, folder: Bool = false, in above: [Opened] = [], mayDelete: Bool = true) -> TrashRow {
        TrashRow(item: opened(id, folder: folder), parentTrashed: above.contains { $0.node.trashedAt != nil }, above: above + [opened("top", folder: true, trashed: false)],
                 mayDelete: mayDelete)
    }

    private var trips: TrashRow { row("Trips", folder: true) }
    private var beach: TrashRow { row("beach", in: [opened("Trips", folder: true)]) }
    private var loose: TrashRow { row("loose") }

    /* What each request was asked for, answered by `answer`. */
    @MainActor private final class Sent {
        var asked: [String] = []
        var answer: (TrashRow) -> TrashRuns.Sent = { _ in .done }
        func purge(_ row: TrashRow) -> TrashRuns.Sent { asked.append(row.id); return answer(row) }
        func restore(_ row: TrashRow, _ toTop: Bool) -> TrashRuns.Sent { asked.append(toTop ? "\(row.id) to top" : row.id); return answer(row) }
    }

    @Test func aFolderComesBackBeforeWhatWasInIt() async {
        let sent = Sent()
        let run = await TrashRuns.restore([beach, loose, trips], send: { sent.restore($0, $1) })
        #expect(sent.asked == ["loose", "Trips", "beach"])
        #expect(run.moved.isEmpty && run.failed.isEmpty && run.back.count == 3)
    }

    /* Its folder not picked, or picked and refused: the top of its place, never sent home to a folder still in the Trash. */
    @Test func anItemWhoseFolderStaysGoesToTheTop() async {
        let alone = Sent()
        #expect(await TrashRuns.restore([beach], send: { alone.restore($0, $1) }).moved.map(\.id) == ["beach"])
        #expect(alone.asked == ["beach to top"])

        let sent = Sent()
        sent.answer = { $0.id == "Trips" ? .failed("Refused.") : .done }
        let run = await TrashRuns.restore([beach, trips], send: { sent.restore($0, $1) })
        #expect(sent.asked == ["Trips", "beach to top"])
        #expect(run.failed.map(\.row.id) == ["Trips"] && run.failed.map(\.reason) == ["Refused."])
        #expect(run.back.map(\.id) == ["beach"])
    }

    /*
     * The server says the row's folder is in the Trash, and the folder held here is from before it was. Fails if the row is
     * sent back in place, which the sheet didn't offer and the server refuses; with its folder back in the same run it goes home.
     */
    @Test(.timeLimit(.minutes(10))) func theServersWordThatItsFolderIsTrashedCountsOverAnOlderFolder() async {
        let stale = TrashRow(item: opened("beach"), parentTrashed: true, above: [opened("Trips", folder: true, trashed: false), opened("top", folder: true, trashed: false)])
        let alone = Sent()
        #expect(await TrashRuns.restore([stale], send: { alone.restore($0, $1) }).moved.map(\.id) == ["beach"])
        #expect(alone.asked == ["beach to top"])
        let both = Sent()
        #expect(await TrashRuns.restore([stale, trips], send: { both.restore($0, $1) }).moved.isEmpty)
        #expect(both.asked == ["Trips", "beach"])
    }

    @Test func aDeletedFolderTakesItsRowsAndIsAskedForOnce() async {
        let sent = Sent()
        var landed: [Set<String>] = []
        let run = await TrashRuns.purge([beach, trips, loose], send: { sent.purge($0) }, landed: { landed.append($0) })
        #expect(sent.asked == ["Trips", "loose"])
        #expect(run.gone == ["Trips", "beach", "loose"])
        #expect(landed == [["Trips", "beach"], ["loose"]])
    }

    /* Counted as still there with everything in it. Fails if "gone" counts what was asked for. */
    @Test func aFolderThatIsntDeletedKeepsItsRows() async {
        let sent = Sent()
        sent.answer = { $0.id == "Trips" ? .failed("Refused.") : .done }
        let list = TrashList(rows: [beach, trips, loose])
        let run = await TrashRuns.purge(list.rows, send: { sent.purge($0) })
        #expect(run.gone == ["loose"] && run.reason == "Refused.")
        #expect(TrashWords.emptied(EmptyTrashPlan(list, refused: { _ in nil }), gone: run.gone) == "2 of 3 items couldn’t be deleted. Try again.")
    }

    /* The session ended or the family is gone: nothing more is sent, so nothing of the next account's or family's is touched. */
    @Test func aRunStopsWhenWhatItWasForIsOver() async {
        let rows = [row("a"), row("b"), row("c")]
        let deletes = Sent()
        deletes.answer = { $0.id == "b" ? .stopped : .done }
        let run = await TrashRuns.purge(rows, send: { deletes.purge($0) })
        #expect(deletes.asked == ["a", "b"] && run.stopped && run.gone == ["a"])
        let restores = Sent()
        restores.answer = { $0.id == "b" ? .stopped : .done }
        let back = await TrashRuns.restore(rows, send: { restores.restore($0, $1) })
        #expect(restores.asked == ["a", "b"] && back.stopped && back.back.map(\.id) == ["a"])
    }

    /* Without a network every request would fail the same way: the rest aren't sent, and say so. */
    @Test func withoutANetworkTheRestArentSent() async {
        let rows = [row("a"), row("b"), row("c")]
        let sent = Sent()
        sent.answer = { $0.id == "a" ? .done : .offline("No network.") }
        let back = await TrashRuns.restore(rows, send: { sent.restore($0, $1) })
        #expect(sent.asked == ["a", "b"])
        #expect(back.failed.map(\.row.id) == ["b", "c"] && back.failed.allSatisfy { $0.reason == "No network." })
    }

    /* Rows in folders this phone can't change are never among what goes, and are said to stay. */
    @Test func deleteAllLeavesWhatThisPhoneCantChange() {
        let list = TrashList(rows: [loose, row("kept"), trips])
        let plan = EmptyTrashPlan(list, refused: { $0.id == "kept" ? .keysChanged : nil })
        #expect(plan.going.map(\.id) == ["loose", "Trips"])
        #expect(TrashWords.emptyTitle(plan, in: .family("g")) == "Delete 2 items forever?")
        #expect(TrashWords.emptying(plan, in: .family("g")) ==
            "Everything inside the folders goes too, for everyone in the family. They can’t be restored after this. 1 item in folders this phone can’t change stays.")
        #expect(TrashWords.stays(plan) ==
            "Items in folders this phone can’t change stay until they’re deleted from a device that can, or after 30 days. If a folder’s keys changed, open it to check again.")
        #expect(TrashWords.emptied(plan, gone: ["loose", "Trips"]) == "1 item in folders this phone can’t change is still there.")
    }

    /*
     * What others added or changed: restored by anyone, deleted by a manager alone. Fails if Empty Trash is offered over it, if
     * it is among what is deleted, or if deleting several says nothing of what stays.
     */
    @Test func whatOthersAddedIsRestoredButNotDeleted() {
        let theirs = row("theirs", mayDelete: false)
        let plan = EmptyTrashPlan(TrashList(rows: [loose, theirs, row("kept", mayDelete: false)]), refused: { $0.id == "kept" ? .readOnly : nil })
        #expect(plan.changeable.map(\.id) == ["loose", "theirs"] && plan.going.map(\.id) == ["loose"])
        #expect(plan.stays == 1 && plan.others == 1)
        #expect(!TrashWords.empties(plan, in: .family("g")))
        #expect(TrashWords.stays(plan)?.hasSuffix("Only a family manager can delete what others added or changed.") == true)
        #expect(TrashWords.delete(picked: [loose, theirs], in: .family("g")) ==
            "It goes for everyone in the family. It can’t be restored after this. 1 item others added or changed stays.")
        #expect(TrashWords.emptied(plan, gone: ["loose"]) != "Trash emptied")
        // All of it theirs: emptied as before.
        #expect(TrashWords.empties(EmptyTrashPlan(TrashList(rows: [loose]), refused: { _ in nil }), in: .family("g")))
    }

    /* A folder that didn't open: never "all", never "Trash emptied", and never an empty Trash. */
    @Test func aFolderThatDidntOpenIsNeverCalledEmpty() {
        let read = TrashList.joined([TrashList(unopened: true), TrashList(rows: [loose, trips])])
        let plan = EmptyTrashPlan(read, refused: { _ in nil })
        #expect(TrashWords.emptyTitle(plan, in: .family("g")) == "Delete 2 items forever?")
        #expect(TrashWords.emptying(plan, in: .family("g")).hasSuffix("Anything in the Trash of family folders this phone couldn’t open stays too."))
        #expect(TrashWords.emptied(plan, gone: ["loose", "Trips"]) == "Anything in the Trash of family folders this phone couldn’t open is still there.")
        #expect(TrashWords.stays(EmptyTrashPlan(TrashList(unopened: true), refused: { _ in nil })) ==
            "Some family folders couldn’t be opened on this phone, so their Trash isn’t shown here.")
        let whole = EmptyTrashPlan(TrashList(rows: [loose, trips]), refused: { _ in nil })
        #expect(TrashWords.emptyTitle(whole, in: .family("g")) == "Delete all 2 items forever?")
        #expect(TrashWords.emptied(whole, gone: ["loose", "Trips"]) == "Trash emptied")
        #expect(TrashWords.stays(whole) == nil)
    }

    /*
     * My files' Trash is emptied by the server whole, so what didn't open here is counted, is deleted even when it is all there is, and is said to go.
     * Fails if a damaged item moved to the Trash can't be deleted from this phone, or goes without a word. A family's stays, and alone offers nothing.
     */
    @Test func myFilesTrashDeletesWhatDidntOpen() {
        let one = UnreadTrash(id: "x", above: []), two = UnreadTrash(id: "y", above: [])
        func plan(_ list: TrashList) -> EmptyTrashPlan { EmptyTrashPlan(list, refused: { _ in nil }) }
        let only = plan(TrashList(unread: [one]))
        #expect(TrashWords.empties(only, in: .mine) && !TrashWords.empties(only, in: .family("g")) && !TrashWords.empties(plan(TrashList()), in: .mine))
        #expect(TrashWords.emptyTitle(only, in: .mine) == "Delete this item forever?")
        #expect(TrashWords.emptying(only, in: .mine) == "1 item this phone couldn’t open is deleted for good. This can’t be undone.")
        let both = plan(TrashList(unread: [one, two]))
        #expect(TrashWords.emptyTitle(both, in: .mine) == "Delete all 2 items forever?")
        #expect(TrashWords.emptying(both, in: .mine) == "2 items this phone couldn’t open are deleted for good. This can’t be undone.")

        let mixed = TrashList(rows: [loose, trips, TrashRow(item: opened("beach"), parentTrashed: true, above: [opened("Trips", folder: true)])], unread: [one, two])
        #expect(mixed.count == 4)
        #expect(TrashWords.emptyTitle(plan(mixed), in: .mine) == "Delete all 5 items forever?")
        #expect(TrashWords.emptying(plan(mixed), in: .mine) == "Everything inside the folders goes too. 2 items this phone couldn’t open go too. This can’t be undone.")
        #expect(TrashWords.emptying(plan(TrashList(rows: [loose], unread: [one])), in: .mine) == "1 item this phone couldn’t open goes too. This can’t be undone.")
        #expect(TrashWords.emptying(plan(TrashList(rows: [loose])), in: .mine) == "It can’t be restored after this.")
    }

    /*
     * Single rows that didn't open, in folders that did: one inside a folder that goes is deleted with it and one on its own
     * stays. Fails if the confirm or the result says any of it stays when the server deletes it, or calls the Trash empty.
     */
    @Test func aRowThatDidntOpenGoesWithItsFolderOrStays() {
        let inside = UnreadTrash(id: "x", above: ["Trips", "top"]), alone = UnreadTrash(id: "y", above: ["top"])
        let list = TrashList(rows: [loose, trips], unread: [inside, alone])
        let plan = EmptyTrashPlan(list, refused: { _ in nil })
        #expect(TrashWords.emptyTitle(plan, in: .family("g")) == "Delete 2 items forever?")
        #expect(TrashWords.emptying(plan, in: .family("g")) ==
            "Everything inside the folders goes too, for everyone in the family. They can’t be restored after this. 1 item this phone couldn’t open goes with its folder. 1 item this phone couldn’t open stays.")
        #expect(TrashWords.emptied(plan, gone: ["loose", "Trips"]) == "1 item this phone couldn’t open is still there.")
        #expect(TrashWords.emptied(plan, gone: ["loose"]) == "1 of 2 items couldn’t be deleted. Try again. 2 items this phone couldn’t open are still there.")
        let gone = EmptyTrashPlan(TrashList(rows: [trips], unread: [inside]), refused: { _ in nil })
        #expect(!TrashWords.emptying(gone, in: .family("g")).contains("stay"))
        #expect(TrashWords.emptied(gone, gone: ["Trips"]) == "Trash emptied")
        #expect(TrashWords.stays(gone) == "1 item couldn’t be opened on this phone, so it isn’t shown here.")
        // Its folder kept (this phone can't change it): it stays with it.
        let kept = EmptyTrashPlan(list, refused: { $0.id == "Trips" ? .readOnly : nil })
        #expect(TrashWords.emptying(kept, in: .family("g")).contains("2 items this phone couldn’t open stay."))
        #expect(!TrashList(unread: [alone]).isEmpty && !TrashList(unopened: true).isEmpty && TrashList().isEmpty)
    }

    /* Several folders' Trash as one list by when each went in, not folder by folder. */
    @Test func foldersAreListedTogetherNewestFirst() {
        func at(_ id: String, _ time: String) -> TrashRow { TrashRow(item: opened(id, at: time), parentTrashed: false) }
        let list = TrashList.joined([TrashList(rows: [at("a", "2026-12-03T00:00:00Z"), at("c", "2026-12-01T00:00:00Z")]), TrashList(rows: [at("b", "2026-12-02T00:00:00Z")])])
        #expect(list.rows.map(\.id) == ["a", "b", "c"])
    }

    /* Only the family's says it goes for everyone; My files' words name no family. */
    @Test func deletingSaysForWhom() {
        for rows in [[loose], [loose, beach], [trips], [trips, loose]] {
            #expect(TrashWords.delete(rows, in: .family("g")).contains("for everyone in the family"))
            #expect(!TrashWords.delete(rows, in: .mine).contains("family"))
        }
        #expect(TrashWords.restored(3, movedTo: ["Family"]) == "3 items restored. One went back to Family: its folder is still in the Trash.")
        #expect(TrashWords.restored(3, movedTo: ["Family", "Photos"]) == "3 items restored. 2 went back to their family folders: their folders are still in the Trash.")
    }
}
