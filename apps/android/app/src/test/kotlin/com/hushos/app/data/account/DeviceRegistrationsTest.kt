package com.hushos.app.data.account

import com.hushos.app.data.drive.Shared
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Test
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/* A sign-in goes on while its device is registered (DeviceRegistrations). */
class DeviceRegistrationsTest {
    private val session = Shared.Session("https://registrations.test", "t", "3b241101-e2bb-4255-8caf-4136c566a962", "me@example.org")
    private val sent = Collections.synchronizedList(ArrayList<String>())

    /*
     * The key another device approved is the one registered, though a session check meets the same unregistered device before
     * the server answered; and what reads the outcome waits for it. Fails if a second key goes out beside the first (the
     * server keeps whichever comes first), or if the device list is read as if this phone had none.
     */
    @Test
    fun oneRegistrationIsOutForASessionAndItsReadersWait() {
        val answer = CountDownLatch(1)
        val signIn = DeviceRegistrations.begin(session) { answer.await(); sent.add("approved key") }
        val check = DeviceRegistrations.begin(session) { sent.add("another key") }
        // Another session's waits for nothing here.
        DeviceRegistrations.settled(session.copy(token = "u"))
        DeviceRegistrations.settled(null)
        assertEquals(emptyList<String>(), sent.toList())
        val list = thread { DeviceRegistrations.settled(session); sent.add("list") }
        answer.countDown()
        signIn.get(10, TimeUnit.SECONDS)
        check.get(10, TimeUnit.SECONDS)
        list.join(10_000)
        assertEquals(listOf("approved key", "list"), sent.toList())
    }

    /*
     * One that failed is no longer out: the next look at the session tries again, and its error is that caller's to hear.
     * Often, as the one that is over leaves the list a moment after its caller hears of it. Fails if the next try is handed
     * the failure of the last, or if the last one's leaving takes the next off the list while it is out.
     */
    @Test
    fun aFailedRegistrationIsTriedAgain() {
        repeat(3_000) { round ->
            val lost = DeviceRegistrations.begin(session) { throw IllegalStateException("lost") }
            assertEquals("lost", assertThrows(ExecutionException::class.java) { lost.get(10, TimeUnit.SECONDS) }.cause?.message)
            val answer = CountDownLatch(1)
            val again = DeviceRegistrations.begin(session) { answer.await(); sent.add("again") }
            Thread.yield()
            assertSame("round $round", again, DeviceRegistrations.begin(session) { sent.add("beside it") })
            answer.countDown()
            again.get(10, TimeUnit.SECONDS)
        }
        assertEquals(List(3_000) { "again" }, sent.toList())
    }
}
