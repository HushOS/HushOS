package com.hushos.app.ui.viewers

import com.hushos.app.data.vault.Opened
import com.hushos.core.NodeMetadata
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.VersionView
import com.hushos.app.data.drive.olderThan
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/*
 * What the in-app viewer pages through (ImageViewer). A wrong list is what a person sees: a swipe that lands on a file
 * the viewer can't draw, pages out of the order the folder shows, the viewer opening on another file than the one
 * tapped (or a share's file with the same id), a PDF offered where PdfRenderer can't read it from memory, or an image
 * read into an array the heap can't hold.
 */
class ViewerPagesTest {
    private fun file(name: String, id: String = name, workspace: String = "ws", mime: String? = null): Opened {
        val version = VersionView("v-$id", "o", "", "ready", 3u, 1, "n", null, null, null)
        val node = NodeView(id, workspace, "folder", "file", 1uL, 1uL, "", 1uL, "", version, null, null, null)
        return Opened(node, NodeMetadata(name, mime, null, null, emptyMap()))
    }

    private fun folder(name: String): Opened {
        val node = NodeView(name, "ws", "folder", "folder", 1uL, 1uL, "", 1uL, "", null, null, null, null)
        return Opened(node, NodeMetadata(name, null, null, null, emptyMap()))
    }

    // The folder as the list shows it, sorted by date: not by name, and with things the viewer can't show between.
    private val listed = listOf(
        folder("Holiday"),
        file("zebra.jpg"),
        file("notes.md"),
        file("scan.pdf"),
        file("apple.PNG"),
        file("photos.zip"),
        file("IMG_0042", mime = "image/heic"),
        file("readme.txt"),
    )

    @Test
    fun onlyWhatTheViewerShowsInTheListsOwnOrder() {
        val viewing = ViewerPages.of(listed[4], listed, sdk = 34)!!
        assertEquals(listOf("zebra.jpg", "scan.pdf", "apple.PNG", "IMG_0042"), viewing.pages.map { it.name })
        // It opens on the file tapped, not the first of the folder.
        assertEquals("apple.PNG", viewing.pages[viewing.start].name)
    }

    @Test
    fun pdfsOnlyWhereTheyCanBeDrawnFromMemory() {
        // memfd_create is Android 11's: before it a PDF opens in another app, and the pages skip it.
        val old = ViewerPages.of(listed[1], listed, sdk = 29)!!
        assertEquals(listOf("zebra.jpg", "apple.PNG", "IMG_0042"), old.pages.map { it.name })
        assertNull(ViewerPages.of(listed[3], listed, sdk = 29))
        assertEquals(ViewerPages.Kind.PDF, ViewerPages.kindOf(file("Report.PDF"), sdk = 30))
    }

    @Test
    fun anythingElseOpensAsBefore() {
        assertNull(ViewerPages.of(listed[2], listed, sdk = 34))
        assertNull(ViewerPages.of(listed[5], listed, sdk = 34))
        assertNull(ViewerPages.of(listed[0], listed, sdk = 34))
    }

    @Test
    fun aFileNotInTheListPagesNowhere() {
        // A link straight to a file: just that file, never the first of some other list.
        val alone = file("view.jpg", id = "elsewhere")
        val viewing = ViewerPages.of(alone, listed, sdk = 34)!!
        assertEquals(listOf("view.jpg"), viewing.pages.map { it.name })
        assertEquals(0, viewing.start)
    }

    @Test
    fun theStartIsTheRowOfItsOwnWorkspace() {
        // Someone's share can hold a node whose id is the same as one of this account's: the tapped one opens.
        val mine = file("a.jpg", id = "same", workspace = "mine")
        val theirs = file("b.jpg", id = "same", workspace = "THEIRS")
        val viewing = ViewerPages.of(file("b.jpg", id = "same", workspace = "theirs"), listOf(mine, theirs), sdk = 34)!!
        assertEquals(1, viewing.start)
        assertEquals("b.jpg", viewing.pages[viewing.start].name)
    }

    @Test
    fun aThirdOfTheHeapAtMost() {
        val heap = 384L shl 20
        assertTrue(ViewerPages.fits(128L shl 20, heap))
        assertFalse(ViewerPages.fits((128L shl 20) + 1, heap))
        assertTrue(ViewerPages.fits(0, heap))
        assertFalse(ViewerPages.fits(-1, heap))
    }

    private fun inFolder(name: String, id: String = name, workspace: String = "ws"): Opened = file(name, id, workspace)

    @Test
    fun aStaleListingNeverClosesTheViewerButOneThatShowedThePageDoes() {
        val a = inFolder("a.jpg"); val b = inFolder("b.jpg"); val c = inFolder("c.jpg")
        // The folder's listing was loaded before b and c were added (they came from Recent): nothing leaves.
        val stale = mapOf("folder" to listOf(a))
        val (first, seen) = ViewerPages.reconcile(listOf(a, b, c), stale, emptySet())
        assertEquals(listOf("a.jpg", "b.jpg", "c.jpg"), first.map { it.name })
        // A newer listing shows all three, b renamed: the new name shows.
        val renamed = Opened(b.node, com.hushos.core.NodeMetadata("bridge.jpg", null, null, null, emptyMap()))
        val (second, seenAll) = ViewerPages.reconcile(listOf(a, b, c), mapOf("folder" to listOf(a, renamed, c)), seen)
        assertEquals(listOf("a.jpg", "bridge.jpg", "c.jpg"), second.map { it.name })
        // Then b is trashed: a listing that showed it no longer does, and only it leaves.
        val (third, _) = ViewerPages.reconcile(listOf(a, b, c), mapOf("folder" to listOf(a, c)), seenAll)
        assertEquals(listOf("a.jpg", "c.jpg"), third.map { it.name })
        // The viewer stays on c, by workspace and node, though it moved from index 2 to 1.
        assertEquals(1, ViewerPages.indexOf(third, ViewerPages.key(c), 2))
    }

    @Test
    fun aRowOfAnotherWorkspaceWithTheSameIdIsNotThePage() {
        val mine = inFolder("a.jpg", id = "same", workspace = "mine")
        val theirs = inFolder("b.jpg", id = "same", workspace = "theirs")
        val (_, seen) = ViewerPages.reconcile(listOf(mine), mapOf("folder" to listOf(mine)), emptySet())
        // The folder now lists only another workspace's node of that id: the page was removed, not replaced by it.
        val (shown, _) = ViewerPages.reconcile(listOf(mine), mapOf("folder" to listOf(theirs)), seen)
        assertTrue(shown.isEmpty())
    }

    @Test
    fun aFamilysClearMatchesPagesByWorkspaceNeverByIdAlone() {
        val viewing = ViewerPages.of(inFolder("a.jpg", id = "n1", workspace = "mine"), listOf(inFolder("a.jpg", id = "n1", workspace = "mine")), sdk = 34)!!
        // The family's workspace holds a node with the same id: this account's own picture stays open.
        assertFalse(ViewerPages.inWorkspaces(viewing, setOf("family-ws")))
        assertTrue(ViewerPages.inWorkspaces(viewing, setOf("MINE")))
    }

    @Test
    fun aZoomedLetterboxedPhotoPansOnlyAcrossWhatOverhangs() {
        // A 4:3 photo in a 1080 by 2000 portrait view fits 1080 by 810. At twice the size it overhangs sideways by 1080
        // and not at all down (1620 < 2000): it may move 540 across and nothing up or down.
        val (x, y) = ViewerPages.panLimit(1080f, 2000f, 4000f, 3000f, 2f)
        assertEquals(540f, x, 0.01f)
        assertEquals(0f, y, 0.01f)
        // At four times it overhangs down too: (3240 - 2000) / 2.
        assertEquals(620f, ViewerPages.panLimit(1080f, 2000f, 4000f, 3000f, 4f).second, 0.01f)
        // At its own size, nowhere.
        assertEquals(0f to 0f, ViewerPages.panLimit(1080f, 2000f, 4000f, 3000f, 1f))
    }

    @Test
    fun gifsAndAnimatedWebpGetAnAnimatedDecodeStillOnesDoNot() {
        fun bytes(text: String, extra: Int = 0) = text.toByteArray(Charsets.ISO_8859_1) + ByteArray(extra)
        assertTrue(ViewerPages.mayAnimate(bytes("GIF89a", 10)))
        assertTrue(ViewerPages.mayAnimate(bytes("GIF87a", 10)))
        val animated = bytes("RIFF\u0000\u0000\u0000\u0000WEBPVP8X\u0000\u0000\u0000\u0000\u0002", 10)
        assertTrue(ViewerPages.mayAnimate(animated))
        val still = bytes("RIFF\u0000\u0000\u0000\u0000WEBPVP8X\u0000\u0000\u0000\u0000\u0010", 10)
        assertFalse(ViewerPages.mayAnimate(still))
        assertFalse(ViewerPages.mayAnimate(bytes("RIFF\u0000\u0000\u0000\u0000WEBPVP8 ", 10)))
        assertFalse(ViewerPages.mayAnimate(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0)))
    }

    private fun sized(name: String, size: Long): Opened {
        val f = file(name)
        return Opened(f.node, NodeMetadata(name, null, size.toULong(), null, emptyMap()))
    }

    @Test
    fun theSizeJudgedIsTheRowAsItIsNowAndAKeptCopysOwn() = kotlinx.coroutines.runBlocking {
        val heap = 300L
        // The tapped row is too large, but another member replaced it with a smaller version: it is read.
        var read: Opened? = null
        val bytes = ViewerRead.bytes(sized("p.jpg", 200), heap, null, admitted = false, keptOnly = false, current = { sized("p.jpg", 50) }) { read = it; ByteArray(3) }
        assertEquals(3, bytes.size)
        assertEquals(50L, read!!.size)
        // The other way round: the tapped row was small, the file now isn't. Refused, nothing read.
        read = null
        val refused = runCatching { ViewerRead.bytes(sized("p.jpg", 50), heap, null, admitted = false, keptOnly = false, current = { sized("p.jpg", 200) }) { read = it; ByteArray(0) } }
        assertTrue(refused.exceptionOrNull() is ViewerTooLarge)
        assertNull(read)
        // A kept copy is judged by its own length, and read from it, not from the drive.
        val kept = java.io.File.createTempFile("kept", ".jpg").apply { writeBytes(ByteArray(120)); deleteOnExit() }
        val tooBig = runCatching { ViewerRead.bytes(sized("p.jpg", 10), heap, kept, admitted = true, keptOnly = true, current = { throw AssertionError("read from the drive") }) { ByteArray(0) } }
        assertTrue(tooBig.exceptionOrNull() is ViewerTooLarge)
        kept.writeBytes(ByteArray(7))
        assertEquals(7, ViewerRead.bytes(sized("p.jpg", 10), heap, kept, admitted = true, keptOnly = true, current = { throw AssertionError("read from the drive") }) { ByteArray(0) }.size)
    }

    @Test
    fun aCopyNoLongerAdmittedIsNeverReadFromAnywhere() = kotlinx.coroutines.runBlocking {
        val kept = java.io.File.createTempFile("kept", ".jpg").apply { writeBytes(ByteArray(7)); deleteOnExit() }
        val drive: suspend (Opened) -> Opened = { throw AssertionError("fell back to the drive") }
        val reader: suspend (Opened) -> ByteArray = { throw AssertionError("read through the drive") }
        // Its folder was proven a family's (or let go of) since it was kept: refused, the copy left unread.
        val proven = runCatching { ViewerRead.bytes(sized("p.jpg", 7), 300, kept, admitted = false, keptOnly = true, current = drive, read = reader) }
        assertTrue(proven.exceptionOrNull() is ViewerRefused)
        // A page opened from On this phone whose copy wasn't admitted has none here: refused, never found another way.
        val none = runCatching { ViewerRead.bytes(sized("p.jpg", 7), 300, null, admitted = false, keptOnly = true, current = drive, read = reader) }
        assertTrue(none.exceptionOrNull() is ViewerRefused)
        // A drive row whose copy this phone keeps, no longer admitted: the copy isn't read either.
        val rediscovered = runCatching { ViewerRead.bytes(sized("p.jpg", 7), 300, kept, admitted = false, keptOnly = false, current = drive, read = reader) }
        assertTrue(rediscovered.exceptionOrNull() is ViewerRefused)
    }

    private fun versioned(name: String, seq: Long): Opened {
        val version = VersionView("v$seq", "o", "", "ready", 3u, 1, "n", null, null, null)
        val node = NodeView("same", "ws", "folder", "file", 1uL, 1uL, "", seq.toULong(), "", version, null, null, null)
        return Opened(node, NodeMetadata(name, null, null, null, emptyMap()))
    }

    @Test
    fun aListingOlderThanTheRowItWasOpenedFromNeverReplacesIt() {
        val newer = versioned("renamed.jpg", 5)
        val older = versioned("old.jpg", 2)
        assertTrue(older.node.olderThan(newer.node))
        val (shown, _) = ViewerPages.reconcile(listOf(newer), mapOf("folder" to listOf(older)), emptySet())
        assertEquals(listOf("renamed.jpg"), shown.map { it.name })
        // A newer listing does replace it.
        val (later, _) = ViewerPages.reconcile(listOf(older), mapOf("folder" to listOf(newer)), emptySet())
        assertEquals(listOf("renamed.jpg"), later.map { it.name })
    }

    @Test
    fun aKeptCopyIsHandedOnOnlyWhileItMayLeaveAndIsStillThere() {
        val copy = java.io.File.createTempFile("kept", ".jpg").apply { writeBytes(ByteArray(3)); deleteOnExit() }
        // A page from On this phone: its own copy, still there, allowed to leave.
        assertTrue(ViewerRead.mayHandOn(copy, mayLeave = true, keptOnly = true))
        // Another vault let its folder go since the viewer opened: refused, though the copy was captured as fine.
        assertFalse(ViewerRead.mayHandOn(copy, mayLeave = false, keptOnly = true))
        // No admitted copy at all: never found another way.
        assertFalse(ViewerRead.mayHandOn(null, mayLeave = true, keptOnly = true))
        // A drive row whose kept copy may no longer leave: Open with would hand that copy on, so it is refused.
        assertFalse(ViewerRead.mayHandOn(copy, mayLeave = false, keptOnly = false))
        // A drive row with no kept copy downloads as before.
        assertTrue(ViewerRead.mayHandOn(null, mayLeave = false, keptOnly = false))
        copy.delete()
        // Its copy gone from the phone: nothing to hand on.
        assertFalse(ViewerRead.mayHandOn(copy, mayLeave = true, keptOnly = true))
    }

    @Test
    fun trashIsOfferedOnlyWhenTheIdResolvesToThisRow() {
        // An editor's share of one file whose id is also one of this account's own: the trash, asked by id, would move
        // this account's file, so the viewer offers no Move to Trash for the share's.
        val theirs = file("photo.jpg", id = "same", workspace = "theirs")
        val mine = file("other.jpg", id = "same", workspace = "mine")
        assertFalse(ViewerPages.trashTargets(theirs, mine))
        assertTrue(ViewerPages.trashTargets(mine, mine))
        assertTrue(ViewerPages.trashTargets(theirs, file("photo.jpg", id = "same", workspace = "THEIRS")))
        // Not found here: it would fall back to this account's workspace, so not offered either.
        assertFalse(ViewerPages.trashTargets(theirs, null))
    }

    /*
     * A page from On this phone shows the copy kept here, version 1; another device's version 2 reaches the folder's listing
     * while it is open. The page keeps version 1's row, so the name, size, date and mark are those of the picture shown. Fails
     * if the newer row describes the older copy. A page read from the drive takes the newer row, and a rename of the kept
     * version shows.
     */
    @Test
    fun aKeptPageKeepsTheDetailsOfTheVersionItShows() {
        val kept = inFolder("beach.jpg")
        val replaced = Opened(kept.node.copy(changeSeq = 9, metadataVersion = 2uL, currentVersion = kept.node.currentVersion!!.copy(id = "v-2")),
            NodeMetadata("beach, cropped.jpg", null, null, null, emptyMap()))
        val listing = mapOf("folder" to listOf(replaced))
        val (shown, _) = ViewerPages.reconcile(listOf(kept), listing, emptySet(), fromKept = setOf(ViewerPages.key(kept)))
        assertEquals(listOf("beach.jpg" to "v-beach.jpg"), shown.map { it.name to it.node.currentVersion?.id })
        assertEquals(listOf("beach, cropped.jpg"), ViewerPages.reconcile(listOf(kept), listing, emptySet()).first.map { it.name })
        val renamed = Opened(kept.node.copy(changeSeq = 8, metadataVersion = 2uL), NodeMetadata("sea.jpg", null, null, null, emptyMap()))
        assertEquals(listOf("sea.jpg"), ViewerPages.reconcile(listOf(kept), mapOf("folder" to listOf(renamed)), emptySet(), setOf(ViewerPages.key(kept))).first.map { it.name })
    }

    /*
     * b.jpg opened from Recent and moved to the Trash from the viewer: its folder was never open, so no listing shows it gone,
     * and the server's own answer takes the page away. Fails if the viewer goes on showing a file that is in the Trash, with
     * its menu.
     */
    @Test
    fun aFileTrashedFromAPageOpenedFromRecentLeavesThePages() {
        val a = inFolder("a.jpg"); val b = inFolder("b.jpg")
        val (shown, _) = ViewerPages.reconcile(listOf(a, b), emptyMap(), emptySet()) { it.id == b.id }
        assertEquals(listOf("a.jpg"), shown.map { it.name })
    }
}
