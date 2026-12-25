package com.hushos.app.ui.photos

import android.graphics.ImageDecoder
import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import com.hushos.app.data.photos.PhotoAsks
import com.hushos.app.data.photos.PhotoRowNow
import com.hushos.app.data.photos.photo
import com.hushos.app.data.transfers.rethrowIfCancelled
import com.hushos.app.data.vault.Vault
import com.hushos.core.Photo
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.nio.ByteBuffer
import kotlin.math.max
import kotlin.math.min

/*
 * The small pictures the timeline shows, decoded: about three screens of them at the most, and those on the screen alone once the
 * system asks for memory. A photo's picture is fetched once its row is open (`Vault.photo`): the index is only a copy. On the
 * main thread.
 */
class PhotoPictures(private val scope: CoroutineScope) {
    data class Key(val id: String, val version: String) {
        constructor(photo: Photo) : this(photo.id, photo.versionId)
    }
    /* One tile's picture. `none`: there is none of this file, so it has its mark. */
    class Slot {
        var picture by mutableStateOf<ImageBitmap?>(null)
            internal set
        var none by mutableStateOf(false)
            internal set
        /* The tile's side its picture was made for: a much larger one needs another, and shows this one until it comes. */
        internal var side = 0
        internal fun fits(now: Int) = none || (picture != null && side * 1.3f >= now)
    }
    private enum class Answer { NOT_YET, FAILED, NONE, AWAY }

    var vault: () -> Vault? = { null }
    /* In the order they were last asked for. */
    private val slots = LinkedHashMap<Key, Slot>(64, 0.75f, true)
    private var limit = 60
    private val asks = PhotoAsks<Key>(32)
    private var shown: Set<Key> = emptySet()
    private var near: Set<Key> = emptySet()
    /* What the page asked for last: under an open photo its tiles still hold these slots, and are drawn from them after it. */
    private var page: Set<Key> = emptySet()
    private var pageSide = 360
    /* A tile's side in pixels. */
    private var side = 360
    private var timer: Job? = null
    /* Which session's pictures these are: an answer to an earlier one's counts for nothing. */
    private var life = 0

    fun slot(photo: Photo): Slot = slots.getOrPut(Key(photo)) { Slot().also { it.none = !photo.thumbnail } }

    /* What is on the screen, and what is just beside it: in place of what was asked for before. */
    fun show(photos: List<Photo>, beside: List<Photo>, side: Int? = null, fetching: Boolean = true) {
        // The row's stand in for the open photo until it is there: never the smallest tiles' own.
        this.side = side ?: max(this.side, 360)
        // The row's own beside the page's, which stay.
        limit = if (side == null) max(60, 3 * photos.size) + page.size else max(24, 3 * photos.size)
        for (photo in beside) slot(photo)
        for (photo in photos) slot(photo)
        shown = photos.mapTo(HashSet(), ::Key)
        near = beside.mapTo(HashSet(), ::Key)
        if (side != null) { page = shown + near; pageSide = side }
        drop()
        asks.fetching = fetching
        asks.want((photos.asSequence() + beside.asSequence()).filter { it.thumbnail }.map(::Key).toList())
        begin()
    }

    /* The page isn't on the screen: nothing more is fetched for it. */
    fun hide() {
        shown = emptySet()
        near = emptySet()
        asks.want(emptyList())
        timer?.cancel()
    }

    /* The network is back. */
    fun again() {
        asks.again()
        begin()
    }

    fun leave() {
        life += 1
        slots.clear()
        shown = emptySet()
        page = emptySet()
        asks.forget()
        timer?.cancel()
    }

    /* Down to the limit, those asked for the longest ago first; never one on the screen or beside it, nor the page's own. */
    private fun drop() {
        val all = slots.entries.iterator()
        while (slots.size > limit && all.hasNext()) all.next().key.let { if (it !in shown && it !in near && it !in page) all.remove() }
        // The row makes some of the page's larger: of those it went past, only the last stay so.
        val larger = slots.entries.filter { (key, slot) -> slot.picture != null && slot.side > pageSide && key in page && key !in shown && key !in near }
        for ((_, slot) in larger.dropLast(30)) slot.picture = null
    }

    /* The phone is short of memory. The slots stay: a tile beside the screen holds its own. */
    fun keepOnlyShown() { for ((key, slot) in slots) if (key !in shown) slot.picture = null }

    private fun begin() {
        val vault = vault() ?: return
        val now = SystemClock.elapsedRealtime()
        for (key in asks.begin(now) { slots[it]?.fits(side) == true }) {
            val began = life
            val (side, slot) = side to slots.getOrPut(key, ::Slot)
            val here = !asks.fetching
            scope.launch {
                val answer = withContext(Dispatchers.IO) { fetch(vault, key, side, here) }
                if (life != began || vault() !== vault) return@launch
                when (answer) {
                    is ImageBitmap -> { slot.picture = answer; slot.side = side; asks.came(key) }
                    Answer.AWAY -> asks.isAway(key)
                    Answer.NONE -> { slot.none = true; asks.came(key) }
                    Answer.NOT_YET -> asks.notYet(key, SystemClock.elapsedRealtime())
                    else -> asks.failed(key, SystemClock.elapsedRealtime())
                }
                begin()
            }
        }
        timer?.cancel()
        val due = asks.due ?: return
        timer = scope.launch {
            delay(max(1, due - SystemClock.elapsedRealtime()))
            begin()
        }
    }

    /* `here`: only what is kept on this phone. */
    private fun fetch(vault: Vault, key: Key, side: Int, here: Boolean): Any = try {
        val row = vault.photo(key.id, key.version)
        when {
            row !is PhotoRowNow.There -> Answer.NOT_YET
            here -> vault.keptThumbnail(row.item)?.let { decoded(it, side) } ?: Answer.AWAY
            else -> vault.thumbnail(row.item)?.let { decoded(it, side) } ?: Answer.NONE
        }
    } catch (error: Exception) {
        error.rethrowIfCancelled()
        Answer.FAILED
    }

    /* No larger than its tile, whose middle it fills with its shorter side; null for bytes that are no picture. */
    private fun decoded(bytes: ByteArray, side: Int): ImageBitmap? = try {
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))) { decoder, info, _ ->
            val shorter = min(info.size.width, info.size.height)
            if (shorter > side) decoder.setTargetSize(max(1, info.size.width * side / shorter), max(1, info.size.height * side / shorter))
        }.asImageBitmap()
    } catch (_: ImageDecoder.DecodeException) {
        null
    }
}
