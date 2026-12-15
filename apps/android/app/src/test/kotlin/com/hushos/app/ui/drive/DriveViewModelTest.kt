package com.hushos.app.ui.drive

import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.viewModelScope
import androidx.work.testing.WorkManagerTestInitHelper
import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.freshMirror
import com.hushos.app.data.account.SessionUser
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import kotlin.coroutines.intrinsics.suspendCoroutineUninterceptedOrReturn

/*
 * The app's own view model over the real vault and FakeDrive, on a main thread that runs only when a test lets it: what
 * lands between a read and the screen.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w412dp-h900dp-mdpi")
@OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
class DriveViewModelTest {
    private val server = FakeDrive()
    private lateinit var model: DriveViewModel
    private val trips = server.folder(server.root, "Trips")
    private val photo = server.file(trips, "Trip.txt", "photo".toByteArray())

    @Before
    fun signIn() {
        FamilyFixture.signIn(server, "drive-view-model-test")
        freshMirror()
        val app = RuntimeEnvironment.getApplication()
        WorkManagerTestInitHelper.initializeTestWorkManager(app)
        model = DriveViewModel(app)
        eventually("signed in") { model.state.value.gate == Gate.SIGNED_IN }
        model.loadRoot()
        model.refresh(server.root)
        eventually("the drive is open") { model.state.value.folders[server.root]?.size == 1 && model.searchesEverything() }
    }

    @After
    fun close() {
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

    /* A private suspending read of the model begun on the main thread, its answer left waiting for that thread. */
    private fun begin(name: String, vararg args: Any) {
        // One that answers a Result has a hash after its name.
        val method = DriveViewModel::class.java.declaredMethods.single { it.name.substringBefore('-') == name }.apply { isAccessible = true }
        model.viewModelScope.launch { suspendCoroutineUninterceptedOrReturn<Any?> { next -> method.invoke(model, *args, next) } }
        Thread.sleep(700)
    }

    /*
     * Recent and an open folder are being read when the person signs out; the answers land after it. Nothing of that account's
     * names is in what the next one starts from. Fails if an answer is shown to whoever is there when it lands.
     */
    @Test
    fun whatWasBeingReadAtASignOutIsShownToNobody() {
        server.file(trips, "Salary.txt", "new".toByteArray())
        begin("loadRecents")
        begin("redraw", listOf(server.root, trips))
        model.signOut()
        repeat(20) { main(); Thread.sleep(20) }
        val after = model.state.value
        assertEquals(emptyList<String>(), (after.recents + after.latest + after.folders.values.flatten()).map { it.name })
    }

    /*
     * Requests of the first account are out when it signs out and another sign-in takes its place; each is answered 401 then.
     * The new session stays, signed in: the refresh after a trash, a quiet read, a contact act and an account request alike.
     * And while the first account is still the one open, a sign-in stored by a file picker isn't cleared by that account's end.
     * Fails if a refusal ends whatever session is there when it lands.
     */
    @Test
    fun aRefusalOfAnEarlierAccountsRequestLeavesTheNextOneSignedIn() {
        val app = RuntimeEnvironment.getApplication()
        val first = Shared.session(app)!!
        fun signInAgain(): Shared.Session {
            val next = first.copy(token = "next-" + java.util.UUID.randomUUID())
            server.renewed.add(next.token)
            Shared.writeSession(app, next)
            DriveViewModel::class.java.getDeclaredMethod("signedIn", SessionUser::class.java).apply { isAccessible = true }.invoke(model, SessionUser(first.userId, "", "", 0uL))
            main()
            return next
        }
        fun refusedLate(what: String, ask: () -> Unit) {
            val asked = signInAgain()
            val vault = model.currentVault
            ask()
            val now = signInAgain()
            assertNotEquals(asked.token, now.token)
            assertNotSame(vault, model.currentVault)
            repeat(100) { main(); Thread.sleep(20) }
            assertEquals("$what ended the next session", now, Shared.session(app))
            assertEquals("$what ended the next session", Gate.SIGNED_IN, model.state.value.gate)
        }
        val late = { throw NotAuthenticated() }
        refusedLate("a quiet read") { begin("quietly", { _: Vault -> late() }) }
        refusedLate("a contact act") { begin("act", { _: Vault -> late() }) }
        refusedLate("an account request") { model.changeDevices({ late() }) {}; Thread.sleep(400) }
// As it happens: the refresh after a trash is out when the account signs out, and is refused for that.
        refusedLate("the refresh after a trash") {
            val token = Shared.session(app)!!.token
            server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) { server.beforeAnswer = null; Thread.sleep(1500); server.renewed.remove(token) } }
            begin("settle", setOf(trips), false)
        }

        // The app is still on the first account; a file picker's sign-in has stored the next.
        signInAgain()
        val picked = first.copy(token = "picked")
        server.renewed.add(picked.token)
        Shared.writeSession(app, picked)
        model.lostSession()
        eventually("the picker's session is opened") { model.currentVault?.api?.session?.token == "picked" }
        assertEquals(picked, Shared.session(app))
    }

    /*
     * Move is open for a search hit when another device renames it, so the search finds it no more: the picker keeps the file
     * it was opened for, under its new name. When it goes to the Trash there is nothing left to move, and the picker closes.
     * Fails if the picker follows the list behind it, which crashes it on an empty one.
     */
    @Test
    fun thePickerKeepsTheRowsItWasOpenedForUntilTheyAreGone() {
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 1 }
        val hit = model.state.value.folders.getValue(trips).single()
        var asked by mutableStateOf<List<Opened>?>(listOf(hit))
        var drawn = emptyList<String>()
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        activity.setContent {
            val state by androidx.compose.runtime.produceState(model.state.value) { model.state.collect { value = it } }
            // As MovePicker is put together (its sheet needs the app's resources, which these tests run without).
            state.folders.size
            asked?.let { rows ->
                WhileLeft(standing(rows, model::isGone) { model.itemIn(it.node.workspaceId, it.id) }, { asked = null }) { items -> drawn = items.map { it.name } }
            }
        }
        eventually("it is drawn") { drawn == listOf("Trip.txt") }
        server.renameAs(photo, "Beach.txt")
        model.refresh(trips)
        eventually("the rename arrived") { model.state.value.folders[trips]?.single()?.name == "Beach.txt" }
        eventually("the picker has the new name") { drawn == listOf("Beach.txt") }
        server.trash(photo)
        model.refresh(trips)
        eventually("the picker closed") { asked == null }
        assertTrue(model.isGone(hit))
    }

    /*
     * The next start, with the feed's answer held: Home's Recent (refreshRecents, whose own launch the main dispatcher queues
     * loadRoot's behind) and Files' top folder draw from the device while the pull waits. Fails if either waits for the feed
     * or the whole tree.
     */
    @Test
    fun theNextStartDrawsRecentAndTheTopFolderBeforeTheFeedAnswers() {
        val held = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) held.await(20, java.util.concurrent.TimeUnit.SECONDS) }
        val next = DriveViewModel(RuntimeEnvironment.getApplication())
        try {
            fun until(what: String, check: () -> Boolean) {
                val until = System.currentTimeMillis() + 15_000
                while (!check()) {
                    main()
                    if (System.currentTimeMillis() > until) throw AssertionError(what)
                    Thread.sleep(20)
                }
            }
            until("signed in") { next.state.value.gate == Gate.SIGNED_IN }
            next.refreshRecents()
            next.refresh(server.root)
            until("Recent drawn from the device") { next.state.value.recents.map { it.name }.contains("Trips") }
            until("the top folder drawn from the device") { next.state.value.folders[server.root]?.map { it.name } == listOf("Trips") }
            assertTrue("the feed is still held", held.count == 1L)
        } finally {
            held.countDown()
            server.beforeAnswer = null
            next.viewModelScope.cancel()
        }
    }

    /*
     * Signed out, the model keeps nothing that reaches the session's vault, which holds the account's keys and its opened
     * tree. Fails if anything the model holds (the drive's load among them) still reaches it once the session ended.
     */
    @Test
    fun aSignedOutModelHoldsNoVault() {
        val ended = java.lang.ref.WeakReference(model.currentVault!!)
        model.signOut()
        eventually("signed out") { model.state.value.gate == Gate.SIGNED_OUT }
        val until = System.currentTimeMillis() + 10_000
        while (ended.get() != null && System.currentTimeMillis() < until) {
            System.gc()
            main()
            Thread.sleep(50)
        }
        assertEquals("the ended session's vault is still reachable", null, ended.get())
    }

    /*
     * An earlier refresh found a folder gone (the server's 404), then the network drops and a shared folder on screen is
     * refreshed: its listing fails for the network alone, and its rows stay. Fails if a folder's rows are removed on an
     * earlier request's 404 rather than its own listing's answer.
     */
    @Test
    fun anOfflineRefreshKeepsRowsAfterAnEarlierNotFound() {
        val s = server.folder(server.graceRoot, "S")
        server.file(s, "t.txt", "theirs".toByteArray())
        server.shareWithMe(s)
        server.pinGrace()
        model.refreshShares()
        eventually("the share is mounted") { model.state.value.shares?.isNotEmpty() == true }
        model.refresh(s)
        eventually("the share is listed") { model.state.value.folders[s]?.map { it.name } == listOf("t.txt") }
        // An earlier request's answer: Trips is gone.
        model.refresh(trips)
        eventually("Trips is listed") { model.state.value.folders[trips]?.size == 1 }
        server.bury(trips)
        model.refresh(trips)
        eventually("Trips went") { model.state.value.folders[trips] == null && trips !in model.state.value.loading }
        server.dropReply = { _, _ -> true }
        try {
            model.refresh(s)
            eventually("the refresh ended") { s !in model.state.value.loading && model.state.value.unreachable }
        } finally {
            server.dropReply = null
        }
        assertEquals("rows kept through a lost network", listOf("t.txt"), model.state.value.folders[s]?.map { it.name })
    }

    /*
     * A folder on screen is deleted for good on another device: once the feed says so, its rows go rather than staying drawn
     * with an alert. Fails if what was drawn of a folder the server says is gone is kept.
     */
    @Test
    fun aFolderTheFeedDeletedLosesItsRows() {
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 1 }
        server.bury(trips)
        model.refresh(trips)
        eventually("its rows went") { model.state.value.folders[trips] == null }
    }

    /*
     * The next start opens the stored session, and another request's 401 signs it out before the session check answers
     * that this phone was removed from the account (the check signing-out asks again fails). The removal still wipes what
     * the phone kept: its keys go. Fails if a removal the server confirmed is dropped because the session already went.
     */
    @Test
    fun aRemovalConfirmedAfterA401SignedOutStillWipes() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        val release = java.util.concurrent.CountDownLatch(1)
        val first = ThreadLocal<Boolean>()
        val asks = java.util.concurrent.atomic.AtomicInteger()
        server.beforeAnswer = { _, path ->
            val held = path == "auth/session" && asks.incrementAndGet() == 1
            first.set(held)
            if (held) release.await(15, java.util.concurrent.TimeUnit.SECONDS)
        }
        server.extraRoutes = { _, segments, _, _ ->
            if (segments == listOf("auth", "session")) {
                if (first.get() == true) 200 to org.json.JSONObject().put("removed", true) else 500 to org.json.JSONObject().put("message", "Down")
            } else 401 to org.json.JSONObject().put("message", "Sign in")
        }
        val next = DriveViewModel(app)
        try {
            fun until(what: String, check: () -> Boolean) {
                val until = System.currentTimeMillis() + 15_000
                while (!check()) {
                    main()
                    if (System.currentTimeMillis() > until) throw AssertionError(what)
                    Thread.sleep(20)
                }
            }
            until("opened from the stored session") { next.state.value.gate == Gate.SIGNED_IN }
            next.loadRoot()
            until("a 401 signed it out") { next.state.value.gate == Gate.SIGNED_OUT && asks.get() >= 2 }
            assertTrue("the device's keys are still here", Shared.device(app) != null)
            release.countDown()
            until("the confirmed removal wiped the device's keys") { Shared.device(app) == null }
        } finally {
            release.countDown()
            server.beforeAnswer = null
            server.extraRoutes = null
            next.viewModelScope.cancel()
        }
    }

    /*
     * The app and a file picker each open the same stored session, which has ended. The first answer clears it; the second
     * model, whose session the phone no longer holds, still signs out rather than waiting on a session forever. Fails if
     * one model's verdict leaves the other signed in with its session pending.
     */
    @Test
    fun twoModelsOnOneEndedSessionBothSignOut() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        val gates = listOf(java.util.concurrent.CountDownLatch(1), java.util.concurrent.CountDownLatch(1))
        val asks = java.util.concurrent.atomic.AtomicInteger()
        server.beforeAnswer = { _, path ->
            if (path == "auth/session") gates.getOrNull(asks.getAndIncrement())?.await(15, java.util.concurrent.TimeUnit.SECONDS)
        }
        server.extraRoutes = { _, segments, _, _ -> if (segments == listOf("auth", "session")) 200 to org.json.JSONObject() else null }
        val models = listOf(DriveViewModel(app), DriveViewModel(app))
        try {
            fun until(what: String, check: () -> Boolean) {
                val until = System.currentTimeMillis() + 15_000
                while (!check()) {
                    main()
                    if (System.currentTimeMillis() > until) throw AssertionError("$what: ${models.map { it.state.value.gate to it.state.value.sessionPending }}")
                    Thread.sleep(20)
                }
            }
            until("both opened from the stored session") { models.all { it.state.value.gate == Gate.SIGNED_IN && it.state.value.sessionPending } && asks.get() >= 2 }
            gates[0].countDown()
            until("the first answer cleared the session") { Shared.session(app) == null && models.any { it.state.value.gate == Gate.SIGNED_OUT } }
            gates[1].countDown()
            until("the other model signed out too") { models.all { it.state.value.gate == Gate.SIGNED_OUT && !it.state.value.sessionPending } }
        } finally {
            gates.forEach { it.countDown() }
            server.beforeAnswer = null
            server.extraRoutes = null
            models.forEach { it.viewModelScope.cancel() }
        }
    }

    /*
     * Another model (a file picker's) ends the stored session just after this start read it: the drive doesn't open under
     * a session that is gone, or under whatever the phone holds by then, and the start ends signed out rather than waiting
     * on a session nobody holds. Fails if the provisional sign-in reads the session again for its vault.
     */
    @Test
    fun aSessionEndedBetweenTheReadAndTheOpenIsNotOpened() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        StartHooks.afterSessionRead = { StartHooks.afterSessionRead = null; Shared.clearSession(app) }
        val next = DriveViewModel(app)
        try {
            val until = System.currentTimeMillis() + 15_000
            while (!(next.state.value.gate == Gate.SIGNED_OUT && !next.state.value.sessionPending)) {
                main()
                if (System.currentTimeMillis() > until) throw AssertionError("${next.state.value.gate} pending=${next.state.value.sessionPending}")
                Thread.sleep(20)
            }
            assertEquals(null, next.currentVault)
        } finally {
            StartHooks.afterSessionRead = null
            next.viewModelScope.cancel()
        }
    }

    private fun until(model: DriveViewModel, what: String, check: () -> Boolean) {
        val until = System.currentTimeMillis() + 15_000
        while (!check()) {
            main()
            if (System.currentTimeMillis() > until) throw AssertionError("$what: ${model.state.value.gate} pending=${model.state.value.sessionPending}")
            Thread.sleep(20)
        }
    }

    /*
     * Another device moved a file out of Trips before this start. The next start draws Trips from the device, the file
     * still in it, and the person picks a file of the same name and chooses Replace. The feed then says it moved: nothing
     * is queued to replace it (by id, the new version would land wherever it went), and the person is told. Fails if a
     * Replace chosen from the device's rows is queued without checking them against the feed.
     */
    @Test
    fun aReplaceChosenFromDeviceRowsIsCheckedAgainstTheFeed() {
        val elsewhere = server.folder(server.root, "Elsewhere")
        server.moveAs(photo, elsewhere)
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        val held = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) held.await(20, java.util.concurrent.TimeUnit.SECONDS) }
        val next = DriveViewModel(app)
        try {
            until(next, "signed in") { next.state.value.gate == Gate.SIGNED_IN }
            next.loadRoot()
            next.refresh(trips)
            until(next, "Trips drawn from the device") { next.state.value.folders[trips]?.any { it.id == photo } == true }
            val row = next.state.value.folders.getValue(trips).single { it.id == photo }
            val picked = android.net.Uri.parse("content://picked/Trip.txt")
            shadowOf(app.contentResolver).registerInputStream(picked, java.io.ByteArrayInputStream("new".toByteArray()))
            val upload = next.upload(listOf(DriveViewModel.Outgoing(picked, "Trip.txt", row)), trips)
            held.countDown()
            until(next, "the upload decided") { upload.isCompleted }
            val queued = androidx.work.WorkManager.getInstance(app).getWorkInfosByTag(com.hushos.app.data.TransferQueue.TAG).get()
            assertEquals("nothing queued to replace a file that moved", emptyList<androidx.work.WorkInfo>(), queued)
        } finally {
            held.countDown()
            server.beforeAnswer = null
            next.viewModelScope.cancel()
        }
    }

    /*
     * The next start with the feed's answer held until `release`: Trips drawn from the device, `act` run on that model, then
     * the feed let go and `settled` waited for. What the device holds is from before anything the test does to the server
     * first. Notices are recorded as they show (`seen`), since a passing one is replaced by the next.
     */
    private fun withDeviceRows(act: (DriveViewModel) -> Unit, settled: (DriveViewModel) -> Boolean, seen: MutableList<String> = ArrayList()): DriveViewModel {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        val held = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path.endsWith("/changes")) held.await(20, java.util.concurrent.TimeUnit.SECONDS) }
        val next = DriveViewModel(app)
        try {
            until(next, "signed in") { next.state.value.gate == Gate.SIGNED_IN }
            next.loadRoot()
            next.refresh(trips)
            until(next, "Trips drawn from the device") { next.state.value.folders[trips]?.any { it.id == photo } == true }
            act(next)
            held.countDown()
            until(next, "settled") {
                next.state.value.notice?.text?.let { if (seen.lastOrNull() != it) seen.add(it) }
                settled(next)
            }
            return next
        } finally {
            held.countDown()
            server.beforeAnswer = null
            next.viewModelScope.cancel()
        }
    }

    private fun queuedNames(): List<String> {
        val app = RuntimeEnvironment.getApplication()
        val jobs = androidx.work.WorkManager.getInstance(app).getWorkInfosByTag(com.hushos.app.data.TransferQueue.TAG).get()
        return jobs.map { com.hushos.app.data.transfers.JobNames.of(app).get(it.id.toString()) ?: "?" }.sorted()
    }

    private fun picked(name: String, bytes: String): android.net.Uri = android.net.Uri.parse("content://picked/$name").also {
        shadowOf(RuntimeEnvironment.getApplication().contentResolver).registerInputStream(it, java.io.ByteArrayInputStream(bytes.toByteArray()))
    }

    /*
     * Another device added Photo.jpg to Trips before this start, which draws Trips from the device without it. A photo taken
     * now is named Photo.jpg on those rows; once the feed is read, the name is a file's, so it is queued as Photo (2).jpg, and
     * the camera's copy goes only after it is queued. Fails if a capture whose name turned out to be taken is dropped (its
     * only copy deleted) or uploaded as a second Photo.jpg.
     */
    @Test
    fun aCaptureWhoseNameIsTakenLandsUnderTheNextFreeName() {
        servesFiles()
        server.file(trips, "Photo.jpg", "theirs".toByteArray())
        val app = RuntimeEnvironment.getApplication()
        val shot = java.io.File(app.cacheDir, "camera/Photo.jpg").apply { parentFile?.mkdirs(); writeText("mine") }
        shadowOf(app.contentResolver).registerInputStream(
            androidx.core.content.FileProvider.getUriForFile(app, "${app.packageName}.shared", shot), java.io.ByteArrayInputStream("mine".toByteArray()))
        var taken: kotlinx.coroutines.Job? = null
        // Whether a job was queued when the shot was first seen gone.
        var queuedWhenGone: Boolean? = null
        withDeviceRows({ next -> taken = next.uploadTaken(shot, trips) }, { _ ->
            if (queuedWhenGone == null && !shot.exists()) queuedWhenGone = queuedNames().isNotEmpty()
            taken?.isCompleted == true
        })
        assertEquals(listOf("Photo (2).jpg"), queuedNames())
        assertEquals("the camera's copy goes, and only once queued", true, queuedWhenGone)
    }

    /*
     * Another device made a folder Day 1 in Trips before this start. A file named Day 1 picked now goes under its own name:
     * a file may share a folder's name. Fails if a name only a folder has is taken for a file's.
     */
    @Test
    fun aFileNamedLikeAFolderThereKeepsItsName() {
        server.folder(trips, "Day 1")
        var upload: kotlinx.coroutines.Job? = null
        withDeviceRows({ next -> upload = next.upload(listOf(DriveViewModel.Outgoing(picked("Day 1", "notes"), "Day 1")), trips) }, { upload?.isCompleted == true })
        assertEquals(listOf("Day 1"), queuedNames())
    }

    /*
     * One batch: a Replace of a file another device has since moved away, and a new file whose name another device has since
     * given to a file there. Both are said, in one notice: a passing notice replaces the one before it. Fails if either
     * outcome is lost from what the person is shown.
     */
    @Test
    fun aMixedBatchSaysWhatChangedInOneNotice() {
        server.moveAs(photo, server.folder(server.root, "Elsewhere"))
        server.file(trips, "Notes.txt", "theirs".toByteArray())
        val seen = ArrayList<String>()
        var upload: kotlinx.coroutines.Job? = null
        withDeviceRows({ next ->
            val row = next.state.value.folders.getValue(trips).single { it.id == photo }
            upload = next.upload(listOf(DriveViewModel.Outgoing(picked("Trip.txt", "new"), "Trip.txt", row), DriveViewModel.Outgoing(picked("Notes.txt", "mine"), "Notes.txt")), trips)
        }, { upload?.isCompleted == true }, seen)
        assertEquals("only the new file queued, under the next free name", listOf("Notes (2).txt"), queuedNames())
        assertTrue("one notice says both: $seen", seen.any { "wasn’t replaced" in it && "Notes (2).txt" in it })
    }

    /*
     * The session ends (a 401) while an upload checks its names against the server: nothing of it is staged or queued, and
     * no transfer row is added. Fails if an upload goes on after its check lost the session.
     */
    @Test
    fun aSessionEndedDuringTheNameCheckStagesNothing() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        val armed = java.util.concurrent.atomic.AtomicBoolean(false)
        // The workspace isn't confirmed at the start (a failure), and the upload's check, which asks for it again, meets a 401.
        server.extraRoutes = { _, segments, _, _ ->
            if (segments == listOf("drive", "workspace")) (if (armed.get()) 401 else 500) to org.json.JSONObject().put("message", "No")
            else null
        }
        val next = DriveViewModel(app)
        try {
            until(next, "signed in") { next.state.value.gate == Gate.SIGNED_IN }
            next.loadRoot()
            next.refresh(trips)
            until(next, "Trips drawn") { next.state.value.folders[trips]?.isNotEmpty() == true && next.searchesEverything() }
            armed.set(true)
            val upload = next.upload(listOf(DriveViewModel.Outgoing(picked("New.txt", "mine"), "New.txt")), trips)
            until(next, "the upload decided") { upload.isCompleted }
            assertEquals("signed out", Gate.SIGNED_OUT, next.state.value.gate)
            assertEquals(emptyList<String>(), queuedNames())
            assertEquals("nothing staged or queued", emptyList<String>(),
                listOf(java.io.File(app.cacheDir, "staged"), java.io.File(app.filesDir, "queue")).flatMap { it.walkTopDown().filter { f -> f.isFile }.map { f -> f.path }.toList() })
            assertEquals(emptyList<TransferItem>(), next.state.value.transfers)
        } finally {
            server.extraRoutes = null
            next.viewModelScope.cancel()
        }
    }

    /*
     * The app and a file picker open the same stored session; the app's request meets a 401 and ends it, then the picker's
     * own check answers late that it is signed in. The picker follows the phone, which holds no session: signed out, not
     * signed in under a session nobody holds. Fails if a late success is applied by this model's vault alone.
     */
    @Test
    fun aLateSuccessForASessionAnotherModelEndedSignsOut() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        val release = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path == "auth/session") release.await(15, java.util.concurrent.TimeUnit.SECONDS) }
        server.extraRoutes = { _, segments, _, _ ->
            if (segments == listOf("auth", "session")) 200 to org.json.JSONObject().put("user", org.json.JSONObject().put("id", server.userId).put("name", "").put("email", ""))
            else null
        }
        val app0 = DriveViewModel(app)
        val picker = DriveViewModel(app)
        try {
            until(picker, "both opened") { listOf(app0, picker).all { it.state.value.gate == Gate.SIGNED_IN && it.state.value.sessionPending } }
            app0.lostSession()
            until(app0, "the app signed out") { app0.state.value.gate == Gate.SIGNED_OUT && Shared.session(app) == null }
            release.countDown()
            until(picker, "the picker follows the phone") { picker.state.value.gate == Gate.SIGNED_OUT && !picker.state.value.sessionPending }
        } finally {
            release.countDown()
            server.beforeAnswer = null
            server.extraRoutes = null
            app0.viewModelScope.cancel()
            picker.viewModelScope.cancel()
        }
    }

    /*
     * A link followed as the app starts, while the stored session is still being checked, waits for the answer. Confirmed,
     * it opens; ended, nothing of it opens and it waits for the next sign-in. Fails if a link is acted on under a session the
     * server hasn't confirmed (an invitation taken up, a share opened, under one that has ended), or if a confirmed start
     * drops it.
     */
    @Test
    fun aLinkWaitsForTheSessionCheck() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        fun startWith(answer: org.json.JSONObject, check: (DriveViewModel) -> Unit) {
            val release = java.util.concurrent.CountDownLatch(1)
            server.beforeAnswer = { _, path -> if (path == "auth/session") release.await(15, java.util.concurrent.TimeUnit.SECONDS) }
            server.extraRoutes = { _, segments, _, _ -> if (segments == listOf("auth", "session")) 200 to answer else null }
            val next = DriveViewModel(app)
            try {
                next.openLink("hushos://app/trash")
                until(next, "opened from the stored session") { next.state.value.gate == Gate.SIGNED_IN && next.state.value.sessionPending }
                repeat(20) { main(); Thread.sleep(20) }
                assertEquals("nothing opened before the answer", null, next.state.value.request)
                release.countDown()
                until(next, "the answer applied") { !next.state.value.sessionPending }
                check(next)
            } finally {
                release.countDown()
                server.beforeAnswer = null
                server.extraRoutes = null
                next.viewModelScope.cancel()
            }
        }
        startWith(org.json.JSONObject().put("user", org.json.JSONObject().put("id", server.userId).put("name", "").put("email", ""))) { next ->
            assertEquals("opened once confirmed", "trash", next.state.value.request)
        }
        startWith(org.json.JSONObject()) { next ->
            until(next, "signed out") { next.state.value.gate == Gate.SIGNED_OUT }
            assertEquals("nothing opened under an ended session", null, next.state.value.request)
            assertTrue("it waits for a sign-in", next.state.value.linkWaiting)
        }
    }

    /*
     * A link followed as the app starts waits for the session check; the person signs out before it answers. Signing in
     * again (the same account here) opens nothing of the last session's link. Fails if a sign-out the person chose keeps a
     * waiting link for the next sign-in, which would open it unasked.
     */
    @Test
    fun aSignOutDropsALinkWaitingForTheSessionCheck() {
        model.viewModelScope.cancel()
        val app = RuntimeEnvironment.getApplication()
        val first = Shared.session(app)!!
        val release = java.util.concurrent.CountDownLatch(1)
        server.beforeAnswer = { _, path -> if (path == "auth/session") release.await(15, java.util.concurrent.TimeUnit.SECONDS) }
        val next = DriveViewModel(app)
        try {
            next.openLink("hushos://app/trash")
            until(next, "opened from the stored session") { next.state.value.gate == Gate.SIGNED_IN && next.state.value.sessionPending }
            next.signOut()
            until(next, "signed out") { next.state.value.gate == Gate.SIGNED_OUT && Shared.session(app) == null }
            repeat(50) { main(); Thread.sleep(20) }
            release.countDown()
            assertTrue("no link said to wait", !next.state.value.linkWaiting)
            val again = first.copy(token = "again-" + java.util.UUID.randomUUID())
            server.renewed.add(again.token)
            Shared.writeSession(app, again)
            DriveViewModel::class.java.getDeclaredMethod("signedIn", SessionUser::class.java).apply { isAccessible = true }.invoke(next, SessionUser(first.userId, "", "", 0uL))
            repeat(20) { main(); Thread.sleep(20) }
            assertEquals("nothing of the last session's link opened", null, next.state.value.request)
        } finally {
            release.countDown()
            server.beforeAnswer = null
            next.viewModelScope.cancel()
        }
    }

    /* The folders the app's FileProvider serves, which it reads from a resource these tests run without. */
    private fun servesFiles() {
        val app = RuntimeEnvironment.getApplication()
        val provider = androidx.core.content.FileProvider::class.java
        val authority = "${app.packageName}.shared"
        val strategy = provider.declaredClasses.single { it.simpleName == "SimplePathStrategy" }
        val served = strategy.getDeclaredConstructor(String::class.java).apply { isAccessible = true }.newInstance(authority)
        val addRoot = strategy.getDeclaredMethod("addRoot", String::class.java, java.io.File::class.java).apply { isAccessible = true }
        addRoot.invoke(served, "files", app.filesDir)
        addRoot.invoke(served, "cache", app.cacheDir)
        @Suppress("UNCHECKED_CAST")
        (provider.getDeclaredField("sCache").apply { isAccessible = true }.get(null) as MutableMap<String, Any>)[authority] = served
    }

    /*
     * A file was opened, then saved here as a new version, and is handed on from a row no listing has drawn again yet: what
     * goes out is the new version, though the old one's copy is still on disk. Fails if a photo whose location was just
     * removed is sent with it.
     */
    @Test
    fun aRowFromBeforeASaveHandsOnWhatWasSaved() {
        servesFiles()
        model.refresh(trips)
        eventually("the folder is listed") { model.state.value.folders[trips]?.size == 1 }
        val tapped = model.state.value.folders.getValue(trips).single()
        fun sent(): String {
            val asked = model.viewModelScope.async { model.downloadOpened(tapped, quiet = true) }
            eventually("the copy is made") { asked.isCompleted }
            val (_, row) = asked.getCompleted()!!
            return java.io.File(model.currentVault!!.openedCopyFolder(row)!!, "${row.id}/${row.node.currentVersion!!.id}/${row.name}").readText()
        }
        assertEquals("photo", sent())
        val edited = java.io.File.createTempFile("edited", ".txt").apply { writeText("without its location") }
        val saved = model.viewModelScope.async(kotlinx.coroutines.Dispatchers.IO) {
            model.currentVault!!.upload(edited, tapped.name, "text/plain", trips, replacing = tapped)
        }
        eventually("the save landed") { saved.isCompleted }
        saved.getCompleted()
        assertEquals("without its location", sent())

        // Saved by another vault (the upload worker's): this one still holds the row from before, and asks the folder.
        val again = java.io.File.createTempFile("again", ".txt").apply { writeText("without its camera either") }
        val other = model.viewModelScope.async(kotlinx.coroutines.Dispatchers.IO) {
            val worker = Vault(RuntimeEnvironment.getApplication(), model.currentVault!!.api)
            val row = worker.listChildren(trips).single()
            worker.upload(again, row.name, "text/plain", trips, replacing = row)
        }
        eventually("the worker's save landed") { other.isCompleted }
        other.getCompleted()
        assertEquals("without its camera either", sent())
    }
}
