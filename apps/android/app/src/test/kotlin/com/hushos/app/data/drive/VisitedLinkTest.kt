package com.hushos.app.data.drive

import com.hushos.app.data.vault.Opened
import com.hushos.core.base64urlDecode
import com.sun.net.httpserver.HttpServer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import java.net.InetSocketAddress

/*
 * What the server sends a link's visitor (crates/hushos-core/fixtures/visited-links.json, which packages/drive's
 * server.visited-link.test.ts makes and holds to the server's answers), read as this app reads it: opened, walked and
 * downloaded. Of the linked item it says neither where it lies nor how its key is sealed there. Fails if this app needs
 * any of that to open a link. Rows are sorted with the system's own rules for names, hence Robolectric.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class VisitedLinkTest {
    private val store = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    private val storeOrigin get() = "http://127.0.0.1:${store.address.port}/"
    @Volatile private var objects = JSONObject()

    init {
        store.createContext("/") { exchange ->
            val bytes = base64urlDecode(objects.getString("https://store.test${exchange.requestURI.path}"))
            val (from, to) = exchange.requestHeaders.getFirst("Range").removePrefix("bytes=").split("-").map { it.toInt() }
            val part = bytes.copyOfRange(from, minOf(to + 1, bytes.size))
            exchange.sendResponseHeaders(206, part.size.toLong())
            exchange.responseBody.use { it.write(part) }
        }
        store.start()
    }

    @After fun stop() = store.stop(0)

    private fun walk(vault: LinkVault, item: Opened, path: String): List<Pair<String, String?>> {
        if (!item.isFolder) {
            val file = File.createTempFile("visited", null).apply { delete() }
            try {
                vault.download(item, file)
                return listOf(path to file.readText())
            } finally {
                file.delete()
            }
        }
        val listed = vault.list(item.id)
        assertTrue(listed.unread.isEmpty())
        return listOf<Pair<String, String?>>(path to null) + listed.rows.flatMap { walk(vault, it, "$path/${it.name}") }
    }

    @Test
    fun everyKindOfLinkOpens() {
        val links = JSONObject(File("../../../crates/hushos-core/fixtures/visited-links.json").readText()).getJSONArray("links")
        assertEquals(5, links.length())
        for (at in 0 until links.length()) {
            val link = links.getJSONObject(at)
            val answers = link.getJSONObject("answers")
            objects = link.getJSONObject("objects")
            val api = PublicApi("https://drive.test") { request ->
                val path = request.url.removePrefix("https://drive.test/api/drive")
                200 to answers.getJSONObject(path).toString().replace("https:\\/\\/store.test\\/", storeOrigin).replace("https://store.test/", storeOrigin)
            }
            val vault = LinkVault("https://drive.test", link.getString("url"), api)
            val password = if (link.isNull("password")) null else link.getString("password")
            assertEquals(password != null, vault.needsPassword())
            val top = vault.open(password)
            val reads = link.getJSONArray("reads")
            val expected = (0 until reads.length()).map { reads.getJSONObject(it) }.map { it.getString("path") to if (it.isNull("text")) null else it.getString("text") }
            assertEquals(link.getString("what"), expected, walk(vault, top, top.name).sortedBy { it.first })
        }
    }
}
