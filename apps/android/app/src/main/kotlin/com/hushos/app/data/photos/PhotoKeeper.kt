package com.hushos.app.data.photos

import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.vault.Vault
import com.hushos.core.PhotoIndex
import com.hushos.core.PhotoProgress
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlin.coroutines.coroutineContext
import kotlin.math.min

/*
 * Keeps one space's photos in step with the tree, for Photos to draw from (docs/photos-design.md 4.2): the index this phone
 * kept, at once, and then the tree's word as it opens and changes. What a photo is, where it stands and what is drawn are the
 * core's (`PhotoIndex`); this says when. The iPhone's twin is PhotoKeeper.swift, the web's packages/drive/src/photos.ts.
 *
 * The index is only ever a copy: nothing is done with a photo on its word. The tree is asked a few hundred rows at a time, and
 * the values are opened the newest first.
 */
class PhotoKeeper internal constructor(private val space: String, private val vault: Vault, private val pace: Pace = Pace()) {
    internal class Pace(
        /* Rows handed over, and values opened, in one go. */
        val rows: Int = 500, val values: Int = 100,
        /* The screens hear of it, and news is taken in, no oftener than this. */
        val tell: Long = 250,
        /* Kept no oftener than this, but for the end of a long reading: 4 MB at 50,000 photos. Later each time the disk refuses. */
        val keep: Long = 10_000,
        /* Before the kept index is tried again where it couldn't be read just now. */
        val again: Long = 1_000,
        /* Which folders the account's devices back up to is asked again after this. */
        val backup: Long = 300_000,
        /* Between two handfuls of the tree: a test's own. */
        val between: (() -> Unit)? = null,
    )

    /* What Photos draws from; null until the kept one was read, and between two lives of a drive. */
    @Volatile var index: PhotoIndex? = null
        private set
    private val said = MutableStateFlow<PhotoProgress?>(null)
    val progress: StateFlow<PhotoProgress?> get() = said

    private val news = Channel<Unit>(Channel.CONFLATED)
    private var work: Job? = null
    /* The work, and `keepNow` between two steps of it. */
    private val turn = Mutex()

    /* As the index was opened: another number, and it is begun again (`photoLife`). */
    private var life = 0
    private var file: PhotoFile? = null
    /* A whole tree was handed over: the backup folders are asked for after it, never ahead of the photos. */
    private var walked = false
    private var keptRevision: ULong? = null
    private var keptAt = 0L
    private var refused = 0
    private var failed = 0
    private var toldAt = 0L
    private var askedBackup: Long? = null

    /* The vault's: something changed that may be a photo. */
    internal fun hear() { news.trySend(Unit) }

    internal fun start(scope: CoroutineScope) {
        if (work != null) return
        hear()
        work = scope.launch(Dispatchers.Default) {
            for (one in news) delay(turn.withLock { step(this@launch) } ?: break)
        }
    }

    /* For good: the vault begins another. */
    internal fun stop() {
        work?.cancel()
        news.close()
        index = null
        said.value = null
    }

    /* How long until it may hear of something again; null once it is over. */
    private suspend fun step(scope: CoroutineScope): Long? = try {
        catchUp(scope)
        failed = 0
        pace.tell
    } catch (stopped: CancellationException) {
        throw stopped
    } catch (_: NotAuthenticated) {
        // Heard of again once the session stands and the tree with it.
        pace.tell
    } catch (_: Exception) {
        // The disk or the key didn't answer: what is drawn stays, and it is tried again, later each time.
        failed += 1
        hear()
        pace.again shl min(failed - 1, 5)
    }

    /* Hears itself again after `rest`. */
    private fun later(scope: CoroutineScope, rest: Long) { scope.launch { delay(rest); hear() } }

    private fun now() = System.nanoTime() / 1_000_000

    private suspend fun catchUp(scope: CoroutineScope) {
        val index = opened()
        // Where the tree isn't whole and open, it is heard of once it is.
        while (true) {
            coroutineContext.ensureActive()
            val changed = vault.takePhotoNews(life) ?: break
            if (changed.all) walk(index) else handOver(changed.files, index)
            val more = read(index)
            tell(index, due = more)
            keep(index, scope, ended = !more)
            if (!more) break
        }
        if (walked && askedBackup?.let { now() - it >= pace.backup } != false) {
            askedBackup = now()
            // Another folder than was known: the vault says so as news of the whole tree.
            withContext(Dispatchers.IO) { vault.lookAtBackupFolders() }
        }
    }

    private suspend fun opened(): PhotoIndex {
        val now = vault.photoLife
        index?.let { if (now == life) return it }
        index = null
        walked = false
        val (begun, at) = withContext(Dispatchers.IO) { vault.openPhotoIndex(space) }
        val progress = begun.progress()
        file = at
        life = now
        // As it was kept: nothing to keep until something changes.
        keptRevision = progress.revision
        keptAt = now() - pace.keep
        toldAt = now()
        index = begun
        said.value = progress
        return begun
    }

    /* The whole tree. Broken off, it hasn't ended: what it didn't name yet stays, and the vault says so once it can go on. */
    private suspend fun walk(index: PhotoIndex) {
        val ids = vault.photoFiles(life) ?: return
        index.walkBegins()
        if (!handOver(ids, index)) return
        index.walkEnds()
        walked = true
    }

    private suspend fun handOver(ids: List<String>, index: PhotoIndex): Boolean {
        for (some in ids.chunked(pace.rows)) {
            coroutineContext.ensureActive()
            val found = vault.photoRows(some, life) ?: return false
            each(found.rows, index::rows)
            each(found.gone, index::gone)
            tell(index, due = true)
            pace.between?.invoke()
        }
        return true
    }

    /* The next few values; whether there are more. */
    private fun read(index: PhotoIndex): Boolean {
        val due = index.due(pace.values.toUInt())
        if (due.isEmpty()) return false
        val found = vault.photoValues(due, life) ?: return false
        each(found.values, index::opened)
        each(found.gone, index::gone)
        // Rows on their way back in (a key change) are neither: heard of when they are.
        return found.values.isNotEmpty() || found.gone.isNotEmpty()
    }

    /* All of them, or one by one where the core refuses one (an id that is none): the rest never go without for it. */
    private fun <T> each(all: List<T>, take: (List<T>) -> Unit) {
        if (all.isEmpty() || runCatching { take(all) }.isSuccess) return
        for (one in all) runCatching { take(listOf(one)) }
    }

    private fun tell(index: PhotoIndex, due: Boolean) {
        if (due && now() - toldAt < pace.tell) return
        toldAt = now()
        said.value = index.progress()
    }

    private suspend fun keep(index: PhotoIndex, scope: CoroutineScope, ended: Boolean) {
        if (index.progress().revision == keptRevision) return
        val rest = pace.keep shl min(refused, 4)
        val since = now() - keptAt
        if (since < rest) {
            if (ended) later(scope, rest - since)
            return
        }
        val took = seal(index)
        refused = if (took) 0 else refused + 1
        if (!took) later(scope, pace.keep shl min(refused, 4))
    }

    private suspend fun seal(index: PhotoIndex): Boolean = withContext(Dispatchers.IO) {
        val sealed = index.seal()
        val took = file?.keep(sealed.bytes) == true
        keptAt = now()
        if (took) keptRevision = sealed.revision
        took
    }

    /* The app goes out of sight, and may be stopped there: what changed since is kept now. */
    suspend fun keepNow() = turn.withLock {
        val index = index ?: return@withLock
        if (index.progress().revision != keptRevision) runCatching { seal(index) }
    }
}
