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

    @Before fun load() = AppUpdate.load(RuntimeEnvironment.getApplication())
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
        AppUpdate.heard(here.origin, refusal.second)
        for ((next, stays) in listOf(refusal to true, (503 to """{"message":"Unavailable"}""") to true, (401 to "<html>Sign in to the Wi-Fi</html>") to true,
            (401 to """{"message":"Unauthorized"}""") to true,
            (200 to "<html></html>") to true, served to false)) {
            answer = next
            AppUpdate.ask(here.origin)
            assertEquals("$next", stays, AppUpdate.owed(here.origin))
            assertEquals(null, cookie)
        }
        answer = refusal
        AppUpdate.heard(here.origin, refusal.second)
        assertTrue(AppUpdate.owed(here.origin))
        answer = 401 to served.second.replace("forbidden", "signed-out")
        AppUpdate.ask(here.origin)
        assertFalse("the families' code for it", AppUpdate.owed(here.origin))
        answer = refusal
        AppUpdate.heard(here.origin, refusal.second)
        here.stop(0)
        AppUpdate.ask(here.origin)
        assertTrue("no answer", AppUpdate.owed(here.origin))
    }

    /* Fails if the updated app opens on the screen that asks for the update, or a restart forgets that one is owed. */
    @Test
    fun aRestartKeepsItAndTheUpdatedAppOwesNothing() {
        val app = RuntimeEnvironment.getApplication()
        val here = server().origin
        AppUpdate.heard(here, refusal.second)
        AppUpdate.load(app)
        assertTrue(AppUpdate.owed(here))
        app.getSharedPreferences("app-update", android.content.Context.MODE_PRIVATE).edit().putString(here, "android/0.0.1").commit()
        assertFalse(AppUpdate.owed(here))
    }
}
