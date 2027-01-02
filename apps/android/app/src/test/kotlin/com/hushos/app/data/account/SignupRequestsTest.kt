package com.hushos.app.data.account

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/* What sign-up's two requests send, and what each answer means: the iPhone's SignupRequestsTests, case for case. */
class SignupRequestsTest {
    private val maya = "maya@example.org"

    private fun check(reply: ScriptedServer.Reply): Auth.SignupEnrollment =
        ScriptedServer { _, _, _ -> reply }.use { Auth.verifySignupCode(it.origin, maya, "h", "482107") }

    @Test
    fun anEmailIsAskedForWithACodeAndTheAppsLink() {
        for (handle in listOf("h", null)) {
            ScriptedServer { _, _, _ -> ScriptedServer.ok(JSONObject().put("message", "Sent.").apply { handle?.let { put("handle", it) } }) }.use { server ->
                assertEquals(handle, Auth.requestSignupEmail(server.origin, maya))
                val sent = server.sent("/api/auth/register/email").single()
                assertTrue(sent.getBoolean("app") && sent.getBoolean("code"))
            }
        }
    }

    @Test
    fun aRightCodeIsTheEnrollmentItsCookieCarries() {
        val verified = JSONObject().put("enrollment", JSONObject().put("purpose", "register").put("email", maya))
        ScriptedServer { _, _, _ -> ScriptedServer.ok(verified, "hushos-enrollment=the-token; Path=/; HttpOnly") }.use { server ->
            assertEquals(Auth.SignupEnrollment(maya, "the-token", server.origin), Auth.verifySignupCode(server.origin, maya, "h", "482107"))
            val sent = server.sent("/api/auth/register/code").single()
            assertEquals(listOf(maya, "h", "482107"), listOf("email", "handle", "code").map(sent::getString))
        }
    }

    @Test
    fun eachRefusalAsksForItsPage() {
        for ((status, code, linkOnly) in listOf(
            Triple(400, "code-wrong", false), Triple(409, "code-over", false), Triple(429, "code-limited", true), Triple(409, "code-unavailable", true),
        )) {
            val refusal = assertThrows(code, SignupCodeRefusal::class.java) { check(ScriptedServer.refused(status, "Why.", code)) }
            assertEquals(code, "Why." to linkOnly, refusal.said to refusal.linkOnly)
        }
    }

    @Test
    fun aServerFromBeforeCodesLeavesTheLink() {
        val refusal = assertThrows(SignupCodeRefusal::class.java) { check(ScriptedServer.refused(404, "Not found.")) }
        assertEquals("Codes don’t work right now. Open the link in the email instead." to true, refusal.said to refusal.linkOnly)
    }

    /*
     * A version the server no longer serves, in the words it has for Android. Fails if the sign-in screens can't tell it, and so
     * offer no Update, or if they take something in front of the server for it.
     */
    @Test
    fun aVersionTooOldIsSaidInTheAppsWords() {
        fun said(reply: ScriptedServer.Reply) = ScriptedServer { _, _, _ -> reply }.use { server ->
            assertThrows(AuthFailure::class.java) { Auth.requestSignupEmail(server.origin, maya) }.message
        }
        val old = "Update HushOS to keep using it. On Android 10, use HushOS in your browser instead."
        assertEquals(com.hushos.app.data.platform.Problems.UPDATE, said(ScriptedServer.refused(426, old, "unsupported")))
        assertNotEquals(com.hushos.app.data.platform.Problems.UPDATE, said(ScriptedServer.refused(426, "Upgrade required")))
    }

    /* The limit every route has is not the code's own: another try is still worth it. */
    @Test
    fun anyOtherRefusalIsNotTheCodes() {
        val said = "Too many attempts. Please try again in 15 minutes."
        assertEquals(said, assertThrows(AuthFailure::class.java) { check(ScriptedServer.refused(429, said)) }.message)
    }

    /*
     * The keys a new account begins with: version 3 where the server says it takes them, and version 2 after it refused those
     * for their kind, asked no second time. Fails if any other refusal is tried again, or a lost answer: the account may be there.
     */
    @Test
    fun anAccountBeginsWithTheKeysTheServerTakes() {
        val point = com.hushos.core.base64urlDecode(com.hushos.core.opaqueStartRegistration("another").request)
        fun sent(takes: Any?, finish: (nth: Int) -> ScriptedServer.Reply): Pair<List<Int>, Throwable?> = ScriptedServer { path, _, nth ->
            when (path) {
                "/api/drive/capabilities" -> if (takes == null) ScriptedServer.refused(503, "Later.") else ScriptedServer.ok(JSONObject().put("identityV3", takes))
                "/api/auth/register/start" -> ScriptedServer.ok(JSONObject().put("userId", java.util.UUID.randomUUID().toString()).put("registrationResponse", com.hushos.core.base64urlEncode(point + point)))
                else -> finish(nth)
            }
        }.use { server ->
            val failed = runCatching { Auth.register(Auth.SignupEnrollment(maya, "token", server.origin), "Maya", "a long password of mine") }.exceptionOrNull()
            assertEquals(1, server.sent("/api/drive/capabilities").size)
            val finished = server.sent("/api/auth/register/finish")
            assertEquals("each in a round of its own", finished.size, server.sent("/api/auth/register/start").size)
            finished.map { it.getJSONObject("identity").getInt("version") } to failed
        }
        val taken = { _: Int -> ScriptedServer.ok() }
        val refusedKind = ScriptedServer.refused(400, "Unsupported identity version.", "identity-version")
        assertEquals(listOf(3) to null, sent(true, taken))
        assertEquals(listOf(2) to null, sent(false, taken))
        assertEquals(listOf(2) to null, sent(null, taken))
        assertEquals(listOf(2) to null, sent("true", taken))
        assertEquals(listOf(3, 2) to null, sent(true) { if (it == 1) refusedKind else ScriptedServer.ok() })
        assertEquals(listOf(3, 2), sent(true) { refusedKind }.also { assertEquals("Unsupported identity version.", it.second?.message) }.first)
        assertEquals(listOf(2), sent(false) { refusedKind }.first)
        for (other in listOf(ScriptedServer.refused(400, "No."), ScriptedServer.refused(409, "No."), ScriptedServer.refused(503, "Later.")))
            assertEquals(listOf(3), sent(true) { other }.also { assertTrue(it.second is AuthFailure) }.first)
    }
}
