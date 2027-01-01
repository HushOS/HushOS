package com.hushos.app.data.account

import com.hushos.app.data.drive.Shared
import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.util.Collections
import org.json.JSONObject

/* A server of a few routes on this machine: what each was sent, and what it answers. The iPhone's twin is in TypedPasswordTests.swift. */
internal class ScriptedServer(private val answer: (path: String, body: JSONObject, nth: Int) -> Reply) : AutoCloseable {
    class Reply(val status: Int, val body: JSONObject, val cookie: String? = null)

    private val heard = Collections.synchronizedList(mutableListOf<Pair<String, JSONObject>>())
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
        createContext("/") { exchange ->
            val path = exchange.requestURI.path
            val body = runCatching { JSONObject(exchange.requestBody.readBytes().toString(Charsets.UTF_8)) }.getOrDefault(JSONObject())
            heard += path to body
            val reply = answer(path, body, sent(path).size)
            val bytes = reply.body.toString().toByteArray()
            exchange.responseHeaders.add("Content-Type", "application/json")
            reply.cookie?.let { exchange.responseHeaders.add("Set-Cookie", it) }
            exchange.sendResponseHeaders(reply.status, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        start()
    }
    val origin = "http://127.0.0.1:${server.address.port}"

    fun sent(path: String): List<JSONObject> = synchronized(heard) { heard.filter { it.first == path }.map { it.second } }
    override fun close() = server.stop(0)

    companion object {
        fun ok(body: JSONObject = JSONObject().put("success", true), cookie: String? = null) = Reply(200, body, cookie)
        fun refused(status: Int, message: String, code: String? = null) = Reply(status, JSONObject().put("message", message).apply { code?.let { put("code", it) } })
    }
}

/* One request as AnsweringServer heard it; `stepToken` is the bearer a sign-in's look carries in a header. */
internal class Asked(val method: String, val path: String, val query: String?, val cookie: String?, val stepToken: String?, val body: JSONObject)

/* A server under a session, answering every request by `answers` with a status and the text as it is, and what was asked of it. */
internal class AnsweringServer : AutoCloseable {
    val asked: MutableList<Asked> = Collections.synchronizedList(mutableListOf())
    @Volatile var answers: (Asked) -> Pair<Int, String> = { 500 to "" }
    private val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
        createContext("/") { exchange ->
            val sent = exchange.requestBody.readBytes().toString(Charsets.UTF_8)
            val request = Asked(
                exchange.requestMethod, exchange.requestURI.path, exchange.requestURI.query, exchange.requestHeaders.getFirst("Cookie"),
                exchange.requestHeaders.getFirst("x-step-token"), runCatching { JSONObject(sent) }.getOrDefault(JSONObject()),
            )
            asked += request
            val (status, text) = answers(request)
            val bytes = text.toByteArray()
            exchange.sendResponseHeaders(status, if (bytes.isEmpty()) -1 else bytes.size.toLong())
            if (bytes.isNotEmpty()) exchange.responseBody.use { it.write(bytes) }
            exchange.close()
        }
        start()
    }

    fun session(userId: String = "user") = Shared.Session("http://127.0.0.1:${server.address.port}", "session-token", userId)
    override fun close() = server.stop(0)
}
