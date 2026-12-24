package com.hushos.app.ui.viewers

import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.VersionView
import com.hushos.app.data.vault.Opened
import com.hushos.core.NodeMetadata
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/*
 * The pictures kept decoded after they are closed. What goes wrong here a person sees: a photo somebody stopped sharing with
 * them, or that a family member has replaced, shown again from memory.
 */
class LastPicturesTest {
    private fun photo(workspace: String, version: String = "v1"): Opened {
        val node = NodeView("photo", workspace, "folder", "file", 1uL, 1uL, "", 1uL, "", VersionView(version, "o", "", "ready", 3u, 1, "n", null, null, null), null, null, null)
        return Opened(node, NodeMetadata("Beach.jpg", null, null, null, emptyMap()))
    }

    @Test
    fun onlyAPictureOfThePersonsOwnDriveIsAnsweredFromMemory() {
        val pictures = LastPictures<String>()
        // Opened and closed again: their own, and one of another drive (a share's or a family's), the same id by chance.
        for ((item, drawn) in listOf(photo("mine") to "own", photo("theirs") to "shared"))
            pictures.reading(item, "MINE")?.let { pictures.keep(it, drawn, 1) }
        assertEquals("own", pictures.of(photo("mine"), "MINE"))
        assertNull(pictures.of(photo("theirs"), "MINE"))
        // Nor as long as whose drive this is isn't known.
        assertNull(pictures.of(photo("mine"), null))
        assertNull(pictures.of(photo("mine", version = "v2"), "MINE"))
    }
}
