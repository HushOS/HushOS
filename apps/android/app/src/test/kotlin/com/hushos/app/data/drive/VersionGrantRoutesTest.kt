package com.hushos.app.data.drive

import com.hushos.app.data.shownChanges
import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.util.Collections
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

/*
 * A photo shared or linked without its location and camera details (docs/editing-design.md, "As built: cleaned share
 * copies") is held to the cleaned version on a route of its own, the version in its path. A server from before has no such
 * route: it answers 404 and grants nothing, and the phone never tries the plain route, which that server would serve with
 * whatever version is current. Against a stub of a server from before, which serves only the plain routes.
 */
class VersionGrantRoutesTest {
    private val asked: MutableList<String> = Collections.synchronizedList(mutableListOf())
    private var http: HttpServer? = null

    @After
    fun stop() { http?.stop(0) }

    /* `unknown`: what it answers a route it doesn't have (a bare 404, or the 501 `unsupported` of servers since). */
    private fun serverFromBefore(unknown: Pair<Int, String> = 404 to "NOT_FOUND"): DriveApi {
        val made = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        made.createContext("/") { exchange ->
            val path = exchange.requestURI.path
            asked += path
            val plain = Regex("^/api/drive/nodes/[^/]+/(shares|links)$").matches(path)
            val (code, text) = when {
                !plain -> unknown
                path.endsWith("/shares") -> 200 to JSONObject().put("share", JSONObject()).toString()
                else -> 200 to JSONObject().put("link", JSONObject()).toString()
            }
            val bytes = text.toByteArray()
            exchange.sendResponseHeaders(code, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
            exchange.close()
        }
        made.start()
        http = made
        return DriveApi(Shared.Session("http://127.0.0.1:${made.address.port}", "session-token", "owner"))
    }

    private val body get() = JSONObject().put("workspaceId", "3e0c6aac-0d8c-4577-b886-e9862ef4df13")

    @Test
    fun aServerFromBeforeGrantsNothingAndThePlainRouteIsNeverTried() {
        val api = serverFromBefore()
        // The server's 404, as the phone reads one: nothing was found to grant, and nothing is retried.
        assertThrows(NotFound::class.java) { api.createShare("node-1", body, versionId = "v-clean") }
        assertThrows(NotFound::class.java) { api.createLink("node-1", body, versionId = "v-clean") }
        assertEquals(listOf("/api/drive/nodes/node-1/versions/v-clean/shares", "/api/drive/nodes/node-1/versions/v-clean/links"), asked.toList())
    }

    /* Replace and delete's purge: held to the saved version on a route of its own, which a server from before lacks. */
    @Test
    fun aHeldDeleteOnAServerFromBeforeDeletesNothingAndIsToldApart() {
        for (unknown in listOf(404 to "NOT_FOUND", 501 to JSONObject().put("code", "unsupported").put("message", "This server does not offer that yet.").toString())) {
            asked.clear()
            http?.stop(0)
            val api = serverFromBefore(unknown)
            assertThrows("${unknown.first}", HeldDeleteUnsupported::class.java) {
                api.discardHistory("node-1", "3e0c6aac-0d8c-4577-b886-e9862ef4df13", "v-saved", shownChanges(4), null) {}
            }
            assertEquals(listOf("/api/drive/nodes/node-1/history/beneath/v-saved"), asked.toList())
        }
    }
}
