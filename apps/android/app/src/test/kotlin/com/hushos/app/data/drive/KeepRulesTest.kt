package com.hushos.app.data.drive

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * A file that keeps failing inside a kept folder must not fail the folder on every sync:
 * it waits longer after each failure, the rest is kept, and Retry tries it now. A folder
 * kept out of a share goes when the share stops, and only then.
 */
class KeepRulesTest {
    private val now = 1_000_000_000L

    @Test
    fun aFailedFileWaitsLongerAfterEachFailure() {
        val first = KeepRules.failed(null, "f", "d", "Budget.xlsx", "Not found", now)
        assertEquals(1, first.attempts)
        assertEquals(now + KeepRules.FIRST_WAIT, first.nextAt)
        val second = KeepRules.failed(first, "f", "d", "Budget.xlsx", "Not found", now)
        assertEquals(now + 2 * KeepRules.FIRST_WAIT, second.nextAt)
        val third = KeepRules.failed(second, "f", "d", "Budget.xlsx", "Not found", now)
        assertEquals(now + 4 * KeepRules.FIRST_WAIT, third.nextAt)
    }

    @Test
    fun theWaitStopsGrowingAtItsLongest() {
        var failure: KeepFailure? = null
        repeat(40) { failure = KeepRules.failed(failure, "f", "d", "a", "x", now) }
        assertEquals(now + KeepRules.LONGEST_WAIT, failure!!.nextAt)
    }

    @Test
    fun aFileIsNotTriedAgainUntilItsWaitIsOver() {
        val failure = KeepRules.failed(null, "f", "d", "a", "x", now)
        assertFalse(KeepRules.due(failure, now))
        assertFalse(KeepRules.due(failure, failure.nextAt - 1))
        assertTrue(KeepRules.due(failure, failure.nextAt))
        assertTrue(KeepRules.due(null, now))
    }

    /* Offline, a file replaced since still opens as it was kept; an answer from the server, a refusal most of all, never does that. */
    @Test
    fun anOlderCopyOpensOnlyWhileTheServerCannotBeReached() {
        val entry = Offline.Entry("f", "Letter.txt", "one", 1, null, "2026-12-22T00:00:00Z", "drive")
        val kept = listOf(entry)
        val key = Offline.Key("f", "drive")
        assertEquals(entry, KeepRules.olderCopy(kept, key, "two", Unreachable()))
        for (answer in listOf(ApiError(403, "No."), ApiError(500, "Down."), NotFound("Gone."), NotAuthenticated())) assertNull(KeepRules.olderCopy(kept, key, "two", answer))
        // The server answered with the version itself.
        assertNull(KeepRules.olderCopy(kept, key, "two", null))
        // The version kept is the current one, or the file is another drive's of the same id: neither is an older copy.
        assertNull(KeepRules.olderCopy(kept, key, "one", Unreachable()))
        assertNull(KeepRules.olderCopy(kept, Offline.Key("f", "other"), "two", Unreachable()))
    }

    @Test
    fun retryTriesNowButAFurtherFailureStillWaitsLonger() {
        val twice = KeepRules.failed(KeepRules.failed(null, "f", "d", "a", "x", now), "f", "d", "a", "x", now)
        val retried = KeepRules.retryNow(twice)
        assertTrue(KeepRules.due(retried, now))
        assertEquals(now + 4 * KeepRules.FIRST_WAIT, KeepRules.failed(retried, "f", "d", "a", "x", now).nextAt)
    }

    @Test
    fun onlyTheNetworkOrTheSessionFailsTheWholeFolder() {
        assertTrue(KeepRules.failsTheJob(Unreachable()))
        assertTrue(KeepRules.failsTheJob(NotAuthenticated()))
        // A family folder let go of meanwhile, or the session's end: no other file of it would do better, and nothing is noted.
        assertTrue(KeepRules.failsTheJob(com.hushos.app.data.families.FamilyFailure.notInFamily))
        assertTrue(KeepRules.failsTheJob(com.hushos.app.data.vault.SessionEnded()))
        // A file the server refuses, or one that won't decrypt, is that file's problem alone.
        assertFalse(KeepRules.failsTheJob(ApiError(500, "The store returned no ETag")))
        assertFalse(KeepRules.failsTheJob(NotFound("This item no longer exists.")))
        assertFalse(KeepRules.failsTheJob(IllegalStateException("bad chunk")))
    }

    @Test
    fun theFolderRowSaysHowManyCouldNotBeKept() {
        assertNull(KeepRules.folderLine(0))
        assertEquals("1 file couldn’t be kept", KeepRules.folderLine(1))
        assertEquals("3 files couldn’t be kept", KeepRules.folderLine(3))
    }

    private val own = Offline.Folder("own", "Taxes", "2026-10-01T00:00:00Z", "ws-mine")
    private val shared = Offline.Folder("shared-sub", "Shared to mobile", "2026-10-01T00:00:00Z", "ws-owner", shareRoot = "share-root")

    @Test
    fun aStoppedShareTakesItsKeptFoldersWithIt() {
        assertEquals(listOf(shared), KeepRules.unshared(listOf(own, shared), receivedRoots = setOf("another-share")))
    }

    @Test
    fun aShareStillReceivedAndThisDrivesFoldersAreLeftAlone() {
        assertTrue(KeepRules.unshared(listOf(own, shared), receivedRoots = setOf("share-root")).isEmpty())
        // This drive's own kept folders never depend on shares, even when none are received.
        assertTrue(KeepRules.unshared(listOf(own), receivedRoots = emptySet()).isEmpty())
        // Nor does a family's, whatever root a record names.
        assertTrue(KeepRules.unshared(listOf(shared.copy(family = Offline.Family("g", "Home"))), receivedRoots = emptySet()).isEmpty())
    }

    private fun file(id: String, drive: String?, via: String? = null, family: Offline.Family? = null) =
        Offline.Entry(id, "$id.txt", "v", 1, null, "2026-12-22T00:00:00Z", drive, via, family)

    /* What a phone keeps on its own from Sam (ws-sam), Priya (ws-priya), a kept folder, a family and its own drive. */
    private val files = listOf(
        file("sam-listed", "ws-sam"), file("sam-ended", "ws-sam"), file("sam-inside", "ws-sam"), file("priya-only", "ws-priya"),
        file("with-folder", "ws-sam", via = "k"), file("family", "ws-home", family = Offline.Family("g", "Home")), file("mine", "ws-mine"), file("old", null),
    )

    @Test
    fun aKeptFileGoesWithItsOwnShareWhileItsOwnerSharesSomethingElse() {
        val asked = ArrayList<String>()
        val gone = KeepRules.unsharedFiles(files, "ws-mine", received = mapOf("sam-listed" to "ws-sam")) { asked.add(it.id); it.id == "sam-ended" }
        // Priya shares nothing any more, so hers goes without asking; what is listed, the folder's, the family's and one's own are never asked about.
        assertEquals(listOf("sam-ended", "priya-only"), gone.map { it.id })
        assertEquals(listOf("sam-ended", "sam-inside"), asked)
    }

    @Test
    fun noAnswerAboutAKeptFileTakesNothing() {
        assertTrue(KeepRules.unsharedFiles(files, "ws-mine", received = mapOf("sam-listed" to "ws-sam", "other" to "ws-priya")) { false }.isEmpty())
    }
}
