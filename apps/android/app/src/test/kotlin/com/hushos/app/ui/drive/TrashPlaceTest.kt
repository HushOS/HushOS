package com.hushos.app.ui.drive

import com.hushos.app.data.drive.StorageBreakdown
import com.hushos.app.data.drive.TrashShown
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.TrashItem
import com.hushos.app.data.vault.TrashList
import com.hushos.app.data.vault.UnreadTrash
import com.hushos.core.NodeMetadata
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * How a run in the Trash goes (restore many, delete many, Empty Trash) and what is said, for My files and the family folders
 * alike: what is asked for, in what order, when it stops and what is counted as gone. Delete forever can't be undone, so
 * "gone" is only ever what a request that answered took. iOS's TrashPlaceTests are the same cases.
 */
class TrashPlaceTest {
    private val family = TrashPlace.Family("g")

    private fun opened(id: String, folder: Boolean = false, trashed: Boolean = true, at: String = "2026-12-01T10:00:00Z") = Opened(
        NodeView(id = id, workspaceId = "ws", parentId = "top", kind = if (folder) "folder" else "file", keyEpoch = 1uL, parentKeyEpoch = 1uL, keyEnvelope = "",
            metadataVersion = 1uL, metadataEnvelope = "", currentVersion = null, trashedAt = if (trashed) at else null, createdAt = null, updatedAt = null, changeSeq = 1),
        NodeMetadata(id, null, 3uL, null, emptyMap()),
    )

    private fun row(id: String, folder: Boolean = false, above: List<Opened> = emptyList(), mayDelete: Boolean = true) =
        TrashItem(opened(id, folder), above.isNotEmpty(), above.firstOrNull()?.name ?: "top", above + opened("top", folder = true, trashed = false), mayDelete)

    private val trips = row("Trips", folder = true)
    private val beach = row("beach", above = listOf(opened("Trips", folder = true)))
    private val loose = row("loose")

    private val asked = ArrayList<String>()
    private fun restore(rows: List<TrashItem>, answer: (String) -> TrashRuns.Sent = { TrashRuns.Sent.Done }) = runBlocking {
        asked.clear()
        TrashRuns.restore(rows) { row, toTop -> asked.add(row.item.id + if (toTop) " to top" else ""); answer(row.item.id) }
    }
    private val landed = ArrayList<Set<String>>()
    private fun purge(rows: List<TrashItem>, answer: (String) -> TrashRuns.Sent = { TrashRuns.Sent.Done }) = runBlocking {
        asked.clear(); landed.clear()
        TrashRuns.purge(rows, landed = { landed.add(it) }) { row -> asked.add(row.item.id); answer(row.item.id) }
    }
    private fun ids(rows: List<TrashItem>) = rows.map { it.item.id }

    @Test
    fun aFolderComesBackBeforeWhatWasInIt() {
        val run = restore(listOf(beach, loose, trips))
        assertEquals(listOf("loose", "Trips", "beach"), asked)
        assertTrue(run.moved.isEmpty() && run.failed.isEmpty())
        assertEquals(3, run.back.size)
    }

    /* Its folder not picked, or picked and refused: the top of its place, never sent home to a folder still in the Trash. */
    @Test
    fun anItemWhoseFolderStaysGoesToTheTop() {
        assertEquals(listOf("beach"), ids(restore(listOf(beach)).moved))
        assertEquals(listOf("beach to top"), asked)
        val run = restore(listOf(beach, trips)) { if (it == "Trips") TrashRuns.Sent.Failed("Refused.") else TrashRuns.Sent.Done }
        assertEquals(listOf("Trips", "beach to top"), asked)
        assertEquals(listOf("Trips" to "Refused."), run.failed.map { it.first.item.id to it.second })
        assertEquals(listOf("beach"), ids(run.back))
    }

    /*
     * The server says the row's folder is in the Trash, and the folder held here is from before it was. Fails if the row is
     * sent back in place, which the sheet didn't offer and the server refuses; with its folder back in the same run it goes home.
     */
    @Test(timeout = 30_000)
    fun theServersWordThatItsFolderIsTrashedCountsOverAnOlderFolder() {
        val stale = TrashItem(opened("beach"), true, "Trips", listOf(opened("Trips", folder = true, trashed = false), opened("top", folder = true, trashed = false)))
        assertEquals(listOf("beach"), ids(restore(listOf(stale)).moved))
        assertEquals(listOf("beach to top"), asked)
        assertTrue(restore(listOf(stale, trips)).moved.isEmpty())
        assertEquals(listOf("Trips", "beach"), asked)
    }

    @Test
    fun aDeletedFolderTakesItsRowsAndIsAskedForOnce() {
        val run = purge(listOf(beach, trips, loose))
        assertEquals(listOf("Trips", "loose"), asked)
        assertEquals(setOf("Trips", "beach", "loose"), run.gone)
        assertEquals(listOf(setOf("Trips", "beach"), setOf("loose")), landed)
    }

    /* Counted as still there with everything in it. Fails if "gone" counts what was asked for. */
    @Test
    fun aFolderThatIsntDeletedKeepsItsRows() {
        val list = TrashList(listOf(beach, trips, loose))
        val run = purge(list.rows) { if (it == "Trips") TrashRuns.Sent.Failed("Refused.") else TrashRuns.Sent.Done }
        assertEquals(setOf("loose"), run.gone)
        assertEquals("Refused.", run.reason)
        assertEquals("2 of 3 items couldn’t be deleted. Try again.", TrashWords.emptied(EmptyTrashPlan.of(list) { null }, run.gone))
    }

    /* The session ended or the family is gone: nothing more is sent, so nothing of the next account's or family's is touched. */
    @Test
    fun aRunStopsWhenWhatItWasForIsOver() {
        val rows = listOf(row("a"), row("b"), row("c"))
        val stop = { id: String -> if (id == "b") TrashRuns.Sent.Stopped else TrashRuns.Sent.Done }
        val deleted = purge(rows, stop)
        assertEquals(listOf("a", "b"), asked)
        assertTrue(deleted.stopped)
        assertEquals(setOf("a"), deleted.gone)
        val back = restore(rows, stop)
        assertEquals(listOf("a", "b"), asked)
        assertTrue(back.stopped)
        assertEquals(listOf("a"), ids(back.back))
    }

    /* Without a network every request would fail the same way: the rest aren't sent, and say so. */
    @Test
    fun withoutANetworkTheRestArentSent() {
        val back = restore(listOf(row("a"), row("b"), row("c"))) { if (it == "a") TrashRuns.Sent.Done else TrashRuns.Sent.Offline("No network.") }
        assertEquals(listOf("a", "b"), asked)
        assertEquals(listOf("b" to "No network.", "c" to "No network."), back.failed.map { it.first.item.id to it.second })
        assertTrue(back.offline)
    }

    /* Rows in folders this phone can't change are never among what goes, and are said to stay. */
    @Test
    fun emptyTrashLeavesWhatThisPhoneCantChange() {
        val plan = EmptyTrashPlan.of(TrashList(listOf(loose, row("kept"), trips))) { if (it.item.id == "kept") TrashRefused.KEYS_CHANGED else null }
        assertEquals(listOf("loose", "Trips"), ids(plan.going))
        assertEquals("2 items in the family folders’ Trash are deleted for good, for everyone in the family. What’s inside a folder goes with it. " +
            "1 item this device can’t change stays. This can’t be undone.", TrashWords.emptying(plan))
        assertEquals("Items this device can’t change stay up to 30 days. If a folder’s keys changed, check it again.",
            TrashWords.stays(plan, waits = false))
        // A folder stays longer while files sent through links wait in it.
        assertEquals("Items this device can’t change stay. If a folder’s keys changed, check it again.", TrashWords.stays(plan, waits = true))
        assertEquals("1 item this device can’t change is still there.", TrashWords.emptied(plan, setOf("loose", "Trips")))
    }

    /*
     * My files': a number is said only with the mark that the deletion is held to. Fails if a server that sends no mark gets a number
     * said, if one is asked about where nothing is there, or if earlier versions that go too aren't told of.
     */
    @Test
    fun aNumberIsSaidOnlyWithItsMark() {
        val at = StorageBreakdown.UpTo.Said("4711")
        fun shown(items: Int, upTo: StorageBreakdown.UpTo, removable: Long = 0) =
            TrashShown.of(StorageBreakdown(3_400_000, items, 0, 0, removable, StorageBreakdown.UpTo.None, upTo)).let { Triple(it.says, it.upTo, it.nothing) }
        val size = formatSpace(3_400_000)
        assertEquals(Triple("All 12 items ($size) are deleted. This can’t be undone.", at.text, false), shown(12, at))
        assertEquals(Triple("1 item ($size with earlier versions) is deleted. This can’t be undone.", at.text, false), shown(1, at, removable = 5))
        assertEquals(Triple("Everything in the Trash is deleted for good. This can’t be undone.", null, false), shown(12, StorageBreakdown.UpTo.Unsaid))
        for (none in listOf(shown(0, StorageBreakdown.UpTo.None), shown(0, StorageBreakdown.UpTo.Unsaid))) assertEquals(Triple("The Trash is empty.", null, true), none)
    }

    /*
     * My files' Trash emptied, by what takes room right after. Fails if what changed since the question goes untold, if it is told of
     * where nothing stayed or nobody knows.
     */
    @Test
    fun emptiedSaysWhatChangedMeanwhile() {
        fun figures(items: Int) = StorageBreakdown(items * 10L, items, 0, 0, 0, StorageBreakdown.UpTo.None, if (items == 0) StorageBreakdown.UpTo.None else StorageBreakdown.UpTo.Said("4712"))
        assertEquals("Trash emptied, except for what changed meanwhile", TrashWords.emptied(figures(1)))
        assertEquals(List(2) { "Trash emptied" }, listOf(figures(0), null).map { TrashWords.emptied(it) })
    }

    /* A folder that didn't open: never "All", never "Trash emptied", and never an empty Trash. */
    @Test
    fun aFolderThatDidntOpenIsNeverCalledEmpty() {
        val plan = EmptyTrashPlan.of(TrashList.joined(listOf(TrashList(unopened = true), TrashList(listOf(loose, trips))))) { null }
        val asks = TrashWords.emptying(plan)
        assertFalse(asks.contains("All "))
        assertTrue(asks.contains("Trash in family folders that couldn’t be opened stays."))
        assertEquals("Trash in family folders that couldn’t be opened is still there.", TrashWords.emptied(plan, setOf("loose", "Trips")))
        assertEquals("Some family folders couldn’t be opened, so their Trash isn’t shown.",
            TrashWords.stays(EmptyTrashPlan.of(TrashList(unopened = true)) { null }, waits = false))
        val whole = EmptyTrashPlan.of(TrashList(listOf(loose, trips))) { null }
        assertTrue(TrashWords.emptying(whole).startsWith("All 2 items"))
        assertEquals("Trash emptied", TrashWords.emptied(whole, setOf("loose", "Trips")))
        assertNull(TrashWords.stays(whole, waits = false))
    }

    /*
     * Single rows that didn't open, in folders that did: one inside a folder that goes is deleted with it and one on its own
     * stays. Fails if the confirm or the result says any of it stays when the server deletes it, or calls the Trash empty.
     */
    @Test
    fun aRowThatDidntOpenGoesWithItsFolderOrStays() {
        val inside = UnreadTrash("x", setOf("Trips", "top"))
        val alone = UnreadTrash("y", setOf("top"))
        val list = TrashList(listOf(loose, trips), unread = listOf(inside, alone))
        val plan = EmptyTrashPlan.of(list) { null }
        assertEquals("2 items in the family folders’ Trash are deleted for good, for everyone in the family. What’s inside a folder goes with it. " +
            "1 item this phone couldn’t open goes with its folder. 1 item this phone couldn’t open stays. This can’t be undone.", TrashWords.emptying(plan))
        assertEquals("1 item this phone couldn’t open is still there.", TrashWords.emptied(plan, setOf("loose", "Trips")))
        assertEquals("1 of 2 items couldn’t be deleted. Try again. 2 items this phone couldn’t open are still there.", TrashWords.emptied(plan, setOf("loose")))
        val gone = EmptyTrashPlan.of(TrashList(listOf(trips), unread = listOf(inside))) { null }
        assertFalse(TrashWords.emptying(gone).contains("stay"))
        assertEquals("Trash emptied", TrashWords.emptied(gone, setOf("Trips")))
        assertEquals("1 item couldn’t be opened on this phone, so it isn’t shown here.", TrashWords.stays(gone, waits = false))
        // Its folder kept (this phone can't change it): it stays with it.
        val kept = EmptyTrashPlan.of(list) { if (it.item.id == "Trips") TrashRefused.READ_ONLY else null }
        assertTrue(TrashWords.emptying(kept).contains("2 items this phone couldn’t open stay."))
        assertFalse(TrashList(unread = listOf(alone)).isEmpty || TrashList(unopened = true).isEmpty)
        assertTrue(TrashList().isEmpty)
    }

    /* Several folders' Trash as one list by when each went in, not folder by folder. */
    @Test
    fun foldersAreListedTogetherNewestFirst() {
        fun at(id: String, time: String) = TrashItem(opened(id, at = time), false)
        val list = TrashList.joined(listOf(TrashList(listOf(at("a", "2026-12-03T00:00:00Z"), at("c", "2026-12-01T00:00:00Z"))), TrashList(listOf(at("b", "2026-12-02T00:00:00Z")))))
        assertEquals(listOf("a", "b", "c"), ids(list.rows))
    }

    /* Only the family's says it goes for everyone; My files' words name no family, and which Trash only beside the family's. */
    @Test
    fun deletingSaysForWhom() {
        for (rows in listOf(listOf(loose), listOf(loose, beach), listOf(trips), listOf(trips, loose))) {
            assertTrue(TrashWords.delete(rows, family).contains("for everyone in the family"))
            assertFalse(TrashWords.delete(rows, TrashPlace.Mine).contains("family"))
        }
        assertEquals("3 items restored. 2 went back to their family folders: their folders are still in the Trash.", TrashWords.restored(3, listOf("Family", "Photos")))
    }

    /*
     * What others added or changed: restored by anyone, deleted by a manager alone. Fails if Empty Trash is offered over it, if
     * it is among what is deleted, or if deleting several says nothing of what stays.
     */
    @Test
    fun whatOthersAddedIsRestoredButNotDeleted() {
        val theirs = row("theirs", mayDelete = false)
        val plan = EmptyTrashPlan.of(TrashList(listOf(loose, theirs, row("kept", mayDelete = false)))) { if (it.item.id == "kept") TrashRefused.READ_ONLY else null }
        assertEquals(listOf("loose", "theirs"), plan.changeable.map { it.item.id })
        assertEquals(listOf("loose"), plan.going.map { it.item.id })
        assertEquals(1 to 1, plan.stays to plan.others)
        assertFalse(TrashWords.empties(plan, family))
        assertTrue(TrashWords.stays(plan, waits = false)!!.endsWith("Only a family manager can delete what others added or changed."))
        assertEquals("It’s deleted for everyone in the family. This can’t be undone. 1 item others added or changed stays.",
            TrashWords.deletePicked(listOf(loose, theirs), family))
        assertFalse(TrashWords.emptied(plan, setOf("loose")) == "Trash emptied")
        // Refused all the same (someone saved over it since the list was read): who can, never "ask whoever shared it".
        val refused = com.hushos.app.data.drive.ApiError(403, "Only a family manager can delete this for good.", "forbidden")
        assertEquals("Only a family manager can delete this for good.", TrashWords.problem(refused))
        // All of it theirs: emptied as before.
        assertTrue(TrashWords.empties(EmptyTrashPlan.of(TrashList(listOf(loose))) { null }, family))
    }
}
