package com.hushos.app.data.transfers

import com.hushos.core.EntrySink
import com.hushos.core.FetchException
import com.hushos.core.RunControl

/*
 * An extracted file too large to hold, between the core and its upload (Extract.kt): the run's thread writes the entry
 * into it as the core inflates it (ZipArchiveSession.extractFileTo, a MiB at a time), and the upload's thread reads it a
 * chunk at a time as it seals and sends (Vault's Plain.Streamed). At most `capacity` bytes wait between them: the
 * writer waits for room, the reader for bytes, so the file is never held whole. iOS's EntryStream is its twin.
 *
 * Its size is the one the archive declared, which the upload's begin needs. Never more is taken; fewer, or a failure,
 * fails every read. The read that reaches the end waits for finish() too: the core hands over an entry's last bytes only
 * once it checked out (CRC, size), and the run calls finish() only once the core returned, so a damaged entry never
 * completes its upload. Read once, in order: an upload that would read it again from its start (sealed afresh) can't.
 */
class EntryStream(val size: Long, capacity: Int = 8 shl 20, private val control: RunControl? = null) : EntrySink {
    private val capacity = capacity.coerceAtLeast(1)
    private val lock = Object()
    private val pieces = ArrayDeque<ByteArray>()
    /* Where the first piece's unread bytes start. */
    private var head = 0
    private var buffered = 0L
    private var written = 0L
    private var taken = 0L
    private var finished = false
    private var failure: Throwable? = null
    private var gaveUp = false
    /* What the waiting read needs: the writer is never held back below it, whatever the capacity. */
    private var wanted = 0

    /* Whether its upload read any of it: one that did can't read it again. */
    val started: Boolean get() = synchronized(lock) { taken > 0 }

    /* Whether the writer gave it up (the entry was refused, the run stopped): the run says why, not the upload. */
    val abandoned: Boolean get() = synchronized(lock) { gaveUp }

    /* The core's side, on the run's thread: waits while `capacity` bytes wait for the upload. */
    override fun write(chunk: ByteArray) = synchronized(lock) {
        failure?.let { throw FetchException.Failed(it.message ?: "Cancelled.") }
        if (written + chunk.size > size) {
            failLocked(EntryStreamFailure.TooLong())
            throw FetchException.Failed(EntryStreamFailure.TooLong().message!!)
        }
        while (buffered > 0 && buffered + chunk.size > capacity && buffered >= wanted && failure == null) {
            lock.wait(500)
            if (control?.isEnded() == true) throw FetchException.Failed("Cancelled.")
        }
        failure?.let { throw FetchException.Failed(it.message ?: "Cancelled.") }
        if (chunk.isNotEmpty()) pieces.addLast(chunk)
        buffered += chunk.size
        written += chunk.size
        lock.notifyAll()
    }

    /* Every byte written and checked out: the last read may return. Fewer than declared fails it. */
    fun finish() = synchronized(lock) {
        if (failure != null || finished) return@synchronized
        if (written != size) {
            failLocked(EntryStreamFailure.TooShort())
            return@synchronized
        }
        finished = true
        lock.notifyAll()
    }

    /* Its upload ended: every wait ends, every later call fails. */
    fun fail(error: Throwable) = synchronized(lock) { failLocked(error) }

    /* The writer's side of fail: the entry was refused or the run stopped, which says so itself. */
    fun abandon(error: Throwable) = synchronized(lock) {
        if (failure == null) gaveUp = true
        failLocked(error)
    }

    /*
     * The upload's side: fills `into` from `offset`, which must be where the last read ended. Waits for the bytes (and,
     * for the read that reaches the end, for finish()); an interrupted thread fails the stream.
     */
    fun read(offset: Long, into: ByteArray): Unit = synchronized(lock) {
        while (true) {
            failure?.let { throw it as? Exception ?: RuntimeException(it) }
            // Past the end (suite 3's padding after the last chunk): nothing to read, once the end checked out.
            if (offset >= size && into.isEmpty()) {
                if (finished) return@synchronized
            } else {
                if (offset != taken) throw EntryStreamFailure.Again()
                if (buffered >= into.size && (offset + into.size < size || finished)) {
                    take(into)
                    return@synchronized
                }
            }
            wanted = into.size
            // A writer held back for room it can't get until this read takes more than is here.
            lock.notifyAll()
            try {
                lock.wait(500)
            } catch (interrupted: InterruptedException) {
                failLocked(interrupted)
                throw interrupted
            }
        }
    }

    private fun take(into: ByteArray) {
        var at = 0
        while (at < into.size) {
            val first = pieces.first()
            val count = minOf(first.size - head, into.size - at)
            System.arraycopy(first, head, into, at, count)
            at += count
            head += count
            if (head == first.size) {
                pieces.removeFirst()
                head = 0
            }
        }
        buffered -= into.size
        taken += into.size
        wanted = 0
        // Room for the writer.
        lock.notifyAll()
    }

    private fun failLocked(error: Throwable) {
        if (failure == null) failure = error
        pieces.clear()
        head = 0
        buffered = 0
        lock.notifyAll()
    }
}

/* Why a streamed entry's upload stops, in the person's words. */
sealed class EntryStreamFailure(message: String) : Exception(message) {
    /* The entry ran past or ended short of its declared size. */
    class TooLong : EntryStreamFailure(DAMAGED)
    class TooShort : EntryStreamFailure(DAMAGED)
    /* The upload would read it again: it was sealed afresh after its first bytes went. */
    class Again : EntryStreamFailure("This file was saved as it was read, so it can’t be started again. Try again.")

    private companion object {
        const val DAMAGED = "This archive is damaged, or isn’t something HushOS can read."
    }
}
