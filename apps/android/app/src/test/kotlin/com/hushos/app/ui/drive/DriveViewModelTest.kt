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
import com.hushos.app.data.vault.Opened
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.junit.After
import org.junit.Assert.assertEquals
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
        val method = DriveViewModel::class.java.declaredMethods.single { it.name == name }.apply { isAccessible = true }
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
}
