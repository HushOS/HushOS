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
    /* A 2xx with these fields, all there. */
    private fun body(has: List<String>) = JSONObject().apply { for (name in has) put(name, "x") }
    private fun answered(path: String, has: List<String>) = noes.answered(Asked(path)) { body(has) }

    @Test
    fun itStandsUntilTheSameQuestionHasAnAnswer() {
        val questions = listOf(Triple("/workspace", StandingNoes.OWN, listOf("workspaceId", "grant")),
            Triple("/workspaces/D/changes?since=4&limit=500", "d", listOf("changes", "resync", "nextCursor", "hasMore")),
            Triple("/groups", StandingNoes.FAMILIES, listOf("groups")), Triple("/drive/spaces", StandingNoes.FAMILIES, listOf("spaces")), Triple("/groups/F", "f", listOf("members")),
            Triple("/groups/F/rosters?after=2", "f", listOf("rosters", "successions", "firstKeys", "signerKeys")), Triple("/groups/F/identities", "f", listOf("identities")))
        val whose = questions.map { it.second }.toSet() + "another"
        for ((path, of, has) in questions) {
            val before = Asked(path)
            noes.refused(Asked(path), 423, no)
            for (one in whose) assertTrue("$path: $one", stands(one) == (one == of))
            for ((other, _, holds) in questions) if (other != path) answered(other, holds)
            assertTrue("$path: another question", stands(of))
            // A page in its place, or an answer its own reader couldn't use.
            answered(path, listOf("something else"))
            noes.answered(Asked(path)) { null }
            for (missing in has) {
                answered(path, has - missing)
                noes.answered(Asked(path)) { body(has).put(missing, JSONObject.NULL) }
                assertTrue("$path without $missing", stands(of))
            }
            noes.answered(before) { body(has) }
            assertTrue("$path: an answer to what was asked before", stands(of))
            answered(path, has)
            assertFalse(path, stands(of))
        }
    }

    /* A session's end is noted on the disk, and a busy server, a proxy, or a no to one thing is none to all. */
    @Test
    fun onlyHushOSsOwnNoToAllFilesStands() {
        for ((status, said) in listOf(401 to no, 503 to no, 429 to no, 403 to null, 403 to JSONObject(), 403 to JSONObject().put("message", "No."), 426 to JSONObject().put("code", "unsupported"))) {
            noes.refused(Asked("/workspace"), status, said)
            assertFalse("$status $said", stands(StandingNoes.OWN))
        }
        noes.refused(Asked("/nodes/n/children"), 403, no)
        noes.refused(Asked("/groups/f", "PATCH"), 403, no)
        assertFalse(noes.stands(setOf(StandingNoes.OWN, StandingNoes.FAMILIES, "f", "n")))
    }

    /* An app too old is a no to every file at once, and to those requests alone once the server says it serves the app. */
    @Test
    fun aRefusedVersionStandsForEveryoneUntilItIsLookedInto() {
        val one = Asked("/versions/v/restore", "POST")
        val before = ItemsSaid.now()
        noes.refused(one, 426, no)
        assertTrue(stands("any"))
        noes.served(before)
        assertTrue("a look from before", stands("any"))
        // The look for a later one: the version is served, whichever request was refused by then.
        noes.refused(Asked("/versions/w/restore", "POST"), 426, no)
        noes.served(ItemsSaid.now())
        assertFalse(stands("any"))
        // Of a drive's feed it is that drive's too, which only the feed takes back.
        noes.refused(Asked("/workspaces/d/changes"), 426, no)
        noes.served(ItemsSaid.now())
        assertFalse(stands("any"))
        assertTrue(stands("d"))
        // And any good answer to what all files wait for says the version is served.
        noes.refused(one, 426, no)
        answered("/workspace", listOf("workspaceId", "grant"))
        assertFalse(stands("any"))
    }

    @Test
    fun aSessionsNoesAreItsOwn() {
        noes.refused(Asked("/workspace"), 423, no)
        assertFalse(StandingNoes.of(Shared.Session("https://one.test", java.util.UUID.randomUUID().toString(), "u")).stands(setOf(StandingNoes.OWN)))
    }
}
