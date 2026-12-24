package com.hushos.app.ui.drive

import com.hushos.app.data.account.AccountPartUnopened
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.trust.TrustUnavailable
import com.hushos.app.data.vault.RotationOutdated
import com.hushos.app.data.vault.RotationStuck
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/* Fails if HushOS is said to finish what it won't: a key change it can't make, or one this phone couldn't remember. */
class StopWordsTest {
    @Test
    fun nothingIsPromisedThatIsNotKept() {
        val said = listOf(
            StopWords.keysWait("Sam", "Lisbon", Unreachable(), kept = true),
            StopWords.keysWait("Sam", "Lisbon", RotationStuck(), kept = true), StopWords.keysWait(null, "Lisbon", Unreachable(), kept = false),
            StopWords.unanswered(null, "Lisbon"), StopWords.unanswered("Sam", "Lisbon"),
        )
        said.take(1).forEach { assertTrue(it, "next time you open" in it) }
        said.drop(1).forEach { assertFalse(it, "next time" in it) }
    }

    /* The server takes no key change from this version: opening the app again won't finish it. Fails if it is said to. */
    @Test
    fun aVersionTooOldForItIsToldToUpdate() {
        val said = StopWords.keysWait("Sam", "Lisbon", ApiError(426, "Update HushOS to finish this.", "unsupported"), kept = true)
        assertTrue(said, said.endsWith("its keys haven’t changed yet. Update HushOS to finish it."))
    }

    /* A part of the account that stays shut holds the keys up: opening the app again won't finish it. Fails if it is said to. */
    @Test
    fun aPartOfTheAccountThatStaysShutIsSaid() {
        val shut = TrustUnavailable(AccountPartUnopened(lasting = true, IllegalStateException()))
        assertEquals("Sam can’t open “Lisbon” any more, but its keys haven’t changed yet. Part of your account couldn’t be opened. If this stays, contact support.",
            StopWords.keysWait("Sam", "Lisbon", shut, kept = true))
        val once = StopWords.keysWait("Sam", "Lisbon", TrustUnavailable(AccountPartUnopened(lasting = false, IllegalStateException())), kept = true)
        assertTrue(once, "next time you open" in once)
    }

    /* What only a newer version can finish is said as that. Fails if the items are said not to open here. */
    @Test
    fun whatIsLeftForAnUpdateSaysSo() {
        val said = StopWords.keysWait("Sam", "Lisbon", RotationOutdated(), kept = true)
        assertTrue(said, said.endsWith("but some keys haven’t changed yet. Update HushOS to finish it."))
        // Not on this phone for after the update: that stays said.
        val lost = StopWords.keysWait("Sam", "Lisbon", RotationOutdated(), kept = false)
        assertTrue(lost, lost.endsWith("this phone has no room to remember it."))
    }
}
