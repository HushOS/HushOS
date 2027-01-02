package com.hushos.app.data.transfers

import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.vault.Opened
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/*
 * A drive may hold twice its space for a while, most of it earlier versions that are being cleared (docs/version-history-design.md
 * 3). Past that the server lets nothing in until it got further, and says when to ask again: 503 with `retryInSeconds`. That is no
 * refusal and no server in trouble, so it is an answer (`silent` stays false): whatever wanted in waits `waitMs`, for as long as it
 * takes, and asks again with the same size, which is how the server knows what it still makes room for. Said only where an upload or
 * a copy begins (DriveApi). The web's `makingRoom` (packages/drive/src/making-room.ts); both go by e2e/fixtures/versions/cases.json.
 */
class MakingRoom private constructor(val waitMs: Long, refusal: ApiError) : ApiError(refusal.status, refusal.message.orEmpty(), refusal.code, refusal.data) {
    companion object {
        private const val LONGEST_MS = 15 * 60_000L

        /* Null where `error` says something else: a 503 with no word of when is a server in trouble. */
        fun of(error: ApiError): MakingRoom? {
            val seconds = (error.data?.opt("retryInSeconds") as? Number)?.toDouble() ?: return null
            if (error.status != 503 || error.code == null || !(seconds > 0)) return null
            return MakingRoom((seconds * 1000).coerceIn(1000.0, LONGEST_MS.toDouble()).toLong(), error)
        }

        /* What `begin` answers. */
        internal fun <T> asked(begin: () -> T): T = try { begin() } catch (refusal: ApiError) { throw of(refusal) ?: refusal }
    }
}

/* Somebody who waits with a copy while the app is open: `making` hears when it begins to wait and goes on. They may end it at any moment. */
class RoomWait(private val rest: ((Long) -> Unit)? = null, private val making: (Boolean) -> Unit = {}) {
    private val over = CountDownLatch(1)

    fun end() = over.countDown()
    /* Before each item, and as a pause ends. */
    fun going() { if (over.count == 0L) throw RoomWaitEnded() }

    internal fun making(now: Boolean) = making.invoke(now)
    internal fun pause(ms: Long) {
        rest?.invoke(ms) ?: over.await(ms, TimeUnit.MILLISECONDS)
        going()
    }
}

/* The copy was given up while it waited: nothing of the item it waited with was made. */
class RoomWaitEnded : Exception("Cancelled.")

/*
 * Key numbers asked for uploads and copies the server then had no room for, in memory with the vault that asked. Nothing took such
 * a number, so the next ask for the same thing takes it again and a long wait doesn't use one up a minute. Only while the folder,
 * which every ask after a wait looks up at the server first, is at the key it was drawn for: once a key change reached it, the
 * number is older than that key. `take` lets go of it, so any other end of an ask, an unanswered one included, leaves none.
 */
internal class UnusedNumbers {
    /* `stands`: how often the folder's family was let go of here (familyEpoch). */
    class Number(folder: Opened, private val stands: Long, private val number: ULong) {
        // Its place and key number alone: nothing of a name stays here.
        private val drawnFor = placeOf(folder)
        fun ifFor(folder: Opened, stands: Long): ULong? = number.takeIf { this.stands == stands && drawnFor == placeOf(folder) }
        private fun placeOf(folder: Opened) = Triple(folder.node.workspaceId, folder.id, folder.node.keyEpoch)
    }

    private val held = ConcurrentHashMap<String, Number>()

    fun take(key: String): Number? = held.remove(key)
    fun keep(key: String, number: Number) { held[key] = number }
    fun clear() = held.clear()
}
