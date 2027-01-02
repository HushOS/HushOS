package com.hushos.app.data.transfers

import com.hushos.app.data.vault.ChangesShown
import com.hushos.app.data.shownChanges
import kotlinx.coroutines.launch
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
        /* The version each deletion was held to. */
        val deletes = ArrayList<String>()
        /* What the server answers a delete with, which then deletes nothing; and whether one that did loses its answer. */
        var refuses: Exception? = null
        var losesAnswer = false
        /* The file's changes, as the server counts them. */
        var changes = versions.size
        /* A server that doesn't tell of them. */
        var countless = false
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
        /* Once the history was looked at, before the delete is asked for. */
        var beforeDelete: () -> Unit = {}
        /* Whether this person's session, and the file's family, still stand. */
        var stands = true
        /* Versions this person may not delete. */
        var others: Set<String> = emptySet()
        /* While the bytes go up, before the completion is sent; then, as SaveRun does, the hold is asked. */
        var uploading: () -> Unit = {}
        var hold: () -> Boolean = { true }
        private fun complete() {
            uploading()
            if (!hold()) throw IllegalStateException("This was closed before the save finished.")
        }
        /* A family's setting that no longer lets this person share. */
        var mayNotShare: Exception? = null
        var retired = 0
        var listedIn = "folder"
        var retires = true
        /* The copies asked to be removed by their version, and how that goes. */
        val removed = ArrayList<Pair<String, String>>()
        var removal = com.hushos.app.data.vault.CopyRemoval.REMOVED
        override fun requireShareable(item: Opened) { mayNotShare?.let { throw it } }
        val removedFrom = ArrayList<String>()
        override fun removeCopy(copy: Opened, versionId: String, madeIn: String) = removal.also { removed += copy.id to versionId; removedFrom += madeIn }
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
                // As listed by the time it lands: someone may have moved it already.
                return opened("copy-1", name, parent = listedIn) to (if (mints) "ver-1" else null)
            }
            override fun version(bytes: ByteArray, file: Opened, folder: Opened, startedFrom: String?, sources: SaveSources, mime: String,
                                 thumbnail: ByteArray?): VersionSaved {
                complete()
                made += file.id to startedFrom
                if (stale) return VersionSaved.Stale("v-theirs")
                changes++
                return VersionSaved.Saved(file, if (mints) "ver-1" else null)
            }
            override fun end() { ended++ }
            override fun retire(): Boolean { retired++; return retires }
            override fun cancel(): SaveRunStopped? { cancelled++; return cancelOutcome }
            override fun holdTo(stillOn: () -> Boolean) { hold = stillOn }
        }
        override fun versionsNow(item: Opened) = com.hushos.app.data.vault.FileVersions(versions.mapIndexed { index, id ->
            VersionListView(id, "o-$id", "", "ready", 3u, "n", null, index == 0, "2026-12-01", if (index == 0) null else "2026-12-01", mayDelete = id !in others)
        }, whole = true, changes.takeUnless { countless })
        override fun mayDelete() = stands
        override fun history(item: Opened) = object : com.hushos.app.data.vault.FileHistory {
            override fun now() = com.hushos.app.data.vault.HistoryTop(versions.first(), changes, versions.size == 1)
            override fun discard(beneath: String, changes: ChangesShown, versions: Int?, allowed: () -> Boolean) {
                beforeDelete()
                if (!allowed()) throw IllegalStateException("not any more")
                deletes += beneath
                refuses?.let { throw it }
                val held = this@FakeDrive.versions
                if (held.first() != beneath || this@FakeDrive.changes != changes.number) throw com.hushos.app.data.drive.ApiError(409, "This file changed. Try again.", "stale")
                held.retainAll { it == beneath }
                if (losesAnswer) throw com.hushos.app.data.drive.Unreachable()
            }
        }
    }

    private suspend fun clean(drive: FakeDrive, mode: ImageClean.Mode, startedFrom: String = "v-original", asked: ChangesShown? = shownChanges(drive.changes)) =
        ImageClean.make(drive, drive.file, mode, startedFrom, asked)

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
        assertTrue(drive.deletes.isEmpty())
        assertNotEquals(drive.file.id, cleaned.item.id)
        // The version the grant is held to: the one this save minted.
        assertEquals("ver-1", cleaned.versionId)
        assertEquals(1, drive.released)
        // Published and known: its run is over, so nothing (a cancel, a sign-out, the next launch) deletes it by its id.
        assertEquals(listOf(1, 0), listOf(drive.retired, drive.cancelled))
        assertTrue(drive.removed.isEmpty())
    }

    @Test
    fun aCopyWhoseVersionCanNotBeToldIsDeletedAgain() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), mints = false)
        assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.COPY) } }
        assertEquals(1, drive.cancelled)
        assertEquals(0, drive.ended)
    }

    private fun api(status: Int, code: String? = null) = com.hushos.app.data.drive.ApiError(status, "answer $status", code)

    /*
     * A share or link that fails before its request goes out, or is refused by the server, takes the copy away by its version,
     * never by its id; with no definite answer the copy stays and that is said; made is made, its note in the settings failing
     * included. Fails if a copy someone may have been given is removed, or one nobody was given is left without a word.
     */
    @Test
    fun onlyACopyNobodyWasGivenIsTakenAway() = runBlocking {
        fun outcome(sent: Boolean, failure: Exception): Pair<Throwable?, FakeDrive> {
            val drive = FakeDrive(opened("photo", "quadrants.jpg"))
            val cleaned = runBlocking { clean(drive, ImageClean.Mode.COPY) }
            return runCatching { ImageClean.grant(cleaned, { true }) { onSend -> if (sent) onSend(); throw failure } }.exceptionOrNull() to drive
        }
        val copy = "quadrants (cleaned).jpg"
        for (failure in listOf(com.hushos.app.data.drive.Unreachable(), api(500), IllegalStateException("sealing"))) {
            val (said, drive) = outcome(sent = false, failure)
            assertTrue("$failure before it was sent", said is ImageClean.NotShared && said.why === failure && said.copy == null)
            assertEquals(listOf("copy-1" to "ver-1"), drive.removed)
        }
        for (refusal in listOf(api(400), api(403), api(409, "stale"), api(429), com.hushos.app.data.drive.NotFound("from before"), com.hushos.app.data.drive.NotAuthenticated(),
            com.hushos.app.data.drive.Refused("Nothing was shared", "Too many."))) {
            val (said, drive) = outcome(sent = true, refusal)
            assertTrue("$refusal", said is ImageClean.NotShared)
            assertEquals("$refusal", listOf("copy-1" to "ver-1"), drive.removed)
        }
        for (silence in listOf(com.hushos.app.data.drive.Unreachable(), api(408), api(500), api(503), org.json.JSONException("unreadable"))) {
            val (said, drive) = outcome(sent = true, silence)
            assertEquals("$silence", "“$copy” may have been shared, so it was kept. Check who can open it.", said?.message)
            assertTrue("$silence: kept", drive.removed.isEmpty())
        }
        val noted = com.hushos.app.data.vault.GrantUnrecorded("made", IllegalStateException("settings"))
        val (said, drive) = outcome(sent = true, noted)
        assertTrue("made", said === noted)
        assertTrue(drive.removed.isEmpty() && drive.cancelled == 0)
    }

    /* Why the share failed, then the copy that stayed: someone changed or shared it, or it couldn't be removed. Fails if either goes unsaid or is said as the other. */
    @Test
    fun aCopyThatStaysIsSaidAfterWhyItWasNotShared() = runBlocking {
        for ((removal, words) in listOf(
            com.hushos.app.data.vault.CopyRemoval.CHANGED to "“quadrants (cleaned).jpg” was changed or shared meanwhile, so it was kept.",
            com.hushos.app.data.vault.CopyRemoval.LEFT to "“quadrants (cleaned).jpg” is still in the folder.",
            com.hushos.app.data.vault.CopyRemoval.REMOVED to null)) {
            val drive = FakeDrive(opened("photo", "quadrants.jpg")).also { it.removal = removal }
            val cleaned = clean(drive, ImageClean.Mode.COPY)
            val said = runCatching { ImageClean.grant(cleaned, { true }) { onSend -> onSend(); throw com.hushos.app.data.drive.Refused("No", "They are in your family.") } }.exceptionOrNull()!!
            assertEquals(listOfNotNull("They are in your family.", words).joinToString(" "), com.hushos.app.ui.sharing.cleanedFailure(said, "Couldn’t share."))
            assertEquals("never by its id", 0, drive.cancelled)
        }
    }

    /*
     * The sheet closes while the share is on its way: one whose request is out is seen through, its outcome said and its copy
     * left with whom it was shared; one not sent yet is stopped and its copy goes. Fails if the result is lost with the sheet,
     * which would delete what someone was just given, or if the closed sheet is told it as an open one would be. Unconfined runs
     * the share in place, so its outcome is always there before the caller waits for it; on IO it usually isn't.
     */
    @Test
    fun aSheetClosedOnceTheRequestIsOutNeverTakesTheCopyAway() = runBlocking {
        for (io in listOf(kotlinx.coroutines.Dispatchers.Unconfined, kotlinx.coroutines.Dispatchers.IO)) for (sent in listOf(true, false)) {
            val drive = FakeDrive(opened("photo", "quadrants.jpg"))
            val cleaned = clean(drive, ImageClean.Mode.COPY)
            val scope = kotlinx.coroutines.CoroutineScope(Job())
            val heard = ArrayList<Pair<Result<String>, Boolean>>()
            val sheet = kotlinx.coroutines.CoroutineScope(Job())
            var got: String? = null
            val press = sheet.launch {
                got = ImageClean.seeThrough(scope, io, cleaned, after = { outcome, closed -> heard += outcome to closed }) { onSend ->
                    if (sent) { onSend(); sheet.coroutineContext[Job]!!.cancel() } else { sheet.coroutineContext[Job]!!.cancel(); onSend() }
                    "made"
                }
            }
            press.join()
            scope.coroutineContext[Job]!!.children.forEach { it.join() }
            assertEquals("the closed sheet hears nothing ($io, sent: $sent)", null, got)
            val (outcome, closed) = heard.single()
            assertTrue(closed)
            if (sent) {
                assertEquals("made", outcome.getOrNull())
                assertTrue("the copy stays", drive.removed.isEmpty())
            } else {
                assertTrue((outcome.exceptionOrNull() as ImageClean.NotShared).stopped)
                assertEquals(listOf("copy-1" to "ver-1"), drive.removed)
            }
            assertEquals(0, drive.cancelled)
        }
    }

    /* A copy whose save record can't be let go of is never shared (the next launch would delete it by its id) and goes by its version. */
    @Test
    fun aCopyWhoseRecordStaysIsNeverShared() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg")).also { it.retires = false }
        assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.COPY) } }
        assertEquals(listOf("copy-1" to "ver-1"), drive.removed)
        assertEquals(0, drive.cancelled)
    }

    /*
     * Someone moved the copy before its share was refused: what takes it away names the folder it was saved into. Fails if it
     * names the parent the row shows now, which would let it be deleted out of the folder it was moved to.
     */
    @Test
    fun aCopyIsTakenAwayOnlyFromTheFolderItWasSavedInto() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg")).also { it.listedIn = "elsewhere" }
        val cleaned = clean(drive, ImageClean.Mode.COPY)
        assertEquals("elsewhere", cleaned.item.node.parentId)
        runCatching { ImageClean.grant(cleaned, { true }) { onSend -> onSend(); throw api(403) } }
        assertEquals(listOf("folder"), drive.removedFrom)
    }

    /*
     * The person's account turns out changed only while the share of a cleaned photo is on its way: Review opens as for any
     * share, what became of the copy is still said, and an original already replaced goes to the next try as it is. Fails if the
     * account's change stays hidden in the failure, or the next try would replace the photo again.
     */
    @Test
    fun aChangedAccountMetOnTheWayStillGoesToReview() = runBlocking {
        val change = com.hushos.app.data.trust.AccountChange("maya", "Maya Lind", "maya@example.com")
        fun met(mode: ImageClean.Mode): Pair<ImageClean.Cleaned, Throwable> {
            val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("ver-1", "v-original")).also { it.removal = com.hushos.app.data.vault.CopyRemoval.LEFT }
            val cleaned = runBlocking { clean(drive, mode) }
            return cleaned to runCatching { ImageClean.grant(cleaned, { true }) { onSend -> onSend(); throw com.hushos.app.data.trust.AccountChanged(change) } }.exceptionOrNull()!!
        }
        val (_, copied) = met(ImageClean.Mode.COPY)
        assertEquals(change to null, com.hushos.app.ui.sharing.changedAccount(copied))
        assertEquals("“quadrants (cleaned).jpg” is still in the folder.", (copied as ImageClean.NotShared).copy)
        val (cleaned, replaced) = met(ImageClean.Mode.REPLACE)
        assertEquals(change to cleaned, com.hushos.app.ui.sharing.changedAccount(replaced))
        assertEquals(change to null, com.hushos.app.ui.sharing.changedAccount(com.hushos.app.data.trust.AccountChanged(change)))
        assertEquals(null, com.hushos.app.ui.sharing.changedAccount(ImageClean.NotShared(api(403), null)))
    }

    /*
     * Somebody new was added before the change was met: Review goes on with that contact, never by the address, which may be
     * another account's by then. With nobody added, by the address and the account it was. Fails if either is left out.
     */
    @Test
    fun reviewIsHandedTheAccountItWasAbout() {
        val change = com.hushos.app.data.trust.AccountChange("maya", "Maya Lind", "maya@example.com")
        val keys = com.hushos.core.PinKeys(null, "x", "s", null, null, "")
        val pin = com.hushos.app.data.trust.ContactPin.of("maya", "maya@example.com", "Maya Lind", keys, "", "added")
        val cleaned = runBlocking { clean(FakeDrive(opened("photo", "quadrants.jpg"), listOf("ver-1", "v-original")), ImageClean.Mode.REPLACE) }
        fun handed(known: com.hushos.app.data.trust.ContactPin?) =
            com.hushos.app.ui.sharing.Interrupted.ofNew(change, known, "maya@example.com", "editor", ImageClean.Choice.REPLACE, cleaned)
        assertEquals(com.hushos.app.ui.sharing.Interrupted.Share(pin, "editor", ImageClean.Choice.REPLACE, cleaned), handed(pin))
        assertEquals(com.hushos.app.ui.sharing.Interrupted.New("maya@example.com", "maya", "editor", ImageClean.Choice.REPLACE, cleaned), handed(null))
    }

    /* A replaced original is never removed, and a failure after it is the share's own words. */
    @Test
    fun aReplacedOriginalStaysWhateverBecomesOfItsShare() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("ver-1", "v-original"))
        val cleaned = clean(drive, ImageClean.Mode.REPLACE)
        for (failure in listOf(api(500), api(403))) {
            val said = runCatching { ImageClean.grant(cleaned, { true }) { onSend -> onSend(); throw failure } }.exceptionOrNull()
            assertTrue(said is ImageClean.NotShared && said.why === failure && said.copy == null)
        }
        assertTrue(drive.removed.isEmpty())
    }

    /*
     * Cleaning chosen for a photo typed only by its name, which another family member renames without its extension while the
     * sheet is open: Share and New link are both stopped in words, with nothing read. Only the option switched off leads to the
     * photo as it is. Fails if the photo no longer being cleanable is taken for the option being off: the original, with where
     * it was taken, would be shared.
     */
    @Test
    fun aPhotoThatCanNotBeCleanedAnyMoreIsNeverSharedAsItIs() = runBlocking {
        val before = opened("photo", "photo.jpg", mime = "application/octet-stream")
        val renamed = opened("photo", "photo", mime = "application/octet-stream")
        fun pressed(item: Opened, on: Boolean = true, mode: ImageClean.Mode = ImageClean.Mode.COPY) = ImageClean.plan(item).let { ImageClean.choice(on, mode, it, it) }
        assertEquals(ImageClean.Choice.COPY, pressed(before))
        assertEquals(ImageClean.Choice.REPLACE, pressed(before, mode = ImageClean.Mode.REPLACE))
        for (mode in ImageClean.Mode.entries) assertEquals(ImageClean.Choice.CANT, pressed(renamed, mode = mode))
        assertEquals("its object gone", ImageClean.Choice.CANT, pressed(opened("photo", "photo.jpg", missing = true)))
        assertEquals("not offered where it is now", ImageClean.Choice.CANT, ImageClean.choice(true, ImageClean.Mode.COPY, ImageClean.plan(before), null))
        assertEquals("only switched off", ImageClean.Choice.OFF, pressed(renamed, on = false))
        assertEquals("Nothing was shared: “photo” can’t be cleaned now. Turn the option off to share it with its details.", ImageClean.cantWords("photo"))
        // Renamed between the press and the clean: the same words, nothing read.
        val drive = FakeDrive(renamed)
        val refused = assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.COPY) } }
        assertEquals(ImageClean.cantWords("photo"), refused.message)
        assertFalse(drive.read)
    }

    /*
     * Allowed when Replace starts, and no longer once the cleaned version is saved: that version stays, no earlier one is
     * deleted, nothing is handed over to share, and the family's refusal is what is said. Fails if it isn't asked again before
     * the earlier versions go: the original would be deleted for good for a share that is then refused.
     */
    @Test
    fun nothingIsDeletedWhenSharingIsNoLongerAllowedOnceTheVersionIsSaved() {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("ver-1", "v-original", "v-older"))
        val refusal = com.hushos.app.data.families.FamilyFailure(com.hushos.app.data.families.SHARING_OFF)
        drive.uploading = { drive.mayNotShare = refusal }
        val replaced = runCatching { runBlocking { clean(drive, ImageClean.Mode.REPLACE) } }
        assertTrue("nothing to grant", replaced.exceptionOrNull() === refusal)
        assertEquals("Your family’s managers haven’t turned on sharing for you.", com.hushos.app.ui.sharing.cleanedFailure(refusal, "Couldn’t share."))
        assertEquals("the cleaned version was saved, and stays", listOf("photo" to "v-original"), drive.made)
        assertTrue(drive.deletes.isEmpty())
        assertEquals(listOf("ver-1", "v-original", "v-older"), drive.versions)
        assertEquals(listOf(1, 0), listOf(drive.ended, drive.cancelled))
    }

    /*
     * The family no longer lets this person share (its setting or their role changed since the sheet opened): refused before
     * the photo is read, so no copy is made, and no original replaced or deleted. Fails if it is asked only once the photo was cleaned.
     */
    @Test
    fun nothingIsMadeOrReplacedForAShareThatIsNoLongerAllowed() {
        for (mode in ImageClean.Mode.entries) {
            val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("ver-1", "v-original"))
            val refusal = com.hushos.app.data.families.FamilyFailure(com.hushos.app.data.families.SHARING_OFF)
            drive.mayNotShare = refusal
            val said = runCatching { runBlocking { clean(drive, mode) } }.exceptionOrNull()!!
            assertTrue(said === refusal)
            assertEquals("Your family’s managers haven’t turned on sharing for you.", com.hushos.app.ui.sharing.cleanedFailure(said, "Couldn’t share."))
            assertFalse(drive.read)
            assertTrue(drive.files.isEmpty() && drive.made.isEmpty() && drive.deletes.isEmpty())
        }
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
        assertTrue(drive.deletes.isEmpty())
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
        assertEquals(listOf("ver-1"), drive.deletes)
        assertEquals(listOf("ver-1"), drive.versions)
        assertEquals("photo", cleaned.item.id)
        assertEquals("ver-1", cleaned.versionId)
        assertEquals(1, drive.ended)
        assertEquals(0, drive.cancelled)
    }

    /* A member who doesn't manage the family, over a version somebody else wrote. Fails if anything is read or saved before the refusal. */
    @Test
    fun anOriginalThisPersonCannotDeleteIsNeverReplaced() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("v-original", "v-older"))
        drive.others = setOf("v-older")
        val refused = assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.REPLACE) } }
        assertEquals("Only a family manager can delete the original of “quadrants.jpg”. Save a new file instead.", refused.message)
        assertFalse(drive.read)
        assertTrue(drive.made.isEmpty() && drive.deletes.isEmpty())
        // A cleaned copy beside it is still theirs to make.
        clean(drive, ImageClean.Mode.COPY)
        assertEquals(1, drive.files.size)
    }

    @Test
    fun aReplacementWhoseVersionCanNotBeToldDeletesNothing() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("v-theirs", "v-clean", "v-original"), mints = false)
        val refused = assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.REPLACE) } }
        assertEquals(ImageClean.unknownVersionWords("quadrants.jpg"), refused.message)
        assertTrue(drive.deletes.isEmpty())
    }

    @Test
    fun theListDeletedFromMustNameTheCleanedVersionCurrent() = runBlocking {
        // Someone else saved twice on top: deleting from this list would lose their first save.
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("v-theirs-2", "v-theirs-1", "ver-1", "v-original"))
        val refused = assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.REPLACE) } }
        assertEquals(ImageClean.purgeWords("quadrants.jpg"), refused.message)
        assertTrue(drive.deletes.isEmpty())
    }

    /* The delete is refused, or the file changed since it was looked at: every version stays, nothing is shared, and why is said. */
    @Test
    fun earlierVersionsThatWillNotGoStopItSoNothingIsShared() {
        fun refused(says: String, sent: Int = 1, set: (FakeDrive) -> Unit) {
            val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("ver-1", "v-original", "v-older"))
            set(drive)
            assertEquals(says, assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.REPLACE) } }.message)
            assertTrue(drive.versions.containsAll(listOf("ver-1", "v-original", "v-older")))
            assertEquals(sent, drive.deletes.size)
        }
        refused(ImageClean.purgeWords("quadrants.jpg")) { it.refuses = com.hushos.app.data.drive.ApiError(500, "") }
        refused(ImageClean.purgeNotYoursWords("quadrants.jpg")) { it.refuses = com.hushos.app.data.drive.ApiError(403, "", "forbidden") }
        refused(ImageClean.purgeUnsupportedWords("quadrants.jpg")) { it.refuses = com.hushos.app.data.drive.HeldDeleteUnsupported() }
        // Another device saves as it goes; or saved, and the cleaned version was put back over it, before the history was looked at.
        refused(ImageClean.purgeWords("quadrants.jpg")) { it.beforeDelete = { it.versions.add(0, "v-theirs"); it.changes++ } }
        refused(ImageClean.purgeWords("quadrants.jpg"), sent = 0) { it.uploading = { it.changes += 2 } }
        // Signed out, or out of the family, as it goes.
        refused(ImageClean.purgeWords("quadrants.jpg"), sent = 0) { it.beforeDelete = { it.stands = false } }
    }

    @Test
    fun aDeleteThatLandedButLostItsAnswerCountsOnceTheHistoryShowsThemGone() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("ver-1", "v-a", "v-b"))
        drive.losesAnswer = true
        val cleaned = clean(drive, ImageClean.Mode.REPLACE)
        assertEquals("ver-1", cleaned.versionId)
        assertEquals(listOf("ver-1"), drive.versions)
        assertEquals(1, drive.deletes.size)
    }

    /*
     * Somebody saved and was restored over after the question: before the cleaning began, and while its version went up. The photo's
     * version is the one that was asked about each time. Fails if theirs is deleted, or, before it began, if anything is read or saved.
     */
    @Test
    fun aVersionThatCameAfterTheQuestionIsNeverDeleted() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("v-original", "v-older"))
        val asked = ImageClean.asks(drive.versionsNow(drive.file), "quadrants.jpg")!!
        drive.versions.add(1, "v-theirs"); drive.changes += 2
        val refused = assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.REPLACE, asked = asked) } }
        assertEquals(ImageClean.staleWords("quadrants.jpg"), refused.message)
        assertFalse(drive.read || drive.made.isNotEmpty())
        val late = FakeDrive(opened("photo", "quadrants.jpg"), listOf("ver-1", "v-theirs", "v-original"))
        late.uploading = { late.changes += 2 }
        val left = assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(late, ImageClean.Mode.REPLACE) } }
        assertEquals(ImageClean.purgeWords("quadrants.jpg"), left.message)
        assertTrue(late.deletes.isEmpty())
        assertEquals(listOf("ver-1", "v-theirs", "v-original"), late.versions)
    }

    /*
     * The question never got a count: its look had no answer, or the server doesn't count. Fails if anything is read, saved or
     * deleted all the same, also where the look before saving gets none either.
     */
    @Test
    fun withoutACountNothingIsReplaced() = runBlocking {
        for (countless in listOf(false, true)) {
            val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("v-original", "v-older"))
            drive.countless = countless
            val refused = assertThrows(ImageConvertRefused::class.java) { runBlocking { clean(drive, ImageClean.Mode.REPLACE, asked = null) } }
            assertEquals(ImageClean.UNCOUNTED, refused.message)
            assertFalse(drive.read || drive.made.isNotEmpty() || drive.deletes.isNotEmpty())
        }
    }

    /* Not every version is this person's to delete. Fails if they are asked about a deletion that can't be. */
    @Test
    fun nobodyIsAskedToDeleteWhatTheyCannot() {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("v-original", "v-older")).also { it.others = setOf("v-older") }
        val refused = assertThrows(ImageConvertRefused::class.java) { ImageClean.asks(drive.versionsNow(drive.file), "quadrants.jpg") }
        assertEquals(ImageClean.notYoursToReplaceWords("quadrants.jpg"), refused.message)
    }

    @Test
    fun aSheetClosedBeforeTheDeleteGoesDeletesNothing() = runBlocking {
        val drive = FakeDrive(opened("photo", "quadrants.jpg"), listOf("ver-1", "v-original", "v-older"))
        val job = Job()
        drive.beforeDelete = { job.cancel() }
        assertThrows(CancellationException::class.java) {
            runBlocking { withContext(job) { clean(drive, ImageClean.Mode.REPLACE) } }
        }
        assertTrue(drive.deletes.isEmpty())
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
        assertTrue(drive.deletes.isEmpty())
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
        assertTrue(drive.deletes.isEmpty())
    }

    @Test
    fun theQuestionNamesWhoCouldAlreadyHaveIt() {
        assertEquals("", ImageClean.alreadyOpened(emptyList(), linked = false))
        assertEquals("Sam Okafor could already have opened or kept it.", ImageClean.alreadyOpened(listOf("Sam Okafor"), linked = false))
        assertEquals("Priya Nair and anyone with a link could already have opened or kept it.", ImageClean.alreadyOpened(listOf("Priya Nair"), linked = true))
        assertEquals("A, B and 2 others could already have opened or kept it.", ImageClean.alreadyOpened(listOf("A", "B", "C", "D"), linked = false))
    }
}
