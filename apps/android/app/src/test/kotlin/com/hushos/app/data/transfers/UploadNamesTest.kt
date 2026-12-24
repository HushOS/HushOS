package com.hushos.app.data.transfers

import com.hushos.app.data.transfers.UploadNames.Placement.Clash
import com.hushos.app.data.transfers.UploadNames.Placement.Free
import org.junit.Assert.assertEquals
import org.junit.Test

/* Each picked file is placed on its own, by its position in the pick: two picks can share a name. */
class UploadNamesTest {
    @Test
    fun twoFreePicksOfOneNameLandUnderTwoNames() {
        val taken = mutableSetOf("day 1", "cover.jpg")
        val placed = UploadNames.place(listOf("Notes.txt", "Notes.txt"), listOf("Cover.jpg"), taken)
        assertEquals(listOf(Free("Notes.txt"), Free("Notes (2).txt")), placed)
        assertEquals(setOf("day 1", "cover.jpg", "notes.txt", "notes (2).txt"), taken)
    }

    @Test
    fun aDifferentCaseIsStillTheSameName() {
        val placed = UploadNames.place(listOf("notes.txt", "NOTES.TXT", "Notes.txt"), emptyList(), mutableSetOf())
        assertEquals(listOf(Free("notes.txt"), Free("NOTES (2).TXT"), Free("Notes (3).txt")), placed)
    }

    @Test
    fun everyPickOfATakenNameIsItsOwnQuestion() {
        val placed = UploadNames.place(listOf("Notes.txt", "Plan.txt", "notes.txt"), listOf("Notes.txt"), mutableSetOf("notes.txt"))
        assertEquals(listOf(Clash, Free("Plan.txt"), Clash), placed)
    }

    @Test
    fun aMovedNameSkipsNamesAlreadyThere() {
        val placed = UploadNames.place(listOf("Notes.txt", "Notes.txt"), listOf("Notes (2).txt"), mutableSetOf("notes (2).txt"))
        assertEquals(listOf(Free("Notes.txt"), Free("Notes (3).txt")), placed)
    }

    @Test
    fun aFileMayShareItsNameWithAFolderThere() {
        assertEquals(listOf(Free("Day 1")), UploadNames.place(listOf("Day 1"), emptyList(), mutableSetOf("day 1")))
    }

    /* A Mac writes "é" as two letters; what is there may have it as one. */
    @Test
    fun aNameInAnotherSpellingIsTheSameName() {
        val (composed, apart) = "caf\u00e9.txt" to "cafe\u0301.txt"
        assertEquals(listOf(Clash), UploadNames.place(listOf(apart), listOf(composed), mutableSetOf()))
        val placed = UploadNames.place(listOf(composed, apart), emptyList(), mutableSetOf())
        assertEquals(listOf(Free(composed), Free("cafe\u0301 (2).txt")), placed)
    }

    /* Thousands of picks, half of one name, and one that takes a number itself. */
    @Test
    fun manyPicksOfOneNameEachGetTheirOwn() {
        val placed = UploadNames.place(List(5_000) { if (it % 2 == 0) "Photo.jpg" else "Photo ($it).jpg" }, emptyList(), mutableSetOf())
        assertEquals(5_000, placed.map { (it as Free).name.lowercase() }.toSet().size)
    }

    @Test
    fun freeNamesCountUpAndKeepTheExtension() {
        assertEquals("report.pdf", UploadNames.freeName("report.pdf", emptySet()))
        assertEquals("report (3).pdf", UploadNames.freeName("report.pdf", setOf("report.pdf", "report (2).pdf")))
        assertEquals("README (2)", UploadNames.freeName("README", setOf("readme")))
    }

    /*
     * A name of 255 code points, its stem emoji (two UTF-16 units each): the next free one is cut to 255 at a whole code point,
     * its suffix and extension kept. Fails if the suffix makes a name the core refuses on every try, or the cut splits an emoji.
     */
    @Test
    fun aNextFreeNameStaysWithinTheLimit() {
        val name = "😀".repeat(251) + ".txt"
        assertEquals("😀".repeat(247) + " (2).txt", UploadNames.freeName(name, setOf(name.lowercase())))
    }
}
