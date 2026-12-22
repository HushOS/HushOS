package com.hushos.app.data.account

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.freshMirror
import com.hushos.core.deviceRemember
import com.sun.net.httpserver.HttpServer
import java.io.File
import java.net.InetSocketAddress
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import androidx.work.testing.WorkManagerTestInitHelper
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

/*
 * What this phone holds of an account is gone when the person has signed out, whatever the server does: it is told behind
 * that, and its answer finds nothing it can touch.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SignOutTest {
    private val drive = FakeDrive()
    private val app get() = RuntimeEnvironment.getApplication()
    private val kept get() = File(app.filesDir, "offline/node-a/version-1/Tax return.pdf")

    /* The server a sign-out tells: it says what it was sent and what the phone still held then, and answers when let. */
    private class Told(val path: String, val cookie: String?, val held: List<String>)
    private val told = LinkedBlockingQueue<Told>()
    private val answers = CountDownLatch(1)
    private val answered = CountDownLatch(1)
    @Volatile private var drops = false
    private val pool = Executors.newCachedThreadPool()
    private val desk = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
        executor = pool
        createContext("/") { exchange ->
            told.add(Told(exchange.requestURI.path, exchange.requestHeaders.getFirst("Cookie"), held()))
            answers.await(30, TimeUnit.SECONDS)
            if (!drops) { exchange.sendResponseHeaders(200, 2); exchange.responseBody.write("{}".toByteArray()) }
            exchange.close()
            answered.countDown()
        }
        start()
    }
    private lateinit var alice: Shared.Session

    @Before
    fun aliceIsSignedIn() {
        WorkManagerTestInitHelper.initializeTestWorkManager(app)
        FamilyFixture.signIn(drive, "sign-out-test")
        freshMirror()
        Shared.writeSession(app, Shared.session(app)!!.copy(origin = "http://127.0.0.1:${desk.address.port}"))
        alice = Shared.session(app)!!
        AccountStore.of(app).claim(alice.userId)
        Shared.writeDeviceIdentity(app, Shared.DeviceIdentity(alice.userId, "hash", UUID.randomUUID().toString(), ByteArray(32)))
        kept.apply { parentFile!!.mkdirs(); writeText("decrypted") }
        assertEquals(listOf("session", "account key", "device key", "owner", "files"), held())
    }

    @After
    fun close() {
        answers.countDown()
        desk.stop(0)
        pool.shutdownNow()
        drive.close()
    }

    private fun held(): List<String> = listOfNotNull(
        "session".takeIf { Shared.session(app) != null }, "account key".takeIf { Shared.device(app) != null }, "device key".takeIf { Shared.deviceIdentity(app) != null },
        "owner".takeIf { AccountStore.of(app).owner() != null }, "files".takeIf { kept.exists() },
    )

    /* Bob signs in, as a sign-in stores it. */
    private fun bobSignsIn(): Shared.Session {
        val bob = alice.copy(token = "bobs", userId = UUID.randomUUID().toString(), email = "bob@example.org")
        SessionGuard.storing {
            AccountStore.of(app).claim(bob.userId)
            Shared.writeSession(app, bob)
            Shared.writeDevice(app, deviceRemember(bob.userId, ByteArray(32) { 7 }, 1uL, 1uL, UUID.randomUUID().toString()))
        }
        kept.apply { parentFile!!.mkdirs(); writeText("bob's") }
        return Shared.session(app)!!
    }

    /* The person's sign-out, which may not wait for the server's answer (held until the test lets it go). */
    private fun signOut(shown: Shared.Session?): Boolean? {
        var cleared: Boolean? = null
        val leaving = thread { cleared = Auth.signOut(app, shown) }
        leaving.join(10_000)
        assertFalse("the sign-out waits for the server", leaving.isAlive)
        return cleared
    }

    private fun signsOutBeforeTheServerAnswers(drops: Boolean) {
        this.drops = drops
        assertEquals(true, signOut(alice))
        assertEquals("nothing of the account stays", emptyList<String>(), held())
        val asked = told.poll(10, TimeUnit.SECONDS)
        assertNotNull("the server is told", asked)
        assertEquals("/api/auth/logout" to "hushos-session=${alice.token}", asked!!.path to asked.cookie)
        assertEquals("asked with the account still on the phone", emptyList<String>(), asked.held)

        val bob = bobSignsIn()
        val his = held()
        answers.countDown()
        assertTrue(answered.await(10, TimeUnit.SECONDS))
        Thread.sleep(500)
        assertEquals("the late answer ended the next session", bob, Shared.session(app))
        assertEquals("the late answer took what the next session stored", his, held())
        // A connection lost with no answer is tried once more by the JDK itself.
        if (!drops) assertEquals("told once", 0, told.size)
    }

    /*
     * The server hangs. The phone is cleared all the same, before it is asked; Bob signs in, and then it answers. Fails if the
     * session, a key or a file is still here while the server is asked, or if the answer clears what Bob's sign-in stored.
     */
    @Test
    fun aServerThatHangsKeepsNothingHereAndItsAnswerTouchesNothing() = signsOutBeforeTheServerAnswers(drops = false)

    /* The same, the connection lost instead of answered. */
    @Test
    fun aRequestThatFailsLateTouchesNothing() = signsOutBeforeTheServerAnswers(drops = true)

    /*
     * Bob signed in from a file picker while Alice's drive was still on screen; her sign-out there ends her session alone.
     * Fails if it clears what the phone holds now, or sends the server Bob's token.
     */
    @Test
    fun aSessionStoredByAPickerSinceIsLeftAlone() {
        val bob = bobSignsIn()
        assertEquals(false, signOut(alice))
        assertEquals(bob, Shared.session(app))
        assertEquals(listOf("session", "account key", "owner", "files"), held())
        assertEquals("hushos-session=${alice.token}", told.poll(10, TimeUnit.SECONDS)?.cookie)
    }

    /* A picker's sign-in waits for the server when the person signs out in the app. Fails if the sign-out waits with it. */
    @Test
    fun aSignInWaitingForTheServerDoesNotHoldASignOut() {
        val waiting = CountDownLatch(1)
        val signIn = thread { SessionGuard.signingIn { waiting.countDown(); answers.await(30, TimeUnit.SECONDS) } }
        assertTrue(waiting.await(5, TimeUnit.SECONDS))
        assertEquals(true, signOut(alice))
        assertEquals(emptyList<String>(), held())
        answers.countDown()
        signIn.join(5_000)
    }

    /*
     * A password change is with the server when the person signs out: its answer brings the account's key, which isn't kept.
     * It is while the account is still here, its session ended by the change. Fails if the key comes back after a sign-out,
     * lands beside the next account's, or is lost where it belongs.
     */
    @Test
    fun aKeyThatArrivesAfterTheSignOutIsNotKept() {
        val key = deviceRemember(alice.userId, ByteArray(32) { 9 }, 1uL, 2uL, UUID.randomUUID().toString())
        Shared.clearSession(app)
        Auth.rememberDevice(app, alice, key)
        assertEquals("kept while the account is here", 2uL, Shared.device(app)?.bundle?.credentialVersion)

        assertEquals(true, signOut(alice))
        Auth.rememberDevice(app, alice, key)
        assertNull("the account's key is back", Shared.device(app))
        val bob = bobSignsIn()
        Auth.rememberDevice(app, alice, key)
        assertEquals(bob.userId, Shared.device(app)?.bundle?.userId)
    }
}
