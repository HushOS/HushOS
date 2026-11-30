package com.hushos.app.foreign

import com.hushos.app.data.transfers.EntryStream
import com.hushos.app.data.transfers.EntryStreamFailure
import com.hushos.app.data.transfers.Extract
import com.hushos.app.data.transfers.ToolRuns
import com.hushos.core.ArchiveException
import com.hushos.core.ExtractLeft
import com.hushos.core.ExtractPlan
import com.hushos.core.LocalSource
import com.hushos.core.RunControl
import com.hushos.core.ZipArchiveSession
import com.hushos.core.extractLimits
import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/*
 * Extraction on Android, held to e2e/fixtures/archives/extract.json, the table the web, the core and
 * iOS are held to: every committed fixture through the core's session as the phone's run reads it
 * (the plan across the FFI, the password, each file whole), the same folders, files and bytes by
 * SHA-256, the same entries left out, or the same refusal. Then the run's own rules: the caps by the
 * heap, the depth under the destination, a wait on the save path the watchdog doesn't take for a
 * stall, and the words. In this package because a LocalSource is a foreign trait.
 */
class ExtractTest {
    private val fixtures = File(System.getProperty("user.dir"), "../../../e2e/fixtures/archives")

    private class Bytes(private val bytes: ByteArray) : LocalSource {
        override fun size(): ULong = bytes.size.toULong()
        override fun readAt(offset: ULong, length: ULong): ByteArray =
            bytes.copyOfRange(offset.toInt(), minOf(bytes.size.toLong(), (offset + length).toLong()).toInt())
    }

    private fun paths(plan: ExtractPlan): Pair<List<String>, List<String>> {
        val paths = mutableListOf("")
        for (folder in plan.folders) paths.add(if (folder.parent == 0u) folder.name else "${paths[folder.parent.toInt()]}/${folder.name}")
        val files = plan.files.map { if (it.folder == 0u) it.name else "${paths[it.folder.toInt()]}/${it.name}" }
        return paths.drop(1) to files
    }

    private class Refused(val code: String) : Exception(code)

    private fun hex(bytes: ByteArray) = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    /* The run's steps over a fixture: the plan, the password, each file; or the code it stops with. */
    private fun extract(name: String, password: String?): Pair<ExtractPlan, Map<String, String>> {
        val control = RunControl(60_000uL, null)
        val session = try {
            ZipArchiveSession.openLocal(Bytes(File(fixtures, name).readBytes()), control)
        } catch (refused: ArchiveException.Refused) { throw Refused(refused.code) }
        try {
            val plan = session.extractionPlan()
            if (plan.locked) {
                if (password == null) throw Refused("password")
                if (!session.unlock(password, plan.lockedIndex, control)) throw Refused("wrong-password")
            }
            val files = plan.files.zip(paths(plan).second).associate { (file, path) ->
                path to hex(session.extractFile(file.index, 256uL shl 20, control))
            }
            return plan to files
        } catch (refused: ArchiveException.Refused) {
            throw Refused(refused.code)
        } finally {
            session.closeArchive()
        }
    }

    private fun outcome(name: String, password: String?): String = try {
        extract(name, password); "ok"
    } catch (refused: Refused) {
        refused.code
    }

    @Test
    fun everyCommittedFixtureExtractsAsTheSharedTableSays() {
        val table = JSONObject(File(fixtures, "extract.json").readText())
        val password = table.getString("password")
        val cases = table.getJSONObject("fixtures")
        var checked = 0
        for (name in cases.keys()) {
            // The large ones are written by the web's and the core's suites; this suite reads what is committed.
            if (!File(fixtures, name).exists()) continue
            checked++
            val expected = cases.getJSONObject(name)
            val given = if (expected.optBoolean("password")) password else null
            val wanted = expected.getString("outcome")
            if (wanted != "ok") {
                assertEquals(name, wanted, outcome(name, given))
                continue
            }
            val (plan, files) = extract(name, given)
            val (folders, _) = paths(plan)
            val wantedFolders = expected.getJSONArray("folders").let { array -> (0 until array.length()).map { array.getString(it) } }
            assertEquals(name, wantedFolders, folders)
            val wantedFiles = expected.getJSONArray("files").let { array ->
                (0 until array.length()).associate { array.getJSONObject(it).let { file -> file.getString("path") to file.getString("sha256") } }
            }
            assertEquals(name, wantedFiles, files)
            val wantedLeft = expected.getJSONArray("left").let { array ->
                (0 until array.length()).map { array.getJSONArray(it).let { pair -> pair.getString(0) to pair.getString(1) } }
            }
            assertEquals(name, wantedLeft, plan.left.map { it.path to it.reason })
            assertEquals(name, expected.getInt("mac").toUInt(), plan.mac)
            assertEquals(name, expected.getInt("depth").toUInt(), plan.depth)
            expected.optString("withoutPassword").takeIf { it.isNotEmpty() }?.let { assertEquals(name, it, outcome(name, null)) }
            expected.optString("wrongPassword").takeIf { it.isNotEmpty() }?.let { assertEquals(name, it, outcome(name, "not the password")) }
        }
        assertTrue("checked $checked", checked >= 25)
    }

    @Test
    fun anEntryIsHeldWholeOnlyWithinTheHeapAndTheDevicesMemory() {
        // An 8 GB phone whose app heap is 192 MB: one entry held whole is at most a third of the heap.
        assertEquals(64uL shl 20, Extract.limits(8L shl 30, 192L shl 20).holdBytes)
        assertEquals(256uL shl 20, Extract.limits(8L shl 30, 1L shl 30).holdBytes)
        assertEquals(128uL shl 20, extractLimits(2uL shl 30).holdBytes)
        // Past it, an entry is never held: refused whole before a byte is read (it streams instead).
        val control = RunControl(60_000uL, null)
        val session = ZipArchiveSession.openLocal(Bytes(File(fixtures, "extract-tree.zip").readBytes()), control)
        try {
            val file = session.extractionPlan().files.first { it.size > 1uL }
            try {
                session.extractFile(file.index, file.size - 1uL, control)
                fail("held past the cap")
            } catch (refused: ArchiveException.Refused) {
                assertEquals("entry-too-large", refused.code)
            }
        } finally {
            session.closeArchive()
        }
    }

    /* `index` streamed through an EntryStream of `capacity`, read five bytes at a time on a thread of its own, as an upload's are. */
    private class Streamed(val produced: Throwable?, val read: ByteArray, val refused: Throwable?)

    private fun streamed(session: ZipArchiveSession, index: UInt, size: Long, control: RunControl, capacity: Int = 7): Streamed {
        val stream = EntryStream(size, capacity, control)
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
        val produced = try {
            session.extractFileTo(index, stream, control)
            stream.finish()
            null
        } catch (error: Throwable) {
            stream.abandon(error)
            error
        }
        reader.join(30_000)
        return Streamed(produced, read.toByteArray(), refused)
    }

    @Test
    fun aFileTooLargeToHoldStreamsIntoItsUploadByteForByte() {
        val control = RunControl(60_000uL, null)
        val session = ZipArchiveSession.openLocal(Bytes(File(fixtures, "extract-tree.zip").readBytes()), control)
        try {
            for (file in session.extractionPlan().files) {
                val whole = session.extractFile(file.index, file.size, control)
                val out = streamed(session, file.index, file.size.toLong(), control)
                assertEquals(file.name, null, out.produced)
                assertEquals(file.name, null, out.refused)
                assertTrue(file.name, whole.contentEquals(out.read))
            }
        } finally {
            session.closeArchive()
        }
    }

    @Test
    fun aStreamedEntryThatIsDamagedOrLiesAboutItsSizeNeverReachesItsUploadWhole() {
        // A late CRC, a size declared short of the stream, and a stream that ends short of its size.
        for ((name, code) in listOf("extract-late-crc.zip" to "crc", "declares-1k.zip" to "size", "short.zip" to "short")) {
            val control = RunControl(60_000uL, null)
            val session = ZipArchiveSession.openLocal(Bytes(File(fixtures, name).readBytes()), control)
            try {
                var refusedOne = false
                for (file in session.extractionPlan().files.filter { it.size > 0uL }) {
                    val out = streamed(session, file.index, file.size.toLong(), control)
                    val said = (out.produced as? ArchiveException.Refused)?.code ?: continue
                    refusedOne = true
                    assertEquals(name, code, said)
                    // The upload's last read failed: it never had the declared bytes to complete with.
                    assertTrue(name, out.refused != null)
                    assertTrue(name, out.read.size.toLong() < file.size.toLong())
                }
                assertTrue(name, refusedOne)
            } finally {
                session.closeArchive()
            }
        }
    }

    @Test
    fun aStreamTakesNoByteMoreThanItsSizeAndNoFewerAndIsReadOnce() {
        val long = EntryStream(4)
        try {
            long.write(byteArrayOf(1, 2, 3, 4, 5))
            fail("took a byte past its size")
        } catch (_: com.hushos.core.FetchException) {
        }
        val short = EntryStream(4)
        short.write(byteArrayOf(1, 2, 3))
        short.finish()
        try {
            short.read(0, ByteArray(3))
            fail("read a stream that ended short")
        } catch (_: EntryStreamFailure.TooShort) {
        }
        val once = EntryStream(4)
        once.write(byteArrayOf(1, 2, 3, 4))
        once.finish()
        once.read(0, ByteArray(2))
        try {
            once.read(0, ByteArray(2))
            fail("read again from its start")
        } catch (_: EntryStreamFailure.Again) {
        }
    }

    @Test
    fun wordsNamesAndDepthAreTheWebs() {
        assertEquals("This archive is damaged, or isn’t something HushOS can read.", Extract.words("crc"))
        assertEquals(Extract.words("crc"), Extract.words("short"))
        assertEquals("Nothing in this archive can be extracted.", Extract.words("empty"))
        assertEquals("Photos", Extract.folderName("Photos.zip"))
        assertEquals("site", Extract.folderName("site.tar.gz"))
        assertEquals(".zip", Extract.folderName(".zip"))
        // Only a name no folder can have left: it keeps its own.
        assertEquals("..zip", Extract.folderName("..zip"))
        assertEquals("...zip", Extract.folderName("...zip"))
        assertEquals("...", Extract.folderName("....zip"))
        val left = listOf(ExtractLeft("link", "link"), ExtractLeft("../evil.txt", "unsafe-path"), ExtractLeft("fifo", "special"), ExtractLeft("d", "too-deep"))
        assertEquals("Left out: “link” (a link) and “../evil.txt” (outside the folder).", Extract.leftWords(left.take(2)))
        assertEquals("Left out: “link” (a link), “../evil.txt” (outside the folder), “fifo” (a special file) and 1 more.", Extract.leftWords(left))
        assertTrue(Extract.fits(31, 32u))
        assertFalse(Extract.fits(32, 32u))
    }

    @Test
    fun theArraysWaitingForUploadAreHeldToTheHeapAndFourUploadsAtOnce() {
        val control = RunControl(60_000uL, null)
        val allowance = Extract.Allowance(100L, uploads = 4)
        // One file always fits when nothing else is held, even one past the allowance.
        allowance.take(150L, control)
        assertEquals(150L, allowance.holding)
        allowance.give(150L)
        allowance.take(60L, control)
        // A second that would pass the heap's share waits until the first's array goes.
        val second = Thread { allowance.take(60L, control) }.apply { start() }
        Thread.sleep(300)
        assertTrue(second.isAlive)
        assertEquals(60L, allowance.holding)
        allowance.give(60L)
        second.join(5_000)
        assertFalse(second.isAlive)
        assertEquals(60L, allowance.holding)
        // Four small files at once take every slot: a fifth waits, and a cancel ends its wait.
        repeat(3) { allowance.take(1L, control) }
        var ended: Throwable? = null
        val fifth = Thread { try { allowance.take(1L, control) } catch (error: Throwable) { ended = error } }.apply { start() }
        Thread.sleep(300)
        assertTrue(fifth.isAlive)
        control.cancel()
        fifth.join(5_000)
        assertFalse(fifth.isAlive)
        assertTrue(ended != null)
    }

    @Test
    fun aFilesHoldIsGivenBackExactlyOnceWhoeverGivesItBack() {
        var givenBack = 0
        val lease = com.hushos.app.data.transfers.ImagesPdf.Lease { _, _ -> givenBack++ }
        lease.take(10uL, 0uL)
        val allowance = Extract.Allowance(100L)
        allowance.take(10L, RunControl(60_000uL, null))
        val held = Extract.Held(lease, allowance, 10L)
        // The upload's finally and the clean-up both give it back: once.
        held.release()
        held.release()
        assertEquals(1, givenBack)
        assertEquals(0L, allowance.holding)
    }

    @Test
    fun aSaveRunThatStartsAfterAStopIsRefusedSoItCancelsItself() {
        val late = Extract.LateHolder<Any>()
        assertEquals(null, late.stop())
        assertFalse(late.set(Any()))
        assertEquals(null, late.run)
        val early = Extract.LateHolder<Any>()
        val run = Any()
        assertTrue(early.set(run))
        assertTrue(early.stop() === run)
    }

    @Test
    fun aWaitOnTheSavePathIsNoStallAndEndsWithTheRun() = runBlocking {
        // Folders taking three seconds under a watchdog of two: the run goes on.
        val waited = ToolRuns.shared.run("Extracting", watchdogMillis = 2_000, pollMillis = 200) { control ->
            Extract.waiting(control) { Thread.sleep(3_000) }
            true
        }
        assertTrue(waited)
        // Cancelled while it waits: the wait ends at once, and so does the run.
        val running = async {
            runCatching { ToolRuns.shared.run("Extracting") { control -> Extract.waiting(control) { Thread.sleep(60_000) }; true } }
        }
        delay(300)
        val started = System.currentTimeMillis()
        running.cancel()
        running.join()
        assertTrue(System.currentTimeMillis() - started < 5_000)
    }
}
