package com.hushos.app.ui.viewers

import com.hushos.app.data.editor.ImageEditing
import com.hushos.app.ui.drive.FolderPlace
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * Where Replace and delete the original is offered (imageSharingIn): wherever an earlier version may be deleted here,
 * as the Versions sheet decides it (FolderCapabilities.change). A writable family folder offers it, the vault's family
 * gate checking each deletion again; a read-only one, or a viewer's share, doesn't.
 */
class ImageSharingTest {
    private val own = ImageEditing.Sharing(true, "Sam")

    /* Fails if a writable family folder's members are denied the confirmed replacement (the old unconditional refusal). */
    @Test fun aWritableFamilyFolderOffersReplaceAndDelete() {
        val writable = imageSharingIn(FolderPlace.Family(writable = true, waiting = false)) { own }
        assertTrue(writable.purges)
        assertEquals(ImageEditing.Sharing(true, ImageEditing.PEOPLE_OF_FOLDER, true), writable)
        // A key change still walking it: versions may still be deleted, as the Versions sheet allows.
        assertTrue(imageSharingIn(FolderPlace.Family(writable = true, waiting = true)) { own }.purges)
    }

    @Test fun onlyWhereVersionsMayBeDeletedIsItOffered() {
        assertFalse(imageSharingIn(FolderPlace.Family(writable = false, waiting = false)) { own }.purges)
        assertFalse(imageSharingIn(FolderPlace.Shared(editor = false, besideIt = false)) { own }.purges)
        assertTrue(imageSharingIn(FolderPlace.Shared(editor = true)) { own }.purges)
        assertEquals(own, imageSharingIn(FolderPlace.Mine()) { own })
    }
}
