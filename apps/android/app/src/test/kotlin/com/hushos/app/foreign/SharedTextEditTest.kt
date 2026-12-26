package com.hushos.app.foreign

import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.lifecycle.viewModelScope
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.account.AppLock
import com.hushos.app.data.freshMirror
import com.hushos.app.ui.drive.ClosesWithShare
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.FolderStack
import com.hushos.app.ui.drive.Gate
import com.hushos.app.ui.freshCompose
import com.hushos.app.ui.viewers.TextEdit
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/*
 * A text being edited in a shared folder whose share ends, over the real view model, vault and FakeDrive. Here, not beside
 * DriveViewModelTest: the editor reads the text through a foreign trait (ObjectSource).
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w412dp-h900dp-mdpi")
class SharedTextEditTest {
    private val server = FakeDrive()
    private lateinit var model: DriveViewModel

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "shared-text-edit-test")
        freshMirror()
        freshCompose()
        val app = RuntimeEnvironment.getApplication()
        WorkManagerTestInitHelper.initializeTestWorkManager(app)
        model = DriveViewModel(app)
        eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
        model.loadRoot()
        eventually("the drive is open") { model.state.value.rootId != null }
    }

    @After
    fun close() {
        // As its screen goes: an editor left open would hold every later lock for its text.
        androidx.lifecycle.ViewModelStore().apply { put("model", model) }.clear()
        model.viewModelScope.cancel()
        server.close()
    }

    private fun main() = shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(20))

    private fun eventually(what: String, check: () -> Boolean) {
        val until = System.currentTimeMillis() + 20_000
        while (true) {
            main()
            if (check()) return
            if (System.currentTimeMillis() > until) throw AssertionError("$what: ${model.state.value.gate} ${model.state.value.error}")
            Thread.sleep(20)
        }
    }

    /* Grace's folder S, opened as the screens open it, and gone once it asks to be closed, as theirs are; `closed` says how often it did. */
    private class OnScreen(var closed: Int = 0)
    private fun opened(folder: String): OnScreen {
        model.refresh(folder)
        eventually("the folder is listed") { model.state.value.folders[folder]?.isNotEmpty() == true }
        val row = model.itemIn(server.graceWorkspace, folder)!!
        val screen = OnScreen()
        val stack = FolderStack(model::openedThrough).apply { open(row) }
        Robolectric.buildActivity(ComponentActivity::class.java).setup().get().setContent {
            val state by produceState(model.state.value) { model.state.collect { value = it } }
            var open by remember { mutableStateOf(true) }
            if (open) ClosesWithShare(model, state, stack) { screen.closed++; open = false }
        }
        eventually("it is on screen") { model.foldersOnScreen === stack }
        return screen
    }

    /* The look at what is shared, as the app makes it every half a minute, waited for until the server was asked and answered. */
    private fun look() {
        val before = synchronized(server.requests) { server.requests.count { it.endsWith("drive/shares/received") } }
        repeat(3) {
            val round = model.viewModelScope.launch { model.liveSync() }
            eventually("a round is over") { round.isCompleted }
        }
        eventually("the shares were asked for") { synchronized(server.requests) { server.requests.count { it.endsWith("drive/shares/received") } } > before }
        repeat(20) { main(); Thread.sleep(10) }
    }

    /*
     * Grace stops sharing a folder while a folder in it is open and one of its texts is being edited: the folder closes and
     * says so once, and the editor keeps what was typed. Fails if the names stay on screen, or if the text goes with them.
     */
    @Test
    fun aSharedFolderClosesWithItsShareAndAnOpenEditorKeepsItsText() {
        val s = server.folder(server.graceRoot, "S")
        val inner = server.folder(s, "Inner")
        server.file(inner, "t.txt", "theirs".toByteArray())
        server.shareWithMe(s)
        server.pinGrace()
        model.refreshShares()
        eventually("the share is mounted") { model.state.value.shares?.isNotEmpty() == true }
        model.refresh(s)
        eventually("the share is listed") { model.state.value.folders[s]?.size == 1 }
        val screen = opened(inner)
        model.edit(model.state.value.folders.getValue(inner).single())
        val editor = model.textEdit!!
        eventually("the text is open") { editor.phase == TextEdit.Phase.Editing }
        editor.buffer.append(", and mine")
        editor.markEdited()
        look()
        assertEquals("it stays while it is shared", 0, screen.closed)

        server.extraRoutes = { method, segments, _, _ ->
            if (method == "GET" && segments == listOf("drive", "shares", "received")) 200 to JSONObject().put("people", JSONArray()).put("shares", JSONArray()) else null
        }
        look()
        eventually("the folder closed") { screen.closed > 0 }
        assertEquals("once", 1, screen.closed)
        assertEquals("“Inner” is no longer shared with you.", model.state.value.notice?.text)
        assertTrue("the editor is still open", model.textEdit === editor && model.state.value.editing == editor.target.id)
        assertEquals("theirs, and mine", editor.buffer.toString())
        assertTrue(editor.changed())
    }

    /*
     * The app locks over a text with something typed into it, and is opened again. Fails if it locks before that is on the disk, if it
     * never locks once it is, or if what was typed isn't there after the unlock.
     */
    @Test
    fun whatWasTypedIsThereAgainAfterALock() {
        val app = RuntimeEnvironment.getApplication()
        val file = server.file(server.root, "t.txt", "mine".toByteArray())
        model.refresh(server.root)
        eventually("the file is listed") { model.state.value.folders[server.root]?.any { it.id == file } == true }
        model.edit(model.state.value.folders.getValue(server.root).single { it.id == file })
        val editor = model.textEdit!!
        eventually("the text is open") { editor.phase == TextEdit.Phase.Editing }
        editor.buffer.append(", and more")
        editor.markEdited()
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        try {
            assertTrue(AppLock.turnOn(app, com.hushos.app.data.drive.Shared.session(app)!!, name, key))
            AppLock.lock(app)
            assertEquals("not before it is written", AppLock.State.COVERED, AppLock.state.value)
            eventually("locked") { AppLock.state.value == AppLock.State.LOCKED && model.state.value.gate == Gate.LOCKED }
            assertTrue(AppLock.unlock(app, name, key))
            eventually("the editor is open again") { model.textEdit.let { it != null && it !== editor && it.phase == TextEdit.Phase.Editing } }
            val again = model.textEdit!!
            assertEquals("mine, and more", again.offer?.draft?.text ?: again.buffer.toString())

            // Fails if an editor of an account that was wiped off the phone comes back for whoever signs in next.
            AppLock.lock(app)
            eventually("locked again") { model.state.value.gate == Gate.LOCKED }
            server.extraRoutes = { _, segments, _, _ -> if (segments == listOf("auth", "session")) 200 to JSONObject("""{"user":null,"device":null,"removed":true}""") else null }
            model.resumed()
            eventually("removed") { model.state.value.gate == Gate.SIGNED_OUT && model.state.value.removed }
            // HushOS comes to the front twice before the server answers, and one answer comes late.
            val asked = java.util.concurrent.atomic.AtomicInteger()
            val (both, late) = List(2) { java.util.concurrent.CountDownLatch(1) }
            server.extraRoutes = null
            server.beforeAnswer = { _, path ->
                if (path == "auth/session") {
                    val turn = asked.incrementAndGet()
                    if (turn == 2) both.countDown()
                    (if (turn == 1) both else late).await(20, java.util.concurrent.TimeUnit.SECONDS)
                }
            }
            FamilyFixture.signIn(server, "shared-text-edit-test")
            model.clearSignedOut()
            model.resumed()
            model.resumed()
            eventually("signed in again") { model.state.value.gate == Gate.SIGNED_IN }
            model.loadRoot()
            eventually("the drive is open again") { model.state.value.rootId != null }
            model.refresh(server.root)
            eventually("the file is listed again") { model.state.value.folders[server.root]?.any { it.id == file } == true }
            repeat(20) { main(); Thread.sleep(20) }
            assertTrue(model.textEdit == null)
            assertEquals(null, model.state.value.notice)

            // Fails if the late answer opens the drive a second time: what is being written goes with the first.
            model.edit(model.state.value.folders.getValue(server.root).single { it.id == file })
            val written = model.textEdit
            val me = model.state.value.user!!.id
            server.extraRoutes = { _, segments, _, _ ->
                if (segments == listOf("auth", "session")) 200 to JSONObject("""{"user":{"id":"$me","name":"Late","email":"","credentialVersion":1},"device":null}""") else null
            }
            late.countDown()
            eventually("the late answer landed") { model.state.value.user?.name == "Late" }
            assertTrue(written != null && model.textEdit === written)
        } finally { AppLock.forget(); server.extraRoutes = null }
    }

    /*
     * The app locks over a changed photo, and another device writes over the file meanwhile. Fails if it locks before the changes are on
     * the disk, if they or the photo they are made on aren't there after the unlock, if a save then lands over the other device's or follows
     * the file into another folder, if the photo is then vouched for by a version it isn't from, if changes undone, or given up, come back at
     * the next lock or the next Edit, or if an editor closed before it had read them takes them along.
     */
    @Test
    @org.robolectric.annotation.GraphicsMode(org.robolectric.annotation.GraphicsMode.Mode.NATIVE)
    fun changesToAPhotoAreThereAgainAfterALock() {
        val app = RuntimeEnvironment.getApplication()
        val file = server.file(server.root, "boats.jpg", java.io.File("../../../e2e/fixtures/images/edit/details/camera.jpg").readBytes())
        fun open(): com.hushos.app.ui.viewers.ImageEdit {
            model.refresh(server.root)
            eventually("the file is listed") { model.state.value.folders[server.root]?.any { it.id == file } == true }
            model.editImage(model.state.value.folders.getValue(server.root).single { it.id == file })
            return model.imageEdit!!.also { edit -> eventually("the photo is open") { edit.phase == com.hushos.app.ui.viewers.ImageEdit.Phase.Editing } }
        }
        val turn = com.hushos.core.ImageEditOp.Rotate(1u)
        val editor = open()
        editor.add(turn)
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        fun lockAndOpen(before: com.hushos.app.ui.viewers.ImageEdit, meanwhile: () -> Unit = {}): com.hushos.app.ui.viewers.ImageEdit {
            AppLock.lock(app)
            eventually("locked") { AppLock.state.value == AppLock.State.LOCKED && model.state.value.gate == Gate.LOCKED }
            meanwhile()
            assertTrue(AppLock.unlock(app, name, key))
            eventually("the editor is open again") { model.imageEdit.let { it != null && it !== before && it.phase == com.hushos.app.ui.viewers.ImageEdit.Phase.Editing } }
            return model.imageEdit!!
        }
        try {
            assertTrue(AppLock.turnOn(app, com.hushos.app.data.drive.Shared.session(app)!!, name, key))
            AppLock.lock(app)
            assertEquals("not before it is written", AppLock.State.COVERED, AppLock.state.value)
            val again = lockAndOpen(editor) { server.newVersion(file, "theirs".toByteArray()) }
            assertEquals(listOf(turn), again.operations)
            assertTrue(again.edited && again.markUnknown)
            val theirs = server.node(file).version!!.id
            again.save()
            eventually("nobody asked about the other device's") { again.stale != null }
            assertEquals(theirs, server.node(file).version!!.id)
            again.cancelStale()

            again.undo()
            val undone = lockAndOpen(again) { server.newVersion(file, java.io.File("../../../e2e/fixtures/images/edit/details/camera.jpg").readBytes()) }
            assertEquals(emptyList<com.hushos.core.ImageEditOp>(), undone.operations)
            assertFalse(undone.markUnknown)
            undone.add(turn)
            val elsewhere = server.folder(server.root, "Elsewhere")
            val given = lockAndOpen(undone) { server.moveAs(file, elsewhere) }
            assertEquals(listOf(turn), given.operations)
            val before = server.node(file).version!!.id
            given.save()
            eventually("it followed the file") { given.stale != null }
            assertEquals(before, server.node(file).version!!.id)
            given.cancelStale()
            server.moveAs(file, server.root)
            // Closed before it read them: still there. Closed with them on screen: given up.
            model.refresh(server.root)
            eventually("the file is back") { model.state.value.folders[server.root]?.any { it.id == file } == true }
            model.editImage(model.state.value.folders.getValue(server.root).single { it.id == file })
            assertEquals(com.hushos.app.ui.viewers.ImageEdit.Phase.Loading, model.imageEdit!!.phase)
            model.closeImageEditor()
            repeat(20) { main(); Thread.sleep(20) }
            assertEquals(listOf(turn), open().operations)
            model.closeImageEditor()
            repeat(20) { main(); Thread.sleep(20) }
            val last = open()
            assertEquals(emptyList<com.hushos.core.ImageEditOp>(), last.operations)

            // Saved here, changed again, locked: the photo is still the one of the version before, and no version speaks for it.
            last.add(turn)
            last.save()
            eventually("never saved: ${last.failure}") { !last.saving && !last.edited }
            last.add(turn)
            val after = lockAndOpen(last)
            assertEquals(listOf(turn, turn), after.operations)
            assertTrue(after.markUnknown)

            // Saved as it came back, with the server asked who can open it as the app locks: the save goes first.
            after.remove(true)
            val back = lockAndOpen(after)
            val reached = java.util.concurrent.CountDownLatch(1)
            val answer = java.util.concurrent.CountDownLatch(1)
            server.beforeAnswer = { _, path -> if (path == "drive/shares/given") { reached.countDown(); answer.await(20, java.util.concurrent.TimeUnit.SECONDS) } }
            val stood = server.node(file).version!!.id
            back.save()
            assertTrue("nobody was asked", reached.await(20, java.util.concurrent.TimeUnit.SECONDS))
            AppLock.lock(app)
            assertEquals(AppLock.State.COVERED, AppLock.state.value)
            answer.countDown()
            eventually("locked over the save") { AppLock.state.value == AppLock.State.LOCKED && server.node(file).version!!.id != stood }
        } finally { server.beforeAnswer = null; AppLock.forget() }
    }

    /*
     * The app locks while a save is out, and the text was undone back to what it was before that save. Fails if the lock closes over it
     * without a draft: the server has the version in between, and the last text is nowhere. `answered`: the save lands while HushOS is
     * covered; otherwise it never answers, and fails if the keys are held for that for ever.
     */
    private fun undoneWhileSaving(answered: Boolean) {
        val app = RuntimeEnvironment.getApplication()
        val file = server.file(server.root, "t.txt", "mine".toByteArray())
        model.refresh(server.root)
        eventually("the file is listed") { model.state.value.folders[server.root]?.any { it.id == file } == true }
        model.edit(model.state.value.folders.getValue(server.root).single { it.id == file })
        val editor = model.textEdit!!
        eventually("the text is open") { editor.phase == TextEdit.Phase.Editing }
        val out = java.util.concurrent.CountDownLatch(1)
        val answer = java.util.concurrent.CountDownLatch(1)
        // Once it is done on the server, before the phone hears of it.
        server.dropReply = { _, path ->
            if (path.endsWith("/complete")) { out.countDown(); answer.await(60, java.util.concurrent.TimeUnit.SECONDS) }
            false
        }
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        try {
            assertTrue(AppLock.turnOn(app, com.hushos.app.data.drive.Shared.session(app)!!, name, key))
            editor.buffer.append(", and more")
            editor.markEdited()
            editor.save()
            eventually("it is on the server") { out.count == 0L }
            editor.buffer.delete(4, editor.buffer.length)
            editor.markEdited()
            AppLock.lock(app)
            repeat(20) { main(); Thread.sleep(10) }
            assertEquals("it waits for the save", AppLock.State.COVERED, AppLock.state.value)
            if (answered) answer.countDown() else shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofSeconds(11))
            eventually("locked") { AppLock.state.value == AppLock.State.LOCKED && model.state.value.gate == Gate.LOCKED }
            answer.countDown()
            server.dropReply = null
            assertTrue(AppLock.unlock(app, name, key))
            eventually("the editor is open again") { model.textEdit.let { it != null && it !== editor && it.phase == TextEdit.Phase.Editing } }
            val again = model.textEdit!!
            assertEquals("mine", again.offer?.draft?.text ?: again.buffer.toString())
        } finally { answer.countDown(); server.dropReply = null; AppLock.forget() }
    }

    @Test
    fun aTextUndoneWhileItsSaveIsOutIsThereAfterALock() = undoneWhileSaving(answered = true)

    @Test
    fun aSaveThatNeverAnswersHoldsTheLockOnlyForAWhile() = undoneWhileSaving(answered = false)
}
