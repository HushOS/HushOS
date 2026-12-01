package com.hushos.app.data.transfers

import com.hushos.core.PdfPagePlan
import com.hushos.core.RunControl
import com.hushos.core.pdfInspect
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/*
 * Edit pages on Android, as the app builds it (PdfPages.inspect and PdfPages.build over the core's
 * writer) from the shared fixtures in e2e/fixtures/pdfs: each output's pages in the order planned,
 * turned as planned, each page's own content and none of another's, no document information, and
 * refusals in the person's words. Drawing with PdfRenderer needs a device (PdfPagesDeviceTest).
 */
class PdfPagesTest {
    private val fixtures = File("../../../e2e/fixtures/pdfs")
    private fun fixture(name: String) = File(fixtures, name).readBytes()
    private fun control() = RunControl(30_000uL, null)

    private fun read(vararg names: String) = PdfPages.inspect(names.toList(), control(), read = { fixture(names[it]) })

    private fun build(names: List<String>, outputs: List<List<PdfPagePlan>>): List<ByteArray> {
        val read = PdfPages.inspect(names, control(), read = { fixture(names[it]) })
        val made = mutableListOf<ByteArray>()
        PdfPages.build(read.data, names, outputs, control()) { _, bytes -> made += bytes }
        return made
    }

    private fun ByteArray.find(needle: String, from: Int = 0): Int {
        val bytes = needle.toByteArray(Charsets.ISO_8859_1)
        outer@ for (i in from..size - bytes.size) {
            for (j in bytes.indices) if (this[i + j] != bytes[j]) continue@outer
            return i
        }
        return -1
    }

    /* The "(Page n)" each page's content draws, in the order the copied content streams are written. */
    private fun labels(pdf: ByteArray) = Regex("\\((Page \\d)\\) Tj").findAll(String(pdf, Charsets.ISO_8859_1)).map { it.groupValues[1] }.toList()

    private fun plan(source: Int, page: Int, rotate: Int) = PdfPagePlan(source.toUInt(), page.toUInt(), rotate.toUInt())

    @Test
    fun mergingKeepsThePlannedOrderAndRotations() {
        val made = build(listOf("plain.pdf", "rotated.pdf"), listOf(listOf(plan(0, 2, 0), plan(0, 0, 90), plan(1, 1, 0))))[0]
        // Read back by the core: three pages, sizes and turns as planned.
        val pages = pdfInspect(made, control()).pages
        assertEquals(listOf(400.0 to 600.0, 612.0 to 792.0, 720.0 to 405.0), pages.map { it.width to it.height })
        assertEquals(listOf(0u, 90u, 0u), pages.map { it.rotate })
        // And by the bytes: the pages' own content, in that order, and plain's page 2 (left out) not there.
        assertEquals(listOf("Page 3", "Page 1", "Page 2"), labels(made))
        assertEquals(-1, made.find("595 842"))
    }

    @Test
    fun splittingGivesEachRangeOnlyItsPages() {
        val ranges = PdfPages.ranges(3, setOf(0))
        assertEquals(listOf(0..0, 1..2), ranges)
        val made = build(listOf("plain.pdf"), ranges.map { range -> range.map { plan(0, it, 0) } })
        assertEquals(listOf("Page 1"), labels(made[0]))
        assertEquals(listOf("Page 2", "Page 3"), labels(made[1]))
        assertEquals("plain (pages 2–3).pdf", PdfPages.splitName("plain.pdf", 2, 3))
        assertEquals("plain (page 1).pdf", PdfPages.splitName("plain.pdf", 1, 1))
        assertEquals("plain (merged).pdf", PdfPages.mergedName("plain.pdf"))
        assertEquals("plain (images)", PdfPages.imagesFolderName("plain.pdf"))
        assertEquals("page 001.png", PdfPages.pageImageName(0, true))
        assertEquals("page 012.jpg", PdfPages.pageImageName(11, false))
    }

    @Test
    fun outputsCarryNoDocumentInformation() {
        val made = build(listOf("plain.pdf"), listOf(listOf(plan(0, 0, 0))))[0]
        for (needle in listOf("HUSHOS-CANARY-INFO-c37a", "/Info", "/Producer", "/Creator", "/CreationDate", "/ObjStm")) {
            assertEquals(needle, -1, made.find(needle))
        }
        assertTrue(made.find("%PDF-1.7") == 0)
    }

    @Test
    fun aPasswordIsRefusedAndWhatSavingLosesIsSaid() {
        try {
            read("encrypted.pdf")
            fail("a PDF with a password was read")
        } catch (refused: ImagesPdfRefused) {
            assertEquals("This PDF has a password. Remove it in another app, then try again.", refused.message)
        }
        try {
            read("plain.pdf", "encrypted.pdf")
            fail("a PDF with a password was read")
        } catch (refused: ImagesPdfRefused) {
            assertEquals("“encrypted.pdf” has a password. Remove it in another app, then try again.", refused.message)
        }
        try {
            read("tree-cycle.pdf")
            fail("a page tree that loops was read")
        } catch (refused: ImagesPdfRefused) {
            assertEquals("This PDF is damaged, or isn’t something HushOS can read.", refused.message)
        }
        val signed = read("signed.pdf").inspections[0]
        assertTrue(signed.signed && signed.form && !signed.outline)
        val form = read("outline-form.pdf").inspections[0]
        assertTrue(!form.signed && form.form && form.outline)
        assertFalse(read("unsigned-field.pdf").inspections[0].signed)
    }

    @Test
    fun anOutputPastTheHeapsShareIsRefusedAndACancelStopsTheWriter() {
        val read = read("plain.pdf")
        try {
            PdfPages.build(read.data, listOf("plain.pdf"), listOf(listOf(plan(0, 0, 0))), control(), maxOutput = 100) { _, _ -> fail("built past the limit") }
            fail("an output past the limit was made")
        } catch (refused: ImagesPdfRefused) {
            assertEquals("“The PDF” would be too large to make on this phone. Split it into smaller files.", refused.message)
        }
        val stopped = control().also { it.cancel() }
        try {
            PdfPages.build(read.data, listOf("plain.pdf"), listOf(listOf(plan(0, 0, 0))), stopped) { _, _ -> fail("built after a cancel") }
            fail("a cancelled run built")
        } catch (_: Exception) {
        }
    }

    @Test
    fun limitsFollowTheMemoryAndTheHeap() {
        val roomy = PdfPages.limits(8L shl 30)
        assertEquals(256uL shl 20, roomy.maxInputBytes)
        // A 192 MB heap holds an array of a third of it: 64 MB in, the card at half of that.
        val heap = PdfPages.limits(8L shl 30, 192L shl 20)
        assertEquals(64uL shl 20, heap.maxInputBytes)
        assertEquals(32uL shl 20, heap.cardBytes)
        assertEquals(PdfPages.Stage.FINE, PdfPages.stage(1, 32L shl 20, heap))
        assertEquals(PdfPages.Stage.OFFER, PdfPages.stage(1, (32L shl 20) + 1, heap))
        assertEquals(PdfPages.Stage.CEILING, PdfPages.stage(1, (64L shl 20) + 1, heap))
        assertEquals(PdfPages.Stage.CEILING, PdfPages.stage(101, 1, roomy))
        assertEquals(PdfPages.Stage.OFFER, PdfPages.imagesStage(51, roomy))
        assertEquals(PdfPages.Stage.CEILING, PdfPages.imagesStage(501, roomy))
    }

    @Test
    fun aPageTooLargeIsRefusedBeforeAnythingIsPlanned() {
        val letter = com.hushos.core.PdfPage(612.0, 792.0, 0u)
        val huge = com.hushos.core.PdfPage(1e15, 1e15, 0u)
        val inspection = com.hushos.core.PdfInspection(listOf(letter, huge), false, false, false)
        assertEquals(listOf(1275 to 1650), PdfPages.imagePlan(listOf(plan(0, 0, 0)), listOf(inspection), 150u, 40_000_000L))
        // Each side of the huge page is 2^32 pixels, past an Int: refused by its number, never wrapped below the cap.
        try {
            PdfPages.imagePlan(listOf(plan(0, 0, 0), plan(0, 1, 0)), listOf(inspection), 150u, 40_000_000L)
            fail("a page past the cap was planned")
        } catch (refused: ImagesPdfRefused) {
            assertEquals("Page 2 is too large to save as an image at this resolution. Choose 150 dpi, or fewer pages.", refused.message)
        }
    }

    @Test
    fun aFailedSaveSaysWhatMayStillBeThere() {
        val reason = ImagesPdfRefused("Page 2 is too large.")
        val left = SaveRunStopped(SaveRunStopped.Reason.FAILED, "Some of what was made may still be there.", SaveCleanup.LEFT)
        assertEquals("Page 2 is too large. Some of what was made may still be there.", PdfPages.afterStop(reason, left).message)
        val clean = SaveRunStopped(SaveRunStopped.Reason.FAILED, "Nothing was saved.", SaveCleanup.DELETED)
        assertTrue(PdfPages.afterStop(reason, clean) === reason)
        val session = SaveRunStopped(SaveRunStopped.Reason.FAILED, "Signed out.", SaveCleanup.DELETED, sessionRefused = true)
        assertTrue(PdfPages.afterStop(reason, session) === session)
        assertTrue(PdfPages.afterStop(kotlinx.coroutines.CancellationException(), clean) === clean)
    }

    /* A PDF of `count` blank pages, written out with its cross-reference table. */
    private fun manyPages(count: Int): ByteArray {
        val out = StringBuilder("%PDF-1.7\n")
        val offsets = mutableListOf<Int>()
        fun add(body: String) {
            offsets += out.length
            out.append("${offsets.size} 0 obj\n$body\nendobj\n")
        }
        add("<< /Type /Catalog /Pages 2 0 R >>")
        add("<< /Type /Pages /Kids [${(0 until count).joinToString(" ") { "${it + 3} 0 R" }}] /Count $count >>")
        repeat(count) { add("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>") }
        val xref = out.length
        out.append("xref\n0 ${offsets.size + 1}\n0000000000 65535 f \n")
        offsets.forEach { out.append(String.format("%010d 00000 n \n", it)) }
        out.append("trailer\n<< /Size ${offsets.size + 1} /Root 1 0 R >>\nstartxref\n$xref\n%%EOF\n")
        return out.toString().toByteArray(Charsets.ISO_8859_1)
    }

    @Test
    fun pdfsPastTwoThousandPagesTogetherAreRefusedTogether() {
        val many = manyPages(1_999)
        val plain = fixture("plain.pdf")
        // Alone, each is fine; together they have 2,002 pages, and the words say so, not that plain.pdf has 2,000.
        assertEquals(1_999, PdfPages.inspect(listOf("many.pdf"), control(), read = { many }).inspections[0].pages.size)
        try {
            PdfPages.inspect(listOf("many.pdf", "plain.pdf"), control(), read = { listOf(many, plain)[it] })
            fail("2,002 pages were read")
        } catch (refused: ImagesPdfRefused) {
            assertEquals("These PDFs have more than 2,000 pages together, too many to edit here.", refused.message)
        }
    }

    @Test
    fun aGeneratedNameStaysWithinDrivesLimitItsEndingWhole() {
        // 250 code points before ".pdf", emoji where the cut falls (two chars each, so a cut by char splits one).
        val long = "é".repeat(200) + "😀".repeat(50) + ".pdf"
        val made = listOf(PdfPages.splitName(long, 1, 2000), PdfPages.mergedName(long), PdfPages.imagesFolderName(long))
        for (name in made) {
            assertTrue(name, name.codePointCount(0, name.length) <= 255)
            // No half of an emoji left behind: every high surrogate has its low one, and none is alone.
            assertTrue(name, name.indices.none { i ->
                (name[i].isHighSurrogate() && name.getOrNull(i + 1)?.isLowSurrogate() != true) ||
                    (name[i].isLowSurrogate() && name.getOrNull(i - 1)?.isHighSurrogate() != true)
            })
        }
        assertTrue(made[0].endsWith("😀 (pages 1–2000).pdf"))
        assertTrue(made[1].endsWith(" (merged).pdf"))
        assertTrue(made[2].endsWith(" (images)"))
        assertEquals("a".repeat(242) + " (merged).pdf", PdfPages.mergedName("a".repeat(242) + ".pdf"))
    }

    @Test
    fun pagesAreSizedByWhatTheirCropBoxShows() {
        // cropped.pdf: Letter cropped 36 points in; an A4 page under a tree's CropBox reaching past it; a CropBox that
        // misses its page (the MediaBox shown).
        val pages = read("cropped.pdf").inspections[0].pages
        assertEquals(listOf(540.0 to 720.0, 400.0 to 300.0, 400.0 to 600.0), pages.map { it.width to it.height })
        // Save as images sizes each image from it: 1125 by 1500 at 150 dpi, not the MediaBox's 1275 by 1650.
        assertEquals(listOf(1125 to 1500), PdfPages.imagePlan(listOf(plan(0, 0, 0)), read("cropped.pdf").inspections, 150u, 40_000_000L))
    }

    @Test
    fun theRoomASaveReservesCountsOnlyThePagesKept() {
        // One page kept of a hundred: a hundredth of the PDF, not all of it.
        assertEquals(listOf(10L), PdfPages.outputSizes(listOf(1000L), listOf(100), listOf(listOf(plan(0, 41, 0)))))
        // Merged then split: four pages of four and one of two, then the other one of two.
        val outputs = listOf(listOf(plan(0, 0, 0), plan(0, 1, 0), plan(0, 2, 0), plan(0, 3, 0), plan(1, 0, 0)), listOf(plan(1, 1, 0)))
        assertEquals(listOf(1500L, 500L), PdfPages.outputSizes(listOf(1000L, 1000L), listOf(4, 2), outputs))
    }

    @Test
    fun saveAsImagesHoldsItsPixelsToTheHeap() {
        // A 256 MB heap holds the PDFs read (a third of it, at most) and a sixth kept back for the app: a page's PNG
        // may take twelve bytes a pixel of what is left while made, so 11,184,810 pixels. A roomy heap keeps the
        // core's 40 million.
        assertEquals(11_184_810uL, PdfPages.limits(8L shl 30, 256L shl 20).imagesMaxPixels)
        assertEquals(40_000_000uL, PdfPages.limits(8L shl 30, 1L shl 30).imagesMaxPixels)
        // A 192 MB heap: Letter at 150 dpi (2.1 million) fits; at 300 dpi (8.4 million) it is refused before drawing.
        val small = PdfPages.limits(8L shl 30, 192L shl 20).imagesMaxPixels.toLong()
        assertEquals(8_388_608L, small)
        val letter = com.hushos.core.PdfInspection(listOf(com.hushos.core.PdfPage(612.0, 792.0, 0u)), false, false, false)
        assertEquals(listOf(1275 to 1650), PdfPages.imagePlan(listOf(plan(0, 0, 0)), listOf(letter), 150u, small))
        try {
            PdfPages.imagePlan(listOf(plan(0, 0, 0)), listOf(letter), 300u, small)
            fail("a page past a small heap's share was planned")
        } catch (_: ImagesPdfRefused) {
        }
    }
}
