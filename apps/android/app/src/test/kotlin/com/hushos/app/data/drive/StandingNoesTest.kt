package com.hushos.app.data.drive

import org.json.JSONObject
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/* A no to all files of a drive or a family, until HushOS takes it back. What it does to a copy is in FilesKeptTest and ProviderFamiliesTest. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class StandingNoesTest {
    private val noes = StandingNoes.of(Shared.Session("https://one.test", java.util.UUID.randomUUID().toString(), "u"))
    private val no = JSONObject().put("message", "No.").put("code", "new-to-this-app")
    private fun stands(whose: String) = noes.stands(setOf(whose))
    private fun refused(asked: Asked, status: Int, said: JSONObject?) { noes.answer(status, asked) { said?.toString() ?: "<html></html>" } }
    @Test
    fun itStandsUntilTheSameQuestionHasAnAnswer() {
        val questions = listOf("/workspace" to StandingNoes.OWN, "/workspaces/D/changes?since=4&limit=500" to "d", "/groups" to StandingNoes.FAMILIES, "/drive/spaces" to StandingNoes.FAMILIES,
            "/groups/F" to "f", "/groups/F/rosters?after=2" to "f", "/groups/F/identities" to "f")
        val whose = questions.map { it.second }.toSet() + "another"
        for ((path, of) in questions) {
            val before = Asked(path)
            refused(Asked(path), 423, no)
            for (one in whose) assertTrue("$path: $one", stands(one) == (one == of))
            for ((other, _) in questions) if (other != path) noes.took(Asked(other))
            assertTrue("$path: another question", stands(of))
            noes.took(before)
            assertTrue("$path: an answer to what was asked before", stands(of))
            noes.took(Asked(path))
            assertFalse(path, stands(of))
        }
    }

    /* A session's end is noted on the disk, and a busy server, a proxy, or a no to one thing is none to all. */
    @Test
    fun onlyHushOSsOwnNoToAllFilesStands() {
        for ((status, said) in listOf(401 to no, 503 to no, 429 to no, 403 to null, 403 to JSONObject(), 403 to JSONObject().put("message", "No."), 426 to JSONObject().put("code", "unsupported"))) {
            refused(Asked("/workspace"), status, said)
            assertFalse("$status $said", stands(StandingNoes.OWN))
        }
        refused(Asked("/nodes/n/children"), 403, no)
        refused(Asked("/groups/f", "PATCH"), 403, no)
        assertFalse(noes.stands(setOf(StandingNoes.OWN, StandingNoes.FAMILIES, "f", "n")))
    }

    /* An app too old is a no to every file at once, and to those requests alone once the server says it serves the app. */
    @Test
    fun aRefusedVersionStandsForEveryoneUntilItIsLookedInto() {
        val one = Asked("/versions/v/restore", "POST")
        val before = ItemsSaid.now()
        refused(one, 426, no)
        assertTrue(stands("any"))
        noes.served(before)
        assertTrue("a look from before", stands("any"))
        // The look for a later one: the version is served, whichever request was refused by then.
        refused(Asked("/versions/w/restore", "POST"), 426, no)
        noes.served(ItemsSaid.now())
        assertFalse(stands("any"))
        // Of a drive's feed it is that drive's too, which only the feed takes back.
        refused(Asked("/workspaces/d/changes"), 426, no)
        noes.served(ItemsSaid.now())
        assertFalse(stands("any"))
        assertTrue(stands("d"))
        // And any good answer to what all files wait for says the version is served.
        refused(one, 426, no)
        noes.took(Asked("/workspace"))
        assertFalse(stands("any"))
    }

    @Test
    fun aSessionsNoesAreItsOwn() {
        refused(Asked("/workspace"), 423, no)
        noes.answer(401, Asked("/nodes/n/children")) { "" }
        val other = StandingNoes.of(Shared.Session("https://one.test", java.util.UUID.randomUUID().toString(), "u"))
        assertFalse(other.stands(setOf(StandingNoes.OWN)))
        assertFalse(other.sessionOut())
    }

    /* A session that isn't taken is over until a request made with it since is answered: one on its way since before says nothing of it. */
    @Test
    fun aSessionRefusedIsTakenBackOnlyByWhatWasAskedSince() {
        val before = Asked("/workspaces/d/changes")
        noes.answer(401, Asked("/nodes/n/children")) { "" }
        assertTrue(noes.sessionOut())
        noes.took(before)
        assertTrue("asked before", noes.sessionOut())
        noes.took(Asked("/versions/v/url"))
        assertTrue("no question all files wait for", noes.sessionOut())
        noes.took(Asked("/workspaces/d/changes"))
        assertFalse(noes.sessionOut())
        // Nor does any other status end one.
        for (status in listOf(200, 403, 426, 500, 501, 503)) noes.answer(status, before) { "" }
        assertFalse(noes.sessionOut())
    }
}
