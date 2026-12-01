package com.hushos.app.ui

import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.vault.Opened
import com.hushos.core.NodeMetadata
import org.junit.Assert.assertEquals
import org.junit.Test

/*
 * Kind, the order the web's sort.test.ts and iOS's SortKeyTests pin with the same names: folders
 * first by name, then files grouped by the core's kind order (alphabetical, Other last), names in
 * this list's Name order within a kind (case-insensitive, so "a10" before "a2" here, unlike the
 * natural order of the web and iOS).
 */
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
                "a10.PNG", "a2.jpg", "b.png", // Image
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
                "a10.PNG", "a2.jpg", "b.png", // Image
                "notes.md", "main.rs", "song.mp3", "backup.tar.gz",
            ),
            sortItems(mixed, "kind", ascending = false).map { it.name },
        )
    }
}
