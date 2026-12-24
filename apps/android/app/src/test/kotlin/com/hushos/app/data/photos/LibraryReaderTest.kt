package com.hushos.app.data.photos

import com.hushos.app.data.vault.SourceChanged
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FilterInputStream
import java.io.InputStream
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

/* Reading a photo from anywhere in it (LibraryReader), whatever kind of stream the library hands over: a file, or a pipe from another app. */
class LibraryReaderTest {
    private val bytes = ByteArray(5_000) { (it * 7 + it / 256).toByte() }

    private class Library(val stream: () -> InputStream) : PhotoLibrary {
        var opened = 0
        override val era = ""
        override val source = ""
        override val exact = true
        override fun whole() = true
        override fun mark(photo: PhotoRef) = null
        override fun open(photo: PhotoRef) = stream().also { opened++ }
    }

    /* Skips nothing, and hands over a few bytes at a time. */
    private class Pipe(from: InputStream) : FilterInputStream(from) {
        override fun skip(n: Long) = 0L
        override fun read(into: ByteArray, at: Int, length: Int) = super.read(into, at, minOf(length, 100))
    }

    /* Fails if other bytes are handed over than lie there, or if the file is opened again to go forward: each time costs all that lies before. */
    @Test
    fun itReadsWhereItIsAsked() {
        val file = File.createTempFile("video", null).apply { writeBytes(bytes); deleteOnExit() }
        for (stream in listOf<() -> InputStream>({ file.inputStream() }, { Pipe(ByteArrayInputStream(bytes)) })) {
            val library = Library(stream)
            LibraryReader(library, PhotoRef("1"), 5_000).use { reader ->
                fun at(offset: Int, length: Int) = assertArrayEquals("$offset", bytes.copyOfRange(offset, offset + length), ByteArray(length).also { reader.read(offset.toLong(), it) })
                at(3_000, 700)
                at(3_700, 100)
                at(4_900, 100)
                assertEquals(1, library.opened)
                at(0, 5_000)
                at(20, 30)
                assertEquals(3, library.opened)
            }
        }
    }

    /* The video is shorter by now. Fails if what lies behind its end is taken for zeros, or for a phone that can't read it now: it would be tried for ever. */
    @Test
    fun aShorterFileHasChanged() {
        val file = File.createTempFile("video", null).apply { writeBytes(bytes); deleteOnExit() }
        for (stream in listOf<() -> InputStream>({ file.inputStream() }, { Pipe(ByteArrayInputStream(bytes)) })) for (offset in listOf(4_990L, 9_000L)) {
            LibraryReader(Library(stream), PhotoRef("1"), 9_100).use { assertThrows(SourceChanged::class.java) { it.read(offset, ByteArray(100)) } }
        }
    }

    /* It goes on behind the end it was found to have. Fails if its last bytes are handed over all the same: a beginning would pass for the whole. */
    @Test
    fun aLongerFileHasChanged() {
        val file = File.createTempFile("video", null).apply { writeBytes(bytes); deleteOnExit() }
        for (stream in listOf<() -> InputStream>({ file.inputStream() }, { Pipe(ByteArrayInputStream(bytes)) })) {
            LibraryReader(Library(stream), PhotoRef("1"), 4_999).use {
                it.read(4_800, ByteArray(100))
                assertThrows(SourceChanged::class.java) { it.read(4_900, ByteArray(99)) }
            }
        }
    }
}
