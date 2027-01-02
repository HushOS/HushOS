package com.hushos.app.data.vault

import android.graphics.Bitmap
import android.media.MediaDataSource
import android.media.MediaMetadataRetriever
import com.hushos.app.data.transfers.rethrowIfCancelled
import java.io.File
import java.io.IOException
import java.util.concurrent.FutureTask
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/* The picture an upload takes of a video. */
internal object VideoFrame {
    private const val EDGE = 512
    /* What a video is waited for, as on the web: then it goes up without a picture. */
    private const val WAIT_SECONDS = 30L
    /* A file that stalls the system's reader holds its thread, its decoder and the file for as long as it likes. */
    private val readers = Semaphore(2)

    /*
     * The frame a second in, or halfway through a shorter one, as the web takes it: upright, 512 pixels on the long edge. Null
     * for a video this phone can't decode, or not in time: the system's reader can't be stopped, so it is left to end on a
     * thread of its own, and lets go of the file there. Until then it holds one of `readers`,
     * which the next video waits for within the same time.
     */
    fun of(file: File): Bitmap? = of { it.setDataSource(file.path) }

    /*
     * Of one that lies elsewhere (`Plain.Elsewhere`): only what the system's reader asks for is read, and nothing once `asking`
     * throws, nor after this has answered: that reader may go on for as long as it likes.
     */
    fun of(video: Plain, asking: () -> Unit): Bitmap? {
        val read = Read(video, asking)
        return try { of { it.setDataSource(read) } } finally { read.over = true }
    }

    class Read(private val video: Plain, private val asking: () -> Unit) : MediaDataSource() {
        private val reader = video.open()
        @Volatile var over = false
        override fun getSize() = video.size
        @Synchronized override fun readAt(position: Long, buffer: ByteArray, offset: Int, size: Int): Int {
            val some = minOf(size.toLong(), video.size - position).toInt()
            if (some <= 0) return if (size == 0) 0 else -1
            if (over) throw IOException("Nobody waits for it any more.")
            try { asking() } catch (error: Exception) { throw IOException(error) }
            ByteArray(some).also { reader.read(position, it) }.copyInto(buffer, offset)
            return some
        }
        @Synchronized override fun close() = reader.close()
    }

    private fun of(open: (MediaMetadataRetriever) -> Unit): Bitmap? {
        val frame = FutureTask {
            MediaMetadataRetriever().use { video ->
                open(video)
                val length = video.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
                video.getScaledFrameAtTime(minOf(1_000L, length / 2) * 1_000, MediaMetadataRetriever.OPTION_CLOSEST, EDGE, EDGE)
                    // Cut off before that: the first one it has.
                    ?: video.getScaledFrameAtTime(0, MediaMetadataRetriever.OPTION_CLOSEST_SYNC, EDGE, EDGE)
            }
        }
        val end = System.nanoTime() + TimeUnit.SECONDS.toNanos(WAIT_SECONDS)
        return try {
            if (!readers.tryAcquire(WAIT_SECONDS, TimeUnit.SECONDS)) return null
            try {
                thread(name = "video-frame", isDaemon = true) { try { frame.run() } finally { readers.release() } }
            } catch (error: Throwable) {
                // No thread was made, so none lets go of it.
                readers.release()
                throw error
            }
            frame.get(end - System.nanoTime(), TimeUnit.NANOSECONDS)
        } catch (error: Exception) { error.rethrowIfCancelled(); null }
    }
}
