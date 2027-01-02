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
import com.hushos.app.data.editor.holdsDraft
import com.hushos.app.data.editor.holdsPicture
import com.hushos.app.data.editor.keepPicture
import com.hushos.app.data.editor.removeDrafts
import com.hushos.app.data.families.FamilyEnds
import com.hushos.app.data.families.FamilyState
import com.hushos.app.data.freshMirror
import com.hushos.app.data.servesFiles
import com.hushos.app.ui.drive.ClosesWithShare
import com.hushos.app.ui.drive.DriveViewModel
import com.hushos.app.ui.drive.FolderStack
import com.hushos.app.ui.drive.Gate
import com.hushos.app.ui.drive.editsReading
import com.hushos.app.ui.freshCompose
import com.hushos.app.ui.viewers.Reading
import com.hushos.app.ui.viewers.TextEdit
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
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
            val write = keptHeld()
            AppLock.lock(app)
            repeat(20) { main(); Thread.sleep(10) }
            assertEquals("not before it is written", AppLock.State.COVERED, AppLock.state.value)
            write()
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

    /* What is on screen in the reader, as a tapped file opens. */
    private fun shows(file: String, folder: String = server.root): Reading {
        model.refresh(folder)
        eventually("the file is listed") { model.state.value.folders[folder]?.any { it.id == file } == true }
        val row = model.state.value.folders.getValue(folder).single { it.id == file }
        val fetched = model.viewModelScope.async { model.fetchToOpen(row) }
        eventually("it came down") { fetched.isCompleted }
        fetched.getCompleted()!!.let { model.read(it.uri, it.file, it.row.node.workspaceId) }
        return model.state.value.reading!!
    }
    private fun text(reading: Reading) = java.io.File(model.currentVault!!.openedCopyFolder(model.itemIn(reading.workspace!!, reading.node!!)!!)!!,
        "${reading.node}/${reading.file.version}").walk().single { it.isFile && it.name == reading.name }.readText()
    private fun editable() = editsReading(model, model.state.value, model.state.value.reading!!)

    /*
     * Edit over the reader is for the version the file has, and for whoever may change it. Fails if it is offered for an earlier version, for a copy
     * known to be older, for a file behind a link, for one replaced or trashed since, or for one that is only shown to this person.
     */
    @Test
    fun editIsOfferedOverTheReaderForTheFileAsItIsToWhoeverMayChangeIt() {
        servesFiles()
        val folder = server.folder(server.root, "Notes")
        val file = server.file(folder, "Notes.md", "mine".toByteArray(), mime = "text/markdown")
        val open = shows(file, folder)
        eventually("whose it is, is known") { editable() != null }
        assertEquals(file, editable()!!.id)
        fun offered(reading: Reading) = editsReading(model, model.state.value, reading) != null
        assertFalse(offered(open.copy(older = true)))
        val versions = model.viewModelScope.async { model.versions(editable()!!) }
        eventually("the versions are listed") { versions.isCompleted }
        assertFalse(offered(open.copy(marked = editable()!! to versions.getCompleted()!!.versions.single())))
        assertFalse(offered(open.copy(file = open.file.copy(id = null), workspace = null)))
        server.newVersion(file, "from elsewhere".toByteArray())
        model.refresh(folder)
        eventually("the newer one is listed") { model.itemIn(server.workspace, file)?.node?.currentVersion?.id != open.file.version }
        assertFalse("the text on screen isn't the file's any more", offered(open))
        val again = shows(file, folder)
        assertTrue(offered(again))
        // Saved by another vault here (the upload worker's), before this one's lists have it.
        val other = com.hushos.app.data.vault.Vault(RuntimeEnvironment.getApplication(), model.currentVault!!.api)
        val byWorker = model.viewModelScope.async(kotlinx.coroutines.Dispatchers.IO) {
            val row = other.listChildren(folder).single()
            other.upload(java.io.File.createTempFile("worker", ".md").apply { writeText("by the worker") }, row.name, "text/markdown", folder, replacing = row)
        }
        eventually("the worker's save landed") { byWorker.isCompleted }
        assertEquals("the row is from before", again.file.version, model.itemIn(server.workspace, file)?.node?.currentVersion?.id)
        assertFalse(offered(again))
        // With the folder it is in.
        model.trash(model.itemIn(server.workspace, folder)!!)
        eventually("it is in the Trash") { model.liveItem(file, server.workspace) == null }
        assertFalse(offered(again))

        val s = server.folder(server.graceRoot, "S")
        val theirs = server.file(s, "Theirs.md", "theirs".toByteArray(), mime = "text/markdown")
        server.shareWithMe(s)
        server.pinGrace()
        for (role in listOf("editor", "viewer")) {
            server.shareRole = role
            model.refreshShares()
            eventually("the share is mounted") { model.state.value.shares?.singleOrNull()?.share?.role == role }
            assertEquals(role, role == "editor", offered(shows(theirs, s)))
        }
    }

    /*
     * A Markdown file is edited over the reader. Saved and closed, the reader shows what was saved, and the text from before not for a moment;
     * closed with nothing saved, it stays as it is. Renamed elsewhere as that comes down, or grown past
     * what the reader takes, it closes and says so. Fails if any of that is otherwise.
     */
    @Test
    fun theReaderShowsWhatWasSavedOverIt() {
        servesFiles()
        val file = server.file(server.root, "Notes.md", "mine".toByteArray(), mime = "text/markdown")
        val open = shows(file)
        fun edited(more: String?): TextEdit {
            eventually("Edit is there") { editable() != null }
            model.edit(editable()!!)
            val editor = model.textEdit!!
            eventually("the text is open") { editor.phase == TextEdit.Phase.Editing }
            if (more != null) {
                val before = model.itemIn(server.workspace, file)!!.node.currentVersion!!.id
                editor.buffer.append(more)
                editor.markEdited()
                editor.save()
                eventually("it is saved") { !editor.saving && editor.target.node.currentVersion?.id != before }
            }
            return editor
        }
        edited(null)
        model.closeEditor()
        assertEquals("nothing was saved", open, model.state.value.reading)

        edited(", and more")
        model.closeEditor()
        assertTrue("the old text isn't shown", model.state.value.reading.let { it == null || it.waiting })
        eventually("the new text is there") { model.state.value.reading?.waiting != true }
        assertEquals("mine, and more", text(model.state.value.reading!!))

        // Another device saves twice more as the first comes down: the last is what is read.
        val other = com.hushos.app.data.vault.Vault(RuntimeEnvironment.getApplication(), model.currentVault!!.api)
        other.listChildren(server.root)
        fun elsewhere(bytes: ByteArray) {
            val before = server.node(file).versions.first().id
            server.newVersion(file, bytes)
            assertNotEquals(before, server.node(file).versions.first().id)
            model.refresh(server.root)
            eventually("it is listed") { model.itemIn(server.workspace, file)?.node?.currentVersion?.id == server.node(file).versions.first().id }
        }
        edited(" again")
        val (asked, held) = java.util.concurrent.CountDownLatch(1) to java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { method, path ->
            if (method == "GET" && "store/objects" in path) { asked.countDown(); check(held.await(60, java.util.concurrent.TimeUnit.SECONDS)) }
        }
        model.closeEditor()
        eventually("its copy is asked for") { asked.count == 0L }
        elsewhere("theirs".toByteArray())
        held.countDown()
        eventually("a text is there") { model.state.value.reading?.waiting != true }
        server.beforeAnswer = null
        assertEquals("theirs", text(model.state.value.reading!!))

        // More than the reader takes: closed, and none of it fetched.
        edited(null)
        elsewhere(ByteArray(com.hushos.app.data.editor.MarkdownDocument.LIMIT.toInt() + 1) { 'a'.code.toByte() })
        val fetched = java.util.concurrent.atomic.AtomicInteger()
        server.beforeAnswer = { method, path -> if (method == "GET" && "store/objects" in path) fetched.incrementAndGet() }
        model.closeEditor()
        eventually("it closed, or was read") { model.state.value.reading?.waiting != true }
        server.beforeAnswer = null
        assertEquals(null, model.state.value.reading)
        assertEquals("This file changed. Try again.", model.state.value.notice?.text)
        assertEquals(0, fetched.get())

        elsewhere("short".toByteArray())
        shows(file)
        edited(", and yet more")
        val (wanted, let) = java.util.concurrent.CountDownLatch(1) to java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { method, path ->
            if (method == "GET" && "store/objects" in path) { wanted.countDown(); check(let.await(60, java.util.concurrent.TimeUnit.SECONDS)) }
        }
        model.closeEditor()
        eventually("its copy is asked for") { wanted.count == 0L }
        other.listChildren(server.root)
        other.rename(file, "Notes.exe")
        model.refresh(server.root)
        eventually("the new name is here") { model.itemIn(server.workspace, file)?.name == "Notes.exe" }
        let.countDown()
        eventually("it closed, or was read") { model.state.value.reading?.waiting != true }
        server.beforeAnswer = null
        assertEquals(null, model.state.value.reading)
        assertEquals("This file changed. Try again.", model.state.value.notice?.text)
    }

    /*
     * The editor is closed just as the sync that follows its save files the row the save brought: the reader asks for the new text all the
     * same. Fails if the row is nowhere for a moment while it is filed: the reader then goes on showing the text from before, unsaid.
     */
    @Test
    fun theReaderReadsWhatWasSavedWhileItsRowIsFiled() {
        servesFiles()
        val file = server.file(server.root, "Notes.md", "mine".toByteArray(), mime = "text/markdown")
        shows(file)
        eventually("Edit is there") { editable() != null }
        model.edit(editable()!!)
        val editor = model.textEdit!!
        eventually("the text is open") { editor.phase == TextEdit.Phase.Editing }
        val before = server.node(file).version!!.id
        val (filing, closed) = java.util.concurrent.CountDownLatch(1) to java.util.concurrent.CountDownLatch(1)
        model.currentVault!!.beforeKept = {
            if (filing.count > 0 && server.node(file).version!!.id != before) { filing.countDown(); check(closed.await(60, java.util.concurrent.TimeUnit.SECONDS)) }
        }
        try {
            editor.buffer.append(", and more")
            editor.markEdited()
            editor.save()
            eventually("it is saved, and its row is filed") { !editor.saving && filing.count == 0L }
            assertNotNull("a file that is there is never missing", model.itemIn(server.workspace, file))
            model.closeEditor()
            assertTrue("the new text is asked for", model.state.value.reading!!.waiting)
        } finally { closed.countDown(); model.currentVault!!.beforeKept = null }
        eventually("a text is there") { model.state.value.reading?.waiting != true }
        assertEquals("mine, and more", text(model.state.value.reading!!))
    }

    /*
     * A key change drops every row until they are read again, and the editor is closed meanwhile: what was saved is read, found by the file
     * the editor had. Deleted elsewhere instead, the reader closes and says so. Fails if no row is taken for nothing to do.
     */
    @Test
    fun theReaderReadsWhatWasSavedWhileNoRowIsHeldAndClosesWhereTheFileIsGone() {
        servesFiles()
        val file = server.file(server.root, "Notes.md", "mine".toByteArray(), mime = "text/markdown")
        shows(file)
        saved(file, server.root, ", and more")
        model.currentVault!!.nodes.forgetRows()
        model.closeEditor()
        assertTrue("the new text is asked for", model.state.value.reading!!.waiting)
        eventually("a text is there") { model.state.value.reading?.waiting != true }
        assertEquals("mine, and more", text(model.state.value.reading!!))

        saved(file, server.root, " again")
        model.currentVault!!.remove(server.workspace, file)
        model.closeEditor()
        assertEquals(null, model.state.value.reading)
        assertEquals("This file no longer exists.", model.state.value.notice?.text)
    }

    /*
     * The same in a folder somebody shared, whose own row went too: it opens by the share alone. Fails if the file is looked for in this
     * account's drive, where it isn't, or in a folder that isn't open again, and the reader closes though it is there.
     */
    @Test
    fun theReaderReadsWhatWasSavedInAShareWhileNoRowIsHeld() {
        servesFiles()
        val s = server.folder(server.graceRoot, "S")
        val file = server.file(s, "Theirs.md", "theirs".toByteArray(), mime = "text/markdown")
        server.shareRole = "editor"
        server.shareWithMe(s)
        server.pinGrace()
        model.refreshShares()
        eventually("the share is mounted") { model.state.value.shares?.singleOrNull()?.root != null }
        shows(file, s)
        saved(file, s, ", and more")
        model.currentVault!!.nodes.forgetRows()
        model.closeEditor()
        assertTrue("the new text is asked for", model.state.value.reading!!.waiting)
        eventually("a text is there") { model.state.value.reading?.waiting != true }
        assertEquals(null, model.state.value.notice?.text)
        assertEquals("theirs, and more", text(model.state.value.reading!!))
    }

    /* `more` written at the end of the text in the reader and saved, and the folder listed with it since; the editor stays open. */
    private fun saved(file: String, folder: String, more: String) {
        eventually("Edit is there") { editable() != null }
        model.edit(editable()!!)
        val editor = model.textEdit!!
        eventually("the text is open") { editor.phase == TextEdit.Phase.Editing }
        val before = editor.target.node.currentVersion!!.id
        editor.buffer.append(more)
        editor.markEdited()
        editor.save()
        eventually("it is saved") { !editor.saving && editor.target.node.currentVersion?.id != before }
        eventually("and listed") { model.state.value.folders[folder]?.single { it.id == file }?.node?.currentVersion?.id == editor.target.node.currentVersion?.id }
    }

    /* `text` saved over the file by another vault here (the upload worker's); this one's rows still name the version before it. */
    private fun savedByWorker(file: String, text: String) {
        val other = com.hushos.app.data.vault.Vault(RuntimeEnvironment.getApplication(), model.currentVault!!.api)
        val before = model.itemIn(server.workspace, file)!!.node.currentVersion!!.id
        val save = model.viewModelScope.async(kotlinx.coroutines.Dispatchers.IO) {
            val row = other.listChildren(server.root).single { it.id == file }
            other.upload(java.io.File.createTempFile("worker", ".md").apply { writeText(text) }, row.name, "text/markdown", server.root, replacing = row)
        }
        eventually("the worker's save landed") { save.isCompleted }
        save.getCompleted()
        assertEquals("the row is from before", before, model.itemIn(server.workspace, file)?.node?.currentVersion?.id)
    }

    /* Edit over the reader, with nothing typed; `meanwhile` happens with the editor open, which then closes. */
    private fun editorOpenedAndClosed(meanwhile: () -> Unit) {
        eventually("Edit is there") { editable() != null }
        model.edit(editable()!!)
        eventually("the text is open") { model.textEdit!!.phase == TextEdit.Phase.Editing }
        meanwhile()
        model.closeEditor()
    }

    /*
     * The upload worker saves over the file with its editor open: the reader reads that once the editor closes, though the row here is still
     * the one from before. It saves again as that comes down: the last is what is read. Fails if either older text is on screen.
     */
    @Test
    fun theReaderShowsWhatTheUploadWorkerSavedMeanwhile() {
        servesFiles()
        val file = server.file(server.root, "Notes.md", "mine".toByteArray(), mime = "text/markdown")
        shows(file)
        editorOpenedAndClosed { savedByWorker(file, "by the worker") }
        eventually("a text is there") { model.state.value.reading?.waiting != true }
        assertEquals("by the worker", text(model.state.value.reading!!))

        model.refresh(server.root)
        eventually("the row is here") { editable() != null }
        val (asked, held) = java.util.concurrent.CountDownLatch(1) to java.util.concurrent.CountDownLatch(1)
        editorOpenedAndClosed {
            server.newVersion(file, "from elsewhere".toByteArray())
            model.refresh(server.root)
            eventually("it is listed") { model.itemIn(server.workspace, file)?.node?.currentVersion?.id == server.node(file).versions.first().id }
            server.beforeAnswer = { method, path ->
                if (method == "GET" && "store/objects" in path) { asked.countDown(); check(held.await(60, java.util.concurrent.TimeUnit.SECONDS)) }
            }
        }
        eventually("its copy is asked for") { asked.count == 0L }
        savedByWorker(file, "by the worker again")
        held.countDown()
        eventually("the last text is there") { model.state.value.reading?.waiting != true }
        server.beforeAnswer = null
        assertEquals("by the worker again", text(model.state.value.reading!!))
    }

    /*
     * The version to read is chosen, and another takes its place before its download begins: that one is read, and nothing is said of the
     * first. Fails if the reader closes over it, or if the person is told of a failure that was mended.
     */
    @Test
    fun aVersionOvertakenBeforeItsDownloadBeganIsTriedOnceMore() {
        servesFiles()
        val file = server.file(server.root, "Notes.md", "mine".toByteArray(), mime = "text/markdown")
        val open = shows(file)
        fun elsewhere(text: String) {
            server.newVersion(file, text.toByteArray())
            model.refresh(server.root)
            eventually("it is listed") { model.itemIn(server.workspace, file)?.node?.currentVersion?.id == server.node(file).versions.first().id }
        }
        val go = kotlinx.coroutines.CompletableDeferred<Unit>()
        editorOpenedAndClosed {
            elsewhere("chosen")
            // Somebody else asked for its copy, and that download hasn't begun.
            val row = model.itemIn(server.workspace, file)!!
            val vault = model.currentVault!!
            val version = row.node.currentVersion!!.id
            model.viewModelScope.launch { com.hushos.app.data.drive.DecryptedCopies.use(java.io.File(vault.openedCopyFolder(row)!!, "$file/$version"), row.name).use { use ->
                runCatching { use.whole { copy -> go.await(); vault.download(file, copy.file, expectedVersionId = version, within = copy::write) } }
            } }
            main()
        }
        eventually("it is about to come down") { file in model.state.value.opening }
        elsewhere("the last")
        assertTrue("it began before its time", model.state.value.reading!!.let { it.waiting && it.uri == open.uri })
        go.complete(Unit)
        eventually("it closed, or was read") { model.state.value.reading?.waiting != true }
        assertEquals(null, model.state.value.notice?.text)
        assertEquals("the last", text(model.state.value.reading!!))
    }

    /*
     * A copy that isn't there to be read is said here and goes to no other app, a tapped one's either; text the reader can't show still does.
     * While a newer text is on its way the copy isn't read at all. Fails if any of that is otherwise.
     */
    @Test
    fun aCopyThatCantBeReadIsSaidHereAndNoneIsReadWhileANewerOneIsOnItsWay() {
        val app = RuntimeEnvironment.getApplication()
        fun read(reading: Reading): com.hushos.app.ui.viewers.CopyRead? {
            val result = model.viewModelScope.async { com.hushos.app.ui.viewers.copyRead(app, reading) }
            eventually("it was read") { result.isCompleted }
            return result.getCompleted()
        }
        for ((name, mime) in listOf("Notes.md" to "text/markdown", "Notes.txt" to "text/plain")) {
            val file = java.io.File.createTempFile("Notes", null).apply { writeText("mine") }
            val uri = android.net.Uri.fromFile(file)
            val reads = java.util.concurrent.atomic.AtomicInteger()
            shadowOf(app.contentResolver).registerInputStreamSupplier(uri) { reads.incrementAndGet(); file.inputStream() }
            val reading = Reading(uri, com.hushos.app.ui.drive.Leaving(name, mime, null, null, false), server.workspace)
            assertEquals(null, read(reading.copy(waiting = true)))
            assertEquals(name, 0, reads.get())
            assertFalse(name, read(reading) is com.hushos.app.ui.viewers.CopyRead.Unreadable)
            assertTrue(file.delete())
            val gone = read(reading) as com.hushos.app.ui.viewers.CopyRead.Unreadable
            model.read(uri, reading.file, reading.workspace)
            model.unreadable(app, model.state.value.reading!!, gone.missing)
            repeat(20) { main() }
            assertEquals(null, shadowOf(app).nextStartedActivity)
            assertEquals(null, model.state.value.reading)
            assertEquals("Couldn’t open “$name”. Try again.", model.state.value.notice?.text)
        }
        val binary = java.io.File.createTempFile("Notes", null).apply { writeBytes(byteArrayOf(0, 1, 2, 0, -1, -2)) }
        shadowOf(app.contentResolver).registerInputStreamSupplier(android.net.Uri.fromFile(binary)) { binary.inputStream() }
        assertEquals(com.hushos.app.ui.viewers.CopyRead.Unreadable(missing = false),
            read(Reading(android.net.Uri.fromFile(binary), com.hushos.app.ui.drive.Leaving("Notes.txt", "text/plain", null, null, false), server.workspace)))
    }

    /* A copy that can't be read any more isn't an empty file, which the reader would show for it. Fails if the two are the same to it. */
    @Test
    fun aCopyThatIsGoneIsNotAnEmptyFile() {
        val app = RuntimeEnvironment.getApplication()
        val file = java.io.File.createTempFile("Notes", ".md")
        val uri = android.net.Uri.fromFile(file)
        shadowOf(app.contentResolver).registerInputStreamSupplier(uri) { file.inputStream() }
        assertEquals(emptyList<Any>(), com.hushos.app.ui.viewers.markdownOf(app, uri))
        assertTrue(file.delete())
        assertEquals(null, com.hushos.app.ui.viewers.markdownOf(app, uri))
    }

    /* As above, opened from the reader: what was typed is there after the unlock, and the reader isn't, nor its text. Fails if either is otherwise. */
    @Test
    fun aTextEditedOverTheReaderIsThereAfterALockWithoutTheReader() {
        servesFiles()
        val app = RuntimeEnvironment.getApplication()
        shows(server.file(server.root, "Notes.md", "mine".toByteArray(), mime = "text/markdown"))
        eventually("Edit is there") { editable() != null }
        model.edit(editable()!!)
        val editor = model.textEdit!!
        eventually("the text is open") { editor.phase == TextEdit.Phase.Editing }
        editor.buffer.append(", and more")
        editor.markEdited()
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        try {
            assertTrue(AppLock.turnOn(app, com.hushos.app.data.drive.Shared.session(app)!!, name, key))
            AppLock.lock(app)
            eventually("locked") { AppLock.state.value == AppLock.State.LOCKED && model.state.value.gate == Gate.LOCKED }
            assertEquals(null, model.state.value.reading)
            assertTrue(AppLock.unlock(app, name, key))
            eventually("the editor is open again") { model.textEdit.let { it != null && it !== editor && it.phase == TextEdit.Phase.Editing } }
            assertEquals("mine, and more", model.textEdit!!.let { it.offer?.draft?.text ?: it.buffer.toString() })
            model.closeEditor()
            repeat(20) { main() }
            assertEquals(null, model.state.value.reading)
        } finally { AppLock.forget() }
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
            val write = keptHeld()
            AppLock.lock(app)
            repeat(20) { main(); Thread.sleep(10) }
            assertEquals("not before it is written", AppLock.State.COVERED, AppLock.state.value)
            write()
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
            val read = editHeld(model.state.value.folders.getValue(server.root).single { it.id == file })
            model.closeImageEditor()
            read()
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

    /* The server has no room yet for what the editor saves, and says so once `answer` lets it. */
    private fun noRoomYet(reached: java.util.concurrent.CountDownLatch, answer: java.util.concurrent.CountDownLatch) {
        server.extraRoutes = { method, segments, _, _ ->
            if (method == "POST" && segments == listOf("drive", "uploads")) {
                reached.countDown(); answer.await(20, java.util.concurrent.TimeUnit.SECONDS)
                503 to JSONObject().put("code", "unavailable").put("message", "HushOS is making room in this drive.").put("data", JSONObject().put("retryInSeconds", 600))
            } else null
        }
    }

    /*
     * The app locks with a save on its way, and then the server has no room for it yet: a photo's, and a table's with a cell typed into
     * meanwhile. Fails if the lock waits with it, which may take hours with the drive open behind it, or if the changes aren't there
     * after the unlock.
     */
    @Test
    fun aSaveThatComesToWaitForRoomDoesntHoldTheLock() {
        val app = RuntimeEnvironment.getApplication()
        val photo = server.file(server.root, "boats.jpg", java.io.File("../../../e2e/fixtures/images/edit/details/camera.jpg").readBytes())
        val table = server.file(server.root, "t.csv", "a,b\nc,d\n".toByteArray())
        model.refresh(server.root)
        fun row(id: String) = model.state.value.folders[server.root]?.firstOrNull { it.id == id }
        eventually("the files are listed") { row(photo) != null && row(table) != null }
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val before = listOf(photo, table).map { server.node(it).version!!.id }
        val answers = ArrayList<java.util.concurrent.CountDownLatch>()
        fun lockedOver(save: () -> Unit, then: () -> Unit = {}) {
            val reached = java.util.concurrent.CountDownLatch(1)
            val answer = java.util.concurrent.CountDownLatch(1).also { answers += it }
            noRoomYet(reached, answer)
            save()
            assertTrue("nothing was sent", reached.await(20, java.util.concurrent.TimeUnit.SECONDS))
            then()
            AppLock.lock(app)
            assertEquals("the save may still land", AppLock.State.COVERED, AppLock.state.value)
            val from = System.nanoTime()
            answer.countDown()
            eventually("the lock waits for room") { AppLock.state.value == AppLock.State.LOCKED && model.state.value.gate == Gate.LOCKED }
            // Not only once it lost its patience with a save (SaveUnderWay.PATIENCE_MS).
            assertTrue("the lock waited", System.nanoTime() - from < 8_000_000_000L)
            assertTrue(AppLock.unlock(app, name, key))
        }
        try {
            assertTrue(AppLock.turnOn(app, com.hushos.app.data.drive.Shared.session(app)!!, name, key))
            model.editImage(row(photo)!!)
            val picture = model.imageEdit!!
            eventually("the photo is open") { picture.phase == com.hushos.app.ui.viewers.ImageEdit.Phase.Editing }
            val turn = com.hushos.core.ImageEditOp.Rotate(1u)
            picture.add(turn)
            lockedOver(picture::save)
            eventually("the photo is open again") { model.imageEdit.let { it != null && it !== picture && it.phase == com.hushos.app.ui.viewers.ImageEdit.Phase.Editing } }
            assertEquals(listOf(turn), model.imageEdit!!.operations)
            model.closeImageEditor()

            model.refresh(server.root)
            eventually("the table is listed again") { row(table) != null }
            model.edit(row(table)!!)
            val cells = model.textEdit!!
            eventually("the table is open") { cells.phase == TextEdit.Phase.Editing }
            cells.tableEdit { it.set(0u, 0u, "first") }
            lockedOver(cells::save) { cells.cellEdit = com.hushos.app.ui.viewers.CellEdit(1, 1, "typed") }
            eventually("the table is open again") { model.textEdit.let { it != null && it !== cells && it.phase == TextEdit.Phase.Editing } }
            val again = model.textEdit!!
            assertEquals("first,b\nc,typed\n", again.offer?.draft?.text ?: again.buffer.toString())
            assertEquals(before, listOf(photo, table).map { server.node(it).version!!.id })
        } finally { answers.forEach { it.countDown() }; AppLock.forget(); server.extraRoutes = null }
    }

    /*
     * The text is on the disk before the main thread is done asking for it: the write goes on in place, and asks for the lock from within
     * the lock. Fails if that one doesn't end it, or if the outer one, which was told to wait, covers it up again or lets go of the text.
     */
    @Test
    fun aTextWrittenAtOnceLocksAtOnce() {
        val app = RuntimeEnvironment.getApplication()
        val file = server.file(server.root, "t.txt", "mine".toByteArray())
        model.refresh(server.root)
        eventually("the file is listed") { model.state.value.folders[server.root]?.any { it.id == file } == true }
        model.edit(model.state.value.folders.getValue(server.root).single { it.id == file })
        val editor = model.textEdit!!
        eventually("the text is open") { editor.phase == TextEdit.Phase.Editing }
        val atOnce = object : kotlinx.coroutines.CoroutineDispatcher() {
            override fun dispatch(context: kotlin.coroutines.CoroutineContext, block: Runnable) = Thread(block).run { start(); join() }
        }
        TextEdit::class.java.getDeclaredField("draftLane").apply { isAccessible = true }.set(editor, atOnce)
        editor.buffer.append(", and more")
        editor.markEdited()
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        try {
            assertTrue(AppLock.turnOn(app, com.hushos.app.data.drive.Shared.session(app)!!, name, key))
            AppLock.lock(app)
            assertEquals(AppLock.State.LOCKED, AppLock.state.value)
            eventually("locked") { model.state.value.gate == Gate.LOCKED }
            assertTrue(AppLock.unlock(app, name, key))
            eventually("the editor is open again") { model.textEdit.let { it != null && it !== editor && it.phase == TextEdit.Phase.Editing } }
            val again = model.textEdit!!
            assertEquals("mine, and more", again.offer?.draft?.text ?: again.buffer.toString())
        } finally { AppLock.forget() }
    }

    /* A picture's unsaved changes, put away for `file` as the lock does it, with the photo they were made on. */
    private fun keepPictureOf(file: com.hushos.app.data.vault.Opened) {
        val work = com.hushos.app.data.editor.PictureWork(file.node.currentVersion!!.id, file.node.currentVersion!!.id, server.root,
            com.hushos.app.data.editor.PictureEdit(emptyList()), com.hushos.app.data.editor.PictureEdit(listOf(com.hushos.core.ImageEditOp.Rotate(1u))), emptyMap(), "boats.jpg", false)
        val photo = java.io.File("../../../e2e/fixtures/images/edit/details/camera.jpg").readBytes()
        assertTrue(vault().keepPicture(drafts, work, photo, file, drafts.generation))
    }

    /*
     * Edit on `file`, whose photo is still to be read until what this gives is called: the editor waits for the drafts' turns first. What is
     * kept comes from the phone, so no answer of the server's holds it, and one read at once would be open already.
     */
    private fun editHeld(file: com.hushos.app.data.vault.Opened): () -> Unit {
        val read = keptHeld()
        model.editImage(file)
        assertEquals(com.hushos.app.ui.viewers.ImageEdit.Phase.Loading, model.imageEdit!!.phase)
        return read
    }

    /* Nothing asked of the drafts from here is written or read until what this gives is called. */
    private fun keptHeld(): () -> Unit {
        val turn = kotlinx.coroutines.CompletableDeferred<Unit>()
        lane().turn(kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Unconfined)) { turn.await() }
        return { turn.complete(Unit) }
    }

    private fun lane() = DriveViewModel::class.java.getDeclaredField("draftLane").apply { isAccessible = true }.get(model) as com.hushos.app.data.editor.DraftLane
    private val drafts get() = com.hushos.app.data.editor.DraftStore.of(RuntimeEnvironment.getApplication())
    private fun vault() = DriveViewModel::class.java.getDeclaredField("vault").apply { isAccessible = true }.get(model) as com.hushos.app.data.vault.Vault
    private fun listed(file: String): com.hushos.app.data.vault.Opened {
        model.refresh(server.root)
        eventually("the file is listed") { model.state.value.folders[server.root]?.any { it.id == file } == true }
        return model.state.value.folders.getValue(server.root).single { it.id == file }
    }

    /*
     * Another device puts a text in a photo's place while unsaved changes to the photo are here. Fails if Edit opens the text, which leaves
     * the changes out of reach, or if the text's own editor doesn't open once they are given up.
     */
    @Test
    @org.robolectric.annotation.GraphicsMode(org.robolectric.annotation.GraphicsMode.Mode.NATIVE)
    fun editOpensAKeptPictureBeforeTheTextInItsPlace() {
        val file = listed(server.file(server.root, "t.txt", "theirs".toByteArray()))
        keepPictureOf(file)
        model.startEditing(file)
        eventually("the photo is not open") { model.imageEdit?.phase == com.hushos.app.ui.viewers.ImageEdit.Phase.Editing }
        assertTrue(model.textEdit == null && model.imageEdit!!.edited)
        model.closeImageEditor()
        model.startEditing(file)
        eventually("the text is not open") { model.textEdit?.phase == TextEdit.Phase.Editing }
        assertEquals("theirs", model.textEdit!!.buffer.toString())
    }

    /*
     * A photo's changes are given up over the reader, which shows the text in its place, and another device saved a newer one meanwhile.
     * Fails if the reader stays on the old text.
     */
    @Test
    @org.robolectric.annotation.GraphicsMode(org.robolectric.annotation.GraphicsMode.Mode.NATIVE)
    fun theReaderIsReadAgainAfterAPictureWasEditedOverIt() {
        servesFiles()
        val file = server.file(server.root, "Notes.md", "mine".toByteArray(), mime = "text/markdown")
        shows(file)
        eventually("Edit is there") { editable() != null }
        keepPictureOf(editable()!!)
        model.startEditing(editable()!!)
        eventually("the photo is not open") { model.imageEdit?.phase == com.hushos.app.ui.viewers.ImageEdit.Phase.Editing }
        server.newVersion(file, "newer".toByteArray())
        model.refresh(server.root)
        eventually("the newer one is listed") { model.itemIn(server.workspace, file)?.node?.currentVersion?.id == server.node(file).version!!.id }
        model.closeImageEditor()
        eventually("the old text is still there") { model.state.value.reading?.takeIf { !it.waiting }?.let(::text) == "newer" }
    }

    /*
     * A family is let go of while the photo that was kept of its file is still being read, and after a lock, before its file is found
     * again. Fails if the changes stay on the phone, or if the editor comes back over them. Closed by the person while it is read, they stay.
     */
    @Test
    @org.robolectric.annotation.GraphicsMode(org.robolectric.annotation.GraphicsMode.Mode.NATIVE)
    fun aFamilyLetGoOfTakesAKeptPictureAndItsPlace() {
        val app = RuntimeEnvironment.getApplication()
        val file = listed(server.file(server.root, "boats.jpg", java.io.File("../../../e2e/fixtures/images/edit/details/camera.jpg").readBytes()))
        val family = setOf(file.node.workspaceId.uppercase())
        fun settle() = repeat(20) { main(); Thread.sleep(20) }
        keepPictureOf(file)
        var read = editHeld(file)
        model.closeImageEditor()
        read()
        settle()
        assertTrue(vault().holdsPicture(drafts, file))
        read = editHeld(file)
        ended(family)
        eventually("the editor is still there") { model.imageEdit == null }
        read()
        eventually("it is still kept") { !vault().holdsPicture(drafts, file) }

        // Edit was only just asked for.
        keepPictureOf(file)
        model.startEditing(file)
        ended(family)
        eventually("it is still kept after Edit") { !vault().holdsPicture(drafts, file) }
        settle()
        assertEquals(null, model.imageEdit)

        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val answer = java.util.concurrent.CountDownLatch(1)
        try {
            assertTrue(AppLock.turnOn(app, com.hushos.app.data.drive.Shared.session(app)!!, name, key))
            keepPictureOf(file)
            model.editImage(file)
            eventually("the photo is open") { model.imageEdit!!.phase == com.hushos.app.ui.viewers.ImageEdit.Phase.Editing }
            AppLock.lock(app)
            eventually("locked") { AppLock.state.value == AppLock.State.LOCKED && model.state.value.gate == Gate.LOCKED }
            freshMirror()
            server.beforeAnswer = { _, _ -> answer.await(20, java.util.concurrent.TimeUnit.SECONDS) }
            assertTrue(AppLock.unlock(app, name, key))
            eventually("open") { model.state.value.gate == Gate.SIGNED_IN }
            assertTrue(model.imageEdit == null && vault().holdsPicture(drafts, file))
            ended(family)
            answer.countDown()
            eventually("it is still kept") { !vault().holdsPicture(drafts, file) }
            settle()
            assertEquals(null, model.imageEdit)
        } finally { answer.countDown(); server.beforeAnswer = null; AppLock.forget() }
    }

    /* A family these folders are of ended, as its sync acts on it whoever found it. */
    private fun ended(workspaces: Set<String>) {
        val user = vault().api.session.userId
        assertTrue(vault().removeDrafts(drafts, workspaces))
        FamilyEnds.post(user, workspaces)
    }

    private fun hasEnded(file: com.hushos.app.data.vault.Opened, since: Long, by: com.hushos.app.data.vault.Vault = vault()) = FamilyEnds.ended(by.api.session.userId, file.node.workspaceId, since)

    /* The family Maya is in, accepted by another process of this phone when `before`: the model hasn't seen it, but its record is here. */
    private fun family(before: Boolean = false): FamilyFixture = FamilyFixture(server).also { family ->
        family.storePin(family.pin(listOf(family.r1, family.r2)))
        family.chain = listOf(family.r1, family.r2, family.r3)
        // The settings are read again, not as they were served a moment ago.
        vault().memory.generation.incrementAndGet()
        val state = if (before) other().families.sync(family.summary) else check(family)
        assertTrue("$state", state is FamilyState.Accepted)
    }

    private fun other() = RuntimeEnvironment.getApplication().let { com.hushos.app.data.vault.Vault(it, com.hushos.app.data.drive.DriveApi(com.hushos.app.data.drive.Shared.session(it)!!)) }

    /* The family checked as the screens check it, after any check under way (one asked for meanwhile is skipped). */
    private fun check(family: FamilyFixture): FamilyState {
        eventually("an earlier check is over") { model.families.syncing[family.groupId] != true }
        val asked = model.viewModelScope.launch { model.families.refreshFamily(family.summary) }
        eventually("the check is over") { asked.isCompleted }
        return model.families.states.getValue(family.groupId)
    }

    private val resume = DriveViewModel::class.java.getDeclaredField("resume").apply { isAccessible = true }

    /* An editor of a picture of the file `id` that is to open again after the lock, with what was unsaved in it. */
    private fun awaits(file: com.hushos.app.data.vault.Opened): Any {
        keepPictureOf(file)
        val session = vault().api.session
        val at = resume.type.declaredConstructors.first { it.parameterCount == 6 }.apply { isAccessible = true }
            .newInstance("${session.userId.lowercase()} ${session.origin}", file.id, file.node.workspaceId, true, true, FamilyEnds.count.value)
        resume.set(model, at)
        return at
    }

    /*
     * A family's file is being edited, and the editor of its picture is still to open after the lock, as the family's check fails for now or
     * its member list is refused, which may be this version's fault or the server's. Fails if a check that settled nothing takes what is
     * unsaved, or if it can't be saved once the family is accepted again.
     */
    @Test
    fun aFamilyThatCantBeCheckedKeepsWhatIsUnsaved() {
        val since = FamilyEnds.count.value
        val family = family()
        model.refresh(family.rootId)
        eventually("the family's file is listed") { model.state.value.folders[family.rootId]?.isNotEmpty() == true }
        val file = model.state.value.folders.getValue(family.rootId).single { it.id == family.fileId }
        model.edit(file)
        val editor = model.textEdit!!
        eventually("the text is open") { editor.phase == TextEdit.Phase.Editing }
        editor.buffer.append(", and mine")
        editor.markEdited()
        // The write is due two seconds after typing: gone to at once, not in the steps a slow machine makes of them.
        shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(com.hushos.app.data.editor.DraftRules.WRITE_DELAY_MS))
        eventually("it isn't kept") { vault().holdsDraft(drafts, file.node.workspaceId, file.id, picture = false) }
        val at = awaits(file)
        val plain = server.extraRoutes!!
        for (answer in listOf("429", "503", "no answer", "refused")) {
            when (answer) {
                "no answer" -> server.dropReply = { _, path -> path.endsWith("/rosters") }
                "refused" -> { family.chain = listOf(family.r1, family.r3); family.ignoringAfter = true }
                else -> server.extraRoutes = { method, segments, query, body ->
                    if (segments.lastOrNull() == "rosters") answer.toInt() to JSONObject().put("message", "Try again in a moment.") else plain(method, segments, query, body)
                }
            }
            val state = check(family)
            assertTrue("$answer: $state", state is FamilyState.Failed && !state.removal && !hasEnded(file, since) && state.transient == (answer != "refused"))
            repeat(10) { main(); Thread.sleep(10) }
            assertTrue(answer, model.textEdit === editor && editor.buffer.endsWith(", and mine"))
            assertTrue(answer, resume.get(model) === at)
            assertTrue(answer, vault().holdsDraft(drafts, file.node.workspaceId, file.id, picture = false))
            assertTrue(answer, vault().holdsPicture(drafts, file))
            // No answer leaves the last acceptance as it was, so a save may go; after any other the app sends none, and the notice says why.
            assertEquals(answer, answer == "no answer", model.families.savesNow(file))
            if (answer != "no answer") {
                val held = server.node(file.id).version!!.id
                editor.save()
                repeat(20) { main(); Thread.sleep(10) }
                assertTrue(answer, !editor.saving && editor.failure == null && editor.edited)
                assertEquals(answer, held, server.node(file.id).version!!.id)
            }
            server.dropReply = null
            server.extraRoutes = plain
            family.chain = listOf(family.r1, family.r2, family.r3)
            family.ignoringAfter = false
            assertTrue("$answer: not accepted again", check(family) is FamilyState.Accepted)
        }
        val before = server.node(file.id).version!!.id
        // Refused once more as a save is on its way: no version is made of it.
        val asked = java.util.concurrent.atomic.AtomicBoolean()
        server.beforeAnswer = { method, path -> if (method == "POST" && "upload" in path && asked.compareAndSet(false, true)) vault().families.refuse(family.groupId) }
        editor.save()
        eventually("the save is over") { !editor.saving }
        server.beforeAnswer = null
        assertTrue("the save never got as far", asked.get())
        assertTrue("${editor.failure}", editor.failure == null && editor.edited && editor.buffer.endsWith(", and mine"))
        assertEquals(before, server.node(file.id).version!!.id)
        assertTrue(check(family) is FamilyState.Accepted)
        editor.save()
        eventually("it isn't saved: ${editor.failure}") { server.node(file.id).version!!.id != before }
        resume.set(model, null)
    }

    /*
     * A family's text is open with the family's first check on its way, or failed. Fails if the line that access couldn't be checked shows
     * while nothing has failed, if it never shows for a check that takes long, or if it waits though one has failed.
     */
    @Test
    fun theLineThatNothingCanBeSavedWaitsForACheckToFail() {
        // The app's start lists the families after the drive is open: with this one there already, its check would be the first here.
        eventually("the start listed the families") { model.families.served != null }
        val family = family(before = true)
        val file = other().let { it.families.sync(family.summary); it.listChildren(family.rootId).single { row -> row.id == family.fileId } }
        fun shown(): () -> Boolean {
            var said = false
            Robolectric.buildActivity(ComponentActivity::class.java).setup().get().setContent { said = com.hushos.app.ui.unsureSaid(model, file, true) }
            repeat(5) { main() }
            return { said }
        }
        val waits = shown()
        assertFalse(waits())
        shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(com.hushos.app.ui.UNSURE_AFTER_MS - 1_000))
        assertFalse(waits())
        shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(2_000))
        // Drawn by the next frame.
        eventually("it is never said") { waits() }
        server.dropReply = { _, path -> path.endsWith("/rosters") }
        assertTrue(check(family) is FamilyState.Failed)
        assertTrue("a failed check waits too", shown()())
    }

    /*
     * Edit was tapped, or a picture is still being read, as a family is let go of on the screens without having ended. Fails if the picture
     * goes from the phone, or if an editor opens over a family that isn't accepted.
     */
    @Test
    @org.robolectric.annotation.GraphicsMode(org.robolectric.annotation.GraphicsMode.Mode.NATIVE)
    fun aFamilyNotEndedLeavesAnEditorStillOpening() {
        val file = listed(server.file(server.root, "boats.jpg", java.io.File("../../../e2e/fixtures/images/edit/details/camera.jpg").readBytes()))
        val workspaces = setOf(file.node.workspaceId)
        keepPictureOf(file)
        // Still looking whether a picture is kept, however fast the phone is: one that has looked is an open editor, below.
        val looks = kotlinx.coroutines.CompletableDeferred<Unit>()
        lane().turn(kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Unconfined)) { looks.await() }
        model.startEditing(file)
        assertEquals("open before it was looked", null, model.imageEdit)
        model.closeArchiveIn(workspaces, emptySet())
        looks.complete(Unit)
        repeat(20) { main(); Thread.sleep(20) }
        assertEquals("an editor opened", null, model.imageEdit)
        assertTrue("the picture is gone", vault().holdsPicture(drafts, file))
        val read = editHeld(file)
        model.closeArchiveIn(workspaces, emptySet())
        read()
        eventually("the photo is not open") { model.imageEdit?.phase == com.hushos.app.ui.viewers.ImageEdit.Phase.Editing }
        assertTrue(model.imageEdit!!.edited && vault().holdsPicture(drafts, file))
    }

    /*
     * A family ends: a fork found by the first check after the lock, before the screens know which folders are its own, or a removal whose
     * wipe couldn't finish. Fails if what was unsaved stays, to come back in a family that is over.
     */
    private fun ends(first: Boolean, named: Boolean = true, end: (FamilyFixture) -> Unit) {
        val family = family(before = first)
        val file = other().let { it.families.sync(family.summary); it.listChildren(family.rootId).single { row -> row.id == family.fileId } }
        awaits(file)
        val since = FamilyEnds.count.value
        // As a check that failed for now, or a file that couldn't be found, leaves it: only what is kept says there was something.
        if (!named) resume.set(model, null)
        end(family)
        val state = check(family)
        assertTrue("$state", state is FamilyState.Fork || state is FamilyState.Failed && state.removal)
        assertTrue(hasEnded(file, since) && !vault().holdsPicture(drafts, file))
        eventually("it still comes back") { resume.get(model) == null }
    }

    @Test
    fun aForkTakesWhatIsUnsaved() = ends(first = true) { it.chain = listOf(it.r1, it.r2, it.r3Fork, it.r4Fork) }

    @Test
    fun aForkTakesWhatNoEditorNames() = ends(first = true, named = false) { it.chain = listOf(it.r1, it.r2, it.r3Fork, it.r4Fork) }

    @Test
    fun aRemovalThatCouldntFinishTakesWhatIsUnsaved() {
        val folder = vault().familyGuard.file.parentFile!!
        try {
            ends(first = false) { it.notMember = true; assertTrue(folder.setExecutable(false, false) && folder.setReadable(false, false)) }
        } finally { folder.setExecutable(true, false); folder.setReadable(true, false) }
    }

    /*
     * A job of the app's, with a vault of its own, finds that the family ended while its file is open in the text editor, with a write of
     * it still to come; and they may be let in again before the screens look. Fails if the editor stays until the screens check the family
     * themselves, or for good; if what was typed is kept once more; or if one opened since is closed too.
     */
    private fun endedElsewhere(letIn: Boolean) {
        val family = family()
        model.refresh(family.rootId)
        eventually("the family's file is listed") { model.state.value.folders[family.rootId]?.isNotEmpty() == true }
        val file = model.state.value.folders.getValue(family.rootId).single { it.id == family.fileId }
        model.edit(file)
        val editor = model.textEdit!!
        eventually("the text is open") { editor.phase == TextEdit.Phase.Editing }
        editor.buffer.append(", and mine")
        editor.markEdited()
        // The write is due two seconds after typing: gone to at once, not in the steps a slow machine makes of them.
        shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(com.hushos.app.data.editor.DraftRules.WRITE_DELAY_MS))
        eventually("it isn't kept") { vault().holdsDraft(drafts, file.node.workspaceId, file.id, picture = false) }
        family.notMember = true
        assertEquals(FamilyState.Wiped, other().families.sync(family.summary))
        assertFalse(vault().holdsDraft(drafts, file.node.workspaceId, file.id, picture = false))
        if (letIn) {
            family.notMember = false
            assertTrue(other().families.sync(family.summary) is FamilyState.Accepted)
        }
        editor.markEdited()
        eventually("the editor is still there") { model.textEdit == null }
        repeat(30) { main(); Thread.sleep(100) }
        assertFalse(vault().holdsDraft(drafts, file.node.workspaceId, file.id, picture = false))
        if (!letIn) return
        model.edit(file)
        val again = model.textEdit!!
        com.hushos.app.data.families.FamilyEnds.post(file.node.workspaceId, listOf(file.node.workspaceId))
        repeat(10) { main(); Thread.sleep(20) }
        assertTrue(model.textEdit === again)
    }

    @Test
    fun anEndAnotherVaultFindsClosesTheEditor() = endedElsewhere(letIn = false)

    @Test
    fun anEndBeforeBeingLetInAgainClosesTheEditor() = endedElsewhere(letIn = true)

    /*
     * The app locks once a family's end is finished and before the screens are told, and they are let in again before the unlock. Fails if
     * nothing tells the editor that waits to open again: it would come back over a file whose unsaved changes went.
     */
    @Test
    fun anEndFinishedAsTheAppLocksKeepsTheEditorClosed() {
        val app = RuntimeEnvironment.getApplication()
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val family = family()
        model.refresh(family.rootId)
        eventually("the family's file is listed") { model.state.value.folders[family.rootId]?.isNotEmpty() == true }
        val file = model.state.value.folders.getValue(family.rootId).single { it.id == family.fileId }
        try {
            assertTrue(AppLock.turnOn(app, com.hushos.app.data.drive.Shared.session(app)!!, name, key))
            val since = FamilyEnds.count.value
            model.edit(file)
            eventually("the text is open") { model.textEdit!!.phase == TextEdit.Phase.Editing }
            model.textEdit!!.buffer.append(", and mine")
            model.textEdit!!.markEdited()
            // On the disk already: the lock waits for nothing.
            eventually("it was never put away") { model.textEdit!!.keepNow() }
            family.notMember = true
            val job = other()
            var waits = false
            job.families.step = {
                if (it == "told") {
                    AppLock.lock(app)
                    eventually("locked") { job.closed && model.state.value.gate == Gate.LOCKED }
                    waits = resume.get(model) != null
                }
            }
            val state = runCatching { job.families.sync(family.summary) }
            assertTrue("it never locked: $state", job.locked)
            assertTrue("nothing waited to open again", waits)
            assertTrue(hasEnded(file, since, job))
            family.notMember = false
            assertTrue(AppLock.unlock(app, name, key))
            eventually("open") { model.state.value.gate == Gate.SIGNED_IN && resume.get(model) == null }
            repeat(20) { main(); Thread.sleep(20) }
            assertEquals(null, model.textEdit)
        } finally { AppLock.forget() }
    }

    /*
     * The same at the first check after the lock, from the device's own record: the note of the removal, or the core, can't be written.
     * Fails if the changes stay because no screen knows the family's folders yet.
     */
    @Test
    fun aRemovalThatCouldntFinishAtTheFirstCheckTakesWhatIsUnsaved() {
        vault().families.beforeForget = { throw java.io.IOException("No space left on device") }
        try {
            ends(first = true, named = false) { it.notMember = true }
        } finally { vault().families.beforeForget = null }
    }

    /*
     * A text's file can't be found after the lock. Fails if nothing says that what was typed is still here, or if that is said once it went
     * with its family, once the family ended with it still to be deleted, or over another session's drive, while the phone was asked
     * whether it is here.
     */
    @Test
    fun aTextWhoseFileIsGoneIsSaidToBeKeptOnlyWhileItIs() {
        val app = RuntimeEnvironment.getApplication()
        val key = com.hushos.core.randomBytes(32u)
        val name = com.hushos.app.data.account.LockName("aaaaaaaa-bbbb-4ccc-8ddd-000000000001", "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
        val drive = DriveViewModel::class.java.getDeclaredField("vault").apply { isAccessible = true }
        try {
            assertTrue(AppLock.turnOn(app, com.hushos.app.data.drive.Shared.session(app)!!, name, key))
            for (how in listOf("stays", "gone", "ends", "other")) {
                val gone = how == "gone"
                val held = how == "ends" || how == "other"
                val file = listed(server.file(server.root, "t$how.txt", "theirs".toByteArray()))
                model.edit(file)
                val editor = model.textEdit!!
                eventually("the text is open") { editor.phase == TextEdit.Phase.Editing }
                editor.buffer.append(", and mine")
                editor.markEdited()
                AppLock.lock(app)
                eventually("locked") { AppLock.state.value == AppLock.State.LOCKED && model.state.value.gate == Gate.LOCKED }
                freshMirror()
                server.drop(file.id)
                val answer = java.util.concurrent.CountDownLatch(1)
                val looks = kotlinx.coroutines.CompletableDeferred<Unit>()
                server.beforeAnswer = { _, _ -> answer.await(20, java.util.concurrent.TimeUnit.SECONDS) }
                try {
                    assertTrue(AppLock.unlock(app, name, key))
                    eventually("open") { model.state.value.gate == Gate.SIGNED_IN }
                    if (held) lane().turn(kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Unconfined)) { looks.await() }
                    assertTrue(vault().holdsDraft(drafts, file.node.workspaceId, file.id, picture = false))
                    assertTrue(resume.get(model) != null)
                    if (gone) vault().removeDrafts(drafts, listOf(file.node.workspaceId))
                } finally { answer.countDown(); server.beforeAnswer = null }
                eventually("it is still looked for") { resume.get(model) == null }
                val before = vault()
                if (held) {
                    main()
                    if (how == "ends") FamilyEnds.post(before.api.session.userId, listOf(file.node.workspaceId)) else drive.set(model, null)
                    repeat(5) { main(); Thread.sleep(20) }
                    looks.complete(Unit)
                }
                repeat(20) { main(); Thread.sleep(20) }
                val said = model.state.value.notice?.text.orEmpty()
                assertEquals(said, how == "stays", "Your unsaved changes stay on this phone" in said)
                assertEquals(null, model.textEdit)
                drive.set(model, before)
                // Its family ends with that still on the screen: it isn't so any more.
                if (how == "stays") {
                    ended(setOf(file.node.workspaceId))
                    eventually("it is still said") { model.state.value.notice?.text.orEmpty().let { "Your unsaved changes stay" !in it } }
                }
                model.dismissNotice()
            }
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
