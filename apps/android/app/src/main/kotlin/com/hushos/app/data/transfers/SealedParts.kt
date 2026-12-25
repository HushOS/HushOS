package com.hushos.app.data.transfers

import com.hushos.core.ByteRange
import com.hushos.core.ContentLayout
import com.hushos.core.FetchException
import com.hushos.core.LocalSource
import com.hushos.core.ObjectSource
import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.util.BitSet
import java.util.concurrent.CancellationException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/*
 * An object at the store read in any order, each part fetched once: what came is kept as it came, sealed, in a file without a
 * name, which the system takes back with this, or with the app however it ended. The core opens and checks a part each
 * time it is read (VersionReader.overFile): nothing here can tell a right one from a wrong one.
 *
 * What is asked for goes first. While `ahead`, the rest follows, one part at a time, on from the part asked for last. The file's
 * own last part is followed by the padding behind it, here or in the background once this is closed (`source.drainLater`), so
 * the store never sees where the file ends.
 */
class SealedParts(folder: File, private val layout: ContentLayout, plaintext: Long, private val source: ObjectSource) : LocalSource, Closeable {
    private val size = layout.ciphertextSize.toLong()
    private val partBytes = (layout.chunkBytes + layout.tagBytes).toLong()
    private val count = ((size + partBytes - 1) / partBytes).toInt()
    /* The last part with something of the file in it. */
    private val end = ((plaintext + layout.chunkBytes.toLong() - 1) / layout.chunkBytes.toLong()).toInt().coerceIn(1, count) - 1

    private val lock = Any()
    private val here = BitSet(count)
    private val going = HashMap<Int, CompletableFuture<Unit>>()
    /* Who waits for which part, the latest last. */
    private val asked = ArrayList<Pair<Int, CompletableFuture<Unit>>>()
    private var last = 0
    private var paddingOwed = false
    private var over = false
    private val file: RandomAccessFile
    private val workers: ExecutorService = Executors.newFixedThreadPool(AT_ONCE) { Thread(it, "sealed-parts").apply { isDaemon = true } }

    /* Whether the rest is fetched too. Off, what is under way still comes. */
    var ahead = false
        set(value) = synchronized(lock) { field = value; next() }

    init {
        folder.mkdirs()
        val path = File.createTempFile("parts", null, folder)
        // Open, and gone from the folder: its room comes back when it closes.
        file = try { RandomAccessFile(path, "rw") } finally { path.delete() }
        folder.delete()
    }

    override fun size(): ULong = size.toULong()

    override fun readAt(offset: ULong, length: ULong): ByteArray {
        val from = offset.toLong()
        val bytes = ByteArray(length.toInt())
        if (bytes.isEmpty()) return bytes
        for (part in (from / partBytes).toInt()..((from + bytes.size - 1) / partBytes).toInt()) await(part)
        try {
            synchronized(file) { file.seek(from); file.readFully(bytes) }
        } catch (_: IOException) {
            throw FetchException.Failed(ArchiveWords.VIDEO_UNREADABLE)
        }
        return bytes
    }

    private fun await(part: Int) {
        val comes = synchronized(lock) {
            if (over) throw FetchException.Failed(ArchiveWords.VIDEO_UNREADABLE)
            last = part
            if (part >= end) paddingOwed = true
            if (here[part]) { next(); return }
            going[part] ?: CompletableFuture<Unit>().also { asked.add(part to it); next() }
        }
        try {
            comes.get()
        } catch (stopped: InterruptedException) {
            // The player went elsewhere: what is under way still comes, what hasn't begun doesn't.
            synchronized(lock) { asked.removeAll { it.second === comes } }
            Thread.currentThread().interrupt()
            throw FetchException.Failed(ArchiveWords.VIDEO_UNREADABLE)
        } catch (failed: ExecutionException) {
            throw failed.cause as? FetchException ?: FetchException.Failed(ArchiveWords.VIDEO_UNREADABLE)
        } catch (_: CancellationException) {
            throw FetchException.Failed(ArchiveWords.VIDEO_UNREADABLE)
        }
    }

    /* Under the lock. */
    private fun next() {
        while (!over && going.size < AT_ONCE) {
            val (part, comes) = asked.removeLastOrNull() ?: follows()?.let { it to CompletableFuture<Unit>() } ?: return
            if (here[part]) { comes.complete(Unit); continue }
            going[part]?.let { first -> first.whenComplete { _, failed -> if (failed == null) comes.complete(Unit) else comes.completeExceptionally(failed) }; continue }
            going[part] = comes
            workers.execute { fetch(part, comes) }
        }
    }

    /* The next one of the rest, only while nothing else is under way. */
    private fun follows(): Int? {
        if (!ahead || going.isNotEmpty()) return null
        val first = if (paddingOwed) here.nextClearBit(end + 1).takeIf { it < count } else null
        return first ?: here.nextClearBit(last).takeIf { it < count } ?: here.nextClearBit(0).takeIf { it < count }
    }

    private fun range(part: Int): ByteRange = ByteRange((part * partBytes).toULong(), (minOf(size, (part + 1) * partBytes) - 1).toULong())

    private fun fetch(part: Int, comes: CompletableFuture<Unit>) {
        val failed = try {
            val range = range(part)
            val bytes = source.fetch(range, false)
            if (bytes.size.toLong() != (range.end - range.start).toLong() + 1) throw FetchException.Failed(ArchiveWords.VIDEO_UNREADABLE)
            synchronized(file) { file.seek(range.start.toLong()); file.write(bytes) }
            null
        } catch (error: Throwable) {
            error
        }
        synchronized(lock) {
            going.remove(part)
            // One that failed is asked for again by whoever needs it, and the rest waits until something comes.
            if (failed == null) { here.set(part); next() } else if (asked.isNotEmpty()) next()
        }
        if (failed == null) comes.complete(Unit) else comes.completeExceptionally(failed)
    }

    /* Whoever closes this ends `source`'s requests too. */
    override fun close() {
        val left = synchronized(lock) {
            if (over) return
            over = true
            asked.forEach { it.second.cancel(false) }
            asked.clear()
            going.values.forEach { it.cancel(false) }
            if (paddingOwed) (end + 1 until count).filterNot(here::get).map(::range) else emptyList()
        }
        workers.shutdown()
        synchronized(file) { file.close() }
        if (left.isNotEmpty()) source.drainLater(left)
    }

    private companion object { const val AT_ONCE = 2 }
}
