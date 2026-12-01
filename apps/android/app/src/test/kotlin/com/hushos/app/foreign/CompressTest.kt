package com.hushos.app.foreign

import com.hushos.app.data.transfers.Compress
import com.hushos.app.data.transfers.EntryStream
import com.hushos.app.data.transfers.StoreSource
import com.hushos.core.ArchiveException
import com.hushos.core.CompressItem
import com.hushos.core.CompressPlan
import com.hushos.core.Content
import com.hushos.core.LocalSource
import com.hushos.core.RunControl
import com.hushos.core.VersionReader
import com.hushos.core.ZipArchiveSession
import com.hushos.core.ZipComposer
import com.hushos.core.chunkEncrypt
import com.hushos.core.chunkLength
import com.hushos.core.compressPlan
import com.hushos.core.compressZipName
import com.hushos.core.contentLayout
import com.hushos.core.randomBytes
import com.hushos.core.toolFailedMessage
import java.io.File
import java.util.Base64
import kotlin.concurrent.thread
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/*
 * Compress on Android, held to e2e/fixtures/archives/compress.json, the table the web, the core and iOS
 * are held to: the plan across the FFI (paths, method by name, times, the zip at its most, refusals),
 * and a zip of stored entries byte for byte, made as the run makes it: each file sealed as the store
 * holds it and read through the core's VersionReader, measured, then written into an EntryStream the
 * upload reads a chunk at a time. Then a folder of mixed files read back through the core's own
 * extraction, and a run stopped part-way handing its upload nothing whole. In this package because an
 * ObjectSource and an EntrySink are foreign traits.
 */
class CompressTest {
    private val table = JSONObject(File(System.getProperty("user.dir"), "../../../e2e/fixtures/archives/compress.json").readText())

    private fun items(array: JSONArray): List<CompressItem> = (0 until array.length()).map { i ->
        val item = array.getJSONObject(i)
        CompressItem(
            if (item.isNull("parent")) null else item.getInt("parent").toUInt(),
            item.getString("name"),
            item.getBoolean("folder"),
            item.getLong("size").toULong(),
            if (item.isNull("modifiedMillis")) null else item.getLong("modifiedMillis"),
            item.getInt("offsetSeconds"),
        )
    }

    private fun reader(plain: ByteArray, control: RunControl): VersionReader {
        val size = plain.size.toLong()
        val content = Content("11111111-1111-4111-8111-111111111111", "66666666-6666-4666-8666-666666666666", 3u,
            randomBytes(32u), randomBytes(16u), size.toULong(), 0u)
        val layout = contentLayout(3u, size.toULong(), 0u)
        val stored = java.io.ByteArrayOutputStream()
        for (index in 0uL until layout.chunkCount) {
            val start = minOf(index.toLong() * layout.chunkBytes.toLong(), size).toInt()
            val length = chunkLength(size.toULong(), index).toInt()
            stored.write(chunkEncrypt(content, index, plain.copyOfRange(start, start + length)))
        }
        val bytes = stored.toByteArray()
        return VersionReader(StoreSource { range, _ -> bytes.copyOfRange(range.start.toInt(), range.end.toInt() + 1) }, content, control)
    }

    /* The run's two passes over `contents` (by item), the zip read back from the stream as its upload reads it. */
    private fun compose(plan: CompressPlan, contents: List<ByteArray?>, keep: ULong = Compress.limits.keepBytes,
                        stop: ((RunControl) -> Unit)? = null): ByteArray {
        val control = RunControl(60_000uL, null)
        val composer = ZipComposer(plan, keep)
        try {
            plan.entries.forEachIndexed { index, entry ->
                if (!entry.folder) composer.measure(index.toUInt(), reader(contents[entry.item.toInt()]!!, control), control)
            }
            val length = composer.length().toLong()
            val stream = EntryStream(length, control = control)
            val writer = thread {
                try {
                    plan.entries.forEachIndexed { index, entry ->
                        if (index == plan.entries.size - 1) stop?.invoke(control)
                        val again = if (composer.needsReading(index.toUInt())) reader(contents[entry.item.toInt()]!!, control) else null
                        composer.write(index.toUInt(), again, stream, control)
                    }
                    composer.finish(stream, control)
                    stream.finish()
                } catch (error: Throwable) {
                    stream.abandon(error)
                }
            }
            // As the upload reads it: 8 MiB at a time, the last read waiting for the end.
            val out = java.io.ByteArrayOutputStream()
            var at = 0L
            while (at < length) {
                val piece = ByteArray(minOf(8L shl 20, length - at).toInt())
                stream.read(at, piece)
                out.write(piece)
                at += piece.size
            }
            writer.join()
            return out.toByteArray()
        } finally {
            composer.closeComposer()
        }
    }

    @Test fun everySharedPlanMakesTheEntriesTheTableSays() {
        val plans = table.getJSONArray("plans")
        for (i in 0 until plans.length()) {
            val plan = plans.getJSONObject(i)
            val name = plan.getString("name")
            val outcome = plan.getString("outcome")
            val made = try {
                compressPlan(items(plan.getJSONArray("items")))
            } catch (refused: ArchiveException.Refused) {
                assertEquals(name, outcome, refused.code)
                continue
            }
            assertEquals(name, "ok", outcome)
            val want = plan.getJSONArray("entries")
            assertEquals(name, want.length(), made.entries.size)
            made.entries.forEachIndexed { at, entry ->
                val expected = want.getJSONObject(at)
                assertEquals(name, expected.getString("path"), entry.path)
                assertEquals(entry.path, expected.getBoolean("stored"), entry.stored)
                assertEquals(entry.path, expected.getLong("dos"), entry.dos.toLong())
                assertEquals(entry.path, if (expected.isNull("mtime")) null else expected.getLong("mtime"), entry.mtime?.toLong())
            }
            assertEquals(name, plan.getLong("most"), made.most.toLong())
            assertEquals(name, plan.getLong("total"), made.total.toLong())
        }
    }

    @Test fun refusalsAndNamesAreTheWebs() {
        assertEquals("These items hold more than 10,000 files, too many to compress here. Download them to make a zip on your computer.", Compress.words("too-many-files"))
        assertEquals("These items come to more than 1 GB, too much to compress here. Download them to make a zip on your computer.", Compress.words("too-large"))
        assertEquals(toolFailedMessage(), Compress.words("changed"))
        val names = table.getJSONArray("names")
        for (i in 0 until names.length()) {
            val each = names.getJSONObject(i)
            val items = each.getJSONArray("items").let { array -> (0 until array.length()).map { array.getString(it) } }
            assertEquals(each.getString("zip"), compressZipName(items, if (each.isNull("folder")) null else each.getString("folder")))
        }
    }

    @Test fun aZipOfStoredEntriesIsTheTablesByteForByteThroughTheStream() {
        val zips = table.getJSONArray("zips")
        for (i in 0 until zips.length()) {
            val each = zips.getJSONObject(i)
            val contents = each.getJSONArray("contents").let { array ->
                (0 until array.length()).map { if (array.isNull(it)) null else Base64.getDecoder().decode(array.getString(it)) }
            }
            val plan = compressPlan(items(each.getJSONArray("items")))
            // Kept between the passes, and read again: the same bytes either way.
            for (keep in listOf(Compress.limits.keepBytes, 0uL)) {
                assertArrayEquals(Base64.getDecoder().decode(each.getString("base64")), compose(plan, contents, keep))
            }
        }
    }

    private class Bytes(private val bytes: ByteArray) : LocalSource {
        override fun size(): ULong = bytes.size.toULong()
        override fun readAt(offset: ULong, length: ULong): ByteArray =
            bytes.copyOfRange(offset.toInt(), minOf(bytes.size.toLong(), (offset + length).toLong()).toInt())
    }

    @Test fun aFolderOfMixedFilesOpensByteForByteInTheCoresOwnExtraction() {
        val text = "HUSHOS-CANARY-ZIP-5b1e9c the same line again\n".repeat(4_000).toByteArray()
        val photo = ByteArray(50_000) { 0x61 }
        val items = listOf(
            CompressItem(null, "Mixed", true, 0uL, null, 0),
            CompressItem(0u, "notes.txt", false, text.size.toULong(), 1_717_236_000_000, 0),
            CompressItem(0u, "photo.jpg", false, photo.size.toULong(), null, 0),
            CompressItem(0u, "empty", true, 0uL, null, 0),
        )
        val zip = compose(compressPlan(items), listOf(null, text, photo, null))
        assertTrue("the text was deflated", zip.size < text.size + photo.size)
        val control = RunControl(60_000uL, null)
        val session = ZipArchiveSession.openLocal(Bytes(zip), control)
        try {
            val plan = session.extractionPlan()
            assertEquals(listOf("Mixed", "empty"), plan.folders.map { it.name })
            val files = plan.files.associate { it.name to session.extractFile(it.index, 1uL shl 20, control) }
            assertArrayEquals(text, files["notes.txt"])
            assertArrayEquals(photo, files["photo.jpg"])
        } finally {
            session.closeArchive()
        }
    }

    @Test fun aRunStoppedPartWayHandsItsUploadNothingWhole() {
        val big = ByteArray(3 shl 20) { (it * 2_654_435_761L shr 13).toByte() }
        val items = listOf(
            CompressItem(null, "a.mov", false, big.size.toULong(), null, 0),
            CompressItem(null, "b.mov", false, big.size.toULong(), null, 0),
        )
        try {
            compose(compressPlan(items), listOf(big, big), keep = 0uL, stop = { it.cancel() })
            fail("the upload read a zip whose run was stopped")
        } catch (_: Exception) {
            // Its last read failed: the upload never completes.
        }
    }
}
