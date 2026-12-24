package com.hushos.app.data.drive

import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException

/*
 * Where small pictures are fetched from, asked for a hundred at a time (the server's limit): a screen of rows asks for each
 * its own, all within a moment, and one request answers them together. The first to ask waits that moment and asks for all.
 * Each workspace apart, since one the server refuses says nothing of another.
 */
class ThumbnailAddresses(private val pauseMs: Long = 15, private val ask: (workspaceId: String, versionIds: List<String>) -> Map<String, String>) {
    private class Asked(val version: String) { val reply = CompletableFuture<String?>() }

    private val waiting = HashMap<String, MutableList<Asked>>()

    /* Null when the server has no such version for this account. */
    fun of(versionId: String, workspaceId: String): String? {
        val mine = Asked(versionId)
        val first = synchronized(waiting) { waiting.getOrPut(workspaceId) { ArrayList() }.run { add(mine); size == 1 } }
        if (first) {
            // Interrupted, it asks at once: the others wait for this.
            val interrupted = try { Thread.sleep(pauseMs); false } catch (stopped: InterruptedException) { true }
            for (some in synchronized(waiting) { waiting.remove(workspaceId).orEmpty() }.chunked(MOST)) {
                try {
                    val urls = ask(workspaceId, some.map { it.version }).mapKeys { it.key.lowercase() }
                    for (one in some) one.reply.complete(urls[one.version.lowercase()])
                } catch (failed: Throwable) {
                    for (one in some) one.reply.completeExceptionally(failed)
                }
            }
            if (interrupted) Thread.currentThread().interrupt()
        }
        return if (mine.reply.isDone && !mine.reply.isCompletedExceptionally) mine.reply.join() else try { mine.reply.get() } catch (failed: ExecutionException) { throw failed.cause ?: failed }
    }

    companion object { const val MOST = 100 }
}
