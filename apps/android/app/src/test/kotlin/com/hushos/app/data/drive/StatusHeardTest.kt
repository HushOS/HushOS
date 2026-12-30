package com.hushos.app.data.drive

import com.hushos.app.data.account.Auth
import com.hushos.app.data.families.FamilySync
import com.hushos.app.data.families.GroupsApi
import com.hushos.app.data.platform.pushRequest
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

/*
 * What the server answers a request of the session with counts from its status on, whichever way it was asked and whatever becomes of
 * the body; and a refusal is over once the route's own reader made something of the answer. Against a server that says what it is told.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class StatusHeardTest {
    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    private val held = CopyOnWriteArrayList<Socket>()
    @Volatile private var status = 200
    /* Null: the status and the head come, and the body never does. */
    @Volatile private var body: String? = null
    private val ws = UUID.randomUUID().toString()
    private val group = UUID.randomUUID().toString()

    init {
        thread(isDaemon = true) { while (true) { val socket = try { server.accept() } catch (_: java.io.IOException) { break }; thread(isDaemon = true) { runCatching { answer(socket) } } } }
    }

    private fun answer(socket: Socket) {
        val input = socket.getInputStream().buffered()
        fun line(): String = buildString { while (true) { val next = input.read(); if (next == -1 || next == '\n'.code) break; if (next != '\r'.code) append(next.toChar()) } }
        var length = 0
        while (true) { val head = line(); if (head.isEmpty()) break; if (head.startsWith("Content-Length:", ignoreCase = true)) length = head.substringAfter(':').trim().toInt() }
        repeat(length) { input.read() }
        val bytes = body?.toByteArray()
        // Before anything goes out: whoever hears the status may let go of it at once.
        if (bytes == null) held += socket
        socket.getOutputStream().run {
            write("HTTP/1.1 $status Said\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${bytes?.size ?: 100}\r\n\r\n".toByteArray())
            bytes?.let(::write)
            flush()
        }
        if (bytes != null) socket.close()
    }
    private fun letGo() { held.forEach { it.close() }; held.clear() }

    @After
    fun close() { server.close(); letGo() }

    private fun session() = Shared.Session("http://127.0.0.1:${server.localPort}", UUID.randomUUID().toString(), UUID.randomUUID().toString())
    private fun soon(what: String, true_: () -> Boolean) {
        val until = System.nanoTime() + 5_000_000_000
        while (!true_()) { assertTrue(what, System.nanoTime() < until); Thread.sleep(10) }
    }
    private val words = """{"message":"No.","code":"locked"}"""

    /* The ways a request of the session is made, each of its own code. */
    private val ways = listOf<Pair<String, (Shared.Session) -> Any?>>(
        "the drive" to { DriveApi(it).versionUrl(UUID.randomUUID().toString(), ws) },
        "a batch" to { DriveApi(it).trashBatch(ws, listOf(UUID.randomUUID().toString())) },
        "a family" to { GroupsApi(it).group(group) },
        "a family's change" to { GroupsApi(it).postSuccession(group, "{}") },
        "the account" to { Auth.requestAt(it, "/api/auth/two-step") },
        "the session's own check" to { Auth.sessionCheckAt(it) },
        "an approval" to { Auth.plain(it.origin, it, "GET", "/api/auth/approvals", null, null) },
        "phone notifications" to { pushRequest(it, "/api/notifications") },
    )

    @Test
    fun aStatusCountsBeforeItsBodyComes() {
        for (said in listOf(401, 501)) for ((what, ask) in ways) {
            val session = session()
            val noes = StandingNoes.of(session)
            val asking = Asking()
            status = said
            body = null
            var came: Result<Any?>? = null
            val asks = thread { came = runCatching { asking.on { ask(session) } } }
            soon("$what, $said: whoever waits for it wasn't told") { asking.refusals > 0 }
            if (said == 401) soon("$what: the session is over") { noes.sessionOut() }
            letGo()
            asks.join(10_000)
            assertFalse("$what, $said: a body that broke off made it no answer", came!!.exceptionOrNull()?.let(::noAnswer) ?: false)
            if (said == 501) assertFalse("$what: 501 says nothing of the session", noes.sessionOut())
        }
    }

    /* This version of the app is refused, whichever request hears it: a no to every file. A page of something in front of HushOS is none. */
    @Test
    fun aRefusedVersionCountsWhicheverRequestHearsIt() {
        status = 426
        for ((what, ask) in ways) {
            val session = session()
            fun stands() = StandingNoes.of(session).stands(setOf("any"))
            body = "<html>Upgrade</html>"
            runCatching { ask(session) }
            assertFalse("$what: a page", stands())
            body = """{"message":"Update HushOS to keep using it.","code":"unsupported"}"""
            runCatching { ask(session) }
            assertTrue(what, stands())
        }
    }

    /* What this server doesn't do is a refusal of the question, by whichever words. */
    @Test
    fun aQuestionTheServerDoesntAnswerStandsAtOnce() {
        status = 501
        body = null
        val session = session()
        for ((whose, ask) in listOf<Pair<String, () -> Any?>>(ws to { DriveApi(session).changes(ws, 0) }, StandingNoes.FAMILIES to { GroupsApi(session).listGroups() })) {
            val asks = thread { runCatching(ask) }
            soon(whose) { StandingNoes.of(session).stands(setOf(whose)) }
            letGo()
            asks.join(10_000)
        }
    }

    /* The session was refused: what is public, what answers a session that is over too, and an answer nobody could read say nothing of it. */
    @Test
    fun onlyWhatTheServerGivesASessionTakesItBack() {
        val session = session()
        val noes = StandingNoes.of(session)
        fun says(code: Int, text: String) { status = code; body = text }
        says(401, words)
        assertTrue(runCatching { DriveApi(session).changes(ws, 0) }.exceptionOrNull() is NotAuthenticated)
        assertTrue(noes.sessionOut())
        says(200, """{"photos":true}""")
        assertTrue(DriveApi(session).photosOn())
        assertTrue("what everybody is told", noes.sessionOut())
        says(200, "{}")
        Auth.requestAt(session, "/api/auth/two-step")
        runCatching { DriveApi(session).changes(ws, 0) }
        runCatching { GroupsApi(session).listGroups() }
        assertTrue("an answer that isn't one", noes.sessionOut())
        says(200, """{"changes":[],"nextCursor":0,"hasMore":false}""")
        DriveApi(session).changes(ws, 0)
        assertFalse(noes.sessionOut())
        says(200, """{"user":null,"device":null}""")
        Auth.sessionCheckAt(session)
        assertTrue("the check says it is over", noes.sessionOut())
        says(200, """{"user":{"id":"${session.userId}","email":"a@b.test","name":"A"},"device":null}""")
        Auth.sessionCheckAt(session)
        assertFalse("and that it isn't", noes.sessionOut())
    }

    @Test
    fun aRefusalIsOverOnceItsReaderTookTheAnswer() {
        val session = session()
        val noes = StandingNoes.of(session)
        val families = GroupsApi(session)
        val keys = """{"ed25519PublicKey":"a","mlDsaPublicKey":"b"}"""
        val person = UUID.randomUUID().toString()
        // `passed`: read, but for a row this app can't read, which it leaves out.
        class Way(val whose: String, val broken: String, val good: String, vararg val passed: String, val ask: () -> Any?)
        for (way in listOf(
            Way(ws, """{"changes":[{}],"nextCursor":1,"hasMore":false,"resync":false}""", """{"changes":[],"nextCursor":1,"hasMore":false,"resync":false}""",
                *listOf("node", "tombstone", "from-later").map { """{"changes":[{"kind":"$it","changeSeq":1}],"nextCursor":1,"hasMore":false,"resync":false}""" }.toTypedArray()) { DriveApi(session).changes(ws, 0) },
            Way(StandingNoes.FAMILIES, """{"groups":[{}]}""", """{"groups":[]}""", """{"groups":["a family"]}""") { families.listGroups() },
            Way(StandingNoes.FAMILIES, """{"spaces":[{}]}""", """{"spaces":[{"space":{"kind":"personal"}},{"space":{"kind":"group","groupId":"$group"},"areas":[]}]}""",
                """{"spaces":["a family"]}""", """{"spaces":[{"space":{"kind":"group"},"areas":[]}]}""", """{"spaces":[{"space":{"groupId":"$group"},"areas":[]}]}""",
                """{"spaces":[{"space":{"kind":"group","groupId":"$group"},"areas":["a folder"]}]}""") { families.spaces() },
            Way(group, """{"members":[{}]}""", """{"members":[]}""", """{"members":["somebody"]}""") { families.group(group) },
            Way(group, """{"rosters":[{}],"successions":[],"firstKeys":$keys,"signerKeys":{}}""", """{"rosters":[],"successions":[],"firstKeys":$keys,"signerKeys":{},"next":null}""",
                """{"rosters":["a list"],"successions":[],"firstKeys":$keys,"signerKeys":{},"next":null}""", """{"rosters":[],"successions":["a key"],"firstKeys":$keys,"signerKeys":{},"next":null}""") { families.rosters(group, 0) },
            Way(group, """{"identities":"none"}""", """{"identities":[{"userId":"$person","identity":null}],"next":null}""",
                """{"identities":[{}],"next":null}""", """{"identities":["somebody"],"next":null}""", """{"identities":[{"userId":"$person"}],"next":null}""") { families.identities(group, null) },
        )) {
            fun stands() = noes.stands(setOf(way.whose))
            status = 423
            body = words
            assertTrue(runCatching(way.ask).isFailure)
            assertTrue(way.good, stands())
            status = 200
            body = way.broken
            assertTrue(way.broken, runCatching(way.ask).isFailure)
            assertTrue("taken back by ${way.broken}", stands())
            for (page in way.passed) {
                body = page
                way.ask()
                assertTrue("taken back by $page", stands())
            }
            body = way.good
            way.ask()
            assertFalse(way.good, stands())
        }
    }

    /* An answer its reader can make nothing of: the server gave one, so nothing stays open by it, and work that waits asks again. */
    @Test
    fun anAnswerNobodyCanReadIsAskedForAgainAndKeepsNothingOpen() {
        val session = session()
        for ((said, ask) in listOf<Pair<String, () -> Any?>>(
            """{"groups":[{}]}""" to { GroupsApi(session).listGroups() },
            """{"rosters":[{"statement":"*","signature":{"ed25519":"*","mlDsa":"*"},"signerSignature":"*"}],"firstKeys":{}}""" to { GroupsApi(session).rosters(group, 0) },
            """{"changes":[{}],"nextCursor":1,"hasMore":false,"resync":false}""" to { DriveApi(session).changes(ws, 0) },
            """{"folder":{}}""" to { DriveApi(session).children(group, ws, null) },
            """{"nodes":[]}""" to { DriveApi(session).rotationWork(ws, group, null) },
            """{"nodes":[{}]}""" to { DriveApi(session).rotationItems(ws, group, listOf(group)) },
            """{"id":1}""" to { GroupsApi(session).areaRoot(group, ws) },
            """{"pending":[{}]}""" to { GroupsApi(session).pending(group) },
        )) {
            body = said
            val error = runCatching(ask).exceptionOrNull()!!
            assertTrue("$said: ${error.javaClass}", FamilySync.mayPass(error))
            assertFalse(said, FamilySync.transient(error))
        }
        assertFalse("something here that doesn't read", FamilySync.mayPass(org.json.JSONException("a record of this phone's")))
    }
}
