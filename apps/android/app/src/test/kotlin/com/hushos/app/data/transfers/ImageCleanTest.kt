package com.hushos.app.data.transfers

import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.VersionListView
import com.hushos.app.data.drive.VersionView
import com.hushos.app.data.vault.Opened
import com.hushos.core.ConvertedSize
import com.hushos.core.ImageFormat
import com.hushos.core.NodeMetadata
import com.hushos.core.PlannedResult
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * Sharing a photo without its location and camera details (ImageClean.kt; the web's clean-copy.ts, the iPhone's
 * ImageClean.swift). The drive and its save run are stand-ins that keep what was saved and a file's versions; the
 * cleaning's bytes are the device test's (ImageConvertDeviceTest, ImageDecoder on a phone). What must hold: what the sheet
 * shares is the cleaned image as a new file beside the original, which gets no version; a copy that isn't shared, or a
 * clean that stops, leaves nothing; a replacement saves on the version it started from and deletes every earlier one,
 * and refuses to go on while one is left; a HEIC is never replaced; only the images the module cleans are offered.
 */
class ImageCleanTest {
    private fun opened(id: String, name: String, mime: String? = null, version: String? = "v-original", parent: String? = "folder"): Opened {
        val current = version?.let { VersionView(it, "o", "", "ready", 3u, 1, "n", null, null, null) }
        val node = NodeView(id, "ws", parent, if (version == null) "folder" else "file", 1uL, 1uL, "", 1uL, "", current, null, null, null)
        return Opened(node, NodeMetadata(name, mime, null, null, emptyMap()))
    }

    private val folder = opened("folder", "Holiday", version = null, parent = "root")
    private val cleanedBytes = "cleaned".toByteArray()

    private inner class FakeDrive(var file: Opened, versions: List<String> = listOf("v-original")) : ImageClean.Drive {
        val versions = versions.toMutableList()
        val stuck = HashSet<String>()
        val discarded = ArrayList<String>()
        val files = ArrayList<Triple<String, String, ByteArray>>()
        val made = ArrayList<Pair<String, String?>>()
        var stale = false
        var ended = 0
        var cancelled = 0
        var cleanedAs: ImageFormat? = null
        var released = 0
        var clean: suspend () -> Unit = {}
        override fun target(item: Opened) = folder to file
        override suspend fun clean(item: Opened, format: ImageFormat): Pair<ImageConvert.Converted, () -> Unit> {
            cleanedAs = format
            clean()
            return ImageConvert.Converted(cleanedBytes, null, ConvertedSize(1u, 1u, false)) to { released++ }
        }
        override fun sources(item: Opened): SaveSources = SaveSources.OwnWriting
        override fun start(targets: List<Opened>, results: List<PlannedResult>) = object : ImageClean.Run {
            override fun file(bytes: ByteArray, name: String, mime: String, sources: SaveSources, thumbnail: ByteArray?, folder: Opened): Opened {
                files += Triple(name, folder.id, bytes)
                return opened("copy-1", name)
            }
            override fun version(bytes: ByteArray, file: Opened, folder: Opened, startedFrom: String?, sources: SaveSources, mime: String,
                                 thumbnail: ByteArray?): VersionSaved {
                made += file.id to startedFrom
                if (stale) return VersionSaved.Stale("v-theirs")
                return VersionSaved.Saved(file, null)
            }
            override fun end() { ended++ }
            override fun cancel() { cancelled++ }
        }
        override fun versions(item: Opened) = versions.mapIndexed { index, id ->
            VersionListView(id, "o-$id", "", "ready", 3u, "n", null, index == 0, "2026-12-01", if (index == 0) null else "2026-12-01")
        }
        override fun discard(version: VersionListView, item: Opened) {
            discarded += version.id
            if (version.id in stuck) throw IllegalStateException("refused")
            versions.remove(version.id)
        }
    }

    @Test
    fun offeredForTheImagesTheModuleCleansAndNothingElse() {
        assertEquals(ImageClean.Plan(ImageFormat.JPEG, true), ImageClean.plan(opened("p", "IMG_0001.jpg")))
        assertEquals(ImageClean.Plan(ImageFormat.JPEG, true), ImageClean.plan(opened("p", "scan", mime = "image/jpeg")))
        assertEquals(ImageClean.Plan(ImageFormat.PNG, true), ImageClean.plan(opened("p", "Beach.PNG")))
        assertEquals(ImageClean.Plan(ImageFormat.WEBP, true), ImageClean.plan(opened("p", "sticker.webp")))
        assertEquals(ImageClean.Plan(ImageFormat.JPEG, false), ImageClean.plan(opened("p", "IMG_0002.HEIC")))
        assertEquals(ImageClean.Plan(ImageFormat.JPEG, false), ImageClean.plan(opened("p", "IMG_0003", mime = "image/heif")))
        for (name in listOf("animation.gif", "photo.avif", "bitmap.bmp", "notes.md", "report.pdf", "jpg")) assertNull(name, ImageClean.plan(opened("p", name)))
        // A typed kind decides: a PDF named like a photo isn't offered.
        assertNull(ImageClean.plan(opened("p", "looks-like.jpg", mime = "application/pdf")))
        assertNull(ImageClean.plan(folder))
    }

    @Test
    fun theCopyIsNamedCleanedInItsCleanedFormatAsOnTheWeb() {
        assertEquals("IMG_0001 (cleaned).jpg", ImageClean.cleanedName("IMG_0001.HEIC", ImageFormat.JPEG))
        assertEquals("Beach (cleaned).png", ImageClean.cleanedName("Beach.png", ImageFormat.PNG))
        assertEquals(".hidden (cleaned).jpg", ImageClean.cleanedName(".hidden.jpeg", ImageFormat.JPEG))
        assertEquals("no-extension (cleaned).jpg", ImageClean.cleanedName("no-extension", ImageFormat.JPEG))
    }

    @Test
    fun aCopyIsWhatIsSharedBesideTheOriginalWhichGetsNoVersion() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.HEIC"))
        val cleaned = ImageClean.make(drive, drive.file, ImageClean.Mode.COPY)
        assertEquals(ImageFormat.JPEG, drive.cleanedAs)
        assertEquals(1, drive.files.size)
        assertEquals("quadrants (cleaned).jpg", drive.files[0].first)
        assertEquals("folder", drive.files[0].second)
        // What went to the save path is what the cleaning made, never the original's bytes.
        assertTrue(drive.files[0].third.contentEquals(cleanedBytes))
        assertTrue(drive.made.isEmpty())
        assertTrue(drive.discarded.isEmpty())
        assertNotEquals(drive.file.id, cleaned.item.id)
        assertEquals(1, drive.released)
        cleaned.keep()
        assertEquals(1, drive.ended)
        assertEquals(0, drive.cancelled)
    }

    @Test
    fun aCopyThatIsNotSharedAfterAllIsDeletedAgain() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"))
        ImageClean.make(drive, drive.file, ImageClean.Mode.COPY).drop()
        assertEquals(1, drive.cancelled)
        assertEquals(0, drive.ended)
    }

    @Test
    fun stoppedWhileItCleansLeavesNothing() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"))
        val job = Job()
        drive.clean = { job.cancel() }
        assertThrows(CancellationException::class.java) {
            runBlocking { withContext(job) { ImageClean.make(drive, drive.file, ImageClean.Mode.COPY) } }
        }
        assertTrue(drive.files.isEmpty())
        assertEquals(1, drive.cancelled)
        assertEquals(1, drive.released)
    }

    @Test
    fun aHeicIsNeverReplaced() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.heic"))
        assertThrows(ImageConvertRefused::class.java) { runBlocking { ImageClean.make(drive, drive.file, ImageClean.Mode.REPLACE) } }
        assertNull(drive.cleanedAs)
        assertTrue(drive.made.isEmpty())
    }

    @Test
    fun replacingSavesOnTheVersionItStartedFromThenDeletesEveryEarlierOne() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("v-clean", "v-original"))
        val cleaned = ImageClean.make(drive, drive.file, ImageClean.Mode.REPLACE)
        assertEquals(listOf("photo" to "v-original"), drive.made)
        assertTrue(drive.files.isEmpty())
        assertEquals(listOf("v-original"), drive.discarded)
        assertEquals(listOf("v-clean"), drive.versions)
        assertEquals("photo", cleaned.item.id)
        // The version is kept whatever happens next: its run ended, never cancelled.
        assertEquals(1, drive.ended)
        assertEquals(0, drive.cancelled)
    }

    @Test
    fun anEarlierVersionThatWillNotGoStopsItSoNothingIsShared() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("v-clean", "v-original"))
        drive.stuck += "v-original"
        val refused = assertThrows(ImageConvertRefused::class.java) { runBlocking { ImageClean.make(drive, drive.file, ImageClean.Mode.REPLACE) } }
        assertEquals(ImageClean.purgeWords("quadrants.jpg"), refused.message)
    }

    @Test
    fun someoneElsesVersionSinceReplacesNothingAndDeletesNothing() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("v-theirs", "v-original"))
        drive.stale = true
        val refused = assertThrows(ImageConvertRefused::class.java) { runBlocking { ImageClean.make(drive, drive.file, ImageClean.Mode.REPLACE) } }
        assertEquals(ImageClean.staleWords("quadrants.jpg"), refused.message)
        assertTrue(drive.discarded.isEmpty())
        assertFalse(drive.versions.isEmpty())
    }

    @Test
    fun theQuestionNamesWhoCouldAlreadyHaveIt() {
        assertEquals("", ImageClean.alreadyOpened(emptyList(), linked = false))
        assertEquals("Sam Okafor could already have opened or kept it.", ImageClean.alreadyOpened(listOf("Sam Okafor"), linked = false))
        assertEquals("Priya Nair and anyone with a link could already have opened or kept it.", ImageClean.alreadyOpened(listOf("Priya Nair"), linked = true))
        assertEquals("A, B and 2 others could already have opened or kept it.", ImageClean.alreadyOpened(listOf("A", "B", "C", "D"), linked = false))
    }
}
