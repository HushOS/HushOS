package com.hushos.app.ui.drive

import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.vault.RotationStuck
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
}
