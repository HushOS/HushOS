package com.hushos.app.data.transfers

import android.content.Context
import android.net.ConnectivityManager
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.trust.GuardLate
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile

/*
 * Transfers that survive a bad connection, as the web's do. A piece (a chunk
 * down, a part up) that fails because of the network is tried again after a
 * jittered backoff; while the phone has no network at all it waits for one
 * and the wait does not count as a failed try. An answer a retry cannot
 * change (a 4xx other than 403, 408 and 429) fails at once; a 403 is an
 * expired address, fetched fresh before the next try.
 *
 * A download keeps its `.part` file between tries and between launches: the
 * next attempt continues from the last whole chunk rather than from zero.
 */
object Resumable {
    const val MAX_ATTEMPTS = 8
    private const val OFFLINE_LIMIT_MS = 10 * 60_000L

    /* 1 s, 2 s, 4 s… up to a minute, each somewhere in its upper half so retries from many pieces do not land together. */
    fun delayMs(attempt: Int, random: Double = Math.random()): Long {
        val ceiling = minOf(60_000L, 1_000L shl (attempt - 1).coerceIn(0, 6))
        return ceiling / 2 + (ceiling / 2 * random).toLong()
    }

    fun retryable(error: Throwable): Boolean = when (error) {
        // What a later HushOS sealed waits for an update, and what is damaged for the person: no connection changes either.
        is com.hushos.app.data.drive.KeptUnsure -> error.doubt != com.hushos.app.data.drive.KeptDoubt.NEWER && error.doubt != com.hushos.app.data.drive.KeptDoubt.DAMAGED
        is Unreachable, is IOException -> true
        // Nothing was sent: a check of the family was still running, and it ends.
        is GuardLate -> true
        // Nothing was sent; whether it is worth trying again is what stopped it: no network or a busy server, yes; a
        // refusal or a workspace that doesn't open, no.
        is com.hushos.app.data.drive.NotCaughtUp -> error.cause?.let(::retryable) ?: false
        is ApiError -> error.status == 403 || error.status == 408 || error.status == 429 || error.status >= 500 || error.status == 0
        else -> false
    }

    /* How an upload's retry waits by default; a test that fails the network on purpose sets it to not wait. */
    @Volatile internal var pause: (Long) -> Unit = Thread::sleep

    fun online(context: Context?): Boolean =
        context == null || context.getSystemService(ConnectivityManager::class.java)?.activeNetwork != null

    /*
     * Runs `step` until it succeeds, retrying what the network broke. `online` and
     * `sleep` are parameters so a test can play out an outage without waiting.
     */
    fun <T> run(
        online: () -> Boolean = { true },
        sleep: (Long) -> Unit = { pause(it) },
        onExpired: () -> Unit = {},
        step: () -> T,
    ): T {
        var attempt = 0
        var offlineFor = 0L
        while (true) {
            try {
                return step()
            } catch (error: Exception) {
                // The session of the vault that is asked is over: it never answers again, and the next run asks another (outcome).
                if (error is com.hushos.app.data.vault.SessionEnded || !retryable(error)) throw error
                if (error is ApiError && error.status == 403) onExpired()
                if (!online()) {
                    // No network: wait for one without spending a try, up to a limit.
                    if (offlineFor >= OFFLINE_LIMIT_MS) throw error
                    sleep(1_000); offlineFor += 1_000
                    continue
                }
                attempt++
                if (attempt >= MAX_ATTEMPTS) throw error
                sleep(delayMs(attempt))
            }
        }
    }

    /* How far a transfer is after `chunks` whole chunks, against the file's real size: padding chunks past its end leave the bar at 1. */
    fun fraction(chunks: ULong, count: ULong, chunkBytes: Long, fileSize: Long?): Float {
        if (fileSize == null) return if (count == 0uL) 1f else chunks.toFloat() / count.toFloat()
        if (fileSize <= 0L) return if (chunks >= count) 1f else 0f
        return (chunks.toDouble() * chunkBytes / fileSize).coerceIn(0.0, 1.0).toFloat()
    }

    /*
     * Fetches chunks `0 until count` into `destination`, each `chunkBytes` of plaintext
     * but the last, continuing a `.part` left by an earlier try from its last whole chunk.
     * `fetch` returns one chunk's plaintext; it is retried through `run`. A padded object has
     * chunks past the file's end (they come back empty); progress counts `fileSize` when given.
     */
    fun download(
        destination: File,
        count: ULong,
        chunkBytes: Long,
        online: () -> Boolean = { true },
        sleep: (Long) -> Unit = Thread::sleep,
        onExpired: () -> Unit = {},
        progress: (Float) -> Unit = {},
        fileSize: Long? = null,
        // With a lock, every step that touches the disk runs under it after `check` (a family file whose folder may be let go of).
        lock: Any? = null,
        check: () -> Unit = {},
        // False leaves the whole file at its `.part`: whoever asked looks at it before it goes anywhere (KeptStore.place).
        finish: Boolean = true,
        // How many whole chunks a `.part` holds; all of them means that nothing is missing, whatever its length.
        held: (File) -> ULong = { part -> (part.length() / chunkBytes).toULong() },
        // With a guard, every step that touches the disk runs inside it too, after `lock` (the account's own lock, say, so a
        // step either comes before an account's wipe, which deletes what it wrote, or not at all: the guard throws).
        guard: ((() -> Any) -> Any)? = null,
        fetch: (ULong) -> ByteArray,
    ) {
        fun <T : Any> disk(step: () -> T): T {
            @Suppress("UNCHECKED_CAST")
            val guarded: () -> T = if (guard == null) step else ({ guard(step) as T })
            return if (lock == null) guarded() else synchronized(lock) { check(); guarded() }
        }
        val partial = File(destination.path + ".part")
        val opened = disk {
            destination.parentFile?.mkdirs()
            val kept = if (partial.exists()) held(partial).coerceAtMost(count) else 0uL
            kept to RandomAccessFile(partial, "rw")
        }
        val kept = opened.first
        opened.second.use { file ->
            // Whatever came after the last whole chunk may be cut short: drop it and fetch that chunk again.
            if (kept < count) disk { file.setLength(kept.toLong() * chunkBytes); file.seek(file.length()) }
            for (index in kept until count) {
                // Asked after each wait as before a write: one that may write no more doesn't go on trying either.
                val chunk = run(online, { sleep(it); disk {} }, onExpired) { fetch(index) }
                disk { file.write(chunk) }
                progress(fraction(index + 1uL, count, chunkBytes, fileSize))
            }
        }
        if (finish) disk {
            if (destination.exists()) destination.delete()
            if (!partial.renameTo(destination)) throw IOException("Could not keep ${destination.name}")
        }
    }
}
