package com.hushos.app.ui.drive

import android.os.Looper
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.vault.Opened
import com.hushos.core.NodeMetadata
import kotlinx.coroutines.CompletableDeferred
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/* Home under a tag (rememberTagged): what is listed is what carries the tag now. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class TaggedTest {
    private fun row(id: String) = Opened(NodeView(id, "ws", "top", "file", 1uL, 1uL, "", 1uL, "", null, null, null, null), NodeMetadata(id, null, null, null, emptyMap()))

    /*
     * Tax names two files; one loses the tag from its menu and leaves the list at once, before any new look answers; another
     * gets it and comes in. Fails if the list is only worked out when the tag is chosen.
     */
    @Test
    fun aFileThatLosesTheTagLeavesAtOnceAndOneThatGetsItComesIn() {
        var carrying by mutableStateOf<Set<String>?>(null)
        var shown: List<String>? = null
        var answer = CompletableDeferred(listOf(row("a"), row("b")))
        val activity = Robolectric.buildActivity(ComponentActivity::class.java).setup().get()
        activity.setContent { shown = rememberTagged("|tax", carrying) { answer.await() }?.map { it.id } }
        // The test's writes are made outside any composition: their apply notification is sent here, as Compose's own test
        // rule does, rather than left to the process-wide snapshot observer an earlier test's activity may have started.
        val main = {
            androidx.compose.runtime.snapshots.Snapshot.sendApplyNotifications()
            shadowOf(Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(100))
        }
        // Waits on what is shown, not on one pass: a new look's answer is a snapshot write of its own, applied on a later pass
        // than the change that started it (whatever an earlier test left Compose's process-wide snapshot manager doing).
        fun showing(expected: List<String>, what: String) {
            val until = System.currentTimeMillis() + 5_000
            while (true) {
                main()
                if (shown == expected) return
                if (System.currentTimeMillis() > until) throw AssertionError("$what: expected $expected, still $shown after 5 s")
            }
        }
        main()
        assertEquals("its list isn't here yet", null, shown)
        carrying = setOf("a", "b")
        showing(listOf("a", "b"), "the tag's files once it is chosen")
        answer = CompletableDeferred()
        carrying = setOf("b")
        // The new look hasn't answered (its answer is still pending): only the file that lost the tag leaving shows "b".
        showing(listOf("b"), "a file that lost the tag leaves at once")
        answer.complete(listOf(row("b"))); main()
        answer = CompletableDeferred(listOf(row("b"), row("c")))
        carrying = setOf("b", "c")
        showing(listOf("b", "c"), "a file that got the tag comes in")
    }
}
