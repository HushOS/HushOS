package com.hushos.app.ui.drive

import androidx.compose.runtime.mutableStateMapOf
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.Sealed
import com.hushos.app.data.drive.light
import com.hushos.app.data.drive.whole
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.yield

/*
 * The rows on screen with their envelopes in them, for what is checked of them there: those the mirror keeps are read off the
 * main thread, all that a frame asks for in one go. On the main thread alone.
 */
class ReadBack(private val scope: CoroutineScope) {
    private val read = mutableStateMapOf<Sealed, NodeView>()
    private val order = ArrayDeque<Sealed>()
    private val asked = LinkedHashMap<Sealed, NodeView>()
    private var job: Job? = null

    /* `node` in full; without its envelopes where they couldn't be read (nothing of it can be checked then); null until that is known. */
    fun of(node: NodeView): NodeView? {
        if (node.sealed.atHand) return node
        read[node.sealed]?.let { return it }
        asked[node.sealed] = node
        if (job?.isActive != true) job = scope.launch { readAsked() }
        return null
    }

    private suspend fun readAsked() {
        // The rest of the frame asks first.
        yield()
        while (asked.isNotEmpty()) {
            val rows = asked.values.toList()
            val whole = withContext(Dispatchers.IO) { runCatching { rows.whole() }.getOrElse { rows.map { null } } }
            for ((row, now) in rows.zip(whole)) {
                asked.remove(row.sealed)
                if (read.put(row.sealed, now ?: row.light()) == null) order.addLast(row.sealed)
            }
            while (order.size > HELD) read.remove(order.removeFirst())
        }
    }

    /* Those that couldn't be read are asked for again. */
    fun retry() {
        val unread = read.filterValues { !it.sealed.atHand }.keys
        unread.forEach(read::remove)
        order.removeAll(unread)
    }

    fun forget() {
        job?.cancel()
        asked.clear()
        read.clear()
        order.clear()
    }

    private companion object {
        /* More than any screen shows at once. */
        const val HELD = 300
    }
}
