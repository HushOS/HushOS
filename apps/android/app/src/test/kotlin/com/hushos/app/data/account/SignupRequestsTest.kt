package com.hushos.app.data.account

import org.json.JSONObject
import org.junit.Assert.assertEquals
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

    /* The limit every route has is not the code's own: another try is still worth it. */
    @Test
    fun anyOtherRefusalIsNotTheCodes() {
        val said = "Too many attempts. Please try again in 15 minutes."
        assertEquals(said, assertThrows(AuthFailure::class.java) { check(ScriptedServer.refused(429, said)) }.message)
    }
}
