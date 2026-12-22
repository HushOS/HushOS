package com.hushos.app.ui.drive

import androidx.compose.runtime.AbstractApplier
import androidx.compose.runtime.BroadcastFrameClock
import androidx.compose.runtime.Composition
import androidx.compose.runtime.Recomposer
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.vault.Opened
import com.hushos.core.NodeMetadata
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.yield
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/* Home under a tag (rememberTagged): what is listed is what carries the tag now. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TaggedTest {
    private fun row(id: String) = Opened(NodeView(id, "ws", "top", "file", 1uL, 1uL, "", 1uL, "", null, null, null, null), NodeMetadata(id, null, null, null, emptyMap()))

    /* rememberTagged emits no nodes: its composition needs no tree. */
    private object NoNodes : AbstractApplier<Unit>(Unit) {
        override fun insertTopDown(index: Int, instance: Unit) {}
        override fun insertBottomUp(index: Int, instance: Unit) {}
        override fun remove(index: Int, count: Int) {}
        override fun move(from: Int, to: Int, count: Int) {}
        override fun onClear() {}
    }

    /*
     * Tax names two files; one loses the tag from its menu and leaves the list at once, before any new look answers; another
     * gets it and comes in. Fails if the list is only worked out when the tag is chosen.
     *
     * Composed by a Recomposer and frame clock of the test's own, not an Activity's: an Activity's composition runs on
     * Compose's per-thread Android dispatcher, which an earlier test in the shared test JVM can leave bound to frames that
     * never come, and then nothing recomposes however long it waits.
     */
    @Test
    fun aFileThatLosesTheTagLeavesAtOnceAndOneThatGetsItComesIn() = runBlocking {
        var carrying by mutableStateOf<Set<String>?>(null)
        var shown: List<String>? = null
        var answer = CompletableDeferred(listOf(row("a"), row("b")))
        val clock = BroadcastFrameClock()
        val scope = CoroutineScope(coroutineContext + clock + Job())
        val recomposer = Recomposer(scope.coroutineContext)
        scope.launch { recomposer.runRecomposeAndApplyChanges() }
        val composition = Composition(NoNodes, recomposer)
        try {
            composition.setContent { shown = rememberTagged("|tax", carrying, null) { answer.await() }?.map { it.id } }
            // One pass: the test's writes applied, a frame sent, and the recomposition and effects it starts let run.
            suspend fun pass() {
                Snapshot.sendApplyNotifications()
                clock.sendFrame(System.nanoTime())
                repeat(10) { yield() }
            }
            // Waits on what is shown, not on one pass: a new look's answer is a snapshot write of its own, applied on a
            // later pass than the change that started it.
            suspend fun showing(expected: List<String>, what: String) {
                val until = System.currentTimeMillis() + 5_000
                while (true) {
                    pass()
                    if (shown == expected) return
                    if (System.currentTimeMillis() > until) throw AssertionError("$what: expected $expected, still $shown after 5 s")
                }
            }
            pass()
            assertEquals("its list isn't here yet", null, shown)
            carrying = setOf("a", "b")
            showing(listOf("a", "b"), "the tag's files once it is chosen")
            answer = CompletableDeferred()
            carrying = setOf("b")
            // The new look hasn't answered (its answer is still pending): only the file that lost the tag leaving shows "b".
            showing(listOf("b"), "a file that lost the tag leaves at once")
            answer.complete(listOf(row("b"))); pass()
            answer = CompletableDeferred(listOf(row("b"), row("c")))
            carrying = setOf("b", "c")
            showing(listOf("b", "c"), "a file that got the tag comes in")
        } finally {
            composition.dispose()
            recomposer.cancel()
            scope.cancel()
        }
    }
}
