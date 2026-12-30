package com.hushos.app.data.platform

import com.hushos.app.data.drive.DriveApi
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.families.GroupsApi
import com.sun.net.httpserver.HttpServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.net.InetSocketAddress

/* What raises "Update HushOS" over the whole app, and what takes it back. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class AppUpdateTest {
    private val refusal = 426 to """{"message":"Update HushOS to keep using it.","code":"unsupported"}"""
    private val served = 401 to """{"message":"Words a server may change any day.","code":"forbidden"}"""

    @Volatile private var answer: Pair<Int, String> = refusal
    /* What a request without a session is answered with, where that differs. */
    @Volatile private var signedOut: Pair<Int, String>? = null
    @Volatile private var cookie: String? = null
    private val servers = ArrayList<HttpServer>()

    private fun server(): HttpServer = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
        createContext("/") { exchange ->
            cookie = exchange.requestHeaders.getFirst("Cookie")
            exchange.requestBody.readBytes()
            val (status, body) = signedOut?.takeIf { cookie == null } ?: answer
            exchange.sendResponseHeaders(status, body.toByteArray().size.toLong())
            exchange.responseBody.use { it.write(body.toByteArray()) }
        }
        start()
        servers.add(this)
    }
    private val HttpServer.origin get() = "http://127.0.0.1:${address.port}"
    private fun session(origin: String) = Shared.Session(origin = origin, token = "t", userId = java.util.UUID.randomUUID().toString())

    @Before
    fun load() {
        val app = RuntimeEnvironment.getApplication()
        // No keystore here: the preferences the session is in, unencrypted.
        Shared::class.java.getDeclaredField("opened").apply { isAccessible = true }.set(null, app.getSharedPreferences("app-update-test", android.content.Context.MODE_PRIVATE))
        AppUpdate.load(app)
    }
    @After fun close() = servers.forEach { it.stop(0) }

    /*
     * Fails if the drive's refusal, or a family read's, leaves the person at screens that can't load, or if one server's says
     * anything about another. A family's write, or something in front of the server, never takes the app away.
     */
    @Test
    fun onlyTheServersOwnRefusalOfTheVersionRaisesIt() {
        val (drive, family, write, proxy) = List(4) { server().origin }
        runCatching { DriveApi(session(drive)).workspaceJson() }
        runCatching { GroupsApi(session(family)).listGroups() }
        runCatching { GroupsApi(session(write)).acceptInvitation("A".repeat(43)) }
        answer = 426 to "<html>Upgrade required</html>"
        runCatching { DriveApi(session(proxy)).workspaceJson() }
        assertEquals(listOf(true, true, false, false), listOf(drive, family, write, proxy).map(AppUpdate::owed))
    }

    /*
     * One thing this version can't do (restoring a version sealed with an old key), refused with the same status and code. Fails
     * if that shuts the person out of the whole app while the server still serves it, or while nobody says so.
     */
    @Test
    fun oneThingRefusedTakesOnlyThatAway() {
        answer = 426 to """{"message":"Update HushOS to restore this version.","code":"unsupported"}"""
        for (said in listOf(served, 503 to """{"message":"Unavailable"}""", 426 to "<html>Upgrade required</html>")) {
            signedOut = said
            val here = server().origin
            val refused = runCatching { DriveApi(session(here)).restoreVersion("v", "w") }.exceptionOrNull()
            assertEquals(426, (refused as com.hushos.app.data.drive.ApiError).status)
            assertFalse("$said", AppUpdate.owed(here))
        }
    }

    /*
     * Asked again: only an answer the server gives to a version it serves ends it. Fails if no network, a server in trouble or a
     * hotel's sign-in page brings back screens that can't load, or if the app stays shut once the server answers. The session
     * never goes along, so no answer can end it.
     */
    @Test
    fun itStaysUntilTheServerAnswersThisVersion() {
        val here = server()
        AppUpdate.heard(here.origin, "unsupported")
        for ((next, stays) in listOf(refusal to true, (503 to """{"message":"Unavailable"}""") to true, (401 to "<html>Sign in to the Wi-Fi</html>") to true,
            (401 to """{"message":"Unauthorized"}""") to true,
            (200 to "<html></html>") to true, served to false)) {
            answer = next
            AppUpdate.ask(here.origin)
            assertEquals("$next", stays, AppUpdate.owed(here.origin))
            assertEquals(null, cookie)
        }
        answer = refusal
        AppUpdate.heard(here.origin, "unsupported")
        assertTrue(AppUpdate.owed(here.origin))
        answer = 401 to served.second.replace("forbidden", "signed-out")
        AppUpdate.ask(here.origin)
        assertFalse("the families' code for it", AppUpdate.owed(here.origin))
        answer = refusal
        AppUpdate.heard(here.origin, "unsupported")
        here.stop(0)
        AppUpdate.ask(here.origin)
        assertTrue("no answer", AppUpdate.owed(here.origin))
    }

    /*
     * The app starts with an update owed and asks again: a file kept here opens for another app only once the server serves this version,
     * by the answer to that question alone. Fails if the no is known to the screens only.
     */
    @Test
    fun theAnswerToWhetherItIsServedCountsForTheFilesHere() {
        val app = RuntimeEnvironment.getApplication()
        val (here, there) = List(2) { server().origin }
        val session = session(here)
        Shared.writeSession(app, session)
        com.hushos.app.data.drive.StandingNoes.load(app)
        com.hushos.app.data.drive.StandingNoes.clear()
        fun stands() = com.hushos.app.data.drive.StandingNoes.of(session).stands(setOf("any"))
        for (origin in listOf(here, there)) AppUpdate.heard(origin, "unsupported")
        AppUpdate.ask(there)
        assertFalse("another server's", stands())
        answer = 503 to """{"message":"Unavailable"}"""
        AppUpdate.ask(here)
        assertFalse("no answer", stands())
        answer = refusal
        AppUpdate.ask(here)
        assertTrue(stands())
        answer = served
        AppUpdate.ask(here)
        assertFalse(stands())
    }

    /* Fails if the updated app opens on the screen that asks for the update, or a restart forgets that one is owed. */
    @Test
    fun aRestartKeepsItAndTheUpdatedAppOwesNothing() {
        val app = RuntimeEnvironment.getApplication()
        val here = server().origin
        AppUpdate.heard(here, "unsupported")
        AppUpdate.load(app)
        assertTrue(AppUpdate.owed(here))
        Shared.writeUpdatesOwed(app, mapOf(here to "android/0.0.1"))
        AppUpdate.load(app)
        assertFalse(AppUpdate.owed(here))
        AppUpdate.ask(here)
        assertEquals("what was said of the last version is kept", emptyMap<String, String>(), Shared.updatesOwed(app))
    }

    /*
     * A file is read while the server starts to refuse this version, and its answer to the second question never ends. Fails if
     * that holds a run the person stopped, or is read for as long as it comes.
     */
    @Test
    fun theSecondQuestionEndsWithTheRunAndAtALimit() {
        for ((stopped, piece, pause) in listOf(Triple(true, 1, 20L), Triple(false, 8 * 1024, 0L))) {
            val endless = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
                executor = java.util.concurrent.Executors.newCachedThreadPool { Thread(it).apply { isDaemon = true } }
                createContext("/") { exchange ->
                    if (exchange.requestURI.path.endsWith("/url")) {
                        exchange.sendResponseHeaders(refusal.first, refusal.second.toByteArray().size.toLong())
                        exchange.responseBody.use { it.write(refusal.second.toByteArray()) }
                    } else {
                        exchange.sendResponseHeaders(426, 0)
                        runCatching { while (true) { exchange.responseBody.write(ByteArray(piece) { ' '.code.toByte() }); exchange.responseBody.flush(); Thread.sleep(pause) } }
                    }
                }
                start()
                servers.add(this)
            }
            var asked = 0
            val guard: Guard = { call, request ->
                if (++asked == 2 && stopped) kotlin.concurrent.thread { Thread.sleep(200); call.cut() }
                request()
            }
            var refused: Throwable? = null
            val run = kotlin.concurrent.thread(isDaemon = true) { refused = runCatching { DriveApi(session(endless.origin)).versionUrl("v", "w", guard) }.exceptionOrNull() }
            run.join(15_000)
            assertFalse("still asking, stopped: $stopped", run.isAlive)
            assertEquals(426, (refused as com.hushos.app.data.drive.ApiError).status)
            assertFalse(AppUpdate.owed(endless.origin))
        }
    }
}
