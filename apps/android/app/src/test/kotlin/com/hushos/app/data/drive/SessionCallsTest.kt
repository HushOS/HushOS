package com.hushos.app.data.drive

import com.hushos.app.data.drive.cutoff.Handler
import com.hushos.app.data.families.GroupsApi
import com.hushos.app.data.families.GroupsApiError
import com.hushos.app.data.vault.SessionEnded
import com.hushos.core.ByteRange
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

class SessionCallsTest {
    private val before = System.getProperty(PACKAGES)

    @Before
    fun handle() { System.setProperty(PACKAGES, "com.hushos.app.data.drive") }

    @After
    fun put() { if (before == null) System.clearProperty(PACKAGES) else System.setProperty(PACKAGES, before) }

    private fun session(path: String = "") = Shared.Session("cutoff://hushos$path", "token", "user", "maya@example.org")

    /*
     * A session ends while a read, a range of a file, a part going up and a family's question are out, and their connections answer
     * the cut with a RuntimeException. Fails if one comes through: nothing catches it, and the app would close at the sign-out.
     */
    @Test
    fun aRequestCutOffWithItsSessionEndsAsTheSessionDoes() {
        val api = DriveApi(session())
        val groups = GroupsApi(session(), api.calls)
        val threads = Executors.newCachedThreadPool()
        val out = listOf<() -> Any>({ api.get("/workspace") }, { api.range("cutoff://store/part", ByteRange(0uL, 9uL)) },
            { api.putPart("cutoff://store/part", ByteArray(3)) }, { groups.listGroups() })
            .map { ask -> threads.submit<Throwable?> { runCatching(ask).exceptionOrNull() } }
        assertTrue(Handler.asked.tryAcquire(out.size, 10, TimeUnit.SECONDS))
        api.calls.end()
        val said = out.map { it.get(10, TimeUnit.SECONDS) }
        threads.shutdown()
        assertTrue("$said", said.take(3).all { it is SessionEnded })
        assertEquals("no answer", 0, (said.last() as GroupsApiError).status)
    }

    /* With the session open the same exception is a fault of the app's. Fails if it is taken for the network, and tried again for ever. */
    @Test
    fun aFaultWhileTheSessionIsOpenStaysOne() {
        val api = DriveApi(session("/fault"))
        for (ask in listOf<() -> Any>({ api.get("/workspace") }, { api.range("cutoff://store/fault", ByteRange(0uL, 9uL)) },
            { api.putPart("cutoff://store/fault", ByteArray(3)) }, { GroupsApi(session("/fault"), api.calls).listGroups() })) {
            assertThrows(IllegalStateException::class.java) { ask() }
        }
        Handler.asked.drainPermits()
    }

    private companion object { const val PACKAGES = "java.protocol.handler.pkgs" }
}
