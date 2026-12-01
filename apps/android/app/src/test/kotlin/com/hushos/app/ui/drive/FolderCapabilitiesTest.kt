package com.hushos.app.ui.drive

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * The table in docs/folder-capabilities.md, cell for cell, as Android answers it. A change to what a folder offers on
 * Android that the table (and the web and iOS) don't share fails here. Where Android keeps its own answer for now, the
 * cell says so: Versions for a viewer of a share (Android: editors only), Keep on this phone in a family folder (off: the
 * removal wipe and the keep job don't reach family copies yet), and tools beside a file shared on its own.
 */
class FolderCapabilitiesTest {
    private val rows = listOf(
        "open", "info", "versions", "copy", "keepOffline", "change", "add", "newFolder", "editTools", "tags", "share", "saveCopy", "report",
    )

    private fun cells(caps: FolderCapabilities) = listOf(
        caps.open, caps.info, caps.versions, caps.copy, caps.keepOffline, caps.change, caps.add, caps.newFolder, caps.editTools, caps.tags,
        caps.share, caps.saveCopy, caps.report,
    )

    private fun expect(place: FolderPlace, vararg yes: String) {
        val unknown = yes.toSet() - rows.toSet()
        assertTrue("not a row: $unknown", unknown.isEmpty())
        assertEquals("$place", rows.map { it in yes }.zip(rows).map { (on, row) -> "$row=$on" },
            cells(FolderCapabilities.of(place)).zip(rows).map { (on, row) -> "$row=$on" })
    }

    @Test
    fun myFilesOfferEverythingButSaveACopyAndReport() {
        expect(FolderPlace.Mine(), "open", "info", "versions", "copy", "keepOffline", "change", "add", "newFolder", "editTools", "tags", "share")
    }

    /* Before this account's own workspace is loaded, nothing is written beside an item taken for its own. */
    @Test
    fun myFilesBeforeTheOwnDriveIsKnownTakeNoTools() {
        expect(FolderPlace.Mine(known = false), "open", "info", "versions", "copy", "keepOffline", "change", "add", "newFolder", "tags", "share")
    }

    /*
     * A writable family folder: Copy (within the folder), Versions and the family's own tags are offered, as the table
     * says; on the old gating neither Copy nor Versions was, and tags were off in every family folder. No sharing, Save a
     * copy or Report.
     */
    @Test
    fun aWritableFamilyFolderCopiesShowsVersionsAndTags() {
        expect(FolderPlace.Family(writable = true, waiting = false), "open", "info", "versions", "copy", "change", "add", "newFolder", "editTools", "tags")
    }

    /*
     * Waiting on a key change: uploads and pastes still go (they wait in the queue); nothing new is wrapped under its key.
     * Tags stay on: the folder's tag list is under its area key, which the change re-seals with the member list, not the walk.
     */
    @Test
    fun aFamilyFolderWaitingOnAKeyChangeTakesUploadsAndTagsButNoNewFolderOrTools() {
        expect(FolderPlace.Family(writable = true, waiting = true), "open", "info", "versions", "copy", "change", "add", "tags")
    }

    /* Read-only (this person may not write, or this device can't check the keys): open, Info and Versions only; its tags show but don't change. */
    @Test
    fun aReadOnlyFamilyFolderOpensAndListsVersionsOnly() {
        expect(FolderPlace.Family(writable = false, waiting = false), "open", "info", "versions")
        expect(FolderPlace.Family(writable = false, waiting = true), "open", "info", "versions")
        // Nothing to select there: no Copy and no change.
        assertFalse(FolderCapabilities.of(FolderPlace.Family(writable = false, waiting = false)).selects)
        assertTrue(FolderCapabilities.of(FolderPlace.Family(writable = true, waiting = false)).selects)
    }

    @Test
    fun anEditorOfAShareChangesAndAddsButNeverSharesOrTags() {
        expect(FolderPlace.Shared(editor = true), "open", "info", "versions", "copy", "keepOffline", "change", "add", "newFolder", "editTools", "saveCopy", "report")
        // A file shared on its own: changed in place, but nothing lands beside it (its folder can't be listed for a save).
        expect(FolderPlace.Shared(editor = true, besideIt = false), "open", "info", "versions", "copy", "keepOffline", "change", "add", "newFolder", "saveCopy", "report")
    }

    @Test
    fun aViewerOfAShareCopiesKeepsSavesAndReports() {
        expect(FolderPlace.Shared(editor = false), "open", "info", "copy", "keepOffline", "saveCopy", "report")
        assertTrue(FolderCapabilities.of(FolderPlace.Shared(editor = false)).selects)
    }

    /* A selection does only what every item in it may: one read-only family item in it turns Copy and Move off. */
    @Test
    fun aSelectionTakesOnlyWhatEveryItemMay() {
        val mixed = FolderCapabilities.all(listOf(FolderPlace.Family(writable = true, waiting = false), FolderPlace.Family(writable = false, waiting = false)))
        assertFalse(mixed.copy)
        assertFalse(mixed.change)
        assertTrue(mixed.versions)
        assertFalse("a read-only family item in the selection: no tagging", mixed.tags)
        val mineAndShared = FolderCapabilities.all(listOf(FolderPlace.Mine(), FolderPlace.Shared(editor = true)))
        assertFalse(mineAndShared.share)
        assertFalse(mineAndShared.saveCopy)
        assertTrue(mineAndShared.change)
        // Nothing chosen offers nothing.
        assertTrue(cells(FolderCapabilities.all(emptyList())).none { it })
    }

    private fun folder(keyEpoch: Long, parentKeyEpoch: Long, top: Boolean = false) = com.hushos.app.data.drive.NodeView(
        "node", "ws", if (top) null else "parent", "folder", keyEpoch.toULong(), parentKeyEpoch.toULong(), "", 1uL, "", null, null, null, null,
    )

    /*
     * A family folder waits on a key change only until the walk reaches it (the web's waitsForKeyChange): a folder already
     * re-keyed, under a parent already re-keyed, takes new folders and tools again while the walk goes on elsewhere. Fails
     * if the wait is the whole family folder's for as long as its walk runs.
     */
    @Test
    fun aFamilyFolderWaitsOnlyUntilTheKeyChangeReachesIt() {
        assertFalse("nothing running", waitsForKeyChange(null, folder(3, 3)))
        assertTrue("its own key not reached", waitsForKeyChange(7uL, folder(5, 7)))
        assertTrue("its parent's key not reached", waitsForKeyChange(7uL, folder(7, 5)))
        assertFalse("reached, and its parent too", waitsForKeyChange(7uL, folder(7, 7)))
        assertFalse("past the target", waitsForKeyChange(7uL, folder(8, 9)))
        // The family folder's top has no parent: only its own key counts.
        assertFalse("a re-keyed top folder", waitsForKeyChange(7uL, folder(7, 0, top = true)))
        assertTrue("a top folder not reached", waitsForKeyChange(7uL, folder(6, 0, top = true)))
    }

    /*
     * At the top of an editor's folder share, the folder itself takes nothing beside it (no grant above it), but the files
     * chosen inside it do: the selection's tools follow the chosen files, so two images there can still become one PDF.
     * Fails if the selection's tools are the folder's.
     */
    @Test
    fun aSelectionsToolsFollowTheChosenItemsNotTheFolderOnScreen() {
        val shareTop = FolderPlace.Shared(editor = true, besideIt = false)
        val inside = FolderPlace.Shared(editor = true, besideIt = true)
        assertFalse(FolderCapabilities.of(shareTop).editTools)
        assertTrue(FolderCapabilities.forSelection(shareTop, listOf(inside, inside)).editTools)
        // One chosen item a viewer's: none of the tools.
        assertFalse(FolderCapabilities.forSelection(shareTop, listOf(inside, FolderPlace.Shared(editor = false))).editTools)
        // Nothing chosen: the folder's own.
        assertEquals(FolderCapabilities.of(shareTop), FolderCapabilities.forSelection(shareTop, emptyList()))
    }
}
