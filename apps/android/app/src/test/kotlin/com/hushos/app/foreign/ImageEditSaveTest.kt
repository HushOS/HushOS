package com.hushos.app.foreign

import com.hushos.app.UnconfinedScopes
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.editor.CloseStep
import com.hushos.app.data.editor.ImageEditing
import com.hushos.app.data.editor.ImageMarking
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.FamilyFixture
import com.hushos.app.ui.sharing.sharingNow
import com.hushos.app.ui.viewers.ImageEdit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.job
import kotlinx.coroutines.withContext
import org.junit.After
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
                if (path == "drive/shares/mine") {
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

    private val asked get() = synchronized(server.requests) { server.requests.count { it.endsWith("/shares/mine") } }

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
        current = vault
        scope = UnconfinedScopes.create()
        val edit = ImageEdit(file, RuntimeEnvironment.getApplication(), scope, vault, current = { current },
            sharing = { asking, about -> withContext(Dispatchers.IO) { asking.sharingNow(about) } }, saved = {}, refused = { refused += 1 })
        edit.load()
        eventually("the editor never opened the photo: ${edit.phase}") { edit.phase != ImageEdit.Phase.Loading }
        assertEquals(ImageEdit.Phase.Editing, edit.phase)
        edit.remove(true)
        return edit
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
        eventually("the new file was never saved: ${edit.failure}") { edit.target.id != photo.id && !edit.busy }
        val copy = edit.target.id
        server.newVersion(copy, File("../../../e2e/fixtures/images/edit/details/camera.jpg").readBytes())
        val theirs = server.node(copy).version!!.id
        server.linked.add(copy)
        edit.add(com.hushos.core.ImageEditOp.Rotate(1u))
        edit.save()
        eventually("the save over their version never asked: ${edit.status}") { edit.question != null }
        assertEquals(theirs, server.node(copy).version!!.id)
        edit.answer(ImageEditing.Answer.CANCEL)
        server.restore(copy, 1)
        val mine = server.node(copy).version!!.id
        edit.save()
        eventually("the save over the restored version never asked: ${edit.status}") { edit.question != null }
        assertNull(edit.question!!.onTopOf)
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
        edit.add(com.hushos.core.ImageEditOp.Redact(4u, 4u, 40u, 40u, 0x000000u))
        marking.select(0)
        marking.pressed(ImageMarking.Spot(24.0, 24.0), 1.0)
        marking.dragged(ImageMarking.Spot(44.0, 34.0), 1.0)
        val moved = listOf(com.hushos.core.ImageEditOp.Redact(24u, 14u, 40u, 40u, 0x000000u))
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
        server.extraRoutes = { _, segments, _, _ -> if (segments.takeLast(2) == listOf("shares", "mine")) 500 to org.json.JSONObject().put("message", "down") else null }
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
        gone("shares/mine")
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

        gone("shares/mine")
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
     * A photo with a video beside it: its details can't be turned off, so no save of theirs alone loses the video. A file
     * saved from it (a redaction's) has none, and its own can.
     */
    @Test
    fun aMotionPhotoKeepsItsDetails() {
        server.file(trip, "motion.jpg", File("../../../e2e/fixtures/images/convert/motion-google.jpg").readBytes())
        val motion = vault.listChildren(trip).single { it.name == "motion.jpg" }
        val edit = editing(motion)
        assertTrue(edit.motion)
        assertFalse(edit.removeDetails)
        assertFalse(edit.edited)
        edit.add(com.hushos.core.ImageEditOp.Redact(4u, 4u, 8u, 8u, 0x000000u))
        edit.save()
        eventually("the redaction never asked") { edit.question != null }
        edit.answer(ImageEditing.Answer.NEW_FILE)
        eventually("the new file was never saved: ${edit.failure}") { edit.target.id != motion.id && !edit.busy }
        edit.remove(true)
        assertTrue(edit.removeDetails)
        val before = server.node(edit.target.id).version!!.id
        edit.save()
        eventually("its details were never removed: ${edit.failure}") { server.node(edit.target.id).version!!.id != before && !edit.busy }
    }

    /* Saved over, it is a still: its details can go from then on. */
    @Test
    fun aMotionPhotoSavedOverIsAStill() {
        server.file(trip, "motion.jpg", File("../../../e2e/fixtures/images/convert/motion-google.jpg").readBytes())
        val edit = editing(vault.listChildren(trip).single { it.name == "motion.jpg" })
        assertTrue(edit.motion)
        val before = server.node(edit.target.id).version!!.id
        edit.add(com.hushos.core.ImageEditOp.Flip(true))
        edit.save()
        eventually("the version was never saved: ${edit.failure}") { server.node(edit.target.id).version!!.id != before && !edit.busy }
        edit.remove(true)
        assertTrue(edit.removeDetails)
    }
}
