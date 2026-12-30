package com.hushos.app.data.drive

import android.content.Context
import android.net.ConnectivityManager
import com.hushos.app.data.account.AuthFailure
import com.hushos.app.data.account.AuthUnreachable
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.GroupsApiError
import org.json.JSONArray
import org.json.JSONObject
import org.json.JSONTokener
import java.util.concurrent.Callable
import java.util.concurrent.ExecutionException
import java.util.concurrent.ExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/* A server that is there and can't answer for now: busy, or something of its own failed. A 501 is its answer. */
fun busy(status: Int): Boolean = status == 408 || status == 429 || (status >= 500 && status != 501)

/* What needs no words to be a no, whoever says it: a session that isn't taken (401), and what a server doesn't do (501). */
internal fun decides(status: Int): Boolean = status == 401 || status == 501

/* The body of an answer with `status`, by `read`: nothing where it doesn't come and the status alone decides. */
internal inline fun bodyOf(status: Int, read: () -> String): String = try { read() } catch (error: java.io.IOException) {
    if (!decides(status) || error is com.hushos.app.data.vault.SessionEnded) throw error
    ""
}

/*
 * An answer its route's own reader can make nothing of. An answer all the same: nothing stays open by it (`noAnswer`), and work that
 * waits asks again (`FamilySync.mayPass`).
 */
class UnreadAnswer(cause: Exception) : org.json.JSONException(cause)

/* What a route's reader makes of an answer, by `read`. */
internal inline fun <T> reading(read: () -> T): T = try { read() } catch (unread: UnreadAnswer) { throw unread } catch (unread: org.json.JSONException) {
    throw UnreadAnswer(unread)
} catch (unread: com.hushos.core.CoreException) {
    // Bytes in it that aren't base64.
    throw UnreadAnswer(unread)
}

/*
 * Whether `text` is JSON as HushOS answers with (an object, or a list): then it is an answer, though it may not read as the one asked
 * for. Anything else in an answer's place, nothing included, is a page of something in between (a Wi-Fi sign-in), and no answer.
 */
fun isJson(text: String): Boolean = runCatching { JSONTokener(text).nextValue() }.getOrNull().let { it is JSONObject || it is JSONArray }

/* Whether a refusal is one of HushOS's drive or group routes': each comes with a code and words. One alone is somebody else's. */
fun ownRefusal(body: JSONObject?): Boolean = body?.opt("code").let { it is String && it.isNotEmpty() } && body?.opt("message") is String

/* The server was asked for a file another app opens, and didn't answer. As one that isn't there to the app: it has no other word for it. */
class NobodyAnswered : java.io.FileNotFoundException(GroupsApiError.NO_ANSWER)

/*
 * Whether `error` is no answer: no connection, none in time, or a server that can't for now (`busy`). Everything else the server
 * said is its answer, one this app doesn't know included, and so is an ended session. What went wrong here (the disk, a row that
 * doesn't open, a request called off) is neither: nothing kept opens on it. The iPhone goes by the same list (`Offline.unanswered`).
 */
fun noAnswer(error: Throwable?): Boolean = when (error) {
    is Unreachable, is AuthUnreachable, is NobodyAnswered -> true
    is ApiError -> error.silent
    is NotFound -> error.silent
    is GroupsApiError -> error.status == 0 || busy(error.status) || (error.status in 400..499 && error.code == null)
    // The account's settings and its own identities are read by the sign-in's routes, whose refusals have words, not always a code.
    is AuthFailure -> busy(error.status) || (error.status in 400..499 && error.silent)
    is FamilyFailure -> error.unanswered
    else -> false
}

/*
 * One question put to the server for an app that opens a file, over however many requests: how often the server said no to it.
 * What is asked on its thread counts (`DriveApi`, `GroupsApi`), and what it waits for on another (`joined`).
 */
internal class Asking {
    private val refused = java.util.concurrent.atomic.AtomicInteger()
    private val others = java.util.concurrent.CopyOnWriteArrayList<Asking>()

    val refusals: Int get() = refused.get() + others.sumOf { it.refused.get() }
    fun joined(other: Asking) { if (other !== this) others.addIfAbsent(other) }

    /* Whatever `work` asks on this thread is of this question. */
    fun <T> on(work: () -> T): T {
        val before = current.get()
        current.set(this)
        try { return work() } finally { if (before == null) current.remove() else current.set(before) }
    }

    /*
     * What `work` comes to on another thread, waited for no longer than `ms`: then it counts as no answer, unless the server has
     * said no by then. That decides, however long the rest takes. What is asked goes on, and is noted as ever.
     */
    fun <T> within(ms: Long, threads: ExecutorService, work: () -> T): T {
        val answer = threads.submit(Callable { on(work) })
        try {
            return try { answer.get(ms, TimeUnit.MILLISECONDS) } catch (_: TimeoutException) {
                if (refusals == 0) throw NobodyAnswered()
                answer.get()
            }
        } catch (failed: ExecutionException) {
            throw failed.cause ?: failed
        }
    }

    companion object {
        private val current = ThreadLocal<Asking?>()
        val now: Asking? get() = current.get()
        /* The server said no to what this thread asked. */
        fun refused() { current.get()?.refused?.incrementAndGet() }
    }
}

/*
 * The server answered nothing a moment ago: another file kept here opens without waiting as long again (a gallery opens twenty at
 * once). For a few seconds, and only until anything is answered or the phone is on another network. What opens then is judged as
 * after any question that got no answer.
 */
internal object Silence {
    const val MS = 5_000L

    private class Since(val until: Long, val network: Any?)
    @Volatile private var since: Since? = null

    private fun network(context: Context): Any? =
        runCatching { context.getSystemService(ConnectivityManager::class.java)?.activeNetwork }.getOrNull()

    fun begins(context: Context) { since = Since(android.os.SystemClock.elapsedRealtime() + MS, network(context)) }
    fun over() { since = null }
    fun stands(context: Context): Boolean = since?.let { android.os.SystemClock.elapsedRealtime() < it.until && it.network == network(context) } == true
}
