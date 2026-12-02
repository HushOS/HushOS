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
    private val fixtures = java.io.File("../../../e2e/fixtures/images/convert")
    private fun fixture(name: String) = java.io.File(fixtures, name).readBytes()

    private fun opened(id: String, name: String, mime: String? = null, version: String? = "v-original", parent: String? = "folder",
                       size: Long? = null, missing: Boolean = false): Opened {
        val current = version?.let { VersionView(it, "o", "", "ready", 3u, 1, "n", null, null, null, objectStatus = if (missing) "missing" else null) }
        val node = NodeView(id, "ws", parent, if (version == null) "folder" else "file", 1uL, 1uL, "", 1uL, "", current, null, null, null)
        return Opened(node, NodeMetadata(name, mime, size?.toULong(), null, emptyMap()))
    }

    private val folder = opened("folder", "Holiday", version = null, parent = "root")
    private val cleanedBytes = "cleaned".toByteArray()

    private inner class FakeDrive(var file: Opened, versions: List<String> = listOf("v-original"), val mints: Boolean = true) : ImageClean.Drive {
        val versions = versions.toMutableList()
        val stuck = HashSet<String>()
        val discarded = ArrayList<String>()
        /* The version each deletion was held to. */
        val namedCurrent = ArrayList<String>()
        /* A server from before held deletes: their route answers 404. */
        var fromBefore = false
        /* Deletes that land, their answer lost on the way back. */
        val loseAnswer = HashSet<String>()
        val files = ArrayList<Triple<String, String, ByteArray>>()
        val made = ArrayList<Pair<String, String?>>()
        var stale = false
        var ended = 0
        var cancelled = 0
        var cancelOutcome: SaveRunStopped? = null
        var cleanedAs: ImageFormat? = null
        var read = false
        var released = 0
        var clean: suspend () -> Unit = {}
        var onDiscard: () -> Unit = {}
        /* While the bytes go up, before the completion is sent; then, as SaveRun does, the hold is asked. */
        var uploading: () -> Unit = {}
        var hold: () -> Boolean = { true }
        private fun complete() {
            uploading()
            if (!hold()) throw IllegalStateException("This was closed before the save finished.")
        }
        override fun target(item: Opened) = folder to file
        override suspend fun clean(item: Opened, format: ImageFormat): Pair<ImageConvert.Converted, () -> Unit> {
            read = true
            cleanedAs = format
            clean()
            return ImageConvert.Converted(cleanedBytes, null, ConvertedSize(1u, 1u, false)) to { released++ }
        }
        override fun sources(item: Opened): SaveSources = SaveSources.OwnWriting
        override fun start(targets: List<Opened>, results: List<PlannedResult>) = object : ImageClean.Run {
            override fun file(bytes: ByteArray, name: String, mime: String, sources: SaveSources, thumbnail: ByteArray?, folder: Opened): Pair<Opened, String?> {
                complete()
                files += Triple(name, folder.id, bytes)
                return opened("copy-1", name) to (if (mints) "ver-1" else null)
            }
            override fun version(bytes: ByteArray, file: Opened, folder: Opened, startedFrom: String?, sources: SaveSources, mime: String,
                                 thumbnail: ByteArray?): VersionSaved {
                complete()
                made += file.id to startedFrom
                if (stale) return VersionSaved.Stale("v-theirs")
                return VersionSaved.Saved(file, if (mints) "ver-1" else null)
            }
            override fun end() { ended++ }
            override fun cancel(): SaveRunStopped? { cancelled++; return cancelOutcome }
            override fun holdTo(stillOn: () -> Boolean) { hold = stillOn }
        }
        override fun versions(item: Opened) = versions.mapIndexed { index, id ->
            VersionListView(id, "o-$id", "", "ready", 3u, "n", null, index == 0, "2026-12-01", if (index == 0) null else "2026-12-01")
        }
        override fun discard(version: VersionListView, item: Opened, whileCurrent: String) {
            discarded += version.id
            namedCurrent += whileCurrent
            if (fromBefore) throw com.hushos.app.data.drive.HeldDeleteUnsupported()
            onDiscard()
            // As the server does: refused stale once `whileCurrent` isn't current (under the file's lock), the current
            // version is never deleted, a stuck one refuses.
            if (versions.firstOrNull() != whileCurrent) throw com.hushos.app.data.editor.VersionMovedOn()
            if (version.id in stuck || versions.firstOrNull() == version.id) throw IllegalStateException("refused")
            versions.remove(version.id)
            if (version.id in loseAnswer) throw java.io.IOException("No answer.")
        }
    }

    private suspend fun clean(drive: FakeDrive, mode: ImageClean.Mode, startedFrom: String = "v-original") =
        ImageClean.make(drive, drive.file, mode, startedFrom)

    @Test
    fun offeredForTheImagesTheModuleCleansAndNothingElse() {
        assertEquals(ImageClean.Plan(ImageFormat.JPEG, true), ImageClean.plan(opened("p", "IMG_0001.jpg")))
        assertEquals(ImageClean.Plan(ImageFormat.JPEG, true), ImageClean.plan(opened("p", "scan", mime = "image/jpeg")))
        assertEquals(ImageClean.Plan(ImageFormat.PNG, true), ImageClean.plan(opened("p", "Beach.PNG")))
        assertEquals(ImageClean.Plan(ImageFormat.WEBP, true), ImageClean.plan(opened("p", "sticker.webp")))
        assertEquals(ImageClean.Plan(ImageFormat.JPEG, false), ImageClean.plan(opened("p", "IMG_0002.HEIC")))
        assertEquals(ImageClean.Plan(ImageFormat.JPEG, false), ImageClean.plan(opened("p", "IMG_0003", mime = "image/heif")))
        for (name in listOf("animation.gif", "photo.avif", "bitmap.bmp", "notes.md", "report.pdf", "jpg")) assertNull(name, ImageClean.plan(opened("p", name)))
        // A typed kind decides: a PDF named like a photo isn't offered; typed as moving, neither.
        assertNull(ImageClean.plan(opened("p", "looks-like.jpg", mime = "application/pdf")))
        assertNull(ImageClean.plan(opened("p", "burst", mime = "image/heic-sequence")))
        assertNull(ImageClean.plan(opened("p", "spinner.png", mime = "image/apng")))
        // Nothing to read: no cleaning, and no replacement to confirm.
        assertNull(ImageClean.plan(opened("p", "IMG.jpg", missing = true)))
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
    fun movingImagesAreToldFromStillOnesByTheirBytes() {
        for (name in listOf("animated.webp", "animated.png", "animated.gif")) assertTrue(name, ImageClean.isAnimated(fixture(name)))
        for (name in listOf("still.webp", "quadrants.jpg", "wide.png", "transparent.png", "quadrants.heic")) assertFalse(name, ImageClean.isAnimated(fixture(name)))
        fun ftyp(vararg brands: String): ByteArray {
            val body = (listOf(brands[0], "\u0000\u0000\u0000\u0000") + brands.drop(1)).joinToString("").toByteArray(Charsets.ISO_8859_1)
            val box = java.nio.ByteBuffer.allocate(8 + body.size).putInt(8 + body.size).put("ftyp".toByteArray()).put(body)
            return box.array()
        }
        assertTrue(ImageClean.isAnimated(ftyp("msf1", "heic", "mif1")))
        assertFalse(ImageClean.isAnimated(ftyp("heic", "mif1", "heic")))
        // The cleaning itself refuses one before anything is decoded.
        assertEquals("animated", assertThrows(ImageConvert.Refused::class.java) {
            ImageClean.cleaned(fixture("animated.webp"), ImageFormat.WEBP, 100_000_000L, 1L shl 28)
        }.code)
    }

    @Test
    fun aCopyIsWhatIsSharedBesideTheOriginalWhichGetsNoVersion() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.HEIC"))
        val cleaned = clean(drive, ImageClean.Mode.COPY)
        assertEquals(ImageFormat.JPEG, drive.cleanedAs)
        assertEquals(1, drive.files.size)
        assertEquals("quadrants (cleaned).jpg", drive.files[0].first)
        assertEquals("folder", drive.files[0].second)
        assertTrue(drive.files[0].third.contentEquals(cleanedBytes))
        assertTrue(drive.made.isEmpty())
        assertTrue(drive.discarded.isEmpty())
        assertNotEquals(drive.file.id, cleaned.item.id)
        // The version the grant is held to: the one this save minted.
        assertEquals("ver-1", cleaned.versionId)
        assertEquals(1, drive.released)
        cleaned.keep()
        assertEquals(1, drive.ended)
        assertEquals(0, drive.cancelled)
    }

    @Test
    fun aCopyWhoseVersionCanNotBeToldIsDeletedAgain() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), mints = false)
        assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.COPY) } }
        assertEquals(1, drive.cancelled)
        assertEquals(0, drive.ended)
    }

    @Test
    fun aCopyThatIsNotSharedAfterAllIsDeletedAndSaysHow() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"))
        drive.cancelOutcome = SaveRunStopped(SaveRunStopped.Reason.CANCELLED, "Some of what was made may still be there.", SaveCleanup.LEFT)
        val stopped = clean(drive, ImageClean.Mode.COPY).drop()
        assertEquals(1, drive.cancelled)
        assertEquals(SaveCleanup.LEFT, stopped?.cleanup)
        assertEquals(0, drive.ended)
    }

    @Test
    fun stoppedWhileItCleansLeavesNothing() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"))
        val job = Job()
        drive.clean = { job.cancel() }
        assertThrows(CancellationException::class.java) {
            runBlocking { withContext(job) { clean(drive, ImageClean.Mode.COPY) } }
        }
        assertTrue(drive.files.isEmpty())
        assertEquals(1, drive.cancelled)
        assertEquals(1, drive.released)
    }

    @Test
    fun aHeicIsNeverReplaced() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.heic"))
        assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.REPLACE) } }
        assertNull(drive.cleanedAs)
        assertTrue(drive.made.isEmpty())
    }

    @Test
    fun whatIsReadIsTheVersionTheSheetOpenedNeverOneSeenSince() = runBlocking {
        // A refresh brought in another device's save: never read, never saved over, nothing deleted.
        val drive = FakeDrive(opened("photo", "quadrants.jpg", version = "v-theirs"), listOf("v-theirs", "v-original"))
        val refused = assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.REPLACE) } }
        assertEquals(ImageClean.staleWords("quadrants.jpg"), refused.message)
        assertFalse(drive.read)
        assertTrue(drive.made.isEmpty())
        assertTrue(drive.discarded.isEmpty())
    }

    @Test
    fun aListedFileTooLargeIsRefusedBeforeItIsRead() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg", size = 65L shl 20))
        assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.COPY) } }
        assertFalse(drive.read)
    }

    @Test
    fun replacingSavesOnTheVersionTheSheetOpenedThenDeletesEveryEarlierOne() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("ver-1", "v-original", "v-older"))
        val cleaned = clean(drive, ImageClean.Mode.REPLACE)
        assertEquals(listOf("photo" to "v-original"), drive.made)
        assertTrue(drive.files.isEmpty())
        assertEquals(listOf("v-original", "v-older"), drive.discarded)
        assertEquals(listOf("ver-1"), drive.versions)
        assertEquals("photo", cleaned.item.id)
        assertEquals("ver-1", cleaned.versionId)
        assertEquals(1, drive.ended)
        assertEquals(0, drive.cancelled)
    }

    @Test
    fun aReplacementWhoseVersionCanNotBeToldDeletesNothing() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("v-theirs", "v-clean", "v-original"), mints = false)
        val refused = assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.REPLACE) } }
        assertEquals(ImageClean.unknownVersionWords("quadrants.jpg"), refused.message)
        assertTrue(drive.discarded.isEmpty())
    }

    @Test
    fun theListDeletedFromMustNameTheCleanedVersionCurrent() = runBlocking {
        // Someone else saved twice on top: deleting from this list would lose their first save.
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("v-theirs-2", "v-theirs-1", "ver-1", "v-original"))
        val refused = assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.REPLACE) } }
        assertEquals(ImageClean.purgeWords("quadrants.jpg"), refused.message)
        assertTrue(drive.discarded.isEmpty())
    }

    @Test
    fun anEarlierVersionThatWillNotGoStopsItSoNothingIsShared() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("ver-1", "v-original"))
        drive.stuck += "v-original"
        val refused = assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.REPLACE) } }
        assertEquals(ImageClean.purgeWords("quadrants.jpg"), refused.message)
    }

    @Test
    fun deletingStopsAtTheFirstVersionTheServerRefusesAsStale() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("ver-1", "v-a", "v-b", "v-c"))
        // Between the first deletion and the second, another device saves: theirs is current.
        var deletions = 0
        drive.onDiscard = { if (++deletions == 2) drive.versions.add(0, "v-theirs") }
        val refused = assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.REPLACE) } }
        assertEquals(ImageClean.purgeWords("quadrants.jpg"), refused.message)
        // Each deletion was held to the cleaned version; the second was refused stale and nothing after it was asked.
        assertTrue(drive.namedCurrent.all { it == "ver-1" })
        assertEquals(listOf("v-a", "v-b"), drive.discarded)
        assertEquals(listOf("v-theirs", "ver-1", "v-b", "v-c"), drive.versions)
    }

    @Test
    fun aServerFromBeforeHeldDeletesDeletesNothingSharesNothingAndSaysWhy() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("ver-1", "v-a", "v-b"))
        drive.fromBefore = true
        val refused = assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.REPLACE) } }
        assertEquals(ImageClean.purgeUnsupportedWords("quadrants.jpg"), refused.message)
        assertEquals(listOf("v-a"), drive.discarded)
        assertEquals(listOf("ver-1", "v-a", "v-b"), drive.versions)
    }

    @Test
    fun aDeleteThatLandedButLostItsAnswerCountsOnceTheHistoryShowsItGone() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("ver-1", "v-a", "v-b"))
        drive.loseAnswer += "v-a"
        val cleaned = clean(drive, ImageClean.Mode.REPLACE)
        assertEquals("ver-1", cleaned.versionId)
        assertEquals(listOf("ver-1"), drive.versions)
    }

    @Test
    fun aSheetClosedWhileItDeletesStopsBeforeTheNext() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("ver-1", "v-original", "v-older"))
        val job = Job()
        drive.onDiscard = { job.cancel() }
        assertThrows(CancellationException::class.java) {
            runBlocking { withContext(job) { clean(drive, ImageClean.Mode.REPLACE) } }
        }
        assertEquals(1, drive.discarded.size)
    }

    @Test
    fun aHeifFileClaimingMoreBrandsThanAnyImageHasIsRefusedNotWalked() {
        fun ftyp(vararg brands: String): ByteArray {
            val body = (listOf(brands[0], "\u0000\u0000\u0000\u0000") + brands.drop(1)).joinToString("").toByteArray(Charsets.ISO_8859_1)
            return java.nio.ByteBuffer.allocate(8 + body.size).putInt(8 + body.size).put("ftyp".toByteArray()).put(body).array()
        }
        assertFalse(ImageClean.isAnimated(ftyp("heic", *Array(64) { "mif1" })))
        assertTrue(ImageClean.isAnimated(ftyp("heic", *Array(65) { "mif1" })))
    }

    /* Motion photos (e2e/fixtures/images/convert/make_motion.py): a JPEG with its video after the picture. */
    @Test
    fun aMotionPhotoIsToldFromAStillByItsBytes() {
        for (name in listOf("motion-google.jpg", "motion-microvideo.jpg", "motion-samsung.jpg")) assertTrue(name, ImageClean.isMotionPhoto(fixture(name)))
        for (name in listOf("motion-off.jpg", "quadrants.jpg", "quadrants.heic", "still.webp", "wide.png")) assertFalse(name, ImageClean.isMotionPhoto(fixture(name)))
        fun box(type: String, body: ByteArray) = java.nio.ByteBuffer.allocate(8 + body.size).putInt(8 + body.size).put(type.toByteArray()).put(body).array()
        val still = box("ftyp", "heic\u0000\u0000\u0000\u0000mif1heic".toByteArray(Charsets.ISO_8859_1))
        assertFalse(ImageClean.isMotionPhoto(still))
        assertTrue(ImageClean.isMotionPhoto(still + box("mpvd", ByteArray(4))))
        // The cleaning itself refuses one before anything is decoded.
        assertEquals("motion", assertThrows(ImageConvert.Refused::class.java) {
            ImageClean.cleaned(fixture("motion-google.jpg"), ImageFormat.JPEG, 100_000_000L, 1L shl 28)
        }.code)
    }

    @Test
    fun aSheetClosedWhileTheReplacementUploadsSendsNoCompletion() {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("v-original"))
        val job = Job()
        drive.uploading = { job.cancel() }
        assertThrows(Throwable::class.java) { runBlocking { withContext(job) { clean(drive, ImageClean.Mode.REPLACE) } } }
        // No new version became current after the sheet closed, and nothing was deleted.
        assertTrue(drive.made.isEmpty())
        assertTrue(drive.discarded.isEmpty())
        assertEquals(listOf("v-original"), drive.versions)
    }

    @Test
    fun aSheetClosedWhileTheCopyUploadsSendsNoCompletion() {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"))
        val job = Job()
        drive.uploading = { job.cancel() }
        assertThrows(Throwable::class.java) { runBlocking { withContext(job) { clean(drive, ImageClean.Mode.COPY) } } }
        assertTrue(drive.files.isEmpty())
        assertEquals(1, drive.cancelled)
    }

    @Test
    fun someoneElsesVersionSinceReplacesNothingAndDeletesNothing() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("v-theirs", "v-original"))
        drive.stale = true
        val refused = assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.REPLACE) } }
        assertEquals(ImageClean.staleWords("quadrants.jpg"), refused.message)
        assertTrue(drive.discarded.isEmpty())
    }

    @Test
    fun theQuestionNamesWhoCouldAlreadyHaveIt() {
        assertEquals("", ImageClean.alreadyOpened(emptyList(), linked = false))
        assertEquals("Sam Okafor could already have opened or kept it.", ImageClean.alreadyOpened(listOf("Sam Okafor"), linked = false))
        assertEquals("Priya Nair and anyone with a link could already have opened or kept it.", ImageClean.alreadyOpened(listOf("Priya Nair"), linked = true))
        assertEquals("A, B and 2 others could already have opened or kept it.", ImageClean.alreadyOpened(listOf("A", "B", "C", "D"), linked = false))
    }
}
