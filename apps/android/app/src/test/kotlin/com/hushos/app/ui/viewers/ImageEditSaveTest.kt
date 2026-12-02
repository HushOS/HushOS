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

    /* An editor open on the photo, its location and camera details to be removed. */
    private fun editing(): ImageEdit {
        val edit = ImageEdit(photo, RuntimeEnvironment.getApplication(), UnconfinedScopes.create(), vault, current = { vault },
            sharing = { file -> withContext(Dispatchers.IO) { vault.sharingNow(file) } }, saved = {})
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
}
