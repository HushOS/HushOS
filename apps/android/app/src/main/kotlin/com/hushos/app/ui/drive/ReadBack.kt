package com.hushos.app.ui.drive

import androidx.compose.runtime.mutableStateMapOf
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.Sealed
import com.hushos.app.data.drive.atHand
import com.hushos.app.data.drive.unreadable
import com.hushos.app.data.drive.whole
import com.hushos.app.data.drive.wholeOrNull
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.yield

/*
 * The rows on screen with their envelopes in them, for what is checked of them there: those the mirror keeps are read off the
 * main thread, all that a frame asks for in one go. On the main thread alone. `again`: one that couldn't be read, after a Try
 * again: from the server (Vault.readRow).
 */
class ReadBack(private val scope: CoroutineScope, private val again: (NodeView) -> NodeView? = { null }) {
    private val read = mutableStateMapOf<Sealed, NodeView>()
    private val order = ArrayDeque<Sealed>()
    private val asked = LinkedHashMap<Sealed, NodeView>()
    private val retried = HashSet<Sealed>()
    private var job: Job? = null

    /* `node` in full; one that couldn't be read as that (`unreadable`: nothing of it can be checked then); null until that is known. */
    fun of(node: NodeView): NodeView? {
        if (node.atHand) return node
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
            val asking = rows.mapNotNullTo(HashSet()) { row -> row.sealed.takeIf { it in retried } }
            val whole = withContext(Dispatchers.IO) {
                runCatching { rows.whole() }.getOrElse { rows.map { null } }.zip(rows) { read, row ->
                    // Its version may be another row's (`versionInFull`), read by itself.
                    read?.let { if (it.atHand) it else it.wholeOrNull() } ?: if (row.sealed in asking) runCatching { again(row) }.getOrNull() else null
                }
            }
            retried.removeAll(asking)
            for ((row, now) in rows.zip(whole)) {
                asked.remove(row.sealed)
                if (read.put(row.sealed, now ?: row.unreadable()) == null) order.addLast(row.sealed)
            }
            while (order.size > HELD) read.remove(order.removeFirst())
        }
    }

    /* Those that couldn't be read are asked for again. */
    fun retry() {
        val unread = read.filterValues { !it.sealed.atHand }.keys
        unread.forEach(read::remove)
        retried.addAll(unread)
        order.removeAll(unread)
    }

    fun forget() {
        job?.cancel()
        asked.clear()
        retried.clear()
        read.clear()
        order.clear()
    }

    private companion object {
        /* More than any screen shows at once. */
        const val HELD = 300
    }
}
