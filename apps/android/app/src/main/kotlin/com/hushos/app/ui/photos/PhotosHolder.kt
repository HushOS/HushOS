package com.hushos.app.ui.photos

import android.content.Context
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.hushos.app.data.photos.PhotoKeeper
import com.hushos.app.data.photos.PhotoPlaces
import com.hushos.app.data.photos.PhotoSize
import com.hushos.app.data.photos.PhotoZones
import com.hushos.app.data.photos.closePhotos
import com.hushos.app.data.photos.isWhole
import com.hushos.app.data.photos.keepPhotos
import com.hushos.app.data.photos.keptPhotos
import com.hushos.app.data.photos.photoKeeper
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.Vault
import com.hushos.core.Photo
import com.hushos.core.PhotoIndex
import com.hushos.core.PhotoMonth
import com.hushos.core.PhotoSpace
import com.hushos.core.PhotoTimeline
import com.hushos.core.photoTimeline
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.time.ZoneId

/* The photos as they are drawn: in order, as they were when it was asked for. `settled`: all of the drive was looked at by then, and read. */
class PhotosNow(val settled: Boolean, private val timeline: PhotoTimeline, val months: List<PhotoMonth>) {
    val count = timeline.count().toInt()
    /* As they were asked for, a page at a time; about ten screens. */
    private val pages = object : LinkedHashMap<Int, List<Photo>>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: Map.Entry<Int, List<Photo>>) = size > 8
    }

    fun photo(at: Int): Photo? {
        if (at !in 0 until count) return null
        val page = at / PAGE
        return pages.getOrPut(page) { timeline.photos((page * PAGE).toUInt(), PAGE.toUInt()) }.getOrNull(at % PAGE)
    }

    fun photos(first: Int, count: Int): List<Photo> = timeline.photos(first.toUInt(), count.toUInt())
    fun ids(first: Int, count: Int): List<String> = timeline.ids(first.toUInt(), count.toUInt())
    fun indexOf(id: String): Int? = timeline.indexOf(id)?.toInt()

    companion object {
        private const val PAGE = 120

        fun of(index: PhotoIndex, zone: ZoneId, settled: Boolean): PhotosNow {
            val timeline = photoTimeline(listOf(PhotoSpace(index, ownOnly = false)), PhotoZones.of(zone))
            return PhotosNow(settled, timeline, timeline.months())
        }
    }
}

/*
 * This account's photos as the app holds them: the keeper of their index while the server has Photos switched on, what the page
 * draws and where it stands. One vault's at a time; a session's end takes them with it. On the main thread.
 */
class PhotosHolder(
    private val context: Context,
    private val scope: CoroutineScope,
    /* Tests: a drawing that takes its time. */
    private val order: (PhotoIndex, ZoneId, Boolean) -> PhotosNow = { index, zone, settled -> PhotosNow.of(index, zone, settled) },
) {
    enum class Shows { PHOTOS, READING, NONE, FAILED }

    private val prefs get() = context.getSharedPreferences("photos", Context.MODE_PRIVATE)
    /*
     * Whether Photos has its tab. As this server said last, until it says it again: the tabs don't jump at every start. It is
     * the server's setting and nothing of the account's, so a sign-out leaves it: the last server that had it on.
     */
    var on by mutableStateOf(false)
        private set
    private var server: String? = null
    var keeper by mutableStateOf<PhotoKeeper?>(null)
        private set
    /* What is known now, and what the page draws: the newer waits while somebody looks (`PhotoGrid`). */
    var now by mutableStateOf<PhotosNow?>(null)
        private set
    var drawn by mutableStateOf<PhotosNow?>(null)
    /* One after the other, so the last chosen is the one that stays. */
    private val writing = Dispatchers.IO.limitedParallelism(1)
    /* How many stand in a row, everybody's alike; it goes with the account. */
    var size by mutableStateOf(PhotoSize.kept(context.filesDir))
        private set
    /* Where the page stands, over another tab and a turned phone too. */
    var list by mutableStateOf(LazyListState())
        private set
    /* The index all of the drive was once looked at for. It isn't settled while that is done again, but an empty page stays one. */
    private var looked: PhotoIndex? = null
    /* Where everything stood when it was last drawn, and what that was. */
    internal var stood: Pair<PhotosNow, PhotoPlaces>? = null
    /* The photo that was opened last: the page keeps it where it is, at the very top too, until it is scrolled. */
    var opened: String? = null
    /* The drive couldn't be read when it was last asked, so more may be missing than what waits its turn. */
    var unanswered by mutableStateOf(false)
    val pictures = PhotoPictures(scope)
    private var of: Vault? = null
    private var hearing: Job? = null
    /* The index what is drawn comes from. */
    private var from: PhotoIndex? = null
    /* Followed again while the server was still asked: another time then, if it doesn't answer. */
    private var again = false
    private var drawing: Job? = null
    private var asked: Pair<PhotoKeeper, ZoneId>? = null

    /* None, not read yet, and couldn't be read are three things: nobody is told they have no photos before all of them were looked at. */
    val shows: Shows
        get() = when {
            (now?.count ?: 0) > 0 -> Shows.PHOTOS
            now?.settled == true -> Shows.NONE
            unanswered -> Shows.FAILED
            else -> Shows.READING
        }

    /* As soon as the vault's drive is open, and whenever the server was reached: asks it once, and again after a time it didn't answer. */
    fun follow(vault: Vault) {
        if (of === vault) { again = true; return }
        of = vault
        again = false
        scope.launch {
            // As this phone kept them, before the server is asked: that may take as long as it likes.
            withContext(Dispatchers.IO) { try { vault.keptPhotos(scope) } catch (error: Exception) { error.rethrowIfCancelled() } }
            if (of === vault) vault.photoKeeper?.let { hear(it); say(true) }
            val answered = withContext(Dispatchers.IO) {
                try {
                    vault.keepPhotos(scope)
                    true
                } catch (error: Exception) {
                    error.rethrowIfCancelled()
                    false
                }
            }
            // Left while it asked.
            if (of !== vault) return@launch vault.closePhotos()
            hear(vault.photoKeeper)
            if (answered || keeper != null) say(keeper != null)
            if (!answered) {
                of = null
                if (again) follow(vault)
            }
        }
    }

    private fun hear(next: PhotoKeeper?) {
        if (keeper === next) return
        hearing?.cancel()
        keeper = next
        hearing = next?.let { scope.launch { it.progress.collect { _ -> turnTo(it.index) } } }
    }

    /* Another index, or none: the drive was refused, or is another one, and none of the last one's photos is drawn any more. */
    private fun turnTo(index: PhotoIndex?) {
        if (from === index) return
        from = index
        now = null
        drawn = null
        looked = null
        stood = null
        opened = null
        list = LazyListState()
        pictures.leave()
    }

    private fun say(now: Boolean) {
        on = now
        val last = prefs.getString("server", null)
        if (now != (last == server)) prefs.edit().putString("server", server.takeIf { now }).apply()
    }

    /* A session's vault begins: of this server. */
    fun isOf(server: String) {
        this.server = server
        on = prefs.getString("server", null) == server
    }

    /* Another session, or none: nothing of the last one's photos stays. */
    fun leave(vault: Vault?) {
        of = null
        hear(null)
        turnTo(null)
        size = PhotoSize.kept(context.filesDir)
        unanswered = false
        vault?.closePhotos()
    }

    fun show(next: PhotoSize) {
        if (next == size) return
        size = next
        val account = pictures.vault()?.ledgerGeneration ?: return
        scope.launch(writing) { runCatching { Reservations.whileAccount(account) { File(context.filesDir, PhotoSize.FILE).writeText(next.name) } } }
    }

    /*
     * What there is now, in order, for the page while it is on the screen: again at every change, one drawing at a time. The
     * changes of a first look through a large drive come faster than a slow phone draws it, so a drawing under way is finished
     * and shown, never begun anew, and then the newest is drawn once.
     */
    suspend fun draw(keeper: PhotoKeeper, zone: ZoneId) {
        asked = keeper to zone
        val under = drawing?.takeIf { it.isActive } ?: scope.launch {
            while (true) {
                val (of, by) = asked ?: break
                asked = null
                drawOnce(of, by)
            }
        }.also { drawing = it }
        under.join()
    }

    private suspend fun drawOnce(keeper: PhotoKeeper, zone: ZoneId) {
        val index = keeper.index ?: return
        if (this.keeper !== keeper) return
        turnTo(index)
        // As it was said before the drawing: that has it all.
        val settled = looked === index || keeper.progress.value?.isWhole == true
        val next = withContext(Dispatchers.Default) { order(index, zone, settled) }
        if (from !== index) return
        now = next
        if (next.settled) looked = index
    }

    /* The app leaves the screen, and may be stopped there. */
    fun keepNow(vault: Vault?) { vault?.photoKeeper?.let { scope.launch { it.keepNow() } } }
}
