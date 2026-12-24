package com.hushos.app.data.drive

import com.hushos.app.data.FakeDrive
import com.hushos.app.data.FamilyFixture
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertThrows
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.util.UUID

/* What counts as the server's answer to a change whose answer holds nothing to read. */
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
        val page = object : JSONObject() { override fun toString() = answered }
        server.extraRoutes = { method, segments, _, _ -> if (method == "DELETE" && segments.getOrNull(1) == "links") 200 to page else null }
        val turnOff = { api.revokeLink(UUID.randomUUID().toString(), server.workspace) }
        turnOff()
        for (other in listOf("", "<!doctype html><title>Sign in</title>")) {
            answered = other
            assertThrows(Unreachable::class.java) { turnOff() }
        }
    }
}
