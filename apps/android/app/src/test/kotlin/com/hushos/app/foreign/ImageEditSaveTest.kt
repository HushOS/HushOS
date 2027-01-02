package com.hushos.app.foreign

import com.hushos.app.UnconfinedScopes
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.PastShelf
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.editor.CloseStep
import com.hushos.app.data.editor.DraftStore
import com.hushos.app.data.editor.ImageEditing
import com.hushos.app.data.editor.ImageMarking
import com.hushos.app.data.editor.PictureLookup
import com.hushos.app.data.editor.holdsPicture
import com.hushos.app.data.editor.keepPicture
import com.hushos.app.data.editor.keptPicture
import com.hushos.app.data.editor.removePicture
import com.hushos.app.data.transfers.ImageClean
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.FamilyFixture
import com.hushos.app.ui.sharing.sharingNow
import com.hushos.app.ui.viewers.ImageEdit
import com.hushos.core.ImageEditOp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.job
import kotlinx.coroutines.withContext
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/*
 * The question before an image editor's save (who can open the file now), through the real editor session, vault and
 * server: what another device changes is in its answer, a close while it is asked leaves nothing that can still save, and
 * Save on top asks it again. Here, not beside the code: the editor reads the photo through a foreign trait (ObjectSource).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ImageEditSaveTest {
    private val server = FakeDrive()
    private lateinit var vault: Vault
    private lateinit var trip: String
    private lateinit var everyone: String
    private lateinit var photo: Opened

    /* The next answer about what is shared, held by the server until the test lets it go, once the request is there. */
    private inner class Held {
        private val reached = CountDownLatch(1)
        private val answer = CountDownLatch(1)

        init {
            server.beforeAnswer = { _, path ->
                if (path == "drive/shares/given") {
                    reached.countDown()
                    answer.await(20, TimeUnit.SECONDS)
                }
            }
        }

        fun waitUntilAsked() = assertTrue("the server was never asked", reached.await(20, TimeUnit.SECONDS))
        fun letGo() = answer.countDown()
    }

    /* Everything the editor started has ended, the request held above with it: what was going to happen has. */
    private fun ended() = eventually("the editor's work never ended") { scope.coroutineContext.job.children.none() }

    private val asked get() = synchronized(server.requests) { server.requests.count { it.endsWith("/shares/given") } }

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "image-edit-save-test")
        trip = server.folder(server.root, "Trip")
        everyone = server.folder(server.root, "Everyone")
        server.linked.add(everyone)
        server.file(trip, "boats.jpg", File("../../../e2e/fixtures/images/edit/details/camera.jpg").readBytes())
        vault = RuntimeEnvironment.getApplication().let { Vault(it, DriveApi(Shared.session(it)!!)) }
        vault.listChildren(server.root)
        photo = vault.listChildren(trip).single()
    }

    @After
    fun close() {
        UnconfinedScopes.cancelAll()
        server.close()
    }

    private fun eventually(what: String, check: () -> Boolean) {
        val until = System.currentTimeMillis() + 20_000
        while (!check()) {
            if (System.currentTimeMillis() > until) throw AssertionError(what)
            Thread.sleep(20)
        }
    }

    /* The vault the app is on, and how often the editor said its session was refused. */
    private var current: Vault? = null
    private var refused = 0
    private lateinit var scope: CoroutineScope

    /* An editor open on the photo, its location and camera details to be removed. */
    private fun editing(file: Opened = photo): ImageEdit {
        val edit = opened(file)
        assertEquals(ImageEdit.Phase.Editing, edit.phase)
        edit.remove(true)
        return edit
    }

    /* The model's, for every editor it opens. */
    private val lane = com.hushos.app.data.editor.DraftLane()

    private fun opening(file: Opened): ImageEdit {
        current = vault
        scope = UnconfinedScopes.create()
        return ImageEdit(file, RuntimeEnvironment.getApplication(), scope, vault, current = { current },
            sharing = { asking, about -> withContext(Dispatchers.IO) { asking.sharingNow(about) } }, saved = {}, lane = lane, refused = { refused += 1 }).also { it.load() }
    }

    private fun opened(file: Opened): ImageEdit {
        val edit = opening(file)
        eventually("the editor never opened the photo: ${edit.phase}") { edit.phase != ImageEdit.Phase.Loading }
        return edit
    }

    /* The save is over and its edit free again: this thread, unlike a person's, may look between the two. */
    private val ImageEdit.free get() = !busy && marking?.list?.held == null

    private fun bytesOf(id: String): ByteArray = File.createTempFile("saved", null).let { file ->
        vault.download(id, file)
        file.readBytes().also { file.delete() }
    }

    private fun version() = server.node(photo.id).version!!.id

    /* Nothing but Trip's parent changes, and this phone's rows still say it is under the top folder. */
    @Test
    fun aFolderMovedByAnotherDeviceIsJudgedWhereItIsNow() {
        assertEquals(ImageEditing.Sharing.NOT_SHARED, vault.sharingNow(photo))
        server.moveAs(trip, everyone)
        assertEquals(ImageEditing.Sharing(true, "anyone with the link"), vault.sharingNow(photo))
        val edit = editing()
        val before = version()
        edit.save()
        eventually("the save never asked") { edit.question != null }
        assertEquals(ImageEditing.SaveMode.Ask::class, edit.question!!.mode::class)
        assertEquals(before, version())
    }

    /* Only this person can open the photo, so the answer, when it comes, would have saved it behind "Discard your changes?". */
    @Test
    fun aCloseWhileWhoCanOpenItIsAskedLeavesNothingThatSaves() {
        val edit = editing()
        val before = version()
        val answer = Held()
        edit.save()
        answer.waitUntilAsked()
        assertTrue(edit.busy)
        // Held as it is: the save is about this edit.
        edit.remove(false)
        assertTrue(edit.removeDetails)
        assertEquals(CloseStep.ASK, edit.requestClose())
        assertFalse(edit.busy)
        answer.letGo()
        ended()
        assertFalse(edit.saving)
        assertNull(edit.question)
        assertEquals(before, version())
        // Keep editing: the edit is free again, and its next save asks for itself.
        edit.save()
        eventually("the photo was never saved") { version() != before }
        assertEquals(2, asked)
    }

    /* A lock or a sign-out ends the editor: an answer after it saves nothing under the session it was asked in. */
    @Test
    fun anEditorEndedWhileWhoCanOpenItIsAskedSavesNothing() {
        val edit = editing()
        val before = version()
        val answer = Held()
        edit.save()
        answer.waitUntilAsked()
        edit.end()
        answer.letGo()
        ended()
        assertFalse(edit.busy)
        assertNull(edit.question)
        assertEquals(before, version())
    }

    /* Saved first elsewhere, and shared while "This file changed" is up: the answer from before the first save doesn't count. */
    @Test
    fun saveOnTopAsksAgainWhoCanOpenIt() {
        val edit = editing()
        server.newVersion(photo.id, "theirs".encodeToByteArray())
        val theirs = version()
        edit.save()
        eventually("the save was never stale") { edit.stale != null }
        eventually("the first save never settled") { !edit.busy }
        server.linked.add(photo.id)
        val answer = Held()
        edit.saveOnTop(edit.stale!!.currentVersionId!!)
        assertTrue(edit.busy)
        edit.remove(false)
        answer.letGo()
        eventually("Save on top never asked") { edit.question != null }
        assertEquals(theirs, version())
        assertTrue(edit.question!!.edit.removeDetails)
        assertEquals(theirs, edit.question!!.onTopOf)
    }

    /*
     * The photo's location settled (a new file without it), then another device saves that file with a place in it and shares
     * it: their version is in its history, so the next save asks, and asks again once they restored this session's own (the
     * server then names the same current version as before).
     */
    @Test
    fun theirVersionIsAskedAboutWhateverWasSettledBefore() {
        server.linked.add(photo.id)
        val edit = editing()
        edit.save()
        eventually("the first save never asked") { edit.question != null }
        edit.answer(ImageEditing.Answer.NEW_FILE)
        eventually("the new file was never saved: ${edit.failure}") { edit.target.id != photo.id && edit.free }
        val copy = edit.target.id
        server.newVersion(copy, File("../../../e2e/fixtures/images/edit/details/camera.jpg").readBytes())
        val theirs = server.node(copy).version!!.id
        server.linked.add(copy)
        // Theirs isn't this person's to delete, as the server says: Replace and delete isn't one of the answers.
        server.mayDelete = mapOf(theirs to false)
        edit.add(com.hushos.core.ImageEditOp.Rotate(1u))
        edit.save()
        eventually("the save over their version never asked: ${edit.status}") { edit.question != null }
        assertFalse(edit.question!!.sharing.purges)
        server.mayDelete = emptyMap()
        assertEquals(theirs, server.node(copy).version!!.id)
        edit.answer(ImageEditing.Answer.CANCEL)
        server.restore(copy, 1)
        val mine = server.node(copy).version!!.id
        edit.save()
        eventually("the save over the restored version never asked: ${edit.status}") { edit.question != null }
        assertNull(edit.question!!.onTopOf)
        assertTrue(edit.question!!.sharing.purges)
        assertEquals(mine, server.node(copy).version!!.id)
    }

    /*
     * The photo as opened has no location, and the version before it has one, which another device restores: nothing is newer
     * than the one opened, and the save goes on top of the older. Fails if versions from before the opening aren't looked at.
     */
    @Test
    fun anOlderVersionRestoredIsAskedAbout() {
        val bare = File("../../../e2e/fixtures/images/edit/grey.jpg").readBytes()
        server.newVersion(photo.id, bare)
        photo = vault.listChildren(trip).single()
        server.linked.add(photo.id)
        val edit = editing()
        server.restore(photo.id, 1)
        val restored = version()
        edit.save()
        eventually("the save never asked about the older version: ${edit.status} ${edit.stale}") { edit.question != null }
        assertEquals(restored, version())
    }

    /*
     * Save in the middle of a drag: the redaction is asked about where the finger has it, and no finger, menu or Undo changes the
     * edit until it is answered. Fails if it is asked about where it was, or can be moved under its own question.
     */
    @Test
    fun whatIsDraggedIsInTheEditAskedAboutAndNothingChangesItAfter() {
        val edit = editing()
        val marking = edit.marking!!
        edit.add(ImageEditOp.Redact(4u, 4u, 40u, 40u, 0x000000u))
        marking.select(0)
        marking.pressed(ImageMarking.Spot(24.0, 24.0), 1.0)
        marking.dragged(ImageMarking.Spot(44.0, 34.0), 1.0)
        val moved = listOf(ImageEditOp.Redact(24u, 14u, 40u, 40u, 0x000000u))
        val answer = Held()
        edit.save()
        answer.waitUntilAsked()
        fun tryAll() {
            marking.dragged(ImageMarking.Spot(24.0, 24.0), 1.0)
            marking.released(1.0)
            marking.pressed(ImageMarking.Spot(44.0, 34.0), 1.0)
            marking.dragged(ImageMarking.Spot(60.0, 60.0), 1.0)
            marking.released(1.0)
            marking.recolour(0xFFFFFFu)
            marking.delete()
            edit.undo()
            edit.add(com.hushos.core.ImageEditOp.Rotate(1u))
            edit.remove(false)
            assertEquals(moved, edit.operations)
            assertTrue(edit.removeDetails)
        }
        tryAll()
        answer.letGo()
        eventually("the save never asked") { edit.question != null }
        tryAll()
        assertEquals(moved, edit.question!!.edit.operations)
        edit.answer(ImageEditing.Answer.CANCEL)
        marking.delete()
        assertEquals(emptyList<com.hushos.core.ImageEditOp>(), edit.operations)
    }

    /* The choices over someone else's version are about the edit as it was: held until one is taken, or they are put away. */
    @Test
    fun theStaleChoicesHoldTheEdit() {
        val edit = editing()
        server.newVersion(photo.id, "theirs".encodeToByteArray())
        edit.save()
        eventually("the save was never stale") { edit.stale != null && !edit.busy }
        edit.add(com.hushos.core.ImageEditOp.Rotate(1u))
        edit.remove(false)
        assertEquals(edit.stale!!.edit, edit.marking!!.edit)
        edit.cancelStale()
        edit.add(com.hushos.core.ImageEditOp.Rotate(1u))
        assertEquals(1, edit.operations.size)
    }

    /* No answer is said as an incomplete one is: the confirmation never reads like a file only this person can open. */
    @Test
    fun noAnswerNamesThePeopleOfTheFolder() {
        server.extraRoutes = { _, segments, _, _ -> if (segments.takeLast(2) == listOf("shares", "given")) 500 to org.json.JSONObject().put("message", "down") else null }
        val edit = editing()
        edit.save()
        eventually("the save never asked") { edit.question != null }
        assertEquals(ImageEditing.Sharing(true, ImageEditing.PEOPLE_OF_FOLDER), edit.question!!.sharing)
        assertEquals(0, refused)
    }

    /* Signed out, to every request for `path`. */
    private fun gone(path: String) {
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "GET" && segments.joinToString("/").endsWith(path)) 401 to org.json.JSONObject().put("message", "Sign in") else null
        }
    }

    private val listed get() = synchronized(server.requests) { server.requests.count { it.endsWith("/versions") } }

    /* The session that asked was refused: it is told once, nothing is asked or saved. Asked under a session gone by then: nobody is. */
    @Test
    fun aRefusalEndsOnlyTheSessionThatAsked() {
        val before = version()
        gone("shares/given")
        val edit = editing()
        edit.save()
        eventually("the refusal was never said") { refused == 1 && !edit.busy }
        assertNull(edit.question)
        // Said before anything else is asked under it, so nothing in between can lose it.
        ended()
        assertEquals(0, listed)

        gone("/versions")
        val second = editing()
        second.save()
        eventually("the refusal of the versions was never said") { refused == 2 && !second.busy }
        assertEquals(1, listed)
        assertNull(second.question)

        gone("shares/given")
        val late = editing()
        val answer = Held()
        late.save()
        answer.waitUntilAsked()
        // Another account is signed in by the time the first one's request is refused.
        current = Vault(RuntimeEnvironment.getApplication(), vault.api)
        answer.letGo()
        ended()
        assertEquals(2, refused)
        assertNull(late.question)
        assertEquals(before, version())
    }

    /*
     * A motion photo, whatever the edit (a crop, a mark, a redaction, only its details removed): nothing is asked, the photo
     * keeps the version and the bytes it had, and a picture without the video stands beside it, which the next save goes over.
     * Fails if its first save is a version of it, a redaction of it offers Replace and delete, its details can't be removed, or
     * each save makes another file.
     */
    @Test
    fun anEditedMotionPhotoIsANewPictureBesideIt() {
        val edits = listOf<Pair<String, (ImageEdit) -> Unit>>(
            "crop" to { it.add(ImageEditOp.Crop(0u, 0u, 16u, 16u)) },
            "mark" to { it.add(ImageEditOp.Box(2, 2, 10u, 10u, 0xE53935u, 2u, 0u)) },
            "redaction" to { it.add(ImageEditOp.Redact(4u, 4u, 8u, 8u, 0x000000u)) },
            "details" to { it.remove(true) },
        )
        for (camera in listOf("google", "microvideo", "samsung")) for ((what, make) in edits) {
            val photo = File("../../../e2e/fixtures/images/convert/motion-$camera.jpg").readBytes()
            val name = "$camera $what.jpg"
            server.file(trip, name, photo)
            val original = vault.listChildren(trip).single { it.name == name }
            val version = original.node.currentVersion!!.id
            val edit = editing(original)
            edit.remove(false)
            val note = edit.apartNote
            make(edit)
            edit.save()
            eventually("$name: no new file: ${edit.failure} ${edit.question}") { edit.target.id != original.id && edit.free }
            assertNull(name, edit.question)
            val made = edit.target
            assertEquals(if (what == "redaction") "$camera redaction (redacted).jpg" else "$camera $what (2).jpg", made.name)
            assertEquals(ImageEditing.MOTION_NOTE, note)
            assertNull(edit.apartNote)

            val first = server.node(made.id).version!!.id
            edit.add(ImageEditOp.Flip(true))
            edit.save()
            eventually("$name: the second save never landed: ${edit.failure}") { server.node(made.id).version!!.id != first && !edit.busy }
            assertEquals(made.id, edit.target.id)
            assertFalse(name, ImageClean.isMotionPhoto(bytesOf(made.id)))

            val after = vault.listChildren(trip).single { it.id == original.id }
            assertEquals(name, version, after.node.currentVersion!!.id)
            assertArrayEquals(name, photo, bytesOf(original.id))
        }
    }

    /* A still is written over as before: no new file beside it, and nothing said of one. */
    @Test
    fun aStillIsWrittenOver() {
        server.file(trip, "still.jpg", File("../../../e2e/fixtures/images/convert/motion-off.jpg").readBytes())
        val still = vault.listChildren(trip).single { it.name == "still.jpg" }
        val before = server.node(still.id).version!!.id
        val edit = editing(still)
        edit.remove(false)
        assertNull(edit.apartNote)
        edit.add(ImageEditOp.Flip(true))
        edit.save()
        eventually("the version was never saved: ${edit.failure}") { server.node(still.id).version!!.id != before && edit.free }
        assertEquals(still.id, edit.target.id)
    }

    /*
     * Save to My files, and the folder turns out to be theirs to change again while it saves: the picture goes where the button
     * said, never into the folder everyone in it sees, and a copy of it after that stays there too. Fails if where a save goes is
     * asked again once it runs, or goes by the photo the editor was opened from.
     */
    @Test
    fun aPictureMeantForMyFilesNeverLandsInTheSharedFolder() {
        fun place(id: String) = server.node(id).parentId
        val edit = editing()
        edit.mayChange(false, "They can only view it")
        edit.save()
        edit.mayChange(true, null)
        eventually("the copy was never saved: ${edit.failure}") { edit.target.id != photo.id && edit.free }
        val copy = edit.target.id
        assertEquals(server.root, place(copy))

        server.newVersion(copy, "theirs".encodeToByteArray())
        edit.add(ImageEditOp.Flip(true))
        edit.save()
        eventually("the save was never stale: ${edit.failure}") { edit.stale != null && !edit.busy }
        edit.saveAsCopy()
        eventually("the second copy was never saved: ${edit.failure}") { edit.target.id != copy && edit.free }
        assertEquals(server.root, place(edit.target.id))
        assertEquals(listOf(photo.id), server.children(trip).map { it.id })
    }

    /*
     * The family can't be checked while a crop is open. Fails if the line about it comes under the crop, whose handles it could move under
     * a finger, if it is never said once the crop is closed, or if the changes may be saved meanwhile.
     */
    @Test
    fun aCropIsNotMovedByTheLineAboutAccess() {
        val edit = editing()
        edit.crop(true)
        edit.mayChange(null, null, unsure = true)
        assertFalse(edit.saysUnsure || edit.savable)
        edit.crop(false)
        assertTrue(edit.saysUnsure && !edit.savable)
    }

    private val drafts get() = DraftStore.of(RuntimeEnvironment.getApplication())

    /*
     * What holds the app lock over a changed photo. Fails if it goes on before the changes are on the disk; over a photo that may not be
     * changed any more, which may not open again to give them back; or over a deletion of earlier versions that failed and nobody read about.
     */
    @Test
    fun aLockWaitsForWhatNoDraftGivesBack() {
        server.linked.add(photo.id)
        val edit = editing()
        assertFalse(edit.keepNow())
        eventually("the changes were never kept") { edit.keepNow() }
        edit.mayChange(false, "They can only view it")
        assertFalse(edit.keepNow())
        edit.mayChange(true, null)
        assertTrue(edit.keepNow())

        edit.save()
        eventually("the save never asked") { edit.question != null }
        edit.answer(ImageEditing.Answer.REPLACE)
        edit.confirmReplace()
        eventually("it was never replaced: ${edit.failure} ${edit.status}") { edit.purgeLeft && edit.free }
        // Saved: what the lock had put away would come back over it, should the app be stopped now.
        eventually("the draft outlived the save") { vault.keptPicture(drafts, photo) is PictureLookup.Absent }
        repeat(20) { assertFalse(edit.keepNow()); Thread.sleep(10) }
        edit.acknowledged()
        eventually("held for nothing") { edit.keepNow() }
        assertTrue(vault.keptPicture(drafts, photo) is PictureLookup.Absent)
    }

    private fun noRoomYet(asked: () -> Unit = {}) {
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments == listOf("drive", "uploads")) asked().let { 503 } to org.json.JSONObject().put("code", "unavailable").put("message", "HushOS is making room in this drive.")
                .put("data", org.json.JSONObject().put("retryInSeconds", 600)) else null
        }
    }

    /*
     * A photo's save waits for room, which may take hours, as the person closes the editor or the app locks. Fails if either waits with it,
     * if the changes are dropped or called saved, or if giving the wait up is called a failure.
     */
    @Test
    fun aSaveThatWaitsForRoomHoldsUpNeitherCloseNorTheLock() {
        val edit = editing()
        val before = version()
        // Closed before the server says so, then once it waits.
        noRoomYet { edit.closeWhenSaved() }
        edit.save()
        eventually("the close came too early") { edit.closeAfter == true && edit.free }
        edit.closeHandled()
        noRoomYet()
        edit.save()
        eventually("it never waited: ${edit.failure}") { edit.makingRoom }
        assertEquals(CloseStep.WAIT, edit.requestClose())
        edit.closeWhenSaved()
        eventually("the close waits for room") { edit.closeAfter == true && edit.free }
        edit.closeHandled()
        assertEquals("what is unsaved is asked about", CloseStep.ASK, edit.requestClose())
        assertEquals(listOf(null, null, false), listOf(edit.failure, edit.status, edit.makingRoom))

        edit.save()
        eventually("it never waited again") { edit.makingRoom }
        assertFalse(edit.keepNow())
        eventually("the lock waits for room") { edit.keepNow() }
        assertTrue(vault.keptPicture(drafts, photo) is PictureLookup.Found)
        assertEquals(before, version())
    }

    /* The same for a text: closing it gives the wait up and keeps what was typed. */
    @Test
    fun aTextThatWaitsForRoomCanBeClosed() {
        server.file(trip, "Notes.txt", "first".toByteArray())
        val notes = vault.list(trip, fresh = true).rows.single { it.name == "Notes.txt" }
        current = vault
        scope = UnconfinedScopes.create()
        val edit = com.hushos.app.ui.viewers.TextEdit(notes, RuntimeEnvironment.getApplication(), scope, vault, current = { current }, saved = {}, lane = lane).also { it.load() }
        eventually("the editor never opened the text: ${edit.phase}") { edit.phase == com.hushos.app.ui.viewers.TextEdit.Phase.Editing }
        edit.buffer.append(", second")
        edit.markEdited()
        noRoomYet()
        edit.save()
        eventually("it never waited: ${edit.failure}") { edit.makingRoom }
        edit.closeWhenSaved()
        eventually("the close waits for room") { edit.closeAfter == true && !edit.saving }
        assertTrue("what is unsaved is asked about", edit.changed())
        assertEquals(listOf(null, false), listOf(edit.failure, edit.makingRoom))
        // The app lock has the draft, and doesn't wait either.
        edit.closeHandled()
        edit.save()
        eventually("it never waited again") { edit.makingRoom }
        edit.keepNow()
        eventually("the lock waits for room") { !edit.saving && edit.keepNow() }
        // Saved after all once there is room, in the same editor.
        server.extraRoutes = null
        edit.save()
        eventually("it was never saved: ${edit.failure}") { !edit.changed() && !edit.saving }
        assertEquals("first, second", String(bytesOf(notes.id)))
    }

    /*
     * Replace and delete, confirmed over a photo as its question found it: one request, and the saved version is the only one.
     * Another device saved and put the photo's version back while the question was up: the save lands, nothing is deleted, and it
     * is said. Fails if theirs goes with the rest, or the versions go one by one.
     */
    @Test
    fun aReplaceDeletesOnlyWhatItsQuestionWasAbout() {
        server.past = PastShelf()
        val bytes = File("../../../e2e/fixtures/images/edit/details/camera.jpg").readBytes()
        fun deletes() = synchronized(server.requests) { server.requests.count { it.startsWith("DELETE") } }
        for (theirs in listOf(true, false)) {
            val id = server.file(trip, "photo $theirs.jpg", bytes)
            server.newVersion(id, bytes)
            server.linked.add(id)
            val edit = editing(vault.listChildren(trip).single { it.id == id })
            edit.save()
            eventually("the save never asked") { edit.question != null }
            edit.answer(ImageEditing.Answer.REPLACE)
            if (theirs) { server.newVersion(id, "theirs".encodeToByteArray()); server.restore(id, 1) }
            val (before, sent) = server.node(id).version!!.id to deletes()
            edit.confirmReplace()
            eventually("it was never replaced: ${edit.failure} ${edit.status}") { server.node(id).version!!.id != before && edit.free }
            assertEquals(theirs, edit.purgeLeft)
            assertEquals(if (theirs) ImageEditing.PURGE_LEFT else ImageEditing.PURGED, edit.status)
            assertEquals(if (theirs) 4 else 1, server.node(id).versions.size)
            assertEquals(if (theirs) 0 else 1, deletes() - sent)
            edit.end()
        }
    }

    /* The session ends while the picture is being sealed. Fails if it is blanked under the writer: the draft would never open again. */
    @Test
    fun aPictureIsNotBlankedWhileItIsBeingSealed() {
        val original = bytesOf(photo.id)
        val edit = editing()
        synchronized(DraftStore::class.java.getDeclaredField("LOCK").apply { isAccessible = true }.get(null)!!) {
            edit.keepNow()
            eventually("nobody writes it") { Thread.getAllStackTraces().any { (thread, at) -> thread.state == Thread.State.BLOCKED && at.any { it.methodName.startsWith("writePicture") } } }
            edit.end()
        }
        eventually("it was never kept") { vault.keptPicture(drafts, photo) is PictureLookup.Found }
        assertArrayEquals(original, (vault.keptPicture(drafts, photo) as PictureLookup.Found).bytes)
    }

    /*
     * The picture the lock kept can't be decoded just now. Fails if the server's photo opens in its place, whose next save or close
     * takes the changes along, or if closing the page that says so does.
     */
    @Test
    fun aKeptPictureThatCannotBeShownYetStaysForTheNextTry() {
        val first = editing()
        eventually("the changes were never kept") { first.keepNow() }
        val work = (vault.keptPicture(drafts, photo) as PictureLookup.Found).work
        first.end()
        assertTrue(vault.keepPicture(drafts, work, "no picture".encodeToByteArray(), photo, drafts.generation))
        val edit = opened(photo)
        assertEquals(ImageEdit.Phase.Failed(ImageEditing.FAILED, retry = true), edit.phase)
        edit.dropKept()
        edit.end()
        ended()
        assertEquals(work, (vault.keptPicture(drafts, photo) as PictureLookup.Found).work)
    }

    /*
     * Changes that came back after the lock are discarded, and the photo is opened again while they are still being removed. Fails if the
     * new editor shows what was given up, whose record then goes from under it.
     */
    @Test
    fun discardedChangesAreNotReadByTheNextEditor() {
        val first = editing()
        eventually("the changes were never kept") { first.keepNow() }
        val slow = kotlinx.coroutines.CompletableDeferred<Unit>()
        lane.turn(scope) { slow.await() }
        first.dropKept()
        first.end()
        val next = opening(photo)
        repeat(25) { assertEquals(ImageEdit.Phase.Loading, next.phase); Thread.sleep(20) }
        slow.complete(Unit)
        eventually("the photo never opened: ${next.phase}") { next.phase != ImageEdit.Phase.Loading }
        assertEquals(ImageEdit.Phase.Editing, next.phase)
        assertFalse(next.edited)
        assertTrue(vault.keptPicture(drafts, photo) is PictureLookup.Absent)
    }

    /*
     * Another device puts a file of 70 MB in the photo's place while the app is locked. Fails if the changes, here with the photo they were
     * made on, can't be reached any more: no Edit, or an editor that judges the new file.
     */
    @Test
    fun aLargerFileInItsPlaceDoesNotHideTheChanges() {
        val edit = editing()
        eventually("the changes were never kept") { edit.keepNow() }
        edit.end()
        val replaced = photo.copy(contentSize = 70_000_000L)
        assertFalse(ImageEditing.takes(replaced))
        assertTrue(vault.holdsPicture(drafts, replaced))
        assertTrue(opened(replaced).edited)
        assertTrue(vault.removePicture(drafts, replaced))
        assertFalse(vault.holdsPicture(drafts, replaced))
    }
}
