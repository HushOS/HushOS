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
        "${reading.node}/${reading.file.version}/${reading.name}").readText()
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
            // Its copy's place is taken, so its download can't begin.
            val row = model.itemIn(server.workspace, file)!!
            val copy = java.io.File(model.currentVault!!.openedCopyFolder(row)!!, "$file/${row.node.currentVersion!!.id}/${row.name}")
            model.viewModelScope.launch { com.hushos.app.data.drive.OneCopy.at(copy) { go.await() } }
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
