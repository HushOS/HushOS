package com.hushos.app.ui.drive

import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.TagRegistry
import com.hushos.app.data.vault.Opened
import com.hushos.core.NodeMetadata
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/* What Home and On this phone show and offer for what is kept here (`nothingYet`, `removedAlone`). */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class OnThisPhoneTest {
    private fun row(id: String, parent: String?) = Opened(NodeView(id, "ws", parent, "folder", 1uL, 1uL, "", 1uL, "", null, null, null, null), NodeMetadata(id, null, null, null, emptyMap()))
    private fun kept(id: String, via: String? = null, workspace: String = "share", family: Offline.Family? = null) =
        Offline.Entry(id, "$id.pdf", "v1", 1, null, "2026-12-22T00:00:00Z", workspace, via, family)
    private fun folder(id: String, workspace: String = "share", family: Offline.Family? = null) = Offline.Folder(id, id, "2026-12-22T00:00:00Z", workspace, family = family)

    /* A new account's own top folder is a row here. Fails if it counts as something the person has: Home then never offers the first upload. */
    @Test
    fun aNewAccountHasNothingYet() {
        assertTrue(DriveState().nothingYet(listOf(row("top", null)), tagged = false))
        assertFalse(DriveState().nothingYet(listOf(row("top", null), row("Trips", "top")), tagged = false))
        assertFalse(DriveState(recents = listOf(row("Shared trip", "elsewhere"))).nothingYet(listOf(row("top", null)), tagged = false))
    }

    /*
     * An empty drive of one's own, and a file or a folder kept from a share, or a tag: Home is where On this phone and Manage
     * are. Fails if such an account is taken for a new one, which hides its offline files and its tags.
     */
    @Test
    fun anEmptyDriveWithKeptFilesOrTagsIsNotNew() {
        val top = listOf(row("top", null))
        assertFalse("a kept file", DriveState(offline = listOf(kept("Lease"))).nothingYet(top, tagged = false))
        assertFalse("a kept folder, its files still to come", DriveState(keptFolders = listOf(folder("Trips"))).nothingYet(top, tagged = false))
        assertFalse("a file that can't be opened here", DriveState(unopened = Offline.Unopened(unnamed = listOf(Offline.Unopened.Unnamed(emptySet(), newer = false)))).nothingYet(top, tagged = false))
        assertFalse("a family folder's tag", DriveState().nothingYet(top, tagged = true))
        assertFalse("a tag of one's own", DriveState(tags = TagRegistry.empty().also { it.add("Tax") }).nothingYet(top, tagged = false))
    }

    /*
     * Removing a file that came with a kept folder would take every copy of that folder. Fails if its row offers "Remove
     * Lease from this phone", or if a file kept by itself, or with the folder of the same id in another place, loses the offer.
     */
    @Test
    fun aFileThatCameWithAKeptFolderIsNeverRemovedByItself() {
        val state = DriveState(keptFolders = listOf(folder("Trips")))
        assertFalse(state.removedAlone(kept("Lease", via = "Trips")))
        assertTrue("kept by itself", state.removedAlone(kept("Lease")))
        assertTrue("another place's folder of the same id", state.removedAlone(kept("Lease", via = "Trips", workspace = "other")))
        val shut = state.copy(unopened = Offline.Unopened(mapOf(kept("Lease").key to false)))
        assertTrue("one that can't be opened here has no other way out", shut.removedAlone(kept("Lease", via = "Trips")))
        assertTrue("a family's folder of the same id", state.removedAlone(kept("Lease", via = "Trips", family = Offline.Family("family", null))))
    }
}
