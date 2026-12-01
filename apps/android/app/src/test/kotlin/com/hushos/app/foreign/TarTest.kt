package com.hushos.app.foreign

import com.hushos.app.data.transfers.ArchiveTree
import com.hushos.app.data.transfers.ArchiveWords
import com.hushos.app.data.transfers.EntryStream
import com.hushos.app.data.transfers.Extract
import com.hushos.core.ArchiveException
import com.hushos.core.ExtractPlan
import com.hushos.core.LocalSource
import com.hushos.core.RunControl
import com.hushos.core.ZipArchiveSession
import java.io.File
import java.security.MessageDigest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * tar and tar.gz on Android (docs/file-tools-design.md, feature (g)), held to
 * e2e/fixtures/archives/tar/tar.json, the table the web, the core and iOS are held to: which files
 * open as an archive, every fixture listed through the core's session as the viewer opens it (the
 * same entries, the same bytes by SHA-256, or the same refusal in the web's words), every fixture
 * extracted as the run reads it, and a tar.gz's file streamed into an upload byte for byte. In
 * this package because a LocalSource is a foreign trait.
 */
class TarTest {
    private val fixtures = File(System.getProperty("user.dir"), "../../../e2e/fixtures/archives/tar")
    private val table = JSONObject(File(fixtures, "tar.json").readText()).getJSONObject("fixtures")

    private class Bytes(private val bytes: ByteArray) : LocalSource {
        override fun size(): ULong = bytes.size.toULong()
        override fun readAt(offset: ULong, length: ULong): ByteArray =
            bytes.copyOfRange(offset.toInt(), minOf(bytes.size.toLong(), (offset + length).toLong()).toInt())
    }

    private fun hex(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun open(name: String, control: RunControl) = ZipArchiveSession.openLocalTar(Bytes(File(fixtures, name).readBytes()), control)

    @Test
    fun aTarOrTarGzOpensAsAnArchiveByItsName() {
        for (name in listOf("site.tar", "site.TAR.GZ", "backup.tgz")) {
            assertTrue(name, ArchiveTree.isArchive(name, null))
            assertTrue(name, ArchiveTree.isTar(name, null))
        }
        assertTrue(ArchiveTree.isTar("download", "application/x-tar"))
        assertFalse(ArchiveTree.isTar("Photos.zip", null))
        for (name in listOf("notes.txt.gz", "site.tar.bz2", "site.tar.xz", "site.tar.zst")) assertFalse(name, ArchiveTree.isArchive(name, null))
        assertEquals("site", Extract.folderName("site.tar.gz"))
    }

    @Test
    fun everyFixtureListsAsTarJsonSays() {
        for (name in table.keys()) {
            val expected = table.getJSONObject(name)
            val control = RunControl(60_000uL, null)
            val session = try {
                open(name, control)
            } catch (refused: ArchiveException.Refused) {
                val list = expected.get("list")
                assertTrue("$name was refused", list is JSONObject)
                assertEquals(name, (list as JSONObject).getString("refused"), refused.code)
                assertFalse(name, ArchiveWords.refusal(refused.code).isBlank())
                continue
            }
            try {
                val list = expected.get("list")
                assertTrue("$name should be refused", list is JSONArray)
                list as JSONArray
                val entries = session.entries().sortedBy { it.index }
                assertEquals(name, (0 until list.length()).map { list.getJSONObject(it).getString("path") }, entries.map { it.path })
                assertEquals(name, expected.getInt("hidden").toUInt(), session.hidden())
                for ((index, entry) in entries.withIndex()) {
                    val item = list.getJSONObject(index)
                    val kind = item.getString("kind")
                    assertEquals("$name: ${entry.path}", kind == "link", entry.link)
                    assertEquals("$name: ${entry.path}", kind == "directory", entry.directory)
                    assertEquals("$name: ${entry.path}", kind == "unsupported", entry.support == "method")
                    // A tar.gz's entries have no range of their own.
                    if (name.endsWith(".gz")) assertFalse("$name: ${entry.path}", entry.stored)
                    if (kind != "file" || !item.has("sha256") || entry.nested) continue
                    assertEquals("$name: ${entry.path}", item.getString("sha256"), hex(session.preview(entry.index, 64uL shl 20, control)))
                }
            } finally {
                session.closeArchive()
            }
        }
    }

    private fun paths(plan: ExtractPlan): Pair<List<String>, List<String>> {
        val paths = mutableListOf("")
        for (folder in plan.folders) paths.add(if (folder.parent == 0u) folder.name else "${paths[folder.parent.toInt()]}/${folder.name}")
        val files = plan.files.map { if (it.folder == 0u) it.name else "${paths[it.folder.toInt()]}/${it.name}" }
        return paths.drop(1) to files
    }

    @Test
    fun everyFixtureExtractsAsTarJsonSays() {
        for (name in table.keys()) {
            val expected = table.getJSONObject(name).getJSONObject("extract")
            val control = RunControl(60_000uL, null)
            var plan: ExtractPlan? = null
            val files = mutableMapOf<String, String>()
            val outcome = try {
                val session = open(name, control)
                try {
                    val made = session.extractionPlan()
                    for ((file, path) in made.files.zip(paths(made).second)) files[path] = hex(session.extractFile(file.index, 256uL shl 20, control))
                    plan = made
                    "ok"
                } finally {
                    session.closeArchive()
                }
            } catch (refused: ArchiveException.Refused) {
                refused.code
            }
            assertEquals(name, expected.getString("outcome"), outcome)
            val made = plan ?: continue
            val folders = expected.getJSONArray("folders")
            assertEquals(name, (0 until folders.length()).map { folders.getString(it) }, paths(made).first)
            val wanted = expected.getJSONArray("files")
            assertEquals(name, (0 until wanted.length()).associate { wanted.getJSONObject(it).let { file -> file.getString("path") to file.getString("sha256") } }, files)
            val left = expected.getJSONArray("left")
            assertEquals(name, (0 until left.length()).map { left.getJSONObject(it).let { item -> item.getString("path") to item.getString("reason") } }, made.left.map { it.path to it.reason })
            assertEquals(name, expected.getInt("mac").toUInt(), made.mac)
            assertEquals(name, expected.getInt("depth").toUInt(), made.depth)
        }
    }

    @Test
    fun aTarGzFileStreamsIntoItsUploadByteForByte() {
        val control = RunControl(60_000uL, null)
        val session = open("multi.tar.gz", control)
        try {
            for (file in session.extractionPlan().files) {
                val whole = session.extractFile(file.index, file.size, control)
                val size = file.size.toLong()
                val stream = EntryStream(size, 7, control)
                val read = java.io.ByteArrayOutputStream()
                var refused: Throwable? = null
                val reader = Thread {
                    try {
                        var at = 0L
                        while (at < size) {
                            val piece = ByteArray(minOf(5L, size - at).toInt())
                            stream.read(at, piece)
                            read.write(piece)
                            at += piece.size
                        }
                    } catch (error: Throwable) {
                        refused = error
                    }
                }
                reader.start()
                session.extractFileTo(file.index, stream, control)
                stream.finish()
                reader.join(30_000)
                assertNull(file.name, refused)
                assertTrue(file.name, whole.contentEquals(read.toByteArray()))
            }
        } finally {
            session.closeArchive()
        }
    }
}
