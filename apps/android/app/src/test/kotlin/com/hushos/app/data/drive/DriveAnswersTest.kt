package com.hushos.app.data.drive

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import com.hushos.app.data.account.Auth
import com.hushos.app.data.families.FamilySync
import com.hushos.app.data.families.GroupsApi
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID

/* What counts as the server's answer. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class DriveAnswersTest {
    private val server = FakeDrive()

    @After
    fun close() = server.close()

    /*
     * Another page in the server's place (a Wi-Fi sign-in, with a 200), or an empty one: the link may still be on, and
     * the change reads as one that didn't reach HushOS. Fails if it is said to be off.
     */
    @Test
    fun aChangeAnsweredByAnotherPageIsNotDone() {
        FamilyFixture.signIn(server, "drive-answers-test")
        val api = DriveApi(Shared.session(RuntimeEnvironment.getApplication())!!)
        var answered = "{}"
        val page = raw { answered }
        server.extraRoutes = { method, segments, _, _ -> if (method == "DELETE" && segments.getOrNull(1) == "links") 200 to page else null }
        val turnOff = { api.revokeLink(UUID.randomUUID().toString(), server.workspace) }
        turnOff()
        for (other in listOf("", "<!doctype html><title>Sign in</title>")) {
            answered = other
            assertThrows(Unreachable::class.java) { turnOff() }
        }
    }

    private fun raw(text: () -> String) = object : JSONObject() { override fun toString() = text() }

    /*
     * The three readers a family's check goes through, each row the status, the body and what the reply is to them: the group
     * routes', a family folder's listing and the sign-in's. The iPhone's table (DriveAnswersTests.swift) has the same rows. The
     * sign-in's refusals have words and not always a code; and what it reads without the field asked for is never taken for the
     * account having none. Fails if a reply is an answer to one phone and none to the other, if something in front of the server
     * closes a family, or if HushOS's own refusal leaves one open.
     */
    @Test
    fun whatIsAnAnswer() {
        FamilyFixture.signIn(server, "drive-answers-table-test")
        val app = RuntimeEnvironment.getApplication()
        val session = Shared.session(app)!!
        val rows = """
            200 page none none none
            200 nothing none none none
            200 list answer answer none
            200 other answer answer none
            403 coded answer answer answer
            403 unknown answer answer answer
            403 code none none none
            403 words none none answer
            403 list none none none
            403 page none none none
            404 coded answer answer answer
            404 code none none none
            404 words none none answer
            404 page none none none
            404 nothing none none none
            408 coded none none none
            426 coded answer answer answer
            426 words none none answer
            426 page none none none
            429 coded none none none
            501 coded answer answer answer
            501 page answer answer answer
            502 page none none none
            503 coded none none none
        """.trimIndent().lines().map { it.split(" ") }
        val codes = mapOf(403 to "forbidden", 404 to "not-found", 429 to "rate-limited", 426 to "unsupported", 501 to "unsupported")
        val readers = listOf<Pair<String, () -> Any>>("groups" to { GroupsApi(session).listGroups() },
            "listing" to { DriveApi(session).children(server.root, server.workspace, null) }, "sign-in" to { Auth.identity(app, session) })
        for ((status, body, groups, listing, signIn) in rows) for ((reader, said) in readers.zip(listOf(groups, listing, signIn))) {
            val text = when (body) {
                "coded" -> """{"code":"${codes[status.toInt()] ?: "unavailable"}","message":"Not now."}"""
                "unknown" -> """{"code":"not-today","message":"Not now."}"""
                "code" -> """{"code":"blocked"}"""
                "words" -> """{"message":"Not now."}"""
                "list" -> "[]"
                "other" -> """{"else":1}"""
                "page" -> "<!doctype html><title>Sign in</title>"
                else -> ""
            }
            server.falseReply = { _, _ -> status.toInt() to raw { text } }
            val error = runCatching { reader.second() }.exceptionOrNull() ?: throw AssertionError("$status $body: ${reader.first} read it")
            assertEquals("$status $body: ${reader.first}, $error", said, if (FamilySync.transient(error)) "none" else "answer")
        }
        // Something came, though no answer: an editor doesn't save on (FamilySync.saves).
        server.falseReply = { _, _ -> 200 to raw { "<!doctype html>" } }
        for (read in listOf<() -> Any>({ Auth.identity(app, session) }, { Auth.identityHistory(app, session) }, { Auth.succession(app, session.userId, session) },
            { DriveApi(session).children(server.root, server.workspace, null) })) assertTrue(assertThrows(Unreachable::class.java) { read() }.page)
    }
}
