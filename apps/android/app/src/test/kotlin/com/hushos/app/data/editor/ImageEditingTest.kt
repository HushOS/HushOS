package com.hushos.app.data.editor

import com.hushos.app.data.vault.ChangesShown
import com.hushos.app.data.shownChanges
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.HeldDeleteUnsupported
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.VersionView
import com.hushos.app.data.transfers.FolderCount
import com.hushos.app.data.transfers.SaveAbortFate
import com.hushos.app.data.transfers.SaveItemFate
import com.hushos.app.data.transfers.SaveRoom
import com.hushos.app.data.transfers.SaveRun
import com.hushos.app.data.transfers.SaveRunJournal
import com.hushos.app.data.transfers.SaveRunWriter
import com.hushos.app.data.transfers.SaveSource
import com.hushos.app.data.transfers.SaveSources
import com.hushos.app.data.trust.Prior
import com.hushos.app.data.vault.EditSessionSave
import com.hushos.app.data.vault.FileHistory
import com.hushos.app.data.vault.HistoryPurge
import com.hushos.app.data.vault.HistoryTop
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.SaveStale
import com.hushos.app.data.vault.Vault
import com.hushos.core.EditedMark
import com.hushos.core.ImageEditOp
import com.hushos.core.TextInk
import com.hushos.core.Integrity
import com.hushos.core.NodeMetadata
import com.hushos.core.PlannedResult
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

/*
 * The image editor's decisions on the phone (ImageEditing.kt), held to the contract: which save an edit gets (a version, a
 * new file, or the question), the names a new file takes (through the core, against e2e/fixtures/images/edit/edit.json),
 * which bytes are which kind, and the saves against a stand-in drive that keeps versions as the server does: Replace and
 * delete deletes every earlier version only once confirmed and only when the current version is the save's; a redacted or
 * HEIC save is a new file that leaves the original alone; a stopped save leaves nothing.
 */
class ImageEditingTest {
    private val fixtures = File("../../../e2e/fixtures/images/edit")
    private val edit = JSONObject(File(fixtures, "edit.json").readText())

    private val redact = ImageEditOp.Redact(0u, 0u, 4u, 4u, 0x000000u)
    private val turn = ImageEditOp.Rotate(1u)
    private val arrow = ImageEditOp.Arrow(0, 0, 10, 10, 0xE53935u, 4u)

    /*
     * A session's first save, every combination of kind, video, redaction, location, sharing and the checkbox, against the
     * rules (the web's saveQuestion): a HEIC or a motion photo is never asked about, its new file marked only by what the edit
     * takes away; a redaction asks; a shared photo's location asks when the save removes it; anything else is a version. Fails
     * if a redaction ever saves as a plain version, a HEIC or a motion photo is ever asked about (or written over), or a photo
     * that is unshared or keeps its location is asked about.
     */
    @Test fun eachFirstSaveGetsTheRulesSave() {
        for (kind in ImageEditing.Kind.entries) for (motion in listOf(false, true)) for (redacts in listOf(false, true)) for (located in listOf(false, true)) for (shared in listOf(false, true))
            for (removes in listOf(false, true)) {
            val ops = if (redacts) listOf(turn, redact) else listOf(turn, arrow)
            val expected = when {
                kind == ImageEditing.Kind.HEIC || motion -> ImageEditing.SaveMode.NewFile(
                    if (redacts) EditedMark.REDACTED else if (removes && located && shared) EditedMark.NO_LOCATION else EditedMark.NONE)
                redacts -> ImageEditing.SaveMode.Ask(EditedMark.REDACTED)
                removes && located && shared -> ImageEditing.SaveMode.Ask(EditedMark.NO_LOCATION)
                else -> ImageEditing.SaveMode.Version
            }
            assertEquals("$kind motion=$motion redacts=$redacts located=$located shared=$shared removes=$removes", expected,
                ImageEditing.mode(ImageEditing.savedApart(kind, motion), PictureEdit(ops, removes), opened(located), listOf(ImageEditing.Shown(emptyList(), located)), shared))
        }
    }

    private val box = ImageEditOp.Box(2, 2, 10u, 10u, 0xE53935u, 4u, 0u)
    private val otherRedact = ImageEditOp.Redact(8u, 8u, 4u, 4u, 0xFFFFFFu)

    /* A session on a photo opened at version "opened". A letter is six tenths of its size across. */
    private fun opened(location: Boolean = true) = ImageEditing.SaveRecord(256, 192, "opened", location) {
        TextInk(0.0, 0.0, it.text.length * it.size.toDouble() * 0.6, it.size.toDouble())
    }

    private fun ask(record: ImageEditing.SaveRecord, edit: PictureEdit, behind: List<ImageEditing.Shown>, shared: Boolean = true) =
        (ImageEditing.mode(false, edit, record, behind, shared) as? ImageEditing.SaveMode.Ask)?.mark

    /* What a save over `over` asks, where the server lists `versions` (newest first). */
    private fun ImageEditing.SaveRecord.asks(edit: PictureEdit, versions: List<String>?, over: String? = versions?.firstOrNull(), shared: Boolean = true) =
        ask(this, edit, behind(versions, over), shared)

    /* A step of a walk. The last four are Save, answered one way or another. */
    private enum class Step {
        DETAILS, REDACT, UNDO, SHARE, THEIRS, THEIRS_RESTORED, OLDER_RESTORED,
        /* Marks: a label added (the first where the redaction goes), moved under it or out, recoloured, deleted, or covered where it is in sight. */
        LABEL, MOVE, RECOLOUR, DELETE, COVER,
        NEW_FILE, REPLACE, REPLACE_PARTLY, CANCEL,
    }

    private val photoSteps = Step.entries.filter { it <= Step.OLDER_RESTORED || it >= Step.NEW_FILE }
    private val markSteps = listOf(Step.LABEL, Step.MOVE, Step.RECOLOUR, Step.DELETE, Step.REDACT, Step.COVER, Step.UNDO, Step.THEIRS_RESTORED) +
        Step.entries.filter { it >= Step.NEW_FILE }

    /* A label where the redaction goes (x 12) or out of its reach (x 60), and the redaction over each. */
    private fun label(x: Int, colour: UInt = 1u) = ImageEditOp.Text(x, if (x == 12) 14 else 46, "Hi", colour, 10u, 0u, false)
    private fun over(x: Int) = if (x == 12) ImageEditOp.Redact(4u, 4u, 36u, 30u, 0u) else ImageEditOp.Redact(52u, 38u, 36u, 30u, 0u)

    /* A change to the marks; the same list where there is nothing to change. */
    private fun changed(operations: List<ImageEditOp>, step: Step): List<ImageEditOp> {
        if (step == Step.REDACT) return operations + over(12)
        if (step == Step.COVER) return operations + over(60)
        val at = operations.indexOfLast { it is ImageEditOp.Text }
        if (step == Step.LABEL) return listOf(label(if (at < 0) 12 else 60)) + operations
        val was = operations.getOrNull(at) as? ImageEditOp.Text ?: return operations
        return when (step) {
            Step.MOVE -> operations.toMutableList().also { it[at] = label(if (was.x == 12) 60 else 12, was.colour) }
            Step.RECOLOUR -> operations.toMutableList().also { it[at] = label(was.x, if (was.colour == 1u) 2u else 1u) }
            Step.DELETE -> operations.filterIndexed { index, _ -> index != at }
            else -> operations
        }
    }

    private class Picture(operations: List<ImageEditOp>, over: (Int) -> ImageEditOp) {
        val boxes = operations.filterIsInstance<ImageEditOp.Redact>().map { it.left }.toSet()
        private val labels = operations.withIndex().filter { it.value is ImageEditOp.Text }.groupBy({ (index, op) ->
            over((op as ImageEditOp.Text).x) in operations.drop(index + 1)
        }, { (_, op) -> (op as ImageEditOp.Text).x to op.colour })
        val seen = labels[false].orEmpty().toSet()
        val hidden = labels[true].orEmpty().toSet()
    }

    /* Whether `old` shows what `now` hides, by hand: each redaction is over the whole of a label's place or clear of it. */
    private fun shows(old: List<ImageEditOp>, now: List<ImageEditOp>): Boolean {
        val (was, here) = Picture(old, ::over) to Picture(now, ::over)
        return !was.boxes.containsAll(here.boxes) || (here.hidden.isNotEmpty() && !here.seen.containsAll(was.seen))
    }

    private data class Old(val id: String, val location: Boolean, val operations: List<ImageEditOp>)

    /* `history`: newest first, as the server lists it. */
    private data class Walk(val history: List<Old>, val record: ImageEditing.SaveRecord, val edit: PictureEdit, val current: String = "opened",
                            val startedFrom: String = "opened", val past: List<List<ImageEditOp>> = emptyList(), val shared: Boolean = false, val ids: Int = 0,
                            val left: String? = null)

    /* One step; the same walk where nothing happened, `left` what was left behind with nobody asked. */
    private fun Walk.take(step: Step, location: Boolean): Walk = when (step) {
        Step.DETAILS -> copy(edit = edit.copy(removeDetails = !edit.removeDetails))
        Step.UNDO -> if (past.isEmpty()) this else copy(edit = edit.copy(operations = past.last()), past = past.dropLast(1))
        Step.SHARE -> copy(shared = true)
        Step.OLDER_RESTORED -> copy(current = history.last().id)
        Step.THEIRS, Step.THEIRS_RESTORED -> copy(ids = ids + 1, history = listOf(Old("v$ids", true, emptyList())) + history,
            current = if (step == Step.THEIRS) "v$ids" else current)
        Step.NEW_FILE, Step.REPLACE, Step.REPLACE_PARTLY, Step.CANCEL -> save(step, location)
        else -> changed(edit.operations, step).let { if (it == edit.operations) this else copy(edit = edit.copy(operations = it), past = past + listOf(edit.operations)) }
    }

    private fun Walk.save(step: Step, location: Boolean): Walk {
        fun asked(over: String) = record.asks(edit, history.map { it.id }, over, shared)
        var asked = asked(startedFrom)
        if (asked != null && step == Step.CANCEL) return this
        // Refused as stale where it would be a version of this file. A replacement then offers only a copy or theirs;
        // a plain version, Save on top.
        if (current != startedFrom && !(asked != null && step == Step.NEW_FILE)) {
            if (asked != null) return this
            asked = asked(current)
            if (asked != null && step == Step.CANCEL) return this
        }
        val newFile = asked != null && step == Step.NEW_FILE
        if (asked == null) {
            if (history.any { shows(it.operations, edit.operations) }) return copy(left = "what it hides")
            if (edit.removeDetails && shared && history.any { it.location }) return copy(left = "location")
        }
        val saved = Old("v$ids", location && !edit.removeDetails, edit.operations)
        val alone = newFile || (asked != null && step == Step.REPLACE)
        return copy(ids = ids + 1, history = listOf(saved) + if (alone) emptyList() else history, current = saved.id, startedFrom = saved.id,
            record = record.after(edit, saved.id, newFile))
    }

    /* Every order of up to five of `steps`: the first few that left something behind. */
    private fun walks(steps: List<Step>, location: Boolean, older: Boolean, start: List<ImageEditOp> = emptyList()): List<String> {
        val left = mutableListOf<String>()
        fun go(now: Walk, path: List<Step>) {
            for (step in steps) {
                // Only a save leaves anything behind.
                if (left.size == 5 || (path.size == 4 && step < Step.NEW_FILE)) continue
                val next = now.take(step, location)
                if (next.left != null) left += "${next.left}: ${path + step}" else if (next !== now && path.size < 4) go(next, path + step)
            }
        }
        // `older` from before the opening, with a location.
        val history = listOfNotNull(Old("opened", location, emptyList()), Old("older", true, emptyList()).takeIf { older })
        go(Walk(history, opened(location), PictureEdit(start)), emptyList())
        return left
    }

    /*
     * Every way a save starts or is repeated (the table in docs/editing-design.md, "As built: the photo's details"), in every
     * order of five steps, against a history that knows what each version really shows: the web's walk (edit-save.test.ts).
     * Fails if a save nobody was asked about leaves an earlier version with what the edit removes: the location where others
     * can open the file, what is under a redaction at all.
     */
    @Test fun noSaveLeavesBehindWhatItsEditRemovesWithNobodyAsked() {
        for ((location, older) in listOf(true to false, false to false, false to true)) assertEquals(emptyList<String>(), walks(photoSteps, location, older))
    }

    /*
     * The same with marks already there moved, recoloured, deleted and covered: from a bare photo, and from one with a label
     * hidden and the same words plain (five steps are few to get there). Fails if the question goes by what follows the part two
     * lists share, by the last version alone, or lets a plain label go while another is hidden.
     */
    @Test fun noMarkChangedInPlaceIsLeftBehindWithNobodyAsked() {
        for (start in listOf(emptyList(), listOf(label(12), over(12), label(60)))) assertEquals(emptyList<String>(), walks(markSteps, location = false, older = false, start))
    }

    /* Any version behind the save counts, not the newest alone. */
    @Test fun everyVersionBehindASaveIsLookedAt() {
        fun asks(vararg lists: List<ImageEditOp>) = ask(opened(), PictureEdit(listOf(redact, turn)), lists.map { ImageEditing.Shown(it, location = false) }, shared = false)
        assertNull(asks(listOf(redact)))
        assertEquals(EditedMark.REDACTED, asks(listOf(redact), listOf(turn)))
        assertEquals(EditedMark.REDACTED, asks(listOf(otherRedact), listOf(redact)))
    }

    /* Settled, the next save of the same edit doesn't ask again; a save that kept the details starts it over. */
    @Test fun whatWasSettledIsNotAskedAgain() {
        val edit = PictureEdit(listOf(turn, redact), removeDetails = true)
        val opened = opened()
        assertEquals(EditedMark.REDACTED, opened.asks(edit, listOf("opened")))
        for (newFile in listOf(true, false)) {
            // A new file, or a replacement that deleted every earlier version.
            val settled = opened.after(edit, "mine", newFile)
            assertNull(settled.asks(edit.copy(operations = edit.operations + arrow), listOf("mine")))
            assertEquals(EditedMark.REDACTED, settled.asks(edit.copy(operations = edit.operations + otherRedact), listOf("mine")))
            // Undone back past what was saved and drawn again without a redaction: still nothing new redacted.
            val drawn = settled.after(edit.copy(operations = edit.operations + arrow), "drawn", false)
            assertNull(drawn.asks(edit.copy(operations = listOf(turn, redact, box)), listOf("drawn", "mine")))
            val kept = settled.after(edit.copy(removeDetails = false), "kept", false)
            assertEquals(EditedMark.NO_LOCATION, kept.asks(edit, listOf("kept", "mine")))
        }
        // A purge that left a version leaves the question too.
        assertEquals(EditedMark.REDACTED, opened.after(edit, "mine", false).asks(edit, listOf("mine", "opened")))
        // The checkbox alone is a save, and asks; while the editor writes to a HEIC it is always a new JPEG.
        val alone = PictureEdit(removeDetails = true)
        assertEquals(EditedMark.NO_LOCATION, opened.asks(alone, listOf("opened")))
        for ((shared, mark) in listOf(true to EditedMark.NO_LOCATION, false to EditedMark.NONE))
            assertEquals(ImageEditing.SaveMode.NewFile(mark),
                ImageEditing.mode(true, alone, opened, opened.behind(listOf("opened"), "opened"), shared))
    }

    /*
     * A version this session neither opened nor saved may show anything, whichever is current and however old it is. No list,
     * or one without the version the save goes over, says nothing.
     */
    @Test fun aVersionThisSessionDoesNotKnowIsAskedAbout() {
        val edit = PictureEdit(listOf(redact), removeDetails = true)
        val mine = opened().after(edit, "mine", newFile = true)
        assertNull(mine.asks(edit, listOf("mine")))
        for (versions in listOf(listOf("theirs", "mine"), listOf("mine", "older"), emptyList(), null, listOf("theirs")))
            assertEquals("$versions", EditedMark.REDACTED, mine.asks(edit, versions, over = "mine"))
        // Landed, but the save's version can't be told: not known either.
        assertEquals(EditedMark.REDACTED, mine.after(edit, null, newFile = false).asks(edit, listOf("landed", "mine")))
    }

    /*
     * The question goes by the two pictures, not by what follows the part their lists share: every row of the shared table (a redaction
     * moved, resized, reached by another crop, drawn again over a text; one removed, recoloured, or with a mark beside it
     * changed). Fails if a redaction moved after a save goes as a plain version, what it hides now plain in the one before.
     */
    @Test fun aSaveAsksWhenItHidesMoreThanAVersionBehindIt() {
        val rows = JSONObject(File(fixtures, "marks.json").readText()).getJSONArray("hides")
        assertTrue(rows.length() >= 88)
        for (i in 0 until rows.length()) {
            val row = rows.getJSONObject(i)
            val (before, now) = EditFixtures.ops(row.getJSONArray("saved")) to EditFixtures.ops(row.getJSONArray("now"))
            // The table's font is nobody's: its letters are where it says.
            val inks = row.getJSONObject("inks")
            val ink = { op: ImageEditOp.Text ->
                val (list, name) = if (now.any { it === op }) now to "now" else before to "saved"
                inks.getJSONArray(name).optJSONArray(list.indexOfFirst { it === op })?.let { TextInk(it.getDouble(0), it.getDouble(1), it.getDouble(2), it.getDouble(3)) }
            }
            val saved = ImageEditing.SaveRecord(row.getInt("width"), row.getInt("height"), null, hasLocation = false, ink = ink)
            val expected = if (row.getBoolean("out")) ImageEditing.SaveMode.Ask(EditedMark.REDACTED) else ImageEditing.SaveMode.Version
            assertEquals(row.getString("name"), expected, ImageEditing.mode(false, PictureEdit(now), saved, listOf(ImageEditing.Shown(before, location = false)), false))
        }
    }

    /*
     * The checkbox is a change to save of its own: on is unsaved, back off is clean; after a save with it on, off is
     * unsaved. Undo and Redo never touch it, and a question holds it as it holds the list. Fails if it doesn't count, is
     * lost by an operation or an Undo, or can change under a question.
     */
    @Test fun theCheckboxIsAChangeOfItsOwn() {
        val opened = opened()
        val on = EditList().remove(true)!!
        assertNotEquals(opened.edit, on.edit)
        assertEquals(opened.edit, on.remove(false)!!.edit)
        val saved = opened.after(on.edit, "mine", newFile = false)
        assertEquals(saved.edit, on.edit)
        assertNotEquals(saved.edit, on.remove(false)!!.edit)
        val drawn = on.add(turn)!!.add(arrow)!!.undo()!!.redo()!!
        assertEquals(PictureEdit(listOf(turn, arrow), removeDetails = true), drawn.edit)
        assertEquals(PictureEdit(emptyList(), removeDetails = true), drawn.undo()!!.undo()!!.edit)
        val held = drawn.hold()
        assertNull(held.remove(false))
        assertEquals(drawn.edit, held.held)
    }

    /*
     * A new file that landed but couldn't be found again where the editor writes isn't counted as saved: the next save
     * asks again rather than writing over the original. Fails if such a save is recorded as the session's.
     */
    @Test fun aNewFileThatCouldntBeLocatedIsNotCountedAsSaved() {
        val before = opened()
        val after = before.after(PictureEdit(listOf(redact), removeDetails = true), "elsewhere", newFile = true, counts = false)
        assertEquals(before, after)
        assertEquals(EditedMark.REDACTED, after.asks(PictureEdit(listOf(redact)), listOf("opened"), shared = false))
        assertEquals(EditedMark.NO_LOCATION, after.asks(PictureEdit(removeDetails = true), listOf("opened")))
    }

    /*
     * Replace and delete is never a plan until it is confirmed, never one for a HEIC (it is never asked), and Cancel or no
     * answer is no save. Fails if choosing Replace alone would save and delete.
     */
    @Test fun replaceAndDeleteIsAPlanOnlyOnceConfirmed() {
        val asked = ImageEditing.SaveMode.Ask(EditedMark.REDACTED)
        assertNull(ImageEditing.plan(asked, null, false))
        assertNull(ImageEditing.plan(asked, ImageEditing.Answer.CANCEL, true))
        assertNull(ImageEditing.plan(asked, ImageEditing.Answer.REPLACE, false))
        // What was confirmed goes with it, for the name of a copy saved instead: never worked out again from the edit.
        assertEquals(ImageEditing.Plan.ReplaceAndPurge(EditedMark.REDACTED), ImageEditing.plan(asked, ImageEditing.Answer.REPLACE, true))
        val location = ImageEditing.SaveMode.Ask(EditedMark.NO_LOCATION)
        assertEquals(ImageEditing.Plan.ReplaceAndPurge(EditedMark.NO_LOCATION), ImageEditing.plan(location, ImageEditing.Answer.REPLACE, true))
        assertEquals(ImageEditing.Plan.NewFile(EditedMark.REDACTED), ImageEditing.plan(asked, ImageEditing.Answer.NEW_FILE, false))
        // A HEIC's save is its new JPEG whatever is answered.
        val heic = ImageEditing.mode(true, PictureEdit(listOf(redact)), opened(), listOf(ImageEditing.Shown.UNREAD), true)
        assertEquals(ImageEditing.Plan.NewFile(EditedMark.REDACTED), ImageEditing.plan(heic, ImageEditing.Answer.REPLACE, true))
    }

    /* The fixture's names, through the core as the editor asks for them. Fails if a mark, an extension or a HEIC's JPEG differs from the web's. */
    @Test fun everyNameIsTheWebs() {
        val names = edit.getJSONArray("names")
        for (i in 0 until names.length()) {
            val case = names.getJSONObject(i)
            val kind = if (case.getString("kind") == "heic") ImageEditing.Kind.HEIC else ImageEditing.Kind.PNG
            val mark = when (case.getString("mark")) {
                "redacted" -> EditedMark.REDACTED
                "no-location" -> EditedMark.NO_LOCATION
                else -> EditedMark.NONE
            }
            val expected = if (case.isNull("out")) null else case.getString("out")
            assertEquals(case.toString(), expected, ImageEditing.name(case.getString("source"), kind, mark))
        }
    }

    /*
     * The bytes decide the kind, never the name: the fixtures' JPEG, PNG, WebP and HEIC; a GIF, a BMP or an AVIF is none.
     * A lossy WebP saves lossy. Fails if a HEIC is read as anything else (it would be written over in its own format).
     */
    @Test fun theBytesDecideTheKind() {
        assertEquals(ImageEditing.Kind.JPEG, ImageEditing.kind(File(fixtures, "photo.jpg").readBytes()))
        assertEquals(ImageEditing.Kind.PNG, ImageEditing.kind(File(fixtures, "grid.png").readBytes()))
        assertEquals(ImageEditing.Kind.WEBP, ImageEditing.kind(File(fixtures, "photo.webp").readBytes()))
        assertEquals(ImageEditing.Kind.HEIC, ImageEditing.kind(File(fixtures, "photo.heic").readBytes()))
        assertNull(ImageEditing.kind(File(fixtures, "../photo.gif").readBytes()))
        assertNull(ImageEditing.kind(File(fixtures, "../photo.bmp").readBytes()))
        val avif = byteArrayOf(0, 0, 0, 28) + "ftypavif".toByteArray() + byteArrayOf(0, 0, 0, 0) + "avifmif1miaf".toByteArray()
        assertNull(ImageEditing.kind(avif))
        assertFalse(ImageEditing.losslessWebp(File(fixtures, "photo.webp").readBytes()))
        val lossless = "RIFF".toByteArray() + byteArrayOf(20, 0, 0, 0) + "WEBPVP8L".toByteArray() + byteArrayOf(8, 0, 0, 0) + ByteArray(8)
        assertTrue(ImageEditing.losslessWebp(lossless))
    }

    /* "Sam", "Sam and anyone with the link", "Sam, Alex and anyone with the link"; nobody, null; the confirmation's sentence. */
    @Test fun whoCouldAlreadyHaveOpenedIt() {
        assertNull(ImageEditing.who(emptyList(), false))
        assertEquals("anyone with the link", ImageEditing.who(emptyList(), true))
        assertEquals("Sam, Alex and anyone with the link", ImageEditing.who(listOf("Sam", "Alex", "Sam"), true))
        assertEquals("Sam and Alex", ImageEditing.who(listOf("Sam", "Alex"), false))
        // A sentence of its own: a link alone starts it with a capital (seen live as "anyone with the link could ...").
        assertEquals("Anyone with the link could already have opened or kept it.", ImageEditing.alreadyOpened(ImageEditing.who(emptyList(), true)!!))
        assertEquals("Sam and anyone with the link could already have opened or kept it.", ImageEditing.alreadyOpened(ImageEditing.who(listOf("Sam"), true)!!))
    }

    /*
     * A stand-in drive that keeps every version of a file (as after restores and a session's saves), counts the file's changes,
     * and deletes the earlier ones together, as DELETE /api/drive/nodes/:id/history/beneath/:currentId does.
     */
    private class Bench : SaveRunWriter {
        override val account: String? = "me"
        val versions = mutableMapOf<String, MutableList<Pair<String, ByteArray>>>()
        val names = mutableMapOf<String, String>()
        val mimes = mutableMapOf<String, String?>()
        val copies = mutableListOf<Prior?>()
        val planned = mutableListOf<List<PlannedResult>>()
        val thumbnails = mutableListOf<ByteArray?>()
        val changes = mutableMapOf<String, Int>()
        /* Every delete sent: the version it was sent to be current. */
        val deletes = mutableListOf<String>()
        /* Runs once the history was looked at, before the delete is asked for (someone saving in between). */
        var beforeDelete: () -> Unit = {}
        /* What the server answers a delete with, which then deletes nothing; and whether one that did loses its answer. */
        var refuses: Exception? = null
        var losesAnswer = false
        /* Someone else saves right after this one lands. */
        var theirsAfterLanding: String? = null
        /* Called as an upload's completion is about to be sent, and as a new file lands. */
        var onLanding: () -> Unit = {}
        private var count = 0

        fun add(name: String, vararg contents: String): Opened {
            val id = "n${++count}"
            names[id] = name
            versions[id] = contents.map { "v${++count}" to it.encodeToByteArray() }.toMutableList()
            changes[id] = contents.size
            return file(id)
        }
        fun file(id: String): Opened {
            val version = versions.getValue(id).last().first
            val node = NodeView(id, "ws", "f", "file", 1uL, 1uL, "", 1uL, "", VersionView(version, "o", "", "ready", 3u, 1, "n", null, null, null), null, null, null)
            return Opened(node, NodeMetadata(names.getValue(id), mimes[id] ?: "image/png", null, null, emptyMap()))
        }
        fun theirs(id: String, text: String): String {
            versions.getValue(id).add("v${++count}" to text.encodeToByteArray())
            changes[id] = changes.getValue(id) + 1
            return "v$count"
        }
        /* An earlier version made the current one again, as a restore on an older server does: under its own id. */
        fun putBack(id: String, version: String) {
            val list = versions.getValue(id)
            list.first { it.first == version }.let { list.remove(it); list.add(it) }
            changes[id] = changes.getValue(id) + 1
        }
        fun contents(id: String) = versions.getValue(id).map { it.second.decodeToString() }

        fun historyOf(file: Opened) = object : FileHistory {
            override fun now() = versions.getValue(file.id).let { HistoryTop(it.last().first, changes.getValue(file.id), it.size == 1) }
            override fun discard(beneath: String, changes: ChangesShown, versions: Int?, allowed: () -> Boolean) {
                beforeDelete()
                if (!allowed()) throw IllegalStateException("not any more")
                deletes += beneath
                refuses?.let { throw it }
                val list = this@Bench.versions.getValue(file.id)
                if (list.last().first != beneath || this@Bench.changes.getValue(file.id) != changes.number) throw ApiError(409, "This file changed. Try again.", "stale")
                list.removeAll { it.first != beneath }
                if (losesAnswer) throw Unreachable()
            }
        }

        override fun refusal(target: Opened): String? = null
        override fun room(workspaceId: String): SaveRoom = SaveRoom.Own(1L shl 40)
        override fun names(folder: Opened): List<String> = names.values.toList()
        override fun makeFolder(folder: Opened, name: String, copy: Prior?, minted: (String) -> Unit): Opened = error("not asked")
        override fun uploadResult(bytes: ByteArray, name: String, mime: String?, folder: Opened, replacing: Opened?, startedFrom: String?, copy: Prior?,
                                  attributes: Map<String, String>, thumbnail: ByteArray?, onBegun: (Vault.BegunIds) -> Unit, onCompleting: (String) -> Unit,
                                  editSession: EditSessionSave?): Opened {
            val n = ++count
            copies += copy
            thumbnails += thumbnail
            if (replacing != null) {
                val list = versions[replacing.id] ?: throw SaveStale(null)
                if (list.last().first != startedFrom) throw SaveStale(list.last().first)
                onBegun(Vault.BegunIds("ws", "up-$n", replacing.id, "v$n"))
                onCompleting("up-$n")
                list.add("v$n" to bytes)
                changes[replacing.id] = changes.getValue(replacing.id) + 1
                onLanding()
                theirsAfterLanding?.let { theirsAfterLanding = null; theirs(replacing.id, it) }
                return file(replacing.id)
            }
            val id = "n$n"
            onBegun(Vault.BegunIds("ws", "up-$n", id, "v$n"))
            onCompleting("up-$n")
            names[id] = name
            mimes[id] = mime
            versions[id] = mutableListOf("v$n" to bytes)
            onLanding()
            return file(id)
        }
        override fun fresh(file: Opened, folder: Opened): Opened? = if (versions.containsKey(file.id)) file(file.id) else null
        override fun lookFolder(id: String, workspaceId: String): FolderCount? = null
        override fun refreshFolder(folder: Opened): Opened = folder
        override fun abortUpload(uploadId: String, workspaceId: String) = SaveAbortFate.ABORTED
        /* A clean-up removes what a stopped run made. */
        override fun trash(ids: List<String>, workspaceId: String, told: (String, String) -> Unit) = ids.associateWith { id ->
            versions.remove(id)
            names.remove(id)
            SaveItemFate.DONE
        }
        override fun purge(ids: List<String>, made: Map<String, com.hushos.app.data.transfers.MadeAndTrashed>?, workspaceId: String) = ids.associateWith { id ->
            versions.remove(id)
            names.remove(id)
            SaveItemFate.DONE
        }
        override fun mayPurge(workspaceId: String): Boolean? = true
    }

    private val folder = Opened(NodeView("f", "ws", "root", "folder", 1uL, 1uL, "", 1uL, "", null, null, null, null), NodeMetadata("f", null, null, null, emptyMap()))

    private fun start(bench: Bench): TextSave.Start {
        val journal = SaveRunJournal(Files.createTempDirectory("image-save").resolve(SaveRunJournal.FILE).toFile(), SaveRunJournal.Epoch())
        return TextSave.Start { targets, results ->
            bench.planned += results
            SaveRun.start(bench, targets, results, journal)
        }
    }

    private val png = "edited".encodeToByteArray()
    private val thumb = byteArrayOf(1, 2, 3)

    /*
     * Replace and delete, confirmed: the redacted version is saved, then every earlier version (the unredacted original and
     * all before it) is deleted, the new one kept. Fails if any earlier version survives, or the new one goes.
     */
    @Test fun replaceAndDeleteLeavesOnlyTheSavedVersion() {
        val bench = Bench()
        val file = bench.add("photo.png", "oldest", "older", "original")
        val done = ImageSave.replaceAndPurge(png, thumb, "image/png", file, folder, file.node.currentVersion?.id, start(bench), bench.historyOf(file), shownChanges(bench.changes.getValue(file.id)))
        assertEquals(HistoryPurge.DELETED, done.purged)
        assertEquals(listOf("edited"), bench.contents(file.id))
        assertEquals(1, bench.deletes.size)
        assertEquals("Saved. Earlier versions deleted.", ImageSave.status(done))
        // Planned with its thumbnail, signed as the person's own writing.
        assertEquals(listOf(listOf(PlannedResult.Known(png.size.toULong(), true))), bench.planned)
        assertArrayEquals(thumb, bench.thumbnails.single())
        assertNull(bench.copies.single())
    }

    /*
     * Someone saved right after this save landed: the version current is theirs, so nothing is deleted (theirs, the save's
     * and the original all stay). Fails if the deletion goes ahead on a version this save didn't publish.
     */
    @Test fun replaceAndDeleteDeletesNothingWhenTheCurrentVersionIsntTheSaves() {
        val bench = Bench()
        val file = bench.add("photo.png", "original")
        bench.theirsAfterLanding = "theirs"
        val done = ImageSave.replaceAndPurge(png, thumb, "image/png", file, folder, file.node.currentVersion?.id, start(bench), bench.historyOf(file), shownChanges(bench.changes.getValue(file.id)))
        assertEquals(HistoryPurge.CHANGED, done.purged)
        assertEquals(listOf("original", "edited", "theirs"), bench.contents(file.id))
        assertTrue(bench.deletes.isEmpty())
        assertEquals("Saved, but earlier versions are still there. Delete them in Versions.", ImageSave.status(done))
        // A save that can't name its version deletes nothing either.
        assertEquals(HistoryPurge.CHANGED, bench.historyOf(file).purgeAfterSave(null, shownChanges(1)) { true })
        assertEquals(3, bench.versions.getValue(file.id).size)
    }

    /* Someone saved before this one: it is stale, publishes nothing, and deletes nothing. */
    @Test fun aStaleReplaceSavesAndDeletesNothing() {
        val bench = Bench()
        val file = bench.add("photo.png", "original")
        val theirs = bench.theirs(file.id, "theirs")
        val done = ImageSave.replaceAndPurge(png, thumb, "image/png", file, folder, file.node.currentVersion?.id, start(bench), bench.historyOf(file), shownChanges(bench.changes.getValue(file.id)))
        assertEquals(TextSaved.Stale(theirs), done.saved)
        assertNull(done.purged)
        assertEquals(listOf("original", "theirs"), bench.contents(file.id))
    }

    /* Refused, whoever's they are or however old the server: every one of them stays, and what is said of it fits. */
    @Test fun aRefusedDeleteKeepsThemAll() {
        val there = "Saved, but earlier versions are still there. Delete them in Versions."
        for ((refusal, says) in listOf(
            ApiError(403, "Only a family manager can delete versions other people saved.", "forbidden") to (HistoryPurge.NOT_YOURS to "Saved, but earlier versions are still there."),
            HeldDeleteUnsupported() to (HistoryPurge.UNSUPPORTED to there), ApiError(500, "") to (HistoryPurge.LEFT to there),
        )) {
            val bench = Bench()
            val file = bench.add("photo.png", "oldest", "original")
            bench.refuses = refusal
            val done = ImageSave.replaceAndPurge(png, thumb, "image/png", file, folder, file.node.currentVersion?.id, start(bench), bench.historyOf(file), shownChanges(bench.changes.getValue(file.id)))
            assertEquals(says, done.purged to ImageSave.status(done))
            assertEquals(listOf("oldest", "original", "edited"), bench.contents(file.id))
            assertEquals(1, bench.deletes.size)
        }
    }

    /*
     * A redacted edit saved as a new file: "<name> (redacted).png" under the next free name, signed as its source, and the
     * original's versions and bytes exactly as they were. Fails if the original gains a version or loses one.
     */
    @Test fun aRedactedNewFileLeavesTheOriginalAlone() {
        val bench = Bench()
        val file = bench.add("photo.png", "older", "original")
        bench.add("photo (redacted).png", "already here")
        val before = bench.versions.getValue(file.id).map { it.first to it.second.copyOf() }
        val name = ImageEditing.name(file.name, ImageEditing.Kind.PNG, EditedMark.REDACTED)!!
        val sources = SaveSources.From(listOf(SaveSource.OfFile(Integrity.UNKNOWN_SIGNER, Integrity.UNKNOWN_SIGNER, fromLink = false, sent = emptyMap())))
        val made = ImageSave.newFile(png, thumb, name, "image/png", folder, sources, start(bench))
        assertEquals("photo (redacted) (2).png", bench.names[made.file.id])
        assertEquals(listOf("edited"), bench.contents(made.file.id))
        val after = bench.versions.getValue(file.id)
        assertEquals(before.map { it.first }, after.map { it.first })
        before.zip(after).forEach { (was, now) -> assertArrayEquals(was.second, now.second) }
        // Signed as its source: an Unverified original's redacted copy stays Unverified.
        assertEquals(Integrity.UNKNOWN_SIGNER, bench.copies.last()?.metadata)
        assertEquals("Saved as “photo (redacted) (2).png”", ImageSave.status(ImageSaved(TextSaved.Saved(made.file, made.versionId)), made.file.name))
    }

    /* A HEIC's edit: a new JPEG beside it under its name, recorded as a JPEG; the HEIC untouched. */
    @Test fun aHeicSavesANewJpegUnderItsName() {
        val bench = Bench()
        val heic = bench.add("IMG_0001.HEIC", "heic bytes")
        bench.mimes[heic.id] = "image/heic"
        val mode = ImageEditing.mode(true, PictureEdit(listOf(turn)), opened(), listOf(ImageEditing.Shown.UNREAD), shared = false)
        val plan = ImageEditing.plan(mode, null, false) as ImageEditing.Plan.NewFile
        val name = ImageEditing.name(heic.name, ImageEditing.Kind.HEIC, plan.mark)!!
        val made = ImageSave.newFile(png, thumb, name, ImageEditing.mime(ImageEditing.Kind.HEIC), folder,
            SaveSources.From(listOf(SaveSource.OfFile(Integrity.UNKNOWN_SIGNER, Integrity.UNKNOWN_SIGNER, fromLink = false, sent = emptyMap()))), start(bench))
        assertEquals("IMG_0001.jpg", bench.names[made.file.id])
        assertEquals("image/jpeg", bench.mimes[made.file.id])
        assertEquals(listOf("heic bytes"), bench.contents(heic.id))
    }

    /*
     * The editor went (closed, signed out) while a save's bytes went up: nothing lands. A new file that landed just as it
     * went is removed by the run's clean-up; a version is never completed. Fails if anything of a stopped save stays.
     */
    @Test fun aStoppedSaveLeavesNothing() {
        val bench = Bench()
        val file = bench.add("photo.png", "original")
        val files = bench.versions.keys.toSet()
        // On through the checks before and after the run starts, gone by the time it would complete.
        fun goneAfterStart(): () -> Boolean { var asked = 0; return { ++asked <= 3 } }
        assertThrows(Exception::class.java) {
            ImageSave.version(png, thumb, "image/png", file, folder, file.node.currentVersion?.id, start(bench), goneAfterStart())
        }
        assertThrows(Exception::class.java) {
            ImageSave.newFile(png, thumb, "photo (redacted).png", "image/png", folder, SaveSources.OwnWriting, start(bench), goneAfterStart())
        }
        // Gone just as the new file landed: the clean-up removes it.
        var on = true
        bench.onLanding = { on = false }
        assertThrows(Exception::class.java) {
            ImageSave.newFile(png, thumb, "photo (redacted).png", "image/png", folder, SaveSources.OwnWriting, start(bench), { on })
        }
        assertEquals(files, bench.versions.keys)
        assertEquals(listOf("original"), bench.contents(file.id))
        // A stop before anything started sends nothing at all.
        val planned = bench.planned.size
        assertThrows(TextEditing.SessionEnded::class.java) {
            ImageSave.replaceAndPurge(png, thumb, "image/png", file, folder, file.node.currentVersion?.id, start(bench), bench.historyOf(file), shownChanges(bench.changes.getValue(file.id)), { false })
        }
        assertEquals(planned, bench.planned.size)
        assertTrue(bench.deletes.isEmpty())
    }

    /*
     * As a text's save, for a version, a new file, and Replace and delete, whose deletions stop too (the last ask is the first deletion's).
     * A new file that landed stays, though access went just then. Fails if anything is made or deleted for a family that isn't accepted.
     */
    @Test fun anImageSaveWhoseAccessGoesOnTheWayMakesAndDeletesNothing() {
        for (yes in 0..5) for (how in 0..2) {
            val bench = Bench()
            val file = bench.add("photo.png", "original")
            val files = bench.versions.size
            var asked = 0
            val confirmed = { ++asked <= yes }
            val from = file.node.currentVersion?.id
            val done = runCatching {
                when (how) {
                    0 -> ImageSave.version(png, thumb, "image/png", file, folder, from, start(bench), confirmed = confirmed)
                    1 -> ImageSave.newFile(png, thumb, "b.png", "image/png", folder, SaveSources.OwnWriting, start(bench), confirmed = confirmed)
                    else -> ImageSave.replaceAndPurge(png, thumb, "image/png", file, folder, from, start(bench), bench.historyOf(file), shownChanges(bench.changes.getValue(file.id)), confirmed = confirmed)
                }
            }
            val at = "$yes $how"
            assertEquals(at, yes == 5, done.isSuccess)
            if (how == 2 && yes == 5) assertEquals(HistoryPurge.LEFT, (done.getOrThrow() as ImageSaved).purged)
            assertEquals(at, if (yes == 5 && how != 1) 2 else 1, bench.contents(file.id).size)
            assertEquals(at, if (yes == 5 && how == 1) files + 1 else files, bench.versions.size)
            assertTrue(at, bench.deletes.isEmpty())
        }
    }

    /* The editor goes, or the family does, after the history was looked at: the delete isn't sent. */
    @Test fun aReplaceStoppedBeforeItsDeleteGoesDeletesNothing() {
        val bench = Bench()
        val file = bench.add("photo.png", "a", "original")
        var on = true
        bench.beforeDelete = { on = false }
        val done = ImageSave.replaceAndPurge(png, thumb, "image/png", file, folder, file.node.currentVersion?.id, start(bench), bench.historyOf(file), shownChanges(2), { on })
        assertEquals(HistoryPurge.LEFT, done.purged)
        assertTrue(bench.deletes.isEmpty())
        assertEquals(listOf("a", "original", "edited"), bench.contents(file.id))
    }

    /*
     * Somebody saved, and the version from before was put back over theirs: while the question was open, after the save landed, or
     * once the history was looked at. The current version is the one expected each time, and theirs is beneath it. Fails if it goes
     * with the rest, by somebody who never saw it.
     */
    @Test fun aVersionNobodyWasAskedAboutIsNeverDeleted() {
        for (moment in 0..2) {
            val bench = Bench()
            val file = bench.add("photo.png", "oldest", "original")
            val asked = shownChanges(bench.changes.getValue(file.id))
            val theirs = { bench.versions.getValue(file.id).last().first.let { was -> bench.theirs(file.id, "theirs"); bench.putBack(file.id, was) } }
            when (moment) {
                0 -> theirs()
                1 -> bench.onLanding = { theirs() }
                else -> bench.beforeDelete = { theirs() }
            }
            val done = ImageSave.replaceAndPurge(png, thumb, "image/png", file, folder, file.node.currentVersion?.id, start(bench), bench.historyOf(file), asked)
            assertEquals("$moment", HistoryPurge.CHANGED, done.purged)
            assertEquals("$moment", setOf("oldest", "original", "edited", "theirs"), bench.contents(file.id).toSet())
        }
    }

    /* The question got no count: the save goes on, and its words say that earlier versions are still there. Fails if one of them goes. */
    @Test fun withoutACountASaveKeepsThemAll() {
        val bench = Bench()
        val file = bench.add("photo.png", "oldest", "original")
        val done = ImageSave.replaceAndPurge(png, thumb, "image/png", file, folder, file.node.currentVersion?.id, start(bench), bench.historyOf(file), null)
        assertEquals(setOf("oldest", "original", "edited"), bench.contents(file.id).toSet())
        assertEquals("Saved, but earlier versions are still there. Delete them in Versions.", ImageEditing.saved(done.purged!!))
    }

    /* No answer to the delete: what the history holds says whether it landed. Fails if it is sent again, or a delete that didn't land is said to be done. */
    @Test fun aDeleteWithoutAnAnswerIsLookedAtAndNeverSentAgain() {
        for (landed in listOf(true, false)) {
            val bench = Bench()
            val file = bench.add("photo.png", "oldest", "original")
            if (landed) bench.losesAnswer = true else bench.refuses = Unreachable()
            val done = ImageSave.replaceAndPurge(png, thumb, "image/png", file, folder, file.node.currentVersion?.id, start(bench), bench.historyOf(file), shownChanges(2))
            assertEquals(if (landed) HistoryPurge.DELETED else HistoryPurge.LEFT, done.purged)
            assertEquals(1, bench.deletes.size)
        }
    }

    private fun png(vararg chunks: Pair<String, ByteArray>): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        out.write(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A))
        for ((type, body) in chunks) {
            out.write(java.nio.ByteBuffer.allocate(4).putInt(body.size).array())
            out.write(type.toByteArray())
            out.write(body)
            out.write(ByteArray(4))
        }
        return out.toByteArray()
    }

    private fun riff(vararg chunks: Pair<String, ByteArray>): ByteArray {
        val body = java.io.ByteArrayOutputStream()
        body.write("WEBP".toByteArray())
        for ((type, data) in chunks) {
            body.write(type.toByteArray())
            body.write(java.nio.ByteBuffer.allocate(4).order(java.nio.ByteOrder.LITTLE_ENDIAN).putInt(data.size).array())
            body.write(data)
            if (data.size % 2 == 1) body.write(0)
        }
        val inner = body.toByteArray()
        return "RIFF".toByteArray() + java.nio.ByteBuffer.allocate(4).order(java.nio.ByteOrder.LITTLE_ENDIAN).putInt(inner.size).array() + inner
    }

    private fun box(type: String, body: ByteArray) = java.nio.ByteBuffer.allocate(4).putInt(8 + body.size).array() + type.toByteArray() + body

    /*
     * Animated images are refused at open, by their bytes: an APNG naming two frames, an animated WebP (VP8X's flag, or
     * ANMF frames), a HEIF image sequence (a moov track beside its still). The shared stills open. Fails if an animated
     * image would be opened, drawn as its first frame and saved without the rest.
     */
    @Test fun animatedImagesAreFoundByTheirBytes() {
        val ihdr = "IHDR" to ByteArray(13)
        val idat = "IDAT" to ByteArray(4)
        assertTrue(ImageEditing.animated(png(ihdr, "acTL" to byteArrayOf(0, 0, 0, 2, 0, 0, 0, 0), idat, "IEND" to ByteArray(0))))
        // One frame is a still, whatever it calls itself.
        assertFalse(ImageEditing.animated(png(ihdr, "acTL" to byteArrayOf(0, 0, 0, 1, 0, 0, 0, 0), idat, "IEND" to ByteArray(0))))
        assertTrue(ImageEditing.animated(riff("VP8X" to byteArrayOf(0x02, 0, 0, 0, 9, 0, 0, 9, 0, 0), "ANIM" to ByteArray(6), "ANMF" to ByteArray(16), "ANMF" to ByteArray(16))))
        // The animation flag with one frame is a still: more than one frame is what's lost.
        assertFalse(ImageEditing.animated(riff("VP8X" to byteArrayOf(0x02, 0, 0, 0, 9, 0, 0, 9, 0, 0), "ANIM" to ByteArray(6), "ANMF" to ByteArray(16))))
        assertFalse(ImageEditing.animated(riff("VP8X" to ByteArray(10), "VP8L" to ByteArray(5))))
        val ftyp = box("ftyp", "heic".toByteArray() + ByteArray(4) + "mif1heicmsf1hevc".toByteArray())
        assertEquals(ImageEditing.Kind.HEIC, ImageEditing.kind(ftyp + box("meta", ByteArray(4)) + box("moov", ByteArray(8))))
        assertTrue(ImageEditing.animated(ftyp + box("meta", ByteArray(4)) + box("moov", ByteArray(8)) + box("mdat", ByteArray(16))))
        assertFalse(ImageEditing.animated(ftyp + box("meta", ByteArray(4)) + box("mdat", ByteArray(16))))
        for (still in listOf("grid.png", "clear.png", "photo.jpg", "photo.webp", "photo.heic")) assertFalse(still, ImageEditing.animated(File(fixtures, still).readBytes()))
        assertFalse(ImageEditing.animated(File(fixtures, "../photo-lossless.webp").readBytes()))
    }

    /* The shared table's `animated` rows (two frames each in WebP, APNG and GIF; one-frame twins; the photos). */
    @Test fun everyAnimatedRowIsTheTables() {
        val rows = edit.getJSONArray("animated")
        for (i in 0 until rows.length()) {
            val row = rows.getJSONObject(i)
            assertEquals(row.toString(), row.getBoolean("animated"), ImageEditing.animated(File(fixtures, row.getString("file")).readBytes()))
        }
    }

    /*
     * The shared table's `locations` rows, through what the editor asks (ImageEditing.hasLocation, the core's
     * image_has_location and nothing else): XMP and IPTC locations, PNG text and zipped XMP, WebP XMP, and their plain twins.
     */
    @Test fun everyLocationRowIsTheCores() {
        val rows = edit.getJSONArray("locations")
        for (i in 0 until rows.length()) {
            val row = rows.getJSONObject(i)
            assertEquals(row.toString(), row.getBoolean("location"), ImageEditing.hasLocation(File(fixtures, row.getString("file")).readBytes()))
        }
    }

    /*
     * Who could open a file in the own drive, walked up to the drive's top folder: a walk that stops short (a folder the
     * server's answer doesn't have, or deeper than 256) is possibly shared and names "People who can open this folder";
     * only a walk that reaches the top with nothing shared on the way is private. Fails if a missing folder reads as the
     * top (a located photo under a shared folder would then keep the original silently).
     */
    @Test fun aWalkThatStopsShortOfTheRootIsPossiblyShared() {
        val folders = mapOf("trip" to "2026", "2026" to "root", "root" to null)
        val shares = mapOf("2026" to (listOf("Sam") to false))
        assertEquals(ImageEditing.Sharing(true, "Sam"), ImageEditing.ownAudience("photo", "trip", folders) { shares[it] })
        assertEquals(ImageEditing.Sharing(true, "anyone with the link"),
            ImageEditing.ownAudience("photo", "trip", folders) { if (it == "photo") emptyList<String>() to true else null })
        // Nothing shared up to the top: private.
        assertEquals(ImageEditing.Sharing.NOT_SHARED, ImageEditing.ownAudience("photo", "trip", folders) { null })
        val unknown = ImageEditing.Sharing(true, ImageEditing.PEOPLE_OF_FOLDER)
        assertEquals(unknown, ImageEditing.ownAudience("photo", "trip", folders - "2026") { null })
        assertEquals(unknown, ImageEditing.ownAudience("photo", "gone", folders) { null })
        // Deeper than the walk goes, or in a ring.
        assertEquals(unknown, ImageEditing.ownAudience("photo", "trip", mapOf("trip" to "2026", "2026" to "trip")) { null })
    }

    /*
     * A copy is signed as the row its name comes from too: the same name as the row being written (a renamed row a save
     * adopted) names that row; a marked name, the row the bytes were read from. Fails if a copy taking an adopted row's
     * name were signed only as the row read.
     */
    @Test fun aCopyIsSignedAsTheRowItsNameComesFrom() {
        val bench = Bench()
        val read = bench.add("photo.png", "original")
        bench.names[read.id] = "renamed.png"
        val adopted = bench.file(read.id)
        assertEquals("renamed.png" to adopted, ImageEditing.copyName(read, adopted, ImageEditing.Kind.PNG, EditedMark.NONE))
        assertEquals("photo (redacted).png" to read, ImageEditing.copyName(read, adopted, ImageEditing.Kind.PNG, EditedMark.REDACTED))
        // Signed as the copy in My files by now: the name is still made from the opened photo's, never "(redacted) (redacted)".
        val made = bench.add("photo (redacted).png", "copy")
        assertEquals("photo (redacted).png" to made, ImageEditing.copyName(made, made, ImageEditing.Kind.PNG, EditedMark.REDACTED, "photo.png"))
    }

    /*
     * A HEIC's copies are JPEGs, whichever of them this is, and an unmarked copy of the redacted one says so still. Fails if a
     * later one were named ".heic", or lost its "(redacted)", whether the first stayed beside the photo or went to My files.
     */
    @Test fun everyCopyOfAHeicIsNamedAsTheJpegItIs() {
        val bench = Bench()
        val photo = bench.add("IMG_1.heic", "original")
        val made = bench.add("IMG_1 (redacted).jpg", "copy")
        fun name(source: Opened, target: Opened, mark: EditedMark) =
            ImageEditing.copyName(source, target, ImageEditing.Kind.HEIC, mark, photo.name).first
        assertEquals("IMG_1.jpg", name(photo, photo, EditedMark.NONE))
        for (source in listOf(photo, made)) {
            assertEquals("IMG_1 (redacted).jpg", name(source, made, EditedMark.REDACTED))
            assertEquals("IMG_1 (redacted).jpg", name(source, made, EditedMark.NONE))
        }
    }

    /*
     * While a save's question or confirmation is open, nothing changes the list (no add, Undo or Redo), and the save it
     * confirms renders the list it described. Fails if an edit could slip in between the question and its save.
     */
    @Test fun aQuestionHoldsTheListItDescribes() {
        val list = EditList().add(turn)!!.add(redact)!!.add(arrow)!!.undo()!!
        val held = list.hold()
        assertEquals(PictureEdit(listOf(turn, redact)), held.held)
        assertNull(held.add(box))
        assertNull(held.change(emptyList()))
        assertNull(held.undo())
        assertNull(held.redo())
        assertFalse(held.canUndo)
        val free = held.release()
        assertEquals(listOf(turn, redact, box), free.add(box)!!.operations)
        assertEquals(listOf(turn, redact, arrow), free.redo()!!.operations)
    }

    /*
     * A Replace and delete that saved and left the earlier versions there never lets the editor close
     * silently: a close waits for the person's OK, the close asked for while it saved too. Fails if the editor closes past it.
     */
    @Test fun whatAReplaceLeftIsAcknowledgedBeforeTheEditorCloses() {
        assertEquals(CloseStep.ACKNOWLEDGE, ImageClose.step(saving = false, edited = false, unacknowledged = true))
        assertEquals(CloseStep.ACKNOWLEDGE, ImageClose.step(saving = false, edited = false, unacknowledged = true, landed = true))
        assertEquals(CloseStep.ACKNOWLEDGE, ImageClose.step(saving = false, edited = true, unacknowledged = true))
        assertEquals(CloseStep.CLOSE, ImageClose.step(saving = false, edited = false, unacknowledged = false, landed = true))
        assertEquals(CloseStep.WAIT, ImageClose.step(saving = true, edited = false, unacknowledged = true))
        assertEquals(CloseStep.STAY, ImageClose.step(saving = false, edited = true, unacknowledged = false, landed = false))
        assertEquals(CloseStep.ASK, ImageClose.step(saving = false, edited = true, unacknowledged = false))
        // What sets it: a purge that didn't take the earlier versions.
        val bench = Bench()
        val file = bench.add("photo.png", "oldest", "original")
        bench.refuses = ApiError(503, "Try again.")
        val done = ImageSave.replaceAndPurge(png, thumb, "image/png", file, folder, file.node.currentVersion?.id, start(bench), bench.historyOf(file), shownChanges(bench.changes.getValue(file.id)))
        assertTrue(done.saved is TextSaved.Saved)
        assertEquals(HistoryPurge.LEFT, done.purged)
    }
}
