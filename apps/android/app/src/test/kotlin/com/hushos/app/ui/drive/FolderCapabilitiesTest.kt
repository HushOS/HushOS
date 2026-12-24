package com.hushos.app.ui.drive

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * The table in docs/folder-capabilities.md, cell for cell, as Android answers it. A change to what a folder offers on
 * Android that the table (and the web and iOS) don't share fails here. Where Android keeps its own answer for now, the
 * cell says so: Versions for a viewer of a share (Android: editors only), Keep on this phone in a family folder (off: the
 * removal wipe and the keep job don't reach family copies yet), and tools beside a file shared on its own. Share in a
 * family folder is "allowed by the family's setting for this person, writable, not waiting".
 */
class FolderCapabilitiesTest {
    private val rows = listOf(
        "open", "info", "versions", "copy", "keepOffline", "change", "add", "newFolder", "editTools", "tags", "share", "whoCanOpen", "saveCopy", "report",
        "restore",
    )

    private fun cells(caps: FolderCapabilities) = listOf(
        caps.open, caps.info, caps.versions, caps.copy, caps.keepOffline, caps.change, caps.add, caps.newFolder, caps.editTools, caps.tags,
        caps.share, caps.whoCanOpen, caps.saveCopy, caps.report, caps.restore,
    )

    private fun expect(place: FolderPlace, vararg yes: String) {
        val unknown = yes.toSet() - rows.toSet()
        assertTrue("not a row: $unknown", unknown.isEmpty())
        assertEquals("$place", rows.map { it in yes }.zip(rows).map { (on, row) -> "$row=$on" },
            cells(FolderCapabilities.of(place)).zip(rows).map { (on, row) -> "$row=$on" })
    }

    @Test
    fun myFilesOfferEverythingButSaveACopyAndReport() {
        expect(FolderPlace.Mine(), "open", "info", "versions", "copy", "keepOffline", "change", "add", "newFolder", "editTools", "tags", "share", "restore", "whoCanOpen")
    }

    /*
     * The server serves this version no more: only what is on the phone works, wherever it is from. Fails if a menu offers what
     * can only be refused, or takes away opening a kept file, sending it or removing it from the phone.
     */
    @Test
    fun onlyWhatIsOnThePhoneIsOfferedWhileAnUpdateIsOwed() {
        for (place in listOf(FolderPlace.Mine(), FolderPlace.Mine(known = false), FolderPlace.Family(writable = true, waiting = false, mayShare = true),
            FolderPlace.Family(writable = false, waiting = false), FolderPlace.Shared(editor = true)))
            assertEquals("$place", listOf("open", "keepOffline"), rows.zip(cells(FolderCapabilities.of(place, updateOwed = true))).filter { it.second }.map { it.first })
    }

    /* Report on a file that came by a link, which any place's menu has. Fails if it is offered where the server can only refuse it, or gone where it works. */
    @Test
    fun aFileThatCameByALinkIsReportedOnlyWhileTheServerServesThisVersion() {
        fun file(byLink: Boolean) = com.hushos.app.data.vault.Opened(
            com.hushos.app.data.drive.NodeView("f", "ws", "p", "file", 1uL, 1uL, "", 1uL, "",
                com.hushos.app.data.drive.VersionView("v", "o", "", "ready", 3u, 1, "n", null, byLink = byLink), null, null, null),
            com.hushos.core.NodeMetadata("Notes.txt", null, 3uL, null, emptyMap()))
        for (place in listOf(FolderPlace.Mine(), FolderPlace.Family(writable = false, waiting = false))) {
            assertEquals("$place", listOf(true, false), listOf(true, false).map { FolderCapabilities.of(place).reports(file(it)) })
            assertFalse("$place", FolderCapabilities.of(place, updateOwed = true).reports(file(byLink = true)))
        }
        assertFalse(FolderCapabilities.of(FolderPlace.Shared(editor = true), updateOwed = true).reports(file(byLink = true)))
    }

    /* Before this account's own workspace is loaded, nothing is written beside an item taken for its own. */
    @Test
    fun myFilesBeforeTheOwnDriveIsKnownTakeNoTools() {
        expect(FolderPlace.Mine(known = false), "open", "info", "versions", "copy", "keepOffline", "change", "add", "newFolder", "tags", "share", "restore", "whoCanOpen")
    }

    /*
     * A writable family folder: Copy (within the folder), Versions and the family's own tags are offered, as the table
     * says; on the old gating neither Copy nor Versions was, and tags were off in every family folder. No Save a copy or
     * Report, and no sharing while the family's setting doesn't allow this person (the default: off).
     */
    @Test
    fun aWritableFamilyFolderCopiesShowsVersionsAndTags() {
        expect(FolderPlace.Family(writable = true, waiting = false), "open", "info", "versions", "copy", "keepOffline", "change", "add", "newFolder", "editTools", "tags", "restore", "whoCanOpen")
    }

    /*
     * Waiting on a key change: uploads and pastes still go (they wait in the queue); nothing new is wrapped under its key.
     * Tags stay on: the folder's tag list is under its area key, which the change re-seals with the member list, not the walk.
     */
    @Test
    fun aFamilyFolderWaitingOnAKeyChangeTakesUploadsAndTagsButNoNewFolderOrTools() {
        expect(FolderPlace.Family(writable = true, waiting = true), "open", "info", "versions", "copy", "keepOffline", "change", "add", "tags", "restore", "whoCanOpen")
    }

    /* Read-only (this person may not write, or this device can't check the keys): open, Info, Versions and Keep on this phone only; its tags show but don't change. */
    @Test
    fun aReadOnlyFamilyFolderOpensAndListsVersionsOnly() {
        expect(FolderPlace.Family(writable = false, waiting = false), "open", "info", "versions", "keepOffline", "whoCanOpen")
        expect(FolderPlace.Family(writable = false, waiting = true), "open", "info", "versions", "keepOffline", "whoCanOpen")
        // Nothing to select there: no Copy and no change.
        assertFalse(FolderCapabilities.of(FolderPlace.Family(writable = false, waiting = false)).selects)
        assertTrue(FolderCapabilities.of(FolderPlace.Family(writable = true, waiting = false)).selects)
    }

    /*
     * Share with people, links and Who can open in a family folder: only where the family's setting lets this person share
     * (docs/family-sharing-design.md 1), the folder is writable here and no key change is on its way to it (a record is
     * signed under the ledger's writable key). Fails if Share shows for someone the setting leaves out, or in a folder
     * whose key change hasn't reached it.
     */
    @Test
    fun aFamilyFolderSharesOnlyWhereTheFamilysSettingAllowsThisPerson() {
        expect(FolderPlace.Family(writable = true, waiting = false, mayShare = true), "open", "info", "versions", "copy", "keepOffline", "change", "add", "newFolder", "editTools", "tags", "share", "restore", "whoCanOpen")
        // Allowed, but this device may not write there, or a key change hasn't reached the folder yet: no Share.
        expect(FolderPlace.Family(writable = false, waiting = false, mayShare = true), "open", "info", "versions", "keepOffline", "whoCanOpen")
        expect(FolderPlace.Family(writable = true, waiting = true, mayShare = true), "open", "info", "versions", "copy", "keepOffline", "change", "add", "tags", "restore", "whoCanOpen")
        // The family's setting doesn't let them: no Share however writable.
        assertFalse(FolderCapabilities.of(FolderPlace.Family(writable = true, waiting = false, mayShare = false)).share)
        // A selection shares only when every item in it may.
        assertFalse(FolderCapabilities.all(listOf(FolderPlace.Family(true, false, mayShare = true), FolderPlace.Family(true, false, mayShare = false))).share)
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

    /*
     * Shared with me lists the top of each share received: a viewer's changes nothing; an editor's is renamed and coloured
     * (and its versions handled) but never moved, copied or trashed from there, where nothing of the share is above it.
     * Inside the shared folder an editor's item moves, copies and goes to the Trash as the table says.
     */
    @Test
    fun theTopOfAShareReceivedIsNeverMovedCopiedOrTrashedFromTheList() {
        val viewer = ListCapabilities.of(FolderPlace.Shared(editor = false, besideIt = false), top = true)
        assertFalse(viewer.item.change || viewer.item.versions || viewer.move || viewer.copy || viewer.trash)
        assertTrue(viewer.item.saveCopy && viewer.item.report && viewer.item.info)
        val editor = ListCapabilities.of(FolderPlace.Shared(editor = true, besideIt = false), top = true)
        assertTrue(editor.item.change && editor.item.versions)
        assertFalse(editor.move || editor.copy || editor.trash)
        val inside = ListCapabilities.of(FolderPlace.Shared(editor = true))
        assertTrue(inside.move && inside.copy && inside.trash)
    }

    /* A family file on Home or in search: what its folder offers; nothing that changes it, or puts it back from the Trash, where this device may only read. */
    @Test
    fun aFamilyFileInAListOffersWhatItsFolderDoes() {
        val writable = ListCapabilities.of(FolderPlace.Family(writable = true, waiting = false))
        assertTrue(writable.item.change && writable.item.tags && writable.item.versions && writable.move && writable.trash && writable.item.editTools && writable.item.restore)
        val readOnly = ListCapabilities.of(FolderPlace.Family(writable = false, waiting = false))
        assertFalse(readOnly.item.change || readOnly.item.tags || readOnly.move || readOnly.trash || readOnly.copy || readOnly.item.editTools || readOnly.item.restore)
        assertTrue(readOnly.item.versions && readOnly.item.info)
        // What an editor trashed in someone's folder is in its owner's Trash: never put back from this one.
        assertFalse(FolderCapabilities.of(FolderPlace.Shared(editor = true)).restore)
    }

    /*
     * Remove location and camera details in a family folder: a copy or a replacement only where this device may write now.
     * My files is as the photo's kind allows, its own workspace loaded or not. Fails if a read-only folder, or one waiting on
     * a key change, offers either (the original's versions would be deleted there, or the copy refused halfway).
     */
    @Test
    fun cleaningAPhotoIsOfferedWhereItsCopyAndItsReplacementMayBeMade() {
        val jpeg = com.hushos.app.data.transfers.ImageClean.Plan(com.hushos.core.ImageFormat.JPEG, replaceable = true)
        val heic = jpeg.copy(replaceable = false)
        assertEquals(jpeg, cleanIn(FolderPlace.Family(writable = true, waiting = false, mayShare = true), jpeg, allTheirs = true))
        assertEquals(heic, cleanIn(FolderPlace.Family(writable = true, waiting = false, mayShare = true), heic, allTheirs = true))
        assertEquals("read-only", null, cleanIn(FolderPlace.Family(writable = false, waiting = false, mayShare = true), jpeg, allTheirs = true))
        assertEquals("waiting", null, cleanIn(FolderPlace.Family(writable = true, waiting = true, mayShare = true), jpeg, allTheirs = true))
        // A version somebody else wrote is in it: a copy only. One's own drive asks nothing.
        assertEquals("not theirs", heic, cleanIn(FolderPlace.Family(writable = true, waiting = false, mayShare = true), jpeg, allTheirs = false))
        for (mine in listOf(FolderPlace.Mine(), FolderPlace.Mine(known = false)))
            assertEquals(listOf(jpeg, heic), listOf(cleanIn(mine, jpeg, allTheirs = false), cleanIn(mine, heic, allTheirs = false)))
    }

    /*
     * Move is asked of the folder chosen: files go where they may be added, folders from another drive (made anew) only where
     * no key change is on its way, a move within one drive wherever this person may write, and nothing into a viewer's folder
     * or a read-only one. Fails if the top folder's answer stands for a folder below it.
     */
    @Test
    fun moveAsksTheFolderItPutsThemIn() {
        val waiting = FolderPlace.Family(writable = true, waiting = true)
        assertTrue(takesMoved(waiting, across = true, folders = false))
        assertFalse(takesMoved(waiting, across = true, folders = true))
        assertTrue(takesMoved(waiting, across = false, folders = true))
        assertTrue(takesMoved(FolderPlace.Family(writable = true, waiting = false), across = true, folders = true))
        assertFalse(takesMoved(FolderPlace.Family(writable = false, waiting = false), across = false, folders = false))
        assertFalse(takesMoved(FolderPlace.Shared(editor = false), across = false, folders = false))
        assertTrue(takesMoved(FolderPlace.Shared(editor = true), across = false, folders = true))
    }

    /*
     * A search for "Trip" shows the folder Trip and Trip.jpg in it, and both are picked: what takes a folder whole takes the
     * folder alone, the file with it. A folder of the same id in another drive holds nothing here. Fails if the file is copied
     * beside the folder too, or moved out of it.
     */
    @Test
    fun whatIsInsideAPickedFolderGoesWithIt() {
        fun row(id: String, parent: String?, folder: Boolean = false, ws: String = "mine") = com.hushos.app.data.vault.Opened(
            com.hushos.app.data.drive.NodeView(id, ws, parent, if (folder) "folder" else "file", 1uL, 1uL, "", 1uL, "", null, null, null, null),
            com.hushos.core.NodeMetadata(id, null, null, null, emptyMap()))
        val trip = row("Trip", "top", folder = true)
        val days = row("Days", "Trip", folder = true)
        val photo = row("Trip.jpg", "Days")
        val beside = row("Trip notes.txt", "top")
        val theirs = row("Trip plan.txt", "Trip", ws = "theirs")
        val held = listOf(trip, days, photo, beside).associateBy { it.id }
        val parentOf = { item: com.hushos.app.data.vault.Opened -> item.node.parentId?.takeIf { item.node.workspaceId == "mine" }?.let(held::get) }
        assertEquals(listOf(trip, beside, theirs), withoutInside(listOf(photo, trip, beside, theirs), parentOf).sortedBy { listOf(trip, beside, theirs).indexOf(it) })
        assertEquals(listOf(photo, beside), withoutInside(listOf(photo, beside), parentOf))
    }
}
