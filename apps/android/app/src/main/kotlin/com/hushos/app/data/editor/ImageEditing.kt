package com.hushos.app.data.editor

import com.hushos.app.data.drive.VersionListView
import com.hushos.app.data.transfers.SaveSources
import com.hushos.app.data.transfers.VersionSaved
import com.hushos.app.data.vault.EditSessionSave
import com.hushos.app.data.vault.Opened
import com.hushos.core.EditColour
import com.hushos.core.EditedMark
import com.hushos.core.ImageEditOp
import com.hushos.core.PlannedResult
import com.hushos.core.imageConvertLimits
import com.hushos.core.imageEditRedacts
import com.hushos.core.imageEditedName

/*
 * Editing milestone 3 on the phone (docs/editing-design.md section 2, "Images"; the web's lib/images/edit-ops.ts, iOS's
 * ImageEditing.swift): which images the editor opens, what a save of an edit is (a new version, a new file beside it, or
 * the person's choice when a version would keep something in the file's history), and the saves over the save path
 * (SaveRuns.kt), never a second one. The operations, their sizes and the names are the core's (image_edit.rs); the pixels
 * are drawn by ImageRender.
 */
object ImageEditing {
    /* What the editor opens, by the bytes (never the name): anything else isn't editable here. */
    enum class Kind { JPEG, PNG, WEBP, HEIC }

    /* The most pixels any phone edits: the web's and iOS's cap. */
    const val MAX_PIXELS = 100_000_000L

    /* The largest file the editor opens (64 MiB, the conversion's). */
    val MAX_BYTES: Long get() = imageConvertLimits(0uL).maxBytes.toLong()

    /* The most pixels this phone decodes whole: the lower of 100 megapixels and its own cap (a sixty-fourth of its memory). */
    fun maxPixels(deviceMemory: Long): Long = minOf(MAX_PIXELS, imageConvertLimits(deviceMemory.toULong()).maxPixels.toLong())

    private val EXTENSIONS = setOf("jpg", "jpeg", "jpe", "jfif", "png", "webp", "heic", "heif")
    private val TYPES = setOf("image/jpeg", "image/pjpeg", "image/png", "image/webp", "image/heic", "image/heif")

    /*
     * Whether Edit is offered for a file: an image of a kind the editor takes by its recorded type or its name, with a
     * current version, at most 64 MiB. The bytes decide once it is read (`kind`).
     */
    fun takes(item: Opened): Boolean {
        if (item.isFolder || item.node.currentVersion == null || (item.size ?: 0L) > MAX_BYTES) return false
        item.metadata.mime?.lowercase()?.let { if (it in TYPES) return true }
        return item.name.substringAfterLast('.', "").lowercase() in EXTENSIONS
    }

    private fun ByteArray.at(offset: Int, text: String) =
        size >= offset + text.length && text.withIndex().all { (i, c) -> this[offset + i] == c.code.toByte() }

    private val HEIC_BRANDS = setOf("heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs")

    /* The image's kind from its first bytes: JPEG, PNG, WebP, or HEIC/HEIF by its brands (an AVIF is none of them). */
    fun kind(bytes: ByteArray): Kind? = when {
        bytes.size >= 3 && bytes[0] == 0xFF.toByte() && bytes[1] == 0xD8.toByte() && bytes[2] == 0xFF.toByte() -> Kind.JPEG
        bytes.size >= 8 && byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A).withIndex().all { (i, b) -> bytes[i] == b } -> Kind.PNG
        bytes.at(0, "RIFF") && bytes.at(8, "WEBP") -> Kind.WEBP
        bytes.at(4, "ftyp") -> heif(bytes)
        else -> null
    }

    private fun heif(bytes: ByteArray): Kind? {
        val box = if (bytes.size >= 4) ((bytes[0].toInt() and 255) shl 24) or ((bytes[1].toInt() and 255) shl 16) or
            ((bytes[2].toInt() and 255) shl 8) or (bytes[3].toInt() and 255) else 0
        if (box < 16 || box > bytes.size || box > 4096) return null
        val brands = (8 until box step 4).filter { it != 12 && it + 4 <= box }.map { String(bytes, it, 4, Charsets.ISO_8859_1) }
        // The major brand first: an AVIF names "avif" there even when it lists mif1.
        return when {
            brands.first() in HEIC_BRANDS -> Kind.HEIC
            brands.first() == "avif" || brands.first() == "avis" -> null
            brands.any { it in HEIC_BRANDS } -> Kind.HEIC
            else -> null
        }
    }

    /*
     * Whether the image is animated (more than one frame): an APNG whose acTL names more than one, a WebP with more than
     * one ANMF frame, a GIF with more than one image, a HEIF image sequence (a top-level moov box: a sequence track). The
     * editor draws and saves one frame, so these never open for editing (a GIF never does anyway; this says why). Every
     * walk is bounded by the file.
     */
    fun animated(bytes: ByteArray): Boolean = when {
        bytes.at(0, "GIF8") -> gifFrames(bytes) > 1
        else -> when (kind(bytes)) {
            Kind.PNG -> apngFrames(bytes) > 1
            Kind.WEBP -> webpFrames(bytes) > 1
            Kind.HEIC -> heifSequence(bytes)
            else -> false
        }
    }

    /* A GIF's images, counted along its blocks (extensions skipped by their sub-blocks), up to two. */
    private fun gifFrames(bytes: ByteArray): Int {
        if (bytes.size < 13) return 0
        var at = 13
        val flags = bytes[10].toInt() and 255
        if (flags and 0x80 != 0) at += 3 * (1 shl ((flags and 7) + 1))
        fun subBlocks(from: Int): Int {
            var p = from
            while (p < bytes.size) {
                val n = bytes[p].toInt() and 255
                p += 1 + n
                if (n == 0) return p
            }
            return bytes.size
        }
        var images = 0
        while (at < bytes.size && images < 2) {
            when (bytes[at].toInt() and 255) {
                0x21 -> at = subBlocks(at + 2)
                0x2C -> {
                    images++
                    if (at + 10 > bytes.size) return images
                    val local = bytes[at + 9].toInt() and 255
                    at += 10
                    if (local and 0x80 != 0) at += 3 * (1 shl ((local and 7) + 1))
                    at = subBlocks(at + 1)
                }
                else -> return images
            }
        }
        return images
    }

    private fun u32(bytes: ByteArray, at: Int, little: Boolean = false): Long {
        if (at < 0 || at + 4 > bytes.size) return -1
        val b = (0 until 4).map { bytes[at + it].toLong() and 255 }
        return if (little) b[0] or (b[1] shl 8) or (b[2] shl 16) or (b[3] shl 24) else (b[0] shl 24) or (b[1] shl 16) or (b[2] shl 8) or b[3]
    }

    /* The frame count an APNG's acTL names (before the first IDAT), else 1. */
    private fun apngFrames(bytes: ByteArray): Long {
        var at = 8
        while (at + 8 <= bytes.size) {
            val length = u32(bytes, at)
            if (length < 0) return 1
            val type = String(bytes, at + 4, 4, Charsets.ISO_8859_1)
            if (type == "acTL") return u32(bytes, at + 8).takeIf { it >= 0 } ?: 1
            if (type == "IDAT" || type == "IEND") return 1
            val next = at.toLong() + 12 + length
            if (next > bytes.size) return 1
            at = next.toInt()
        }
        return 1
    }

    /* A WebP's ANMF frames, up to two (a still has none). */
    private fun webpFrames(bytes: ByteArray): Int {
        var at = 12
        var frames = 0
        while (at + 8 <= bytes.size && frames < 2) {
            val type = String(bytes, at, 4, Charsets.ISO_8859_1)
            val length = u32(bytes, at + 4, little = true)
            if (length < 0) return frames
            if (type == "ANMF") frames++
            val next = at.toLong() + 8 + length + (length and 1)
            if (next > bytes.size) return frames
            at = next.toInt()
        }
        return frames
    }

    /* A top-level moov box: the file holds a track (an image sequence), whatever its still image is. */
    private fun heifSequence(bytes: ByteArray): Boolean {
        var at = 0
        var boxes = 0
        while (at + 8 <= bytes.size && boxes++ < 4096) {
            var size = u32(bytes, at)
            val type = String(bytes, at + 4, 4, Charsets.ISO_8859_1)
            if (type == "moov") return true
            if (size == 1L) size = if (at + 16 <= bytes.size) (u32(bytes, at + 8) shl 32) or u32(bytes, at + 12) else return false
            if (size == 0L) return false
            if (size < 8) return false
            val next = at.toLong() + size
            if (next > bytes.size) return false
            at = next.toInt()
        }
        return false
    }

    /*
     * Whether the image carries a location, for the save's location question: the core's image_has_location and nothing
     * else (EXIF GPS, XMP and IPTC locations, PNG text and zipped XMP, WebP XMP), as the web and iOS ask it.
     */
    fun hasLocation(bytes: ByteArray): Boolean = com.hushos.core.imageHasLocation(bytes)

    /* Whether a WebP is lossless (its image is VP8L), so its edit saves lossless too. */
    fun losslessWebp(bytes: ByteArray): Boolean {
        var at = 12
        while (at + 8 <= bytes.size && at < 1 shl 20) {
            val kind = String(bytes, at, 4, Charsets.ISO_8859_1)
            if (kind == "VP8L") return true
            if (kind == "VP8 ") return false
            val length = (bytes[at + 4].toLong() and 255) or ((bytes[at + 5].toLong() and 255) shl 8) or
                ((bytes[at + 6].toLong() and 255) shl 16) or ((bytes[at + 7].toLong() and 255) shl 24)
            at += 8 + length.toInt() + (length.toInt() and 1)
        }
        return false
    }

    /* The type a save is recorded with: a HEIC's edit is a JPEG. */
    fun mime(kind: Kind): String = when (kind) {
        Kind.JPEG, Kind.HEIC -> "image/jpeg"
        Kind.PNG -> "image/png"
        Kind.WEBP -> "image/webp"
    }

    /* The colours a redaction may be, and the default of each tool (the contract's). */
    val REDACT_COLOURS = listOf(EditColour.BLACK, EditColour.WHITE)
    val COLOURS = listOf(EditColour.RED, EditColour.YELLOW, EditColour.BLUE, EditColour.BLACK, EditColour.WHITE)

    /* Default sizes at full resolution, from the image's shorter side when the tool is picked. */
    fun stroke(shorter: Int): UInt = maxOf(2, Math.round(shorter / 150.0).toInt()).toUInt()
    fun highlighter(shorter: Int): UInt = maxOf(8, Math.round(shorter / 30.0).toInt()).toUInt()
    fun textSize(shorter: Int): UInt = maxOf(16, Math.round(shorter / 18.0).toInt()).toUInt()

    /* What Save does with an edit. */
    sealed interface SaveMode {
        /* A new version of the same file, in the editing session. */
        data object Version : SaveMode
        /* A new file beside it, always (a HEIC's JPEG), marked as the name says. */
        data class NewFile(val mark: EditedMark) : SaveMode
        /* The person chooses: a new file (the default) or a version with every earlier one deleted. */
        data class Ask(val mark: EditedMark) : SaveMode
    }

    /*
     * What a version of the file shows, or may: the operations it has, so a redaction past these isn't in it, and whether it
     * may name a place.
     */
    data class Shown(val operations: List<ImageEditOp>, val location: Boolean) {
        companion object {
            /* A version this session never read: it may hold anything an edit removes. */
            val UNREAD = Shown(emptyList(), location = true)
        }
    }

    /* How many operations two lists start with alike. */
    private fun alike(a: List<ImageEditOp>, b: List<ImageEditOp>): Int = a.zip(b).takeWhile { (one, other) -> one == other }.size

    /*
     * The versions of the file written that this session knows, by id: the one it opened (`from`) and every one it saved since
     * (docs/editing-design.md, "As built: the photo's details", the table; the web's `Known`).
     */
    data class Known(val from: String?, val versions: Map<String, Shown>) {
        /*
         * What a save over the version `over` would leave in the history: what every version there shows together, from the
         * file's list as the server has it now, newest first. Those older than the one opened were there before and aren't
         * this edit's. Any other this session doesn't know is someone else's, whatever version is current: one saved and then
         * set aside by a restore too. No list, or one without the version the save goes over, says nothing.
         */
        fun behind(listed: List<String>?, over: String?): Shown {
            if (listed == null || over !in listed) return Shown.UNREAD
            val opened = listed.indexOf(from)
            return (if (opened < 0) listed else listed.take(opened + 1)).map { versions[it] ?: Shown.UNREAD }
                .reduce { all, one -> Shown(all.operations.take(alike(all.operations, one.operations)), all.location || one.location) }
        }
    }

    /* What this editing session has saved: the edit as last saved (the image as opened before the first save), and the versions it knows. */
    data class SaveRecord(val hasLocation: Boolean, val known: Known, val edit: PictureEdit = PictureEdit()) {
        constructor(versionId: String?, hasLocation: Boolean) :
            this(hasLocation, Known(versionId, listOfNotNull(versionId).associateWith { Shown(emptyList(), hasLocation) }))

        /* Behind a save over `over`, where the server lists `versions` now. A new JPEG beside a HEIC leaves the HEIC: its name says what that shows. */
        fun behind(writing: Kind, versions: List<String>?, over: String?): Shown =
            if (writing == Kind.HEIC) known.versions[known.from] ?: Shown.UNREAD else known.behind(versions, over)

        /*
         * A save of `saved` landed as `versionId`, of this file or (`newFile`) a new one. One that doesn't count (a new file
         * that couldn't be found again where the editor writes) changes nothing.
         */
        fun after(saved: PictureEdit, versionId: String?, newFile: Boolean, counts: Boolean = true): SaveRecord {
            if (!counts) return this
            val mine = listOfNotNull(versionId).associateWith { Shown(saved.operations, hasLocation && !saved.removeDetails) }
            return copy(known = if (newFile) Known(versionId, mine) else known.copy(versions = known.versions + mine), edit = saved)
        }
    }

    /*
     * The save an edit gets, as the web's savePlan decides it. `shared`: the file this save writes, as things stand now.
     * While the editor writes to a HEIC: always a new JPEG beside it, never asked, whose name says what a question would be
     * about ("(redacted)", "(no location)"). Otherwise a redaction that a version behind this save doesn't have asks, whoever
     * can open the file; a shared photo's location asks only of a save that removes it while a version behind it may still
     * show it; anything else is a new version.
     */
    fun mode(writing: Kind, edit: PictureEdit, behind: Shown, shared: Boolean): SaveMode {
        val mark = when {
            imageEditRedacts(edit.operations.drop(alike(edit.operations, behind.operations))) -> EditedMark.REDACTED
            edit.removeDetails && behind.location && shared -> EditedMark.NO_LOCATION
            else -> EditedMark.NONE
        }
        return when {
            writing == Kind.HEIC -> SaveMode.NewFile(mark)
            mark == EditedMark.NONE -> SaveMode.Version
            else -> SaveMode.Ask(mark)
        }
    }

    /* A new file's name beside its source (the save path takes the next free one); null: a new version of the same file. */
    fun name(source: String, kind: Kind, mark: EditedMark): String? = imageEditedName(source, kind == Kind.HEIC, mark)

    /* The person's answer to the save's question. */
    enum class Answer { NEW_FILE, REPLACE, CANCEL }

    /* What a save does, once decided. */
    sealed interface Plan {
        data object Version : Plan
        data class NewFile(val mark: EditedMark) : Plan
        /* A new version, then every earlier version deleted: only once the deletion was confirmed. */
        /* `mark`: what the person confirmed removing, for the name of a copy saved instead. */
        data class ReplaceAndPurge(val mark: EditedMark) : Plan
    }

    /*
     * The save to make, or null while there is none yet: a question unanswered, Cancel, or Replace and delete not yet
     * confirmed. Never Replace and delete without its confirmation, and never for a HEIC.
     */
    fun plan(mode: SaveMode, answer: Answer?, confirmed: Boolean): Plan? = when (mode) {
        SaveMode.Version -> Plan.Version
        is SaveMode.NewFile -> Plan.NewFile(mode.mark)
        is SaveMode.Ask -> when (answer) {
            null, Answer.CANCEL -> null
            Answer.NEW_FILE -> Plan.NewFile(mode.mark)
            Answer.REPLACE -> if (confirmed) Plan.ReplaceAndPurge(mode.mark) else null
        }
    }

    /*
     * Who could open the file as this phone knows it: shared or not, and who to name. `purges`: whether this phone may
     * delete the file's earlier versions (a family folder's can't be, from a phone), so Replace and delete is offered.
     */
    data class Sharing(val shared: Boolean, val who: String?, val purges: Boolean = true) {
        companion object {
            val NOT_SHARED = Sharing(false, null)
        }
    }

    /*
     * Who could open a file in this account's own drive: the people and links on it and on every folder above it, walked
     * up by `folders` (each one's parent, as the server says now) to the drive's top one. A walk that doesn't reach it (a
     * folder the answer doesn't have, or past 256 steps) can't say a share above it isn't there: possibly shared, naming
     * "People who can open this folder", never private. `shares`: an item's people and whether it has a link.
     */
    fun ownAudience(itemId: String, parentId: String, folders: Map<String, String?>, shares: (String) -> Pair<List<String>, Boolean>?): Sharing {
        val people = mutableListOf<String>()
        var link = false
        var at: String? = itemId
        for (step in 0 until 256) {
            val id = at ?: return who(people, link)?.let { Sharing(true, it) } ?: Sharing.NOT_SHARED
            shares(id)?.let { (names, linked) ->
                people += names
                if (linked) link = true
            }
            at = if (id == itemId) parentId else if (id in folders) folders[id] else break
        }
        return Sharing(true, PEOPLE_OF_FOLDER)
    }

    /*
     * A new file's name, and the row it comes from (a copy is signed as that row too: copySources' `named`, as the text
     * editor's copy is): a marked or HEIC name is made from the row the bytes were read from (`source`); a copy under the
     * same name takes the name of the row being written (`target`, which may be a renamed row a save adopted since).
     */
    fun copyName(source: Opened, target: Opened, kind: Kind, mark: EditedMark): Pair<String, Opened> =
        name(source.name, kind, mark)?.let { it to source } ?: (target.name to target)

    /* "Sam", "Sam and anyone with the link", "Sam, Alex and anyone with the link". */
    fun who(people: List<String>, link: Boolean): String? {
        val all = people.distinct() + if (link) listOf(ANYONE_WITH_LINK) else emptyList()
        return when (all.size) {
            0 -> null
            1 -> all[0]
            else -> all.dropLast(1).joinToString(", ") + " and " + all.last()
        }
    }

    const val ANYONE_WITH_LINK = "anyone with the link"
    const val PEOPLE_OF_FOLDER = "People who can open this folder"

    // The editor's words (the contract's, the web's and iOS's).
    const val TOO_LARGE = "This image is too large to edit here."
    const val FAILED = "This image couldn’t be opened for editing."
    const val ANIMATED = "This image is animated, so HushOS can’t edit it without losing its frames."
    const val MOTION_NOTE = "This is a motion photo. Removing its details would lose its video."
    const val REMOVE_DETAILS = "Remove location and camera details"
    const val HEIC_NOTE = "Saved as a new JPEG beside the original."
    const val REDACTED_TITLE = "Save the redacted image"
    const val REDACTED_TEXT = "A new version would keep the unredacted original in this file’s history, where anyone who can open the file can see it."
    const val LOCATION_TITLE = "Save without the location"
    const val LOCATION_TEXT = "A new version would keep the original, with its location, in this file’s history, where anyone who can open the file can see it."
    const val SAVE_NEW_FILE = "Save as a new file"
    const val REPLACE = "Replace and delete the original"
    const val CONFIRM_TITLE = "Delete the original for good?"
    const val CONFIRM_REDACTED = "The unredacted original and its earlier versions are deleted for good."
    const val CONFIRM_LOCATION = "The original, with its location and camera details, and its earlier versions are deleted for good."
    /* A sentence of its own after the confirmation's text: "Anyone with the link could …" when a link is all there is. */
    fun alreadyOpened(who: String) = "${who.replaceFirstChar { it.uppercaseChar() }} could already have opened or kept it."
    const val REPLACE_CONFIRM = "Replace and delete"
    const val PURGED = "Saved. Earlier versions deleted."
    const val PURGE_LEFT = "Saved. An earlier version couldn’t be deleted: delete it from Versions."
    const val PURGE_UNSUPPORTED =
        "Saved. This server can’t yet delete earlier versions only while yours is the newest, so nothing was deleted: delete them from Versions. Whoever runs it needs to update HushOS."

    fun title(mark: EditedMark) = if (mark == EditedMark.NO_LOCATION) LOCATION_TITLE else REDACTED_TITLE
    fun text(mark: EditedMark) = if (mark == EditedMark.NO_LOCATION) LOCATION_TEXT else REDACTED_TEXT
    fun confirmText(mark: EditedMark) = if (mark == EditedMark.NO_LOCATION) CONFIRM_LOCATION else CONFIRM_REDACTED
}

/* What a save renders: the operations, and whether the photo's details go. An opened image as it is: none, kept. */
data class PictureEdit(val operations: List<ImageEditOp> = emptyList(), val removeDetails: Boolean = false)

/*
 * The session's operations, Undo and Redo, Remove location and camera details (off each time the editor opens, never part
 * of Undo), and the edit a save's question holds (`held`): while a question or a confirmation is open nothing changes it,
 * and the save it confirms renders exactly the edit it described.
 */
data class EditList(val operations: List<ImageEditOp> = emptyList(), val redone: List<ImageEditOp> = emptyList(),
                    val removeDetails: Boolean = false, val held: PictureEdit? = null) {
    val edit: PictureEdit get() = PictureEdit(operations, removeDetails)
    val canUndo: Boolean get() = held == null && operations.isNotEmpty()
    val canRedo: Boolean get() = held == null && redone.isNotEmpty()

    /* One more operation; null (refused) while a question holds the list. */
    fun add(op: ImageEditOp): EditList? = if (held != null) null else copy(operations = operations + op, redone = emptyList())

    fun undo(): EditList? = if (!canUndo) null else copy(operations = operations.dropLast(1), redone = redone + operations.last())

    fun redo(): EditList? = if (!canRedo) null else copy(operations = operations + redone.last(), redone = redone.dropLast(1))

    /* Remove location and camera details turned on or off; null (refused) while a question holds the edit. */
    fun remove(details: Boolean): EditList? = if (held != null) null else copy(removeDetails = details)

    /* A question opens: the edit it describes, held until it is answered or put away. */
    fun hold(): EditList = copy(held = edit)

    fun release(): EditList = copy(held = null)
}

/* What closing the editor does now. */
enum class CloseStep {
    /* A save is on its way: wait for it. */
    WAIT,
    /* A Replace and delete saved but left earlier versions: say so, and close only once the person has seen it. */
    ACKNOWLEDGE,
    /* Changes not saved: ask first. */
    ASK,
    CLOSE,
    /* A close asked for during a save that didn't land: the editor stays, saying why. */
    STAY,
}

object ImageClose {
    /*
     * Close (Back, the bar's arrow), or a close asked for while a save was on its way once it settled (`landed` given):
     * never past a save still going, never silently past earlier versions a Replace and delete left (`unacknowledged`),
     * never past unsaved changes without asking.
     */
    fun step(saving: Boolean, edited: Boolean, unacknowledged: Boolean, landed: Boolean? = null): CloseStep = when {
        landed == false -> CloseStep.STAY
        saving -> CloseStep.WAIT
        unacknowledged -> CloseStep.ACKNOWLEDGE
        edited -> CloseStep.ASK
        else -> CloseStep.CLOSE
    }
}

/* A file's versions as the server lists them now, and deleting one for good (DELETE /api/drive/versions/:id). */
interface ImageVersions {
    fun list(): List<VersionListView>
    /*
     * Deletes `versionId` for good only while `whileCurrent` is the file's current version: the server asks it in the
     * delete's own transaction and refuses with 409 `stale` otherwise, thrown here as VersionMovedOn.
     */
    fun discard(versionId: String, whileCurrent: String?)
}

/* A purge's delete refused because another version became current (someone saved): nothing more is deleted. */
class VersionMovedOn : Exception("Someone saved a newer version, so the earlier versions were kept.")

/* How Replace and delete's deletion went. */
enum class Purged {
    /* Every earlier version is gone. */
    ALL,
    /* One or more couldn't be deleted (or the listing failed): the person deletes them from Versions. */
    SOME_LEFT,
    /* The current version isn't the one this save published (someone saved since, or it couldn't be told): nothing deleted. */
    NOT_CURRENT,
    /* The server is from before deletes held to a version (404 on their route): nothing deleted. */
    UNSUPPORTED,
}

/* A save of an edited image: what it published, and for Replace and delete, how the deletion went. */
data class ImageSaved(val saved: TextSaved, val purged: Purged? = null)

/*
 * The image editor's saves over the save path (TextSave's runs): a version in the editing session, a new file beside the
 * source signed as its source, or a version followed by the deletion of every earlier one. Each plans its thumbnail.
 */
object ImageSave {
    /*
     * A new version of `file` holding `bytes` and its thumbnail, unless someone saved since `startedFrom`; in the editing
     * session (`session`) a later save amends the session's version. Signed as the person's own writing.
     */
    fun version(bytes: ByteArray, thumbnail: ByteArray?, mime: String, file: Opened, folder: Opened, startedFrom: String?,
                start: TextSave.Start, stillOn: () -> Boolean = { true }, pause: (Int) -> Unit = { Thread.sleep(250L * it) },
                session: EditSessionSave? = null): TextSaved {
        if (!stillOn()) throw TextEditing.SessionEnded()
        val run = start.run(listOf(file), listOf(PlannedResult.Known(bytes.size.toULong(), thumbnail != null)))
        if (!stillOn()) {
            TextSave.end(run, pause = pause)
            throw TextEditing.SessionEnded()
        }
        // Its completion asks the session too: an edit whose editor went while its bytes went up never lands.
        run.holdTo(stillOn)
        val saved = run.version(bytes, file, folder, startedFrom, SaveSources.OwnWriting, mime, thumbnail, editSession = session)
        TextSave.end(run, pause = pause)
        return when (saved) {
            is VersionSaved.Saved -> TextSaved.Saved(saved.item, saved.versionId)
            is VersionSaved.Stale -> TextSaved.Stale(saved.currentVersionId)
        }
    }

    /* Stopped (the editor closed, the session ended) after a new file landed: the run's cancel removes it. */
    class StoppedAfterLanding : Exception("Stopped.")

    /*
     * A new file `name` (the next free one) beside the source in `folder`, signed as the source (`sources`); the original is
     * untouched. One that lands after the editor went is removed by the run's clean-up: nothing stays of a save stopped.
     */
    fun newFile(bytes: ByteArray, thumbnail: ByteArray?, name: String, mime: String, folder: Opened, sources: SaveSources,
                start: TextSave.Start, stillOn: () -> Boolean = { true }, pause: (Int) -> Unit = { Thread.sleep(250L * it) }): TextCopy {
        if (!stillOn()) throw TextEditing.SessionEnded()
        val run = start.run(listOf(folder), listOf(PlannedResult.Known(bytes.size.toULong(), thumbnail != null)))
        if (!stillOn()) {
            TextSave.end(run, pause = pause)
            throw TextEditing.SessionEnded()
        }
        val minted = java.util.concurrent.atomic.AtomicReference<String?>(null)
        try {
            run.holdTo(stillOn)
            val made = run.file(bytes, name, mime, sources, thumbnail, folder, minted)
            if (!stillOn()) throw StoppedAfterLanding()
            TextSave.end(run, pause = pause)
            return TextCopy(made, minted.get())
        } catch (error: Throwable) {
            val how = run.cancel()
            throw if (error is StoppedAfterLanding) how else error
        }
    }

    /*
     * Replace and delete (after the person confirmed it): the new version, then every earlier version deleted, only when
     * the version current now is the one this save published. A stale save deletes nothing.
     */
    fun replaceAndPurge(bytes: ByteArray, thumbnail: ByteArray?, mime: String, file: Opened, folder: Opened, startedFrom: String?,
                        start: TextSave.Start, versions: ImageVersions, stillOn: () -> Boolean = { true },
                        pause: (Int) -> Unit = { Thread.sleep(250L * it) }, session: EditSessionSave? = null): ImageSaved {
        val saved = version(bytes, thumbnail, mime, file, folder, startedFrom, start, stillOn, pause, session)
        if (saved !is TextSaved.Saved) return ImageSaved(saved)
        return ImageSaved(saved, purgeEarlier(saved.versionId, versions, stillOn))
    }

    /*
     * Every version but the current one deleted for good, only when the current one is `savedVersionId` (the version just
     * saved): a version someone else saved since, or one that can't be told, deletes nothing. Each delete is held to it, and
     * the purge stops at the server's first `stale`, or at a server from before held deletes (UNSUPPORTED, nothing
     * deleted). One that fails for any other reason leaves the rest to go on; then the history is read again, and a delete
     * that landed with its answer lost counts as done: only `savedVersionId` left, and current, is ALL.
     */
    fun purgeEarlier(savedVersionId: String?, versions: ImageVersions, stillOn: () -> Boolean = { true }): Purged {
        if (savedVersionId == null) return Purged.NOT_CURRENT
        val listed = try {
            versions.list()
        } catch (_: Exception) {
            return Purged.SOME_LEFT
        }
        if (listed.singleOrNull { it.current }?.id != savedVersionId) return Purged.NOT_CURRENT
        var left = false
        for (version in listed.filter { !it.current }) {
            if (!stillOn()) return Purged.SOME_LEFT
            try {
                // Only while the version this save made is still current, asked by the server in the delete itself.
                versions.discard(version.id, whileCurrent = savedVersionId)
            } catch (_: VersionMovedOn) {
                // Someone saved since the listing: their version and everything under it stay. Stop at once.
                return Purged.SOME_LEFT
            } catch (_: com.hushos.app.data.drive.HeldDeleteUnsupported) {
                // A server from before held deletes: nothing is tried on a route it would serve under any version.
                return Purged.UNSUPPORTED
            } catch (_: Exception) {
                left = true
            }
        }
        if (!left) return Purged.ALL
        if (!stillOn()) return Purged.SOME_LEFT
        val now = try {
            versions.list()
        } catch (_: Exception) {
            return Purged.SOME_LEFT
        }
        return if (now.size == 1 && now[0].id == savedVersionId && now[0].current) Purged.ALL else Purged.SOME_LEFT
    }

    /* What a finished save says. */
    fun status(saved: ImageSaved, copyName: String? = null): String? = when {
        copyName != null -> "Saved as “$copyName”"
        saved.saved !is TextSaved.Saved -> null
        saved.purged == Purged.ALL -> ImageEditing.PURGED
        saved.purged == Purged.UNSUPPORTED -> ImageEditing.PURGE_UNSUPPORTED
        saved.purged != null -> ImageEditing.PURGE_LEFT
        else -> "Saved"
    }
}
