package com.hushos.app.data.drive

import com.hushos.app.data.vault.RestoredItem
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/* What a restored item's row and Info say, and for how long (the iPhone's twin is in KeptTests.swift). */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class RestoredMarksTest {
    @get:Rule val folder = TemporaryFolder()
    private val carol = "c1c26e88-6ce1-4df7-8255-6541e9bc5bdc"
    private val now = 1_800_000_000_000L
    private val day = 24L * 60 * 60 * 1000
    private fun words(marks: RestoredMarks, n: Int, above: List<String> = emptyList(), at: Long = now) =
        marks.words("w", "$n", above, "me", at) { if (it == carol) "Carol Jones" else null }

    @Test
    fun aRestoredItemSaysWhoseChangeItWasUntilItIsLookedAt() {
        val file = folder.root.resolve(RestoredMarks.FILE)
        val marks = listOf(1 to carol, 2 to null, 3 to "me", 4 to "someone").fold(RestoredMarks()) { all, (n, by) -> all.with(RestoredItem("W", "$n", by), now) }
        assertEquals("Restored after Carol’s change", words(marks, 1))
        assertEquals("Restored after a change by someone else", words(marks, 2))
        assertEquals("Restored after a change", words(marks, 3))
        // Nobody this person has a name for.
        assertEquals("Restored after a change by someone else", words(marks, 4))
        // Nor one who goes by an address, or by nothing.
        for (name in listOf("carol@example.org", "Someone", " ")) assertEquals("Restored after a change by someone else", marks.words("w", "1", emptyList(), "me", now) { name })
        // Inside a folder that says it itself, and after thirty days.
        assertNull(words(marks, 1, above = listOf("9", "2")))
        assertNull(words(marks, 1, at = now + 31 * day))
        // Kept over a launch, gone once looked at.
        marks.save(file)
        val again = RestoredMarks.read(file, now + day)
        assertNotNull(words(again, 1))
        val seen = again.without("w", listOf("1")).also { it.save(file) }
        assertNull(words(seen, 1))
        assertNull(words(RestoredMarks.read(file, now), 1))
        assertNull(words(RestoredMarks.read(file, now + 31 * day), 2))
        // Two thousand at most, the oldest first to go.
        val many = (10 until 10 + RestoredMarks.MOST).fold(seen) { all, n -> all.with(RestoredItem("w", "$n", null), now) }
        assertNull(words(many, 2))
        assertNotNull(words(many, 10))
    }
}
