package com.hushos.app.ui.photos

import android.content.ComponentCallbacks2
import android.content.Context
import android.content.res.Configuration
import android.graphics.ImageDecoder
import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import com.hushos.app.data.photos.PhotoAsks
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
 * system asks for memory. A photo's picture is fetched once its row is open (`Vault.liveItem`): the index is only a copy. On the
 * main thread.
 */
class PhotoPictures(private val scope: CoroutineScope, context: Context) {
    data class Key(val id: String, val version: String) {
        constructor(photo: Photo) : this(photo.id, photo.versionId)
    }
    /* One tile's picture. `none`: there is none of this file, so it has its mark. */
    class Slot {
        var picture by mutableStateOf<ImageBitmap?>(null)
            internal set
        var none by mutableStateOf(false)
            internal set
        internal val held get() = picture != null || none
    }
    private enum class Answer { NOT_YET, FAILED, NONE }

    var vault: () -> Vault? = { null }
    /* In the order they were last asked for. */
    private val slots = LinkedHashMap<Key, Slot>(64, 0.75f, true)
    private var limit = 60
    private val asks = PhotoAsks<Key>(32)
    private var shown: Set<Key> = emptySet()
    private var near: Set<Key> = emptySet()
    /* A tile's side in pixels. */
    private var side = 360
    private var timer: Job? = null
    /* Which session's pictures these are: an answer to an earlier one's counts for nothing. */
    private var life = 0

    init {
        context.registerComponentCallbacks(object : ComponentCallbacks2 {
            override fun onTrimMemory(level: Int) = keepOnlyShown()
            override fun onConfigurationChanged(now: Configuration) {}
            @Deprecated("Deprecated in Java") override fun onLowMemory() = keepOnlyShown()
        })
    }

    fun slot(photo: Photo): Slot = slots.getOrPut(Key(photo)) { Slot().also { it.none = !photo.thumbnail } }

    /* What is on the screen, and what is just beside it: in place of what was asked for before. */
    fun show(photos: List<Photo>, beside: List<Photo>, side: Int) {
        this.side = side
        limit = max(limit, 3 * photos.size)
        for (photo in beside) slot(photo)
        for (photo in photos) slot(photo)
        shown = photos.mapTo(HashSet(), ::Key)
        near = beside.mapTo(HashSet(), ::Key)
        drop()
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
        asks.forget()
        timer?.cancel()
    }

    /* Down to the limit, those asked for the longest ago first; never one on the screen or beside it. */
    private fun drop() {
        val all = slots.entries.iterator()
        while (slots.size > limit && all.hasNext()) all.next().key.let { if (it !in shown && it !in near) all.remove() }
    }

    /* The slots stay: a tile beside the screen holds its own. */
    private fun keepOnlyShown() { for ((key, slot) in slots) if (key !in shown) slot.picture = null }

    private fun begin() {
        val vault = vault() ?: return
        val now = SystemClock.elapsedRealtime()
        for (key in asks.begin(now) { slots[it]?.held == true }) {
            val began = life
            val (side, slot) = side to slots.getOrPut(key, ::Slot)
            scope.launch {
                val answer = withContext(Dispatchers.IO) { fetch(vault, key, side) }
                if (life != began || vault() !== vault) return@launch
                when (answer) {
                    is ImageBitmap -> { slot.picture = answer; asks.came(key) }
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

    private fun fetch(vault: Vault, key: Key, side: Int): Any = try {
        val space = vault.ownWorkspaceId
        val item = space?.let { vault.liveItem(key.id, it) }
        if (item == null || item.node.currentVersion?.id != key.version) Answer.NOT_YET
        else vault.thumbnail(key.id, space)?.let { decoded(it, side) } ?: Answer.NONE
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
