package com.hushos.app.data.vault

import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/* What the system's own reader gets of a video for its small picture (VideoFrame.kt): it can't be stopped, and may ask long after anybody waits. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class VideoFrameReadTest {
    /* Fails if it reads on once the app is locked, or once nobody waits for the picture. */
    @Test
    fun nothingIsReadOnceItMayNotBe() {
        var (reads, locked) = 0 to false
        val video = Plain.Elsewhere(100, 0) {
            object : Plain.Reader {
                override fun read(offset: Long, into: ByteArray) { reads++ }
                override fun close() {}
            }
        }
        val read = VideoFrame.Read(video) { if (locked) throw SessionEnded() }
        val into = ByteArray(10)
        assertEquals(10 to 1, read.readAt(0, into, 0, 10) to reads)
        locked = true
        assertThrows(IOException::class.java) { read.readAt(10, into, 0, 10) }
        locked = false
        read.over = true
        assertThrows(IOException::class.java) { read.readAt(10, into, 0, 10) }
        assertEquals(1, reads)
    }
}
