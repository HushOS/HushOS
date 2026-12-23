package com.hushos.app.ui.drive

import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.vault.Opened
import com.hushos.core.NodeMetadata
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File

/*
 * The question before a file that came through a link, and that can run on a computer, leaves HushOS
 * (docs/editable-links-design.md): about the file that really leaves.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class LeavingTest {
    private fun row(name: String, byLink: Boolean = true) =
        Opened(NodeView("f1", "ws", "p", "file", 1uL, 1uL, "", 1uL, "", null, null, null, null), NodeMetadata(name, null, 3uL, null, if (byLink) mapOf("sent-link" to "l") else emptyMap()))
    private fun kept(json: String) = Offline.entry(org.json.JSONObject(json))

    /* A yes is kept by the name and the version. Fails if a file renamed or replaced goes on an earlier yes. */
    @Test
    fun aYesIsForTheNameAndTheVersionThatLeave() {
        assertFalse(row("Notes.txt").leaving("v1").asks)
        val renamed = row("Notes.js").leaving("v1")
        assertTrue(renamed.asks)
        assertNotEquals(renamed.key, row("Notes.js").leaving("v2").key)
        assertNotEquals(renamed.key, row("Notes.exe").leaving("v1").key)
        assertFalse(row("Notes.js", byLink = false).leaving("v1").asks)
    }

    /*
     * A copy kept on this phone, whose row may not be here: it goes by what was written down as it was kept. Fails if one that
     * came through a link, or one kept before that was written down, leaves without a word.
     */
    @Test
    fun aKeptCopyIsAskedAboutWithoutItsRow() {
        val before = """{"id":"f1","name":"Setup.exe","versionId":"v1","size":3,"mime":null,"keptAt":"2026-12-22T00:00:00Z","workspaceId":"ws"}"""
        assertTrue("kept by an earlier version of the app", kept(before).leaving().asks)
        assertFalse(kept(before.replace("Setup.exe", "Lease.pdf")).leaving().asks)
        for (byLink in listOf(true, false)) {
            val written = kept(before).copy(byLink = byLink)
            assertEquals("$byLink", byLink, kept(Offline.json(written).toString()).leaving().asks)
        }
    }

    /*
     * Where the app hands something to another app: each of these is reached through the question, or is no file of the drive.
     * Fails as soon as another way out is added.
     */
    @Test
    fun everyWayOutIsKnown() {
        val ways = Regex("""Intent\.EXTRA_STREAM, |setDataAndType\(|\.CreateDocument\(""")
        val found = File("src/main/kotlin/com/hushos/app").walk().filter { it.extension == "kt" }
            .associate { it.name to ways.findAll(it.readText()).count() }.filterValues { it > 0 }
        assertEquals(mapOf(
            // openElsewhere and sendFiles, both inside handOver.
            "Screens.kt" to 3,
            // An item of an archive, asked about before the place to save it is.
            "ArchiveScreen.kt" to 1,
            // What another app sent to HushOS, read; and the recovery kit.
            "SaveToHushOS.kt" to 2, "AccountScreen.kt" to 1,
        ), found)
    }
}
