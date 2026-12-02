package com.hushos.app.ui.viewers

import com.hushos.app.UnconfinedScopes
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.editor.CloseStep
import com.hushos.app.data.editor.ImageEditing
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.FamilyFixture
import com.hushos.app.ui.sharing.sharingNow
import kotlinx.coroutines.Dispatchers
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
 * Save on top asks it again.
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

    /* The next answer about what is shared, held by the server until the test lets it go. */
    private fun held() = CountDownLatch(1).also { answer ->
        server.beforeAnswer = { _, path -> if (path == "drive/shares/mine") answer.await(20, TimeUnit.SECONDS) }
    }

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

    /* An editor open on the photo, its location and camera details to be removed. */
    private fun editing(file: Opened = photo): ImageEdit {
        current = vault
        val edit = ImageEdit(file, RuntimeEnvironment.getApplication(), UnconfinedScopes.create(), vault, current = { current },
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
        val answer = held()
        edit.save()
        assertTrue(edit.busy)
        // Held as it is: the save is about this edit.
        edit.remove(false)
        assertTrue(edit.removeDetails)
        assertEquals(CloseStep.ASK, edit.requestClose())
        assertFalse(edit.busy)
        answer.countDown()
        Thread.sleep(500)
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
        val answer = held()
        edit.save()
        edit.end()
        answer.countDown()
        Thread.sleep(500)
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
        val answer = held()
        edit.saveOnTop(edit.stale!!.currentVersionId!!)
        assertTrue(edit.busy)
        edit.remove(false)
        answer.countDown()
        eventually("Save on top never asked") { edit.question != null }
        assertEquals(theirs, version())
        assertTrue(edit.question!!.edit.removeDetails)
        assertEquals(theirs, edit.question!!.onTopOf)
    }

    /*
     * The photo's location settled (a new file without it), then another device saves that file with a place in it and shares
     * it: their version is behind Save on top, so it asks, though this session has nothing left to ask about.
     */
    @Test
    fun saveOnTopAsksAboutTheirVersionWhateverWasSettledBefore() {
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
        eventually("the save was never stale: ${edit.failure}") { edit.stale != null && !edit.busy }
        edit.saveOnTop(edit.stale!!.currentVersionId!!)
        eventually("Save on top never asked") { edit.question != null }
        assertEquals(theirs, server.node(copy).version!!.id)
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

    /* The session that asked was refused: it is told once, nothing is asked or saved. Asked under a session gone by then: nobody is. */
    @Test
    fun aRefusalEndsOnlyTheSessionThatAsked() {
        val gone = { method: String, segments: List<String>, _: Map<String, String>, _: org.json.JSONObject ->
            if (method == "GET" && segments.takeLast(2) == listOf("shares", "mine")) 401 to org.json.JSONObject().put("message", "Sign in") else null
        }
        val before = version()
        server.extraRoutes = gone
        val edit = editing()
        edit.save()
        eventually("the refusal was never said") { refused == 1 && !edit.busy }
        assertNull(edit.question)

        val late = editing()
        val answer = held()
        late.save()
        // Another account is signed in by the time the first one's request is refused.
        current = Vault(RuntimeEnvironment.getApplication(), vault.api)
        answer.countDown()
        Thread.sleep(500)
        assertEquals(1, refused)
        assertNull(late.question)
        assertEquals(before, version())
    }

    /* A photo with a video beside it: its details can't be turned off, so no save of theirs alone loses the video. */
    @Test
    fun aMotionPhotoKeepsItsDetails() {
        server.file(trip, "motion.jpg", File("../../../e2e/fixtures/images/convert/motion-google.jpg").readBytes())
        val motion = vault.listChildren(trip).single { it.name == "motion.jpg" }
        val edit = editing(motion)
        assertTrue(edit.motion)
        assertFalse(edit.removeDetails)
        assertFalse(edit.edited)
    }
}
