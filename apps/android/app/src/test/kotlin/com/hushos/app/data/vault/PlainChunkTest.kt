package com.hushos.app.data.vault

import com.hushos.app.data.transfers.EntryStream
import com.hushos.app.data.transfers.EntryStreamFailure
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * A streamed file's chunks as its upload reads them (Plain.chunk): the chunk with none of the file's bytes, an empty
 * file's only one included, still asks the stream, so the upload goes on only once the end checked out. An empty
 * stream abandoned or never finished is never sealed and sent as an empty file.
 */
class PlainChunkTest {
    private fun chunkOf(stream: EntryStream, offset: Long, length: Int): ByteArray {
        val plain = Plain.Streamed(stream, 0)
        return plain.open().use { reader -> plain.chunk(reader, offset, length) }
    }

    @Test
    fun anEmptyStreamItsWriterGaveUpFailsItsOnlyChunk() {
        val stream = EntryStream(0)
        stream.abandon(EntryStreamFailure.TooShort())
        assertThrows(EntryStreamFailure.TooShort::class.java) { chunkOf(stream, 0, 0) }
    }

    @Test
    fun anEmptyStreamsOnlyChunkWaitsForItsEndToCheckOut() {
        val stream = EntryStream(0)
        val read = CountDownLatch(1)
        val got = AtomicReference<ByteArray?>(null)
        val reader = thread {
            got.set(chunkOf(stream, 0, 0))
            read.countDown()
        }
        // Nothing to read, but the producer hasn't said the entry checked out: the chunk isn't sealed yet.
        assertFalse(read.await(700, TimeUnit.MILLISECONDS))
        stream.finish()
        assertTrue(read.await(5, TimeUnit.SECONDS))
        reader.join()
        assertEquals(0, got.get()!!.size)
    }

    @Test
    fun aFinishedStreamsBytesAndThePaddingPastItsEndReadAsBefore() {
        val stream = EntryStream(4)
        stream.write(byteArrayOf(1, 2, 3, 4))
        stream.finish()
        assertArrayEquals(byteArrayOf(1, 2, 3, 4), chunkOf(stream, 0, 4))
        // A chunk wholly past the end (suite 3's padding): nothing to read, and the end already checked out.
        assertEquals(0, chunkOf(stream, 8L shl 20, 0).size)
    }
}
