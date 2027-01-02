package com.hushos.app.ui.sharing

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.retain.retain
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import com.hushos.app.data.drive.AddLinkWords
import com.hushos.app.data.drive.FilesWaiting
import com.hushos.app.data.drive.MAX_WAITING_LINKS
import com.hushos.app.data.drive.fileCount
import com.hushos.app.ui.Alpine
import com.hushos.core.WaitingTold

/*
 * What came through links, anybody's, and hasn't been added: it goes with the folder its link is on. Asked of the server each time a
 * question opens that would delete such a folder, and sent back with the answer: with more there by then nothing is deleted, and the
 * question is asked again with the number there is. The web's lib/drive/waiting-loss.ts and iOS's WaitingLoss.swift do the same.
 */
sealed interface WaitingLoss {
    /* `told`: link by link, as every request of the deletion sends it. */
    data class Known(val told: List<WaitingTold>) : WaitingLoss { val files: Int get() = told.fileCount }
    /* From more links than one deletion can name. */
    data object Many : WaitingLoss
    data object Failed : WaitingLoss

    companion object {
        val NONE = Known(emptyList())
        fun of(told: List<WaitingTold>): WaitingLoss = if (told.size > MAX_WAITING_LINKS) Many else Known(told)
    }
}

/*
 * Why a question is asked again: what the server refused its last answer for. `since`: whether that one had said a number, which is no
 * longer right; `gone`: how many items were deleted before the refusal.
 */
class AskedAgain(val refusal: FilesWaiting, told: List<WaitingTold>, val gone: Int = 0) {
    val since: Boolean = told.fileCount > 0
}

/* What a deletion would take of what came through links: null until known. Asked once, and again on `again`. */
class AskedLoss internal constructor(val before: AskedAgain? = null, first: WaitingLoss? = null) {
    var loss by mutableStateOf(first); internal set
    internal var tries by mutableStateOf(0)
    /* The deletion may be pressed: what it takes is known. */
    val known: Boolean get() = loss is WaitingLoss.Known
    /* What the question says, for its requests: nothing told where it isn't known, which the server then refuses where something waits. */
    val told: List<WaitingTold> get() = (loss as? WaitingLoss.Known)?.told.orEmpty()
    fun again() { loss = null; tries++ }
}

/* Of the question `asked` is; for one asked again, what the server said as it refused the last answer. */
@Composable
fun rememberLoss(asked: Any?, before: AskedAgain? = null, read: suspend () -> WaitingLoss): AskedLoss {
    val held = remember(asked, before) { AskedLoss(before, before?.let { WaitingLoss.of(it.refusal.waiting) }) }
    LaunchedEffect(held, held.tries) { if (held.loss == null) held.loss = read() }
    return held
}

/* In a question that stays open: said once known, with another try. `families`: a family's folders go too, each of which can be deleted on its own. */
@Composable
fun LossLine(asked: AskedLoss, modifier: Modifier = Modifier, families: Boolean = false) {
    // Whatever is known of the rest: that much can't be undone.
    val went = AddLinkWords.went(asked.before?.gone ?: 0)
    val loss = asked.loss
    val (line, after) = when (loss) {
        null -> null to went
        WaitingLoss.Failed -> AddLinkWords.UNCHECKED to went
        WaitingLoss.Many -> AddLinkWords.fromTooMany(families) to went
        is WaitingLoss.Known -> AddLinkWords.lost(loss.files).let { lost ->
            lost to listOfNotNull(AddLinkWords.MORE_CAME.takeIf { lost != null && asked.before?.since == true }, went).joinToString(" ").ifEmpty { null }
        }
    }
    if (line == null && after == null) return
    Column(if (asked.before != null) modifier.semantics { liveRegion = LiveRegionMode.Polite } else modifier) {
        line?.let { Text(it, color = if (loss == WaitingLoss.Failed) Alpine.colors.danger else Color.Unspecified) }
        if (loss == WaitingLoss.Failed) TextButton(onClick = asked::again) { Text("Try again") }
        after?.let { Text(it) }
    }
}

/*
 * Where a question was asked, for the one that follows when the server refuses its answer: that one opens only while the same thing is
 * still on screen, and no other waits there for its answer. Otherwise `ask` says so, and whoever answered is told in a notice.
 */
class AskingAgain<T : Any> {
    internal var on: Any? = null
    var question by mutableStateOf<T?>(null)
        private set

    fun ask(on: Any, question: T): Boolean {
        if (this.on != on || this.question != null) return false
        this.question = question
        return true
    }

    fun close() { question = null }
}

/* `on`: what is on screen. Its question goes with it; a rotation or a fold keeps both. */
@Composable
fun <T : Any> rememberAsking(on: Any): AskingAgain<T> {
    val asking = retain { AskingAgain<T>() }
    val activity = LocalContext.current.let { generateSequence(it) { c -> (c as? android.content.ContextWrapper)?.baseContext }.filterIsInstance<android.app.Activity>().firstOrNull() }
    DisposableEffect(asking, on) {
        if (asking.on != null && asking.on != on) asking.close()
        asking.on = on
        onDispose { if (activity?.isChangingConfigurations != true) { asking.on = null; asking.close() } }
    }
    return asking
}
