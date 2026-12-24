package com.hushos.app.ui.photos

import android.content.Context
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.hushos.app.data.photos.PhotoKeeper
import com.hushos.app.data.photos.PhotoPlaces
import com.hushos.app.data.photos.PhotoZones
import com.hushos.app.data.photos.closePhotos
import com.hushos.app.data.photos.keepPhotos
import com.hushos.app.data.photos.keptPhotos
import com.hushos.app.data.photos.photoKeeper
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
import java.time.ZoneId

/* The photos as they are drawn: in order, as they were when it was asked for. `settled`: all of the drive was looked at by then. */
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

    fun ids(first: Int, count: Int): List<String> = timeline.ids(first.toUInt(), count.toUInt())
    fun indexOf(id: String): Int? = timeline.indexOf(id)?.toInt()

    companion object {
        private const val PAGE = 120

        fun of(index: PhotoIndex, zone: ZoneId, looked: Boolean): PhotosNow {
            val settled = looked || index.progress().settled
            val timeline = photoTimeline(listOf(PhotoSpace(index, ownOnly = false)), PhotoZones.of(zone))
            return PhotosNow(settled, timeline, timeline.months())
        }
    }
}

/*
 * This account's photos as the app holds them: the keeper of their index while the server has Photos switched on, what the page
 * draws and where it stands. One vault's at a time; a session's end takes them with it. On the main thread.
 */
class PhotosHolder(private val context: Context, private val scope: CoroutineScope) {
    enum class Shows { PHOTOS, READING, NONE, FAILED }

    private val prefs get() = context.getSharedPreferences("photos", Context.MODE_PRIVATE)
    /*
     * Whether Photos has its tab. As this server said last, until it says it again: the tabs don't jump at every start. It is
     * the server's setting and nothing of the account's.
     */
    var on by mutableStateOf(prefs.getBoolean("on", false))
        private set
    var keeper by mutableStateOf<PhotoKeeper?>(null)
        private set
    /* What is known now, and what the page draws: the newer waits while somebody looks (`PhotoGrid`). */
    var now by mutableStateOf<PhotosNow?>(null)
        private set
    var drawn by mutableStateOf<PhotosNow?>(null)
    /* Where the page stands, over another tab and a turned phone too. */
    var list by mutableStateOf(LazyListState())
        private set
    /* The index all of the drive was once looked at for. It isn't settled while that is done again, but an empty page stays one. */
    private var looked: PhotoIndex? = null
    /* Where everything stood when it was last drawn, and what that was. */
    internal var stood: Pair<PhotosNow, PhotoPlaces>? = null
    /* The drive couldn't be read when it was last asked, so more may be missing than what waits its turn. */
    var unanswered by mutableStateOf(false)
    val pictures = PhotoPictures(scope, context)
    private var of: Vault? = null
    private var hearing: Job? = null
    /* The index what is drawn comes from. */
    private var from: PhotoIndex? = null
    /* Followed again while the server was still asked: another time then, if it doesn't answer. */
    private var again = false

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
        list = LazyListState()
        pictures.leave()
    }

    private fun say(now: Boolean) {
        if (on == now) return
        on = now
        prefs.edit().putBoolean("on", now).apply()
    }

    /* Another session, or none: nothing of the last one's photos stays. */
    fun leave(vault: Vault?) {
        of = null
        hear(null)
        turnTo(null)
        unanswered = false
        vault?.closePhotos()
    }

    /* What there is now, in order, for the page while it is on the screen. */
    suspend fun draw(keeper: PhotoKeeper, zone: ZoneId) {
        val index = keeper.index ?: return
        if (this.keeper !== keeper) return
        turnTo(index)
        val next = withContext(Dispatchers.Default) { PhotosNow.of(index, zone, looked === index) }
        if (from !== index) return
        now = next
        if (next.settled) looked = index
    }

    /* The app leaves the screen, and may be stopped there. */
    fun keepNow(vault: Vault?) { vault?.photoKeeper?.let { scope.launch { it.keepNow() } } }
}
