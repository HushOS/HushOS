package com.hushos.app.data.photos

import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.vault.SessionEnded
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

    @Volatile private var book: PhotoBook? = null
    /* What Photos draws from; null until the kept one was read, and between two lives of a drive. */
    val index: PhotoIndex? get() = book?.index
    private val said = MutableStateFlow<PhotoProgress?>(null)
    val progress: StateFlow<PhotoProgress?> get() = said

    private val news = Channel<Unit>(Channel.CONFLATED)
    private var work: Job? = null
    @Volatile private var stopped = false
    /* One write to the disk at a time: the work's, or `keepNow`'s, which waits for nothing else of it. */
    private val writing = Mutex()

    /* A whole tree was handed over: the backup folders are asked for after it, never ahead of the photos. */
    private var walked = false
    @Volatile private var keptAt = 0L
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
            for (one in news) delay(step(this@launch) ?: break)
        }
    }

    /* For good: the vault begins another. */
    internal fun stop() {
        stopped = true
        work?.cancel()
        news.close()
        draw(null)
    }

    private fun draw(book: PhotoBook?) = synchronized(this) {
        this.book = if (stopped) null else book
        said.value = this.book?.index?.progress()
    }

    /* How long until it may hear of something again; null once it is over. */
    private suspend fun step(scope: CoroutineScope): Long? = try {
        catchUp(scope)
        failed = 0
        pace.tell
    } catch (stopped: CancellationException) {
        throw stopped
    } catch (_: SessionEnded) {
        null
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
        val book = opened()
        // Where the tree isn't whole and open, it is heard of once it is.
        while (true) {
            coroutineContext.ensureActive()
            val changed = vault.takePhotoNews(book.life) ?: break
            if (changed.all) walk(book) else handOver(changed.files, book)
            val more = read(book)
            tell(book.index, due = more)
            keep(book, scope, ended = !more)
            if (!more) break
        }
        if (walked && askedBackup?.let { now() - it >= pace.backup } != false) {
            askedBackup = now()
            // Another folder than was known: the vault says so as news of the whole tree.
            withContext(Dispatchers.IO) { vault.lookAtBackupFolders() }
        }
    }

    private suspend fun opened(): PhotoBook {
        book?.let { if (vault.photoLife == it.life) return it }
        draw(null)
        walked = false
        val begun = withContext(Dispatchers.IO) { vault.openPhotoIndex(space) }
        // As it was kept: nothing to keep until something changes.
        keptAt = now() - pace.keep
        toldAt = now()
        draw(begun)
        return begun
    }

    /* The whole tree. Broken off, it hasn't ended: what it didn't name yet stays, and the vault says so once it can go on. */
    private suspend fun walk(book: PhotoBook) {
        val ids = vault.photoFiles(book.life) ?: return
        book.index.walkBegins()
        if (!handOver(ids, book)) return
        book.index.walkEnds()
        walked = true
    }

    private suspend fun handOver(ids: List<String>, book: PhotoBook): Boolean {
        for (some in ids.chunked(pace.rows)) {
            coroutineContext.ensureActive()
            val found = vault.photoRows(some, book.life) ?: return false
            each(found.rows, book.index::rows)
            each(found.gone, book.index::gone)
            tell(book.index, due = true)
            pace.between?.invoke()
        }
        return true
    }

    /* The next few values; whether there are more. */
    private fun read(book: PhotoBook): Boolean {
        val due = book.index.due(pace.values.toUInt())
        if (due.isEmpty()) return false
        val found = vault.photoValues(due, book.life) ?: return false
        each(found.values, book.index::opened)
        each(found.gone, book.index::gone)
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

    private suspend fun keep(book: PhotoBook, scope: CoroutineScope, ended: Boolean) {
        // Its time first: the revision is told by going through all of them, and this is asked after every handful.
        val left = (pace.keep shl min(refused, 4)) - (now() - keptAt)
        if (left > 0 && !ended || book.index.progress().revision == book.kept) return
        if (left > 0) return later(scope, left)
        val took = save(book)
        refused = if (took) 0 else refused + 1
        if (!took) later(scope, pace.keep shl min(refused, 4))
    }

    /* As it is now, also in the middle of a walk: what was read before that ended counts too. */
    private suspend fun save(book: PhotoBook): Boolean = writing.withLock {
        withContext(Dispatchers.IO) {
            val sealed = book.index.seal()
            if (sealed.revision == book.kept) return@withContext true
            vault.keepPhotoIndex(book, sealed.bytes).also { took ->
                keptAt = now()
                if (took) book.kept = sealed.revision
            }
        }
    }

    /* The app goes out of sight, and may be stopped there: what changed since is kept now, whatever the work is at. */
    suspend fun keepNow() { book?.let { save(it) } }
}
