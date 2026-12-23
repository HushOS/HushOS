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
    private fun signOut(shown: Shared.Session?): Auth.SignedOut? {
        var cleared: Auth.SignedOut? = null
        val leaving = thread { cleared = Auth.signOut(app, shown) }
        leaving.join(10_000)
        assertFalse("the sign-out waits for the server", leaving.isAlive)
        return cleared
    }

    /* A stored session opens the drive, for the app and for whoever else asks, only on a phone that is its account's or nobody's. */
    @Test
    fun aSessionOpensNothingBesideAnotherAccountsFiles() {
        val owner = File(app.filesDir, "account-owner")
        fun opens() = Shared.session(app) != null || com.hushos.app.data.vault.Vault.fromShared(app) != null
        assertTrue(opens())
        owner.writeText(UUID.randomUUID().toString())
        assertFalse(opens())
        owner.writeText(alice.userId)
        assertTrue(owner.setReadable(false))
        try { assertFalse(opens()) } finally { owner.setReadable(true) }
        assertEquals(alice.token, Shared.session(app)?.token)
        assertTrue(owner.delete() && opens())
        assertTrue(kept.exists())
    }

    private fun signsOutBeforeTheServerAnswers(drops: Boolean) {
        this.drops = drops
        assertEquals(Auth.SignedOut.WIPED, signOut(alice))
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
        assertEquals(Auth.SignedOut.REPLACED, signOut(alice))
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
        assertEquals(Auth.SignedOut.WIPED, signOut(alice))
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

        assertEquals(Auth.SignedOut.WIPED, signOut(alice))
        Auth.rememberDevice(app, alice, key)
        assertNull("the account's key is back", Shared.device(app))
        val bob = bobSignsIn()
        Auth.rememberDevice(app, alice, key)
        assertEquals(bob.userId, Shared.device(app)?.bundle?.userId)
    }

    /* The phone after the account a change was asked under left it: signed out, someone else's, or signed in again as the same person. */
    private fun leavings(): Map<String, () -> Unit> = mapOf(
        "signed out" to { signOut(alice); told.poll(10, TimeUnit.SECONDS) },
        "someone else" to { bobSignsIn() },
        "the same person again" to { aliceAgain() },
    )
    private fun aliceAgain() = SessionGuard.storing { Shared.writeSession(app, alice.copy(token = "alice-again")) }
    private val step get() = PendingSignIn(alice.origin, "alice@example.org",
        com.hushos.core.StepChallenge("step", listOf(com.hushos.core.StepMethod.TOTP), "2026-12-22T10:05:00.000Z", null, null, false, false), ByteArray(64))

    /*
     * The sign-ins the app makes by itself after a password change or a rotation, each of their requests: none goes out once
     * the account left the phone, as the finish would end a newer session on this device and prove itself with its key. The
     * person's own go out. Fails if a request reaches the server.
     */
    @Test
    fun theAppsOwnSignInSendsNothingOnceItsSessionIsNotThePhones() {
        answers.countDown()
        val own = SignInBy.change(alice)
        val requests = mapOf<String, (SignInBy) -> Unit>(
            "/api/auth/login/start" to { Auth.startSignIn(app, alice.origin, "alice@example.org", "a password here", it) },
            "/api/auth/login/finish" to { Auth.finishHalf(app, alice.origin, "alice@example.org", "{}", "attempt", "request", ByteArray(64), it) },
            "/api/auth/login/two-step" to { Auth.answerStep(app, step, com.hushos.core.StepProof.Totp("123456"), it) },
        )
        for ((path, send) in requests) {
            // The server's empty answer is no sign-in: what matters is that it was asked.
            assertTrue(runCatching { send(own) }.isFailure)
            assertEquals("the account is here", path, told.poll(10, TimeUnit.SECONDS)?.path)
        }
        for ((left, leave) in leavings()) {
            aliceIsBack()
            leave()
            for ((path, send) in requests) {
                val refused = runCatching { send(own) }.exceptionOrNull()
                assertTrue("$left, $path: $refused", refused is SignedOutMeanwhile)
                assertEquals("$left, $path was sent", null, told.poll(200, TimeUnit.MILLISECONDS)?.path)
                runCatching { send(SignInBy.Person) }
                assertEquals("$left, the person's", path, told.poll(10, TimeUnit.SECONDS)?.path)
            }
        }
    }

    /* The same between a long password's two tries: the second is a request of its own. */
    @Test
    fun theAppsOwnSignInMakesNoSecondTryOnceItsSessionIsNotThePhones() {
        val real = TypedPassword.finishLogin
        TypedPassword.finishLogin = { _, _, _ -> null }
        try {
            ScriptedServer { _, _, nth ->
                aliceAgain()
                ScriptedServer.ok(org.json.JSONObject().put("attemptToken", "attempt $nth").put("loginResponse", "$nth"))
            }.use { server ->
                val refused = runCatching { Auth.startSignIn(app, server.origin, "alice@example.org", "w".repeat(200), SignInBy.change(alice)) }.exceptionOrNull()
                assertTrue("$refused", refused is SignedOutMeanwhile)
                assertEquals(1, server.sent("/api/auth/login/start").size)
            }
        } finally { TypedPassword.finishLogin = real }
    }

    private fun aliceIsBack() = SessionGuard.storing {
        AccountStore.of(app).claim(alice.userId)
        Shared.writeSession(app, alice)
        alice = Shared.session(app)!!
    }

    /* The session a sign-in's last answer hands over. */
    private fun handedOver(attached: Boolean) = Auth.RawReply(200, "", org.json.JSONObject()
        .put("user", org.json.JSONObject().put("id", alice.userId).put("email", "alice@example.org").put("name", "Alice"))
        .put("envelope", org.json.JSONObject()).put("device", org.json.JSONObject().put("id", "d").put("registered", true).put("attached", attached)), "handed-over", null)

    /*
     * The account left while the last answer was on its way. The session it hands over is not stored, and is ended; but for one
     * on the very device a stored session is on, whose end would remove that device. Fails if it takes the phone, stays signed
     * in at the server, or takes the newer session's device with it.
     */
    @Test
    fun aSessionHandedOverAfterTheAccountLeftIsEndedAndNotStored() {
        answers.countDown()
        val own = SignInBy.change(alice)
        for ((left, leave) in leavings()) for (attached in listOf(false, true)) {
            aliceIsBack()
            leave()
            val now = Shared.session(app)
            assertTrue(left, runCatching { Auth.openSession(app, alice.origin, "alice@example.org", ByteArray(64), handedOver(attached), own) }.exceptionOrNull() is SignedOutMeanwhile)
            assertEquals(left, now, Shared.session(app))
            assertEquals("$left, attached $attached", "hushos-session=handed-over".takeIf { !attached || now == null }, told.poll(if (attached && now != null) 300 else 10_000, TimeUnit.MILLISECONDS)?.cookie)
        }
    }

    /* The phone's store refusing to write: what it holds is read again at the next start. */
    private class Refusing(private val real: android.content.SharedPreferences) : android.content.SharedPreferences by real {
        override fun edit(): android.content.SharedPreferences.Editor = object : android.content.SharedPreferences.Editor by real.edit() {
            override fun remove(key: String?) = this
            override fun commit() = false
        }
    }
    private fun store() = Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }

    /*
     * The disk refuses the sign-out's write. The files go, nobody is signed in for anything that asks, the sign-out doesn't
     * pass for done, nobody signs in over it, and the next start finishes it. Fails if the session is found again meanwhile
     * (by the app, the Files provider, a job), or if the refusal is said to nobody.
     */
    @Test
    fun aStoreThatRefusesLeavesNobodySignedInAndIsTriedAgain() {
        val real = store().get(null) as android.content.SharedPreferences
        answers.countDown()
        store().set(null, Refusing(real))
        assertEquals(Auth.SignedOut.OWED, signOut(alice))
        assertTrue("the test's store lost the session", real.contains("session"))
        assertEquals("found again", emptyList<String>(), held())
        assertFalse("passes for done", Auth.finishSignOut(app))
        assertEquals("hushos-session=${alice.token}", told.poll(10, TimeUnit.SECONDS)?.cookie)
        val refused = runCatching { Auth.openSession(app, alice.origin, "alice@example.org", ByteArray(64), handedOver(false), SignInBy.Person) }.exceptionOrNull()
        assertEquals("signed in over it", Auth.STILL_LEAVING, refused?.message)
        assertEquals("hushos-session=handed-over", told.poll(10, TimeUnit.SECONDS)?.cookie)

        store().set(null, real)
        assertTrue(Auth.finishSignOut(app))
        assertFalse("still on disk", real.contains("session") || real.contains("device") || real.contains("device-identity"))
        assertFalse(AccountStore.leaving(app))
        bobSignsIn()
        assertEquals("bobs", Shared.session(app)?.token)
    }

    /*
     * The app is stopped while the sign-out waits for WorkManager (up to five seconds). Fails if nothing on the phone says yet
     * that the account is leaving: the next start would open her drive again.
     */
    @Test
    fun aSignOutIsRecordedBeforeItWaitsForTheQueue() {
        val queue = CountDownLatch(1)
        WorkManagerTestInitHelper.initializeTestWorkManager(app, androidx.work.Configuration.Builder()
            .setTaskExecutor { work -> pool.execute { queue.await(30, TimeUnit.SECONDS); work.run() } }.build(),
            WorkManagerTestInitHelper.ExecutorsMode.PRESERVE_EXECUTORS)
        val leaving = thread { Auth.signOut(app, alice) }
        val soon = System.nanoTime() + TimeUnit.SECONDS.toNanos(3)
        while (!AccountStore.leaving(app) && System.nanoTime() < soon) Thread.sleep(10)
        assertTrue("stopped now, she is signed in at the next start", AccountStore.leaving(app))
        assertTrue("the test's queue didn't hold the sign-out", leaving.isAlive && kept.exists())
        queue.countDown()
        leaving.join(10_000)
        assertEquals(emptyList<String>(), held())
    }

    /*
     * Alice's drive is still on screen after Bob signed in from a file picker and queued uploads. Her sign-out stops hers alone.
     * Fails if Bob's stop too, or hers go on.
     */
    @Test
    fun onlyTheLeavingAccountsWorkStops() {
        fun queue(session: Shared.Session) = androidx.work.OneTimeWorkRequestBuilder<com.hushos.app.data.UploadWorker>().setInitialDelay(1, TimeUnit.HOURS)
            .addTag(com.hushos.app.data.TransferQueue.TAG).addTag(com.hushos.app.data.TransferQueue.accountTag(session)).build()
        val work = androidx.work.WorkManager.getInstance(app)
        val bob = bobSignsIn()
        val (hers, his) = queue(alice) to queue(bob)
        work.enqueue(listOf(hers, his)).result.get()
        assertEquals(Auth.SignedOut.REPLACED, signOut(alice))
        assertEquals(androidx.work.WorkInfo.State.CANCELLED, work.getWorkInfoById(hers.id).get()?.state)
        assertEquals(androidx.work.WorkInfo.State.ENQUEUED, work.getWorkInfoById(his.id).get()?.state)
    }
}
