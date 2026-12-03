package com.hushos.app.ui

import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.vault.Opened
import com.hushos.core.NodeMetadata
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/*
 * Kind, the order the web's sort.test.ts and iOS's SortKeyTests pin with the same names: folders
 * first by name, then files grouped by the core's kind order (alphabetical, Other last), names in
 * natural order within a kind ("a2" before "a10").
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class SortItemsTest {
    private fun item(name: String, folder: Boolean = false) = Opened(
        NodeView(name, "ws", "parent", if (folder) "folder" else "file", 1uL, 1uL, "", 1uL, "", null, null, null, null),
        NodeMetadata(name, null, if (folder) null else 1uL, null, emptyMap()),
    )

    // Shuffled on purpose: one file of most kinds, three images, two of no known type, and a
    // folder whose name ends like an archive.
    private val mixed = listOf(
        item("clip.mov"), item("payload.bin"), item("b.png"), item("Zeta", folder = true), item("budget.xlsx"), item("a10.PNG"),
        item("Report.pdf"), item("README"), item("main.rs"), item("Shots.zip", folder = true), item("a2.jpg"), item("song.mp3"),
        item("notes.md"), item("deck.key"), item("backup.tar.gz"),
    )

    @Test fun kindPutsFoldersFirstThenGroupsFilesByKindWithNamesInOrderAndUnknownTypesLast() {
        assertEquals(
            listOf(
                "Shots.zip", "Zeta",
                "backup.tar.gz", // Archive
                "song.mp3", // Audio
                "main.rs", // Code
                "notes.md", // Document
                "a2.jpg", "a10.PNG", "b.png", // Image
                "Report.pdf", // PDF
                "deck.key", // Presentation
                "budget.xlsx", // Spreadsheet
                "clip.mov", // Video
                "payload.bin", "README", // Other
            ),
            sortItems(mixed, "kind", ascending = true).map { it.name },
        )
    }

    @Test fun kindDescendingReversesTheKindsButKeepsFoldersFirstAndNamesAToZ() {
        assertEquals(
            listOf(
                "Shots.zip", "Zeta",
                "payload.bin", "README", // Other
                "clip.mov", "budget.xlsx", "deck.key", "Report.pdf",
                "a2.jpg", "a10.PNG", "b.png", // Image
                "notes.md", "main.rs", "song.mp3", "backup.tar.gz",
            ),
            sortItems(mixed, "kind", ascending = false).map { it.name },
        )
    }

    /*
     * Name as the web and iPhone order it: numbers by their value, capitals and accents never moving a name away from its
     * letter. Fails if "a10" comes before "a2", or "Élan" after "zoo".
     */
    @Test fun namesAreInNaturalOrder() {
        val rows = listOf("a10.txt", "zoo.txt", "B 2", "Élan.txt", "a2.txt", "file.txt", "IMG_0100.jpg", "IMG_99.jpg", "b 10").map { item(it) } + item("z", folder = true)
        val sorted = listOf("z", "a2.txt", "a10.txt", "B 2", "b 10", "Élan.txt", "file.txt", "IMG_99.jpg", "IMG_0100.jpg", "zoo.txt")
        assertEquals(sorted, sortItems(rows, "name", ascending = true).map { it.name })
        assertEquals(sorted, rows.sortedWith(com.hushos.app.data.drive.NameOrder.rows).map { it.name })
        assertEquals(listOf("z") + sorted.drop(1).reversed(), sortItems(rows, "name", ascending = false).map { it.name })
    }

    /* A name that starts with its only dot has no type, and a type in capitals is the type: each asked of the core as itself. */
    @Test fun kindsAreTheCoresForEveryShapeOfName() {
        val names = listOf(".png", "x.PNG", "y.png", "png", "z.", "a.tar.png", "w.zip")
        val sorted = sortItems(names.map { item(it) }, "kind", ascending = true).map { it.name }
        assertEquals(listOf("w.zip", "a.tar.png", "x.PNG", "y.png"), sorted.take(4))
        assertEquals(setOf(".png", "png", "z."), sorted.drop(4).toSet())
    }

    /*
     * In the phone's own language: Swedish lists Å after Z, English beside A, and rows sorted in one are sorted afresh in the
     * other. Fails if a letter's mark is thrown away, or the language the app started in stays.
     */
    @Test fun namesFollowThePhonesLanguage() {
        val rows = listOf("Zebra.txt", "Åland.txt", "Apa 10.txt", "Apa 2.txt").map { item(it) }
        val before = java.util.Locale.getDefault()
        fun inLanguage(tag: String): List<String> {
            java.util.Locale.setDefault(java.util.Locale.forLanguageTag(tag))
            return sortItems(rows, "name", ascending = true).map { it.name }
        }
        try {
            assertEquals(listOf("Åland.txt", "Apa 2.txt", "Apa 10.txt", "Zebra.txt"), inLanguage("en-GB"))
            assertEquals(listOf("Apa 2.txt", "Apa 10.txt", "Zebra.txt", "Åland.txt"), inLanguage("sv-SE"))
            assertEquals(listOf("Åland.txt", "Apa 2.txt", "Apa 10.txt", "Zebra.txt"), inLanguage("en-GB"))
        } finally {
            java.util.Locale.setDefault(before)
        }
    }

    /* Two rows of one name keep their place whichever comes first, capitals being no difference. */
    @Test fun rowsOfOneNameKeepTheirOrder() {
        fun named(id: String, name: String) = Opened(item(id).node, NodeMetadata(name, null, 1uL, null, emptyMap()))
        val twins = listOf(named("1", "Plan.txt"), named("2", "plan.txt"), named("3", "PLAN.txt"))
        for (order in listOf(twins, twins.reversed())) assertEquals(listOf("1", "2", "3"), sortItems(order, "name", ascending = true).map { it.id })
    }
}
