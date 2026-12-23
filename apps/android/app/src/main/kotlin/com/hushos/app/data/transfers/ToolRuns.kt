package com.hushos.app.data.transfers

import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.RangeCall
import com.hushos.app.data.drive.VersionListView
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.OpenedVersion
import com.hushos.app.data.vault.Vault
import com.hushos.core.ByteRange
import com.hushos.core.FetchException
import com.hushos.core.ObjectSource
import com.hushos.core.RunControl
import com.hushos.core.ToolBudget
import com.hushos.core.ToolClock
import com.hushos.core.VersionReader
import com.hushos.core.toolBudgetBytes
import com.hushos.core.toolFailedMessage
import com.hushos.core.toolWatchdogMillis
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlin.coroutines.cancellation.CancellationException

/*
 * The harness file tools run in (docs/file-tools-design.md, sections 2, 3 and 6), as the web's
 * workers do: one run at a time, a run started meanwhile waiting behind it; cancel; a watchdog
 * that stops a run reporting no progress for 30 seconds; and the 512 MiB budget of produced
 * plaintext waiting for upload, one for the process (`ToolRuns.budget`). The core holds the
 * run's control (RunControl), the seekable decrypting reader (VersionReader) and the budget;
 * this holds the order and the clock.
 *
 * Each run's work is the core's, blocking, so it runs on a thread of its own. A thread cannot be
 * killed: cancel and the watchdog end the run for the caller at once and fail the work's next
 * read, produce or progress call, which stops it; a fetch in flight is cut off (toolReader). The
 * next run starts only once that thread has really returned, so two runs never hold memory
 * together; a tool that loops without calling the core holds the queue until it returns.
 */

sealed interface ToolRunState {
    data class Waiting(val behind: String) : ToolRunState
    data object Running : ToolRunState
    data object Done : ToolRunState
    data class Failed(val message: String) : ToolRunState
    data object Cancelled : ToolRunState
}

/* A run that failed, in the person's words: the watchdog, or a tool that could not read the file. The cause stays for logs and tests. */
class ToolFailed(message: String = toolFailedMessage(), cause: Throwable? = null) : Exception(message, cause)

/*
 * Every run of a harness, by what ends it. A sign-out marks them all ended in one step and only then
 * ends each: ending one frees the slot, and whoever is let in meanwhile finds the mark. A run looks
 * at it when it is let in and again on its thread, before the work; one the list doesn't hold is
 * ended too.
 */
internal class LiveRuns {
    class Entry(val end: () -> Unit)

    private val entries = LinkedHashMap<Entry, Boolean>()

    val size: Int get() = synchronized(entries) { entries.size }

    fun track(end: () -> Unit): Entry = Entry(end).also { synchronized(entries) { entries[it] = false } }

    fun untrack(entry: Entry) {
        synchronized(entries) { entries.remove(entry) }
    }

    fun isEnded(entry: Entry): Boolean = synchronized(entries) { entries[entry] ?: true }

    fun endAll() {
        val all = synchronized(entries) {
            entries.replaceAll { _, _ -> true }
            entries.keys.toList()
        }
        for (entry in all) entry.end()
    }
}

/* `spawn` makes the thread a run's work goes on. */
class ToolRuns(private val spawn: (Runnable) -> Thread = { Thread(null, it, "tool-run", 8L shl 20) }) {
    private val slot = Mutex()
    private val current = MutableStateFlow<String?>(null)
    /* Every run of this harness, running or waiting: what a sign-out ends. */
    internal val live = LiveRuns()

    /* The run going now, by its label; null when none is. */
    val running: StateFlow<String?> get() = current

    /* Runs a sign-out would end now: none once every run has finished. */
    internal val tracked: Int get() = live.size

    /* Sign-out and account removal: every run ends, running or waiting, and none starts. */
    fun cancelAll() {
        live.endAll()
    }

    /*
     * Runs `work` when no other run is going, on a thread of its own, under a fresh RunControl:
     * the work passes it to the core's reader and tools, and produces into `budget`. `label`
     * names the run to one waiting behind it ("Extracting Photos.zip"). Throws
     * CancellationException when the calling coroutine is cancelled (waiting or running) or
     * cancelAll ends it, ToolFailed when the watchdog fires or the work throws.
     */
    suspend fun <T> run(
        label: String,
        watchdogMillis: Long = toolWatchdogMillis().toLong(),
        pollMillis: Long = 1_000,
        clock: ToolClock? = null,
        state: (ToolRunState) -> Unit = {},
        work: (RunControl) -> T,
    ): T {
        // This run's own claim on the slot: unlocked here unless the thread took it over.
        val token = Any()
        var handedOver = false
        val control = RunControl(watchdogMillis.toULong(), clock)
        val outcome = CompletableDeferred<Result<T>>()
        // One cancellation for the run's whole life, in place before anything is announced: a
        // sign-out reaches it waiting, being let in, or running. The control is the latch.
        val waiting = AtomicReference<kotlinx.coroutines.Job?>(null)
        val entry = live.track {
            control.cancel()
            outcome.complete(Result.failure(CancellationException("Cancelled.")))
            waiting.get()?.cancel(CancellationException("Cancelled."))
        }
        // A sign-out's mark comes before it reaches the control, which then ends here.
        fun isEnded(): Boolean {
            if (live.isEnded(entry)) control.cancel()
            return control.isEnded()
        }
        try {
            try {
                coroutineScope {
                    waiting.set(coroutineContext[kotlinx.coroutines.Job]!!)
                    // Ended before it could wait (a sign-out from the state callback of another run).
                    if (isEnded()) throw CancellationException("Cancelled.")
                    // Fair: first come, first run. While waiting, told whenever the run ahead changes.
                    val watch = launch { current.collect { ahead -> if (ahead != null) state(ToolRunState.Waiting(ahead)) } }
                    try {
                        slot.lock(token)
                    } finally {
                        watch.cancel()
                        waiting.set(null)
                    }
                }
                // Mutex's fast path takes a free slot without looking: a caller already cancelled stops here.
                currentCoroutineContext().ensureActive()
                if (isEnded()) throw CancellationException("Cancelled.")
                current.value = label
                state(ToolRunState.Running)
                // A sign-out from the Running callback, or any time until the thread starts: nothing starts.
                if (isEnded()) throw CancellationException("Cancelled.")
            } catch (error: CancellationException) {
                state(ToolRunState.Cancelled)
                throw error
            }
            val thread = spawn {
                try {
                    val result = runCatching {
                        // A sign-out while the thread was starting: the work never begins.
                        if (isEnded()) control.check()
                        work(control)
                    }.recoverCatching { error ->
                        when {
                            control.isCancelled() -> throw CancellationException("Cancelled.")
                            control.timedOut() -> throw ToolFailed()
                            error is ToolFailed -> throw error
                            else -> throw ToolFailed(cause = error)
                        }
                    }
                    // Every reader the work made lets go of its chunks and its key now, before anyone
                    // is told the run is over: a Kotlin wrapper would otherwise keep them until collected.
                    control.finish()
                    outcome.complete(result)
                } finally {
                    control.finish()
                    live.untrack(entry)
                    current.value = null
                    slot.unlock(token)
                }
            }
            handedOver = true
            try {
                thread.start()
            } catch (error: Throwable) {
                handedOver = false
                throw ToolFailed(cause = error)
            }
            try {
                // On a timer thread of its own: a watchdog on a shared pool waits behind whatever else runs there.
                val watchdog = Timers.watchdogs.every(pollMillis) {
                    if (control.checkWatchdog()) outcome.complete(Result.failure(ToolFailed()))
                }
                val value = try {
                    outcome.await().getOrThrow()
                } finally {
                    watchdog.cancel(false)
                }
                state(ToolRunState.Done)
                return value
            } catch (error: Throwable) {
                control.cancel()
                state(if (error is CancellationException) ToolRunState.Cancelled else ToolRunState.Failed(error.message ?: toolFailedMessage()))
                throw error
            }
        } finally {
            // However this ended before the thread took over (a cancel, a state callback that threw,
            // a thread that would not start): the run is forgotten and the slot given back here.
            if (!handedOver) {
                live.untrack(entry)
                if (slot.holdsLock(token)) {
                    current.value = null
                    slot.unlock(token)
                }
            }
        }
    }

    companion object {
        val shared = ToolRuns()

        /*
         * Produced plaintext waiting for upload, for the whole process: a finished run's results
         * still count until the save path releases each one (uploaded or dropped).
         */
        val budget: ToolBudget = ToolBudget(toolBudgetBytes())
    }
}

/*
 * The object store as the core's VersionReader reaches it: `fetch` is called on the run's own
 * thread, where blocking on the network is what it is for, and is cut off as soon as the run ends,
 * padding or not. Padding a run still owed when it ended comes back through `drainLater`, for
 * PaddingDrains to fetch in the background. A failure reaches the core in its words (FetchError).
 */
class StoreSource(
    private val drain: (List<ByteRange>) -> Unit = {},
    private val fetchRange: (ByteRange, Boolean) -> ByteArray,
) : ObjectSource {
    override fun fetch(range: ByteRange, drain: Boolean): ByteArray = try {
        fetchRange(range, drain)
    } catch (error: Exception) {
        throw FetchException.Failed(error.message ?: "The file couldn't be read.")
    }

    override fun drainLater(ranges: List<ByteRange>) = drain(ranges)
}

/*
 * The padding a cancelled run still owed (docs/file-tools-design.md, "Padding"): fetched in the
 * background, ciphertext only and thrown away, with no key and no plaintext, so the store still
 * sees the object read to its end, while the run's slot is already free for the next.
 * - One drain at a time for the process; at most `maxWaiting` wait behind it (more are dropped).
 * - Each range tried once (an expired address renewed once).
 * - A drain gives up after `maxBytes` of padding (`meteredMaxBytes` on a metered network) or
 *   `maxMillis`, whichever comes first; the deadline disconnects a request still in flight.
 * - `cancelAll` (sign-out) drops every waiting drain and stops the current one at once, its
 *   connection cut: the store then sees where that file ends.
 * The defaults cover the padding of any file well past the 4 GiB extraction ceiling (Padmé's
 * bucket adds at most about 12%) on an ordinary connection.
 */
class PaddingDrains(
    private val maxBytes: Long = 1L shl 30,
    private val maxMillis: Long = 600_000,
    private val maxWaiting: Int = 4,
    private val meteredMaxBytes: Long = 64L shl 20,
) {
    private val worker = Executors.newSingleThreadExecutor { task -> Thread(task, "padding-drain").apply { isDaemon = true } }
    private val queued = java.util.concurrent.atomic.AtomicInteger()
    private val generations = java.util.concurrent.atomic.AtomicLong()
    /* The request in flight, for the deadline and a sign-out to cut. */
    private val current = AtomicReference<RangeCall?>(null)

    /*
     * The account's generation: a reader takes it when it is made and hands it back with what it
     * owes, so a run of the account a sign-out ended can't drain under the next one's.
     */
    val generation: Long get() = generations.get()

    /*
     * `fetch` fetches one range, handing its connection to the function it is given as soon as it
     * has one, so the drain can cut it off. Dropped if a sign-out came after `born` was taken.
     */
    fun enqueue(
        ranges: List<ByteRange>,
        born: Long,
        metered: Boolean = false,
        fetch: (ByteRange, (RangeCall) -> Unit) -> Unit,
    ) {
        if (generations.get() != born) return
        // The one going isn't counted; the ones waiting behind it are.
        if (queued.incrementAndGet() > maxWaiting + 1) {
            queued.decrementAndGet()
            return
        }
        worker.execute {
            try {
                if (generations.get() != born) return@execute
                val cap = if (metered) meteredMaxBytes else maxBytes
                val expired = java.util.concurrent.atomic.AtomicBoolean(false)
                val alarm = Timers.cutoffs.after(maxMillis) {
                    expired.set(true)
                    current.get()?.cut()
                }
                try {
                    var bytes = 0L
                    for (range in ranges) {
                        if (generations.get() != born || expired.get() || bytes >= cap) break
                        bytes += (range.end - range.start + 1uL).toLong()
                        runCatching {
                            fetch(range) { call ->
                                current.set(call)
                                // Cut meanwhile: this one goes at once too.
                                if (generations.get() != born || expired.get()) call.cut()
                            }
                        }
                        current.set(null)
                    }
                } finally {
                    alarm.cancel(false)
                }
            } finally {
                queued.decrementAndGet()
            }
        }
    }

    /* Sign-out: nothing of the old account's goes on draining. */
    fun cancelAll() {
        generations.incrementAndGet()
        // Never waits: the sign-out's wipe calls this.
        current.get()?.cut()
    }

    /* Whether nothing is draining or waiting: for tests. */
    val idle: Boolean get() = queued.get() == 0

    companion object {
        val shared = PaddingDrains()
    }
}

/*
 * Timer threads of the harness's own, never behind a shared pool: one for the watchdogs and one
 * for the cut-offs, so a disconnect that blocks never holds up the next run's watchdog.
 */
internal class Timers(name: String) {
    private val timer = Executors.newSingleThreadScheduledExecutor { task -> Thread(task, name).apply { isDaemon = true } }

    fun every(millis: Long, task: () -> Unit): java.util.concurrent.ScheduledFuture<*> =
        timer.scheduleWithFixedDelay({ runCatching(task) }, millis, millis, TimeUnit.MILLISECONDS)

    fun after(millis: Long, task: () -> Unit): java.util.concurrent.ScheduledFuture<*> =
        timer.schedule({ runCatching(task) }, millis, TimeUnit.MILLISECONDS)

    companion object {
        val watchdogs = Timers("tool-watchdog")
        val cutoffs = Timers("tool-cutoff")
    }
}

/* Cuts off a connection whose run has ended, within a tenth of a second. */
internal object Cutoff {
    fun <T> whileRunning(control: RunControl, call: RangeCall, block: () -> T): T {
        // cut() never blocks, so one stuck connection never holds up another's cut-off.
        val watch = Timers.cutoffs.every(100) { if (control.isEnded()) call.cut() }
        try {
            return block()
        } finally {
            watch.cancel(false)
        }
    }
}

/* A wait between tries that ends, failing, as soon as the run does. */
internal fun sleepWhileRunning(control: RunControl, millis: Long) {
    var left = millis
    while (left > 0) {
        control.check()
        val step = minOf(left, 100L)
        Thread.sleep(step)
        left -= step
    }
    control.check()
}

/*
 * A reader over `opened` for a run under `control`: each chunk's range fetched through `api`,
 * retried as downloads are, the address renewed when it expires, and given up as soon as the run
 * ends (a wait between tries, an offline wait, or a connection in flight).
 */
fun toolReaderOf(
    api: DriveApi,
    opened: OpenedVersion,
    workspaceId: String,
    control: RunControl,
    online: () -> Boolean = { true },
    metered: () -> Boolean = { false },
    drains: PaddingDrains = PaddingDrains.shared,
    /*
     * The first session refusal (a 401) met under the reader's own fetches, kept for the caller: the core turns any failure of
     * its source into its own error, so the refusal would otherwise be lost as a read failure.
     */
    refused: AtomicReference<NotAuthenticated?>? = null,
): VersionReader {
    // The id alone: no function below may hold `opened`, whose content carries the version's key.
    val versionId = opened.versionId
    // The account's drains as the reader is made (before any request): what it owes after a
    // sign-out is not drained.
    val born = drains.generation
    // Every address request too is cut off when the run ends: one that trickles would hold the slot.
    val address = { api.versionUrl(versionId, workspaceId) { call, request -> Cutoff.whileRunning(control, call, request) } }
    val url = AtomicReference(address())
    // Padding owed when the run ended: once each, an expired address renewed once, in the background.
    val drainOnce: (ByteRange, (RangeCall) -> Unit) -> Unit = { range, watch ->
        val fetch = { api.range(url.get(), range) { call, request -> watch(call); request() } }
        try {
            fetch()
        } catch (error: ApiError) {
            if (error.status != 403) throw error
            // Under the drain's deadline and the sign-out's cut-off, as its ranges are.
            url.set(api.versionUrl(versionId, workspaceId) { call, request -> watch(call); request() })
            fetch()
        }
    }
    val source = StoreSource({ ranges -> drains.enqueue(ranges, born, metered(), drainOnce) }) { range, _ ->
        try {
            Resumable.run(
                online = online,
                sleep = { millis -> sleepWhileRunning(control, millis) },
                onExpired = { url.set(address()) },
            ) {
                control.check()
                api.range(url.get(), range) { call, request -> Cutoff.whileRunning(control, call, request) }
            }
        } catch (ended: NotAuthenticated) {
            // A 401 renewing the address: kept, since the core says only that its read failed.
            refused?.compareAndSet(null, ended)
            throw ended
        }
    }
    return VersionReader(source, opened.content, control)
}

/* A seekable, decrypting reader over a file's version for a tool run under `control` (toolReaderOf). */
fun Vault.toolReader(item: Opened, control: RunControl, version: VersionListView? = null,
                     refused: AtomicReference<NotAuthenticated?>? = null): VersionReader =
    toolReaderOf(
        api, openVersion(item, version), item.node.workspaceId, control,
        online = { Resumable.online(context) },
        metered = { context.getSystemService(android.net.ConnectivityManager::class.java)?.isActiveNetworkMetered ?: false },
        refused = refused,
    )
