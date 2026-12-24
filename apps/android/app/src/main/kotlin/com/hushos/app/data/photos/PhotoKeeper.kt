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

/* All of the drive was looked at, and every value that can be read was: what isn't drawn now isn't there. */
val PhotoProgress.isWhole: Boolean get() = settled && toRead == 0u

/*
 * Keeps one space's photos in step with the tree, for Photos to draw from (docs/photos-design.md 4.2): the index this phone
 * kept, at once, and then the tree's word as it opens and changes. What a photo is, where it stands and what is drawn are the
 * core's (`PhotoIndex`); this says when. The iPhone's twin is PhotoKeeper.swift, the web's packages/drive/src/photos.ts.
 *
 * The index is only ever a copy: nothing is done with a photo on its word. The tree is asked a few hundred rows at a time, and
 * the values are opened the newest first.
 */
class PhotoKeeper internal constructor(private var space: String, private val vault: Vault, private val pace: Pace = Pace()) {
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
        /* Between two handfuls of the tree, before the first, and before each of values: a test's own. */
        val between: (() -> Unit)? = null, val listed: (() -> Unit)? = null, val asked: (() -> Unit)? = null,
    )

    @Volatile private var book: PhotoBook? = null
    /* What Photos draws from; null until the kept one was read, and between two lives of a drive. */
    val index: PhotoIndex? get() = book?.index
    internal val life: Int? get() = book?.life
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
    /* The whole tree is looked through again after this: what was asked wasn't answered to its end. */
    private var again: Job? = null
    private var broken = 0
    /* Values that couldn't be read back just now, passed over until `waitsUntil`: they are the newest, and would keep the rest waiting. */
    private val waiting = HashSet<String>()
    private var waitsUntil = 0L
    private var waits = 0
    /* All the index still asks for is among those. */
    private var stuck = false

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
            val changed = vault.takePhotoNews(book, this) ?: break
            stuck = false
            if (!takeIn(changed, book)) walkAgain(scope)
            val more = read(book, scope)
            tell(book.index, due = more)
            keep(book, scope, ended = !more)
            if (!more) break
        }
        if (walked && askedBackup?.let { now() - it >= pace.backup } != false) {
            askedBackup = now()
            // Another folder than was known: the vault says so as news of the whole tree.
            withContext(Dispatchers.IO) { vault.lookAtBackupFolders(book) }
        }
    }

    private suspend fun opened(): PhotoBook {
        book?.let { if (vault.isOpen(it)) return it }
        draw(null)
        walked = false
        askedBackup = null
        waiting.clear()
        stuck = false
        val begun = withContext(Dispatchers.IO) { vault.openPhotoIndex(space) }
        space = begun.space
        // As it was kept: nothing to keep until something changes.
        keptAt = now() - pace.keep
        toldAt = now()
        draw(begun)
        return begun
    }

    /* Whether all of it was taken in. The vault has let go of this news: what fails on the way is only known as everything. */
    private suspend fun takeIn(changed: PhotoNews.Changed, book: PhotoBook): Boolean = try {
        waiting.removeAll(changed.files.toSet())
        // A row on its way back in is heard of when it is there; a walk would drop its photo.
        if (changed.all) walk(book) else handOver(changed.files, book) != null
    } catch (error: Exception) {
        if (error !is CancellationException) vault.photos.news.everything()
        throw error
    }

    /* In a while, and later each time. */
    private fun walkAgain(scope: CoroutineScope) {
        again?.cancel()
        again = scope.launch {
            delay(pace.again shl min(broken++, 8))
            vault.photos.news.everything()
        }
    }

    /* The whole tree. It ends only if it could name all there is: what it didn't stays, and it is walked again. */
    private suspend fun walk(book: PhotoBook): Boolean {
        val ids = vault.photoFiles(book) ?: return false
        pace.listed?.invoke()
        book.index.walkBegins()
        if (handOver(ids, book) != true || !vault.photosStand(book)) return false
        book.index.walkEnds()
        walked = true
        again?.cancel()
        broken = 0
        return true
    }

    /* Whether each could be told of; null once the tree stopped answering. */
    private suspend fun handOver(ids: List<String>, book: PhotoBook): Boolean? {
        var all = true
        for (some in ids.chunked(pace.rows)) {
            coroutineContext.ensureActive()
            val found = vault.photoRows(some, book) ?: return null
            if (found.away) all = false
            each(found.rows, book.index::rows)
            each(found.gone, book.index::gone)
            tell(book.index, due = true)
            pace.between?.invoke()
        }
        return all
    }

    /* The next few values; whether there are more. */
    private fun read(book: PhotoBook, scope: CoroutineScope): Boolean {
        if (now() >= waitsUntil) waiting.clear()
        val due = book.index.due((pace.values + waiting.size).toUInt()).filter { it.id !in waiting }.take(pace.values)
        if (due.isEmpty()) {
            stuck = waiting.isNotEmpty()
            if (!stuck) waits = 0
            return false
        }
        pace.asked?.invoke()
        val found = vault.photoValues(due, book) ?: return false
        each(found.values, book.index::opened)
        each(found.gone, book.index::gone)
        if (found.left.isNotEmpty()) {
            if (waiting.isEmpty()) {
                val rest = pace.again shl min(waits++, 8)
                waitsUntil = now() + rest
                later(scope, rest + 1)
            }
            waiting.addAll(found.left)
        }
        return true
    }

    /* All of them, or one by one where the core refuses one (an id that is none): the rest never go without for it. */
    private fun <T> each(all: List<T>, take: (List<T>) -> Unit) {
        if (all.isEmpty() || runCatching { take(all) }.isSuccess) return
        for (one in all) runCatching { take(listOf(one)) }
    }

    private fun tell(index: PhotoIndex, due: Boolean) {
        if (due && now() - toldAt < pace.tell) return
        toldAt = now()
        // Nobody waits for what can't be read just now.
        said.value = index.progress().let { if (stuck) it.copy(toRead = 0u) else it }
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
