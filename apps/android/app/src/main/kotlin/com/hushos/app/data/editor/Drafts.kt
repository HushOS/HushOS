package com.hushos.app.data.editor

import android.content.Context
import com.hushos.app.data.transfers.SaveSource
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.core.Content
import com.hushos.core.CoreException
import com.hushos.core.Draft
import com.hushos.core.DraftEntry
import com.hushos.core.DraftOffer
import com.hushos.core.PictureChanges
import com.hushos.core.PictureDraft
import com.hushos.core.PictureVersion
import com.hushos.core.chunkDecrypt
import com.hushos.core.chunkEncrypt
import com.hushos.core.contentLayout
import com.hushos.core.contentNew
import com.hushos.core.draftLimits
import com.hushos.core.draftOffer
import com.hushos.core.draftOpen
import com.hushos.core.draftSeal
import com.hushos.core.draftSlot
import com.hushos.core.draftWorkspaceTag
import com.hushos.core.draftsToDrop
import com.hushos.core.pictureDraftOpen
import com.hushos.core.pictureDraftSeal
import java.io.File
import java.io.FileOutputStream
import java.text.DateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/*
 * Drafts on the phone (docs/editing-design.md 3, "Draft"; Editing 1c; the web's lib/editor/drafts.ts, iOS's Drafts.swift): the text
 * editor's unsaved text, sealed by the core under a key derived from the account key for this account and file (drafts.rs:
 * HKDF of the root, info ["hushos/drafts/v1",user,workspace,node]; XChaCha20-Poly1305 with the base version, the session's
 * save format and the time bound in), one record per file in `noBackupFilesDir/drafts`, found by a slot only the unlocked
 * account works out. Out of backups, deleted with everything else of the account on sign-out, deletion and another
 * account's sign-in (AccountStore.wipe), and never sent anywhere.
 *
 * Bounds (the core's draft_limits): 8 MiB of text per draft, 50 drafts (the phone holds one account's data at a time:
 * another account's sign-in wipes it), 30 days. A store that fails never stops editing: the write says so.
 */
data class DraftPlace(val userId: String, val workspaceId: String, val nodeId: String) {
    companion object {
        fun of(userId: String, file: Opened) = DraftPlace(userId.lowercase(), file.node.workspaceId.lowercase(), file.id.lowercase())
    }
}

/* A draft lookup's answer: none, no answer (unread: nothing may be written over it), or the draft. */
sealed class DraftLookup {
    object Absent : DraftLookup()
    object Unavailable : DraftLookup()
    data class Found(val found: Draft) : DraftLookup()

    val draft: Draft? get() = (this as? Found)?.found
}

/*
 * A picture's unsaved changes, kept beside the texts' as the app lock takes the keys: `<slot>.picture`, the core's record
 * (picture_drafts.rs) with what was done, and `<slot>.<object id>.object`, the picture it was done to, sealed under a key only that
 * record holds. The file's own version may be gone by the time the editor opens again, and there may be no connection.
 * `base`: the version a save goes over. `source`: the one the picture came from, which a copy is signed from. `parent`: the folder the
 * file was opened in. `known`: what the versions this session knows show.
 */
data class PictureWork(val base: String, val source: String?, val parent: String?, val saved: PictureEdit, val changes: PictureEdit,
                       val known: Map<String, ImageEditing.Shown>, val photo: String, val apart: Boolean)

/* As DraftLookup: `Unavailable` is no answer, never "none". */
sealed class PictureLookup {
    object Absent : PictureLookup()
    object Unavailable : PictureLookup()
    class Found(val work: PictureWork, val bytes: ByteArray) : PictureLookup()
}

class DraftStore(private val folder: File, private val now: () -> Long = System::currentTimeMillis) {
    /*
     * Filed by workspace tag (a name only the unlocked account works out from the workspace), so a family's removal deletes
     * that family's drafts without opening any. Base64url: letters, digits, '-' and '_' only, so file names as they are.
     */
    private fun tag(place: DraftPlace, key: ByteArray) = draftWorkspaceTag(key, place.userId, place.workspaceId)
    private fun file(place: DraftPlace, key: ByteArray, kind: String = "json") =
        File(File(folder, tag(place, key)), "${draftSlot(key, place.userId, place.workspaceId, place.nodeId)}.$kind")

    /* Whether nothing is there. False when the phone can't say, which is no proof that something is gone (`File.exists` says no to both). */
    private fun missing(file: File) = java.nio.file.Files.notExists(file.toPath(), java.nio.file.LinkOption.NOFOLLOW_LINKS)

    /* Every record, by its file: the caps go by the files' own dates, never by reading one. */
    private fun records() = folder.walkTopDown().filter { it.isFile && it.extension in setOf("json", PICTURE) }.toList()

    /* Writes a kill or a full disk left half done: never read, never counted, never kept. */
    private fun sweepPartials() {
        folder.walkTopDown().filter { it.isFile && it.name.endsWith(".partial") }.forEach { it.delete() }
    }

    /* What a write asked for now carries: after a wipe (a sign-out) since, or an end of the family its folder is of, it keeps nothing. */
    val generation: Long get() = synchronized(LOCK) { moves }

    /* Whether none of these folders' families ended since `asked`, nor the account's drafts were wiped. */
    fun stands(asked: Long, userId: String, workspaces: Collection<String>, key: ByteArray): Boolean = synchronized(LOCK) {
        workspaces.all { stands(asked, DraftPlace(userId.lowercase(), it.lowercase(), ""), key) }
    }

    /* Under LOCK. A write asked for after an end (invited back) is kept again. */
    private fun stands(asked: Long, place: DraftPlace, key: ByteArray): Boolean =
        listOf(folder, File(folder, tag(place, key))).all { (MOVED[it.absolutePath] ?: 0L) <= asked }

    /*
     * Seals and keeps `draft` for `place`, then keeps the caps; false when it couldn't be kept (past the limit, half a
     * character in the text, a full disk, a wipe since `asked`). The last draft kept stays then, and nothing else is evicted
     * for a write that didn't land. `asked`: the generation at the editor's open, never a later one.
     */
    fun write(draft: Draft, place: DraftPlace, key: ByteArray, asked: Long): Boolean = synchronized(LOCK) {
        writeLocked(draft, place, key, asked)
    }

    /* Under LOCK. */
    private fun writeLocked(draft: Draft, place: DraftPlace, key: ByteArray, asked: Long): Boolean {
        if (!runCatching { stands(asked, place, key) }.getOrDefault(false) || !TextEditing.writable(draft.text)) return false
        sweepPartials()
        val target = runCatching { file(place, key) }.getOrNull() ?: return false
        val record = runCatching { draftSeal(key, place.userId, place.workspaceId, place.nodeId, draft) }.getOrNull() ?: return false
        // Written beside it, then moved into place: a kill mid-write never leaves half a record, and a failed write leaves
        // nothing behind.
        val partial = File(target.parentFile, "${target.name}.partial")
        try {
            target.parentFile!!.mkdirs()
            partial.writeText(record)
            if (!partial.renameTo(target)) return false
        } catch (_: Exception) {
            return false
        } finally {
            partial.delete()
        }
        // When it was written, as the file's own date: what the caps read.
        target.setLastModified(draft.frame.savedAt.toLong())
        keepCaps(target)
        return true
    }

    /* The oldest go past the caps, a text's and a picture's alike, never `written`; and with a picture's record its object. */
    private fun keepCaps(written: File) {
        val entries = records().mapNotNull { record ->
            // A date that can't be read is no verdict on the draft: it is left alone.
            record.lastModified().takeIf { it > 0 }?.let { DraftEntry(record.path, it.toULong()) }
        }
        for (gone in draftsToDrop(entries, now().toULong(), written.path)) File(gone).delete()
        // Those no record is there for: it went just now, or the phone died before it was written.
        folder.walkTopDown().filter { it.isFile && it.extension == OBJECT && missing(recordOf(it)) }.toList().forEach { it.delete() }
    }

    /* Base64url has no point in it: what is before the first one is the slot. */
    private fun recordOf(sealed: File) = File(sealed.parentFile, "${sealed.name.substringBefore('.')}.$PICTURE")
    private fun objects(record: File) = record.parentFile?.listFiles { file -> file.extension == OBJECT && recordOf(file) == record }.orEmpty()
    private fun objectOf(record: File, content: Content) = File(record.parentFile, "${record.nameWithoutExtension}.${content.objectId.lowercase()}.$OBJECT")

    /* False when it couldn't be kept, as a text's; what was kept before stays then. */
    fun writePicture(work: PictureWork, bytes: ByteArray, place: DraftPlace, key: ByteArray, asked: Long): Boolean = synchronized(LOCK) {
        if (!runCatching { stands(asked, place, key) }.getOrDefault(false)) return@synchronized false
        sweepPartials()
        runCatching {
            val record = file(place, key, PICTURE)
            val at = now()
            val content = contentNew(place.workspaceId, bytes.size.toULong(), 0u)
            val sealed = pictureDraftSeal(key, place.userId, place.workspaceId, place.nodeId,
                PictureDraft(work.base, work.source, work.parent, at.toULong(), content, work.photo, work.apart, work.changes.changes(), work.saved.changes(),
                    work.known.map { (id, shown) -> PictureVersion(id, shown.operations, shown.location) }))
            val picture = objectOf(record, content)
            val partial = File(record.parentFile, "${record.name}.partial")
            var landed = false
            try {
                record.parentFile!!.mkdirs()
                // Its picture first, whole and on the disk: the record never names one that isn't there.
                seal(bytes, content, picture)
                FileOutputStream(partial).use { it.write(sealed.toByteArray()); it.fd.sync() }
                landed = partial.renameTo(record)
            } finally {
                partial.delete()
                if (!landed) picture.delete()
            }
            if (!landed) return@runCatching false
            record.setLastModified(at)
            objects(record).forEach { if (it != picture) it.delete() }
            keepCaps(record)
            true
        }.getOrDefault(false)
    }

    /* Whether there is one, without a look at it: one too old or that doesn't open is found out as it is read. */
    fun holdsPicture(place: DraftPlace, key: ByteArray): Boolean = file(place, key, PICTURE).exists()

    fun readPicture(place: DraftPlace, key: ByteArray): PictureLookup = synchronized(LOCK) {
        val record = runCatching { file(place, key, PICTURE) }.getOrNull() ?: return@synchronized PictureLookup.Unavailable
        if (missing(record)) return@synchronized PictureLookup.Absent
        val sealed = runCatching { record.readText() }.getOrNull() ?: return@synchronized PictureLookup.Unavailable
        val draft = try {
            pictureDraftOpen(key, place.userId, place.workspaceId, place.nodeId, sealed)
        } catch (_: CoreException.Sealed) {
            null
        } catch (_: Throwable) {
            return@synchronized PictureLookup.Unavailable
        }
        val picture = draft?.takeIf { now().toULong() <= it.savedAt + draftLimits().maxAgeMs }?.let { objectOf(record, it.content) }?.takeUnless(::missing)
        if (draft != null && picture != null) {
            val bytes = try {
                open(picture, draft.content)
            } catch (_: CoreException.Sealed) {
                null
            } catch (_: Throwable) {
                // The disk or the memory, not the picture: it is there for the next try.
                return@synchronized PictureLookup.Unavailable
            }
            if (bytes != null) return@synchronized PictureLookup.Found(PictureWork(draft.baseVersionId, draft.sourceVersionId, draft.parentId, draft.saved.edit(), draft.changes.edit(),
                draft.known.associate { it.versionId to ImageEditing.Shown(it.operations, it.location) }, draft.photo, draft.apart), bytes)
        }
        // What doesn't open here, or is too old, is nobody's to show.
        drop(record)
        PictureLookup.Absent
    }

    /* Whether nothing of it is left to come back. */
    fun removePicture(place: DraftPlace, key: ByteArray): Boolean = synchronized(LOCK) {
        runCatching { file(place, key, PICTURE).let { record -> drop(record); missing(record) } }.getOrDefault(false)
    }

    private fun drop(record: File) {
        record.delete()
        objects(record).forEach { it.delete() }
    }

    private fun seal(bytes: ByteArray, content: Content, to: File) {
        val layout = contentLayout(content.suite, content.plaintextSize, 0u)
        FileOutputStream(to).use { out ->
            for (index in 0uL until layout.chunkCount) {
                val from = minOf(bytes.size.toLong(), (index * layout.chunkBytes).toLong()).toInt()
                val until = minOf(bytes.size.toLong(), from + layout.chunkBytes.toLong()).toInt()
                out.write(chunkEncrypt(content, index, bytes.copyOfRange(from, until)))
            }
            out.fd.sync()
        }
    }

    /* A piece at a time: the heap has room for the picture, not for it twice. */
    private fun open(sealed: File, content: Content): ByteArray {
        val layout = contentLayout(content.suite, content.plaintextSize, 0u)
        if (sealed.length().toULong() != layout.ciphertextSize) throw CoreException.Sealed("cut short")
        val out = ByteArray(content.plaintextSize.toInt())
        var written = 0
        java.io.DataInputStream(sealed.inputStream()).use { from ->
            for (index in 0uL until layout.chunkCount) {
                val piece = ByteArray((minOf(layout.chunkBytes, layout.contentLength - index * layout.chunkBytes) + layout.tagBytes).toInt())
                from.readFully(piece)
                written += chunkDecrypt(content, index, piece).also { it.copyInto(out, written) }.size
            }
        }
        return out
    }

    private fun PictureEdit.changes() = PictureChanges(operations, removeDetails)
    private fun PictureChanges.edit() = PictureEdit(operations, removeDetails)

    /*
     * The file's draft: Absent (none, or one that doesn't open here or is too old, deleted since nothing can show it),
     * Unavailable (there but not readable now: no answer, never "none"), or Found.
     */
    fun read(place: DraftPlace, key: ByteArray): DraftLookup = synchronized(LOCK) { readLocked(place, key) }

    private fun readLocked(place: DraftPlace, key: ByteArray): DraftLookup {
        runCatching { sweepPartials() }
        val target = runCatching { file(place, key) }.getOrNull() ?: return DraftLookup.Unavailable
        if (missing(target)) return DraftLookup.Absent
        val record = runCatching { target.readText() }.getOrNull() ?: return DraftLookup.Unavailable
        val draft = runCatching { draftOpen(key, place.userId, place.workspaceId, place.nodeId, record) }.getOrNull()
        if (draft == null || now().toULong() > draft.frame.savedAt + draftLimits().maxAgeMs) {
            target.delete()
            return DraftLookup.Absent
        }
        return DraftLookup.Found(draft)
    }

    /* Whether there is one, as `holdsPicture`. */
    fun holds(place: DraftPlace, key: ByteArray): Boolean = file(place, key).exists()

    fun remove(place: DraftPlace, key: ByteArray) {
        synchronized(LOCK) { runCatching { file(place, key).delete() } }
    }

    /* The family this folder is of ended: every draft in it, unopened, and what was asked for before it. False when something stayed: to be asked again. */
    fun removeWorkspace(userId: String, workspaceId: String, key: ByteArray): Boolean = synchronized(LOCK) {
        runCatching {
            val theirs = File(folder, draftWorkspaceTag(key, userId.lowercase(), workspaceId.lowercase()))
            MOVED[theirs.absolutePath] = ++moves
            theirs.deleteRecursively()
            missing(theirs)
        }.getOrDefault(false)
    }

    /* How many drafts are kept. */
    val count: Int get() = records().size

    companion object {
        const val DIR = "drafts"
        private const val PICTURE = "picture"
        private const val OBJECT = "object"
        private val LOCK = Any()
        /* How many wipes and ends there were, and which was a store's or one folder's last, under LOCK. */
        private var moves = 0L
        private val MOVED = HashMap<String, Long>()

        fun of(context: Context) = DraftStore(File(context.noBackupFilesDir, DIR))

        /* Sign-out, deletion, removal, another account's sign-in (AccountStore.wipe): under LOCK, so no write lands after. */
        fun deleteAll(noBackup: File): Boolean = synchronized(LOCK) {
            val folder = File(noBackup, DIR)
            MOVED[folder.absolutePath] = ++moves
            folder.deleteRecursively()
        }
    }
}

/* The editor's rules for drafts, apart from the screen so they can be held to tests (DraftsTest). */
object DraftRules {
    /* About two seconds after a change, and no more often while typing. */
    const val WRITE_DELAY_MS = 2_000L

    enum class Step { NONE, REMOVE, WRITE }

    /*
     * What a write turn does: nothing for read-only text, an unanswered offer or no version to start from; the draft goes once
     * the text is back at what was last opened or saved; otherwise it is written.
     */
    /*
     * Back at the baseline the turn asks for a removal; whether it happens is decided in order after the writes before it
     * (TextEdit.removeDraft): only a draft the session owns goes. `unread`: a lookup that couldn't answer, so nothing is
     * written over the draft it may have missed.
     */
    fun step(editable: Boolean, offering: Boolean, unread: Boolean, startedFrom: String?, atBaseline: Boolean): Step = when {
        !editable || offering || unread || startedFrom == null -> Step.NONE
        atBaseline -> Step.REMOVE
        else -> Step.WRITE
    }

    /* What reopening does with the draft (the core's draft_offer, held to the web by fixtures/drafts.json). */
    fun offer(draft: Draft, openedVersionId: String?, openedText: String): DraftOffer =
        draftOffer(draft.frame.baseVersionId, draft.text, openedVersionId, openedText)

    /* "2:14 PM" today, "Nov 19, 2:14 PM" on another day, in the person's locale. */
    fun whenSaved(savedAt: Long, now: Long = System.currentTimeMillis(), locale: Locale = Locale.getDefault(),
                  zone: TimeZone = TimeZone.getDefault()): String {
        val time = DateFormat.getTimeInstance(DateFormat.SHORT, locale).apply { timeZone = zone }
        val at = Calendar.getInstance(zone, locale).apply { timeInMillis = savedAt }
        val today = Calendar.getInstance(zone, locale).apply { timeInMillis = now }
        val clock = time.format(Date(savedAt))
        if (at.get(Calendar.YEAR) == today.get(Calendar.YEAR) && at.get(Calendar.DAY_OF_YEAR) == today.get(Calendar.DAY_OF_YEAR)) return clock
        val skeleton = if (at.get(Calendar.YEAR) == today.get(Calendar.YEAR)) "MMMd" else "yMMMd"
        val pattern = android.text.format.DateFormat.getBestDateTimePattern(locale, skeleton)
        val date = java.text.SimpleDateFormat(pattern, locale).apply { timeZone = zone }.format(Date(savedAt))
        return "$date, $clock"
    }
}

/*
 * A save or a copy on its way, as the drafts and the app lock see it. Until the answer the file may hold the text it had or the one
 * sent, so what is on screen is kept as a draft, also back at the text as opened; opened again, the file's own text drops it.
 */
class SaveUnderWay(private val clock: () -> Long) {
    companion object {
        /* How long the app lock waits for the answer, HushOS covered and the keys held; then it goes by the draft. */
        const val PATIENCE_MS = 10_000L
    }

    /* A text was sent over the file's, and nothing said yet whether it is there: also after a save that got no answer. */
    var unsure = false; private set
    private var out = false
    private var asked: Long? = null

    fun began(over: Boolean) {
        out = true
        asked = null
        if (over) unsure = true
    }

    /* What the file holds is known again. */
    fun known() { unsure = false }

    /* Whether the lock waited for it: it is asked again then. */
    fun settled(): Boolean {
        out = false
        return (asked != null).also { asked = null }
    }

    /* The lock asks: how much longer it waits (milliseconds), null when it needn't. */
    fun holds(): Long? {
        if (!out) return null
        val since = asked ?: clock().also { asked = it }
        return (since + PATIENCE_MS - clock()).takeIf { it > 0 }
    }
}

/* Where this account keeps `file`'s draft. */
fun Vault.draftPlace(file: Opened) = DraftPlace.of(api.session.userId, file)

/*
 * Every editor's draft writes and removals, one after another in the order asked (iOS's DraftLane): the next editor of a file reads what
 * is kept only once the one before it is done with it. The model's, handed to each editor.
 */
class DraftLane {
    private var last: Job? = null

    fun turn(scope: CoroutineScope, work: suspend () -> Unit) {
        val job = synchronized(this) {
            val previous = last
            // Started once it is the last: what it asks for itself comes after it.
            scope.launch(start = CoroutineStart.LAZY) { previous?.join(); work() }.also { last = it }
        }
        job.start()
    }

    /* Waits for everything asked so far. */
    suspend fun settled() { synchronized(this) { last }?.join() }
}

/* Kept for `file`, on this phone only; false when it couldn't be. */
fun Vault.writeDraft(store: DraftStore, draft: Draft, file: Opened, asked: Long): Boolean =
    runCatching { store.write(draft, draftPlace(file), unlockAccount(), asked) }.getOrDefault(false)

fun Vault.readDraft(store: DraftStore, file: Opened): DraftLookup =
    runCatching { store.read(draftPlace(file), unlockAccount()) }.getOrDefault(DraftLookup.Unavailable)

fun Vault.removeDraft(store: DraftStore, file: Opened) {
    runCatching { store.remove(draftPlace(file), unlockAccount()) }
}

/* `file`'s picture and the changes to it, kept on this phone only; false when it couldn't be. */
fun Vault.keepPicture(store: DraftStore, work: PictureWork, bytes: ByteArray, file: Opened, asked: Long): Boolean =
    runCatching { store.writePicture(work, bytes, draftPlace(file), unlockAccount(), asked) }.getOrDefault(false)

fun Vault.keptPicture(store: DraftStore, file: Opened): PictureLookup =
    runCatching { store.readPicture(draftPlace(file), unlockAccount()) }.getOrDefault(PictureLookup.Unavailable)

fun Vault.holdsPicture(store: DraftStore, file: Opened): Boolean =
    runCatching { store.holdsPicture(draftPlace(file), unlockAccount()) }.getOrDefault(false)

/* Whether unsaved changes of a file that isn't found are kept, by its ids: to its picture, or its text. */
fun Vault.holdsDraft(store: DraftStore, workspaceId: String, nodeId: String, picture: Boolean): Boolean = runCatching {
    val (place, key) = DraftPlace(api.session.userId.lowercase(), workspaceId.lowercase(), nodeId.lowercase()) to unlockAccount()
    if (picture) store.holdsPicture(place, key) else store.holds(place, key)
}.getOrDefault(false)

fun Vault.removePicture(store: DraftStore, file: Opened): Boolean =
    runCatching { store.removePicture(draftPlace(file), unlockAccount()) }.getOrDefault(false)

/* The folders of a family that ended: all that is unsaved of their files, on this phone. False when something stayed. */
fun Vault.removeDrafts(store: DraftStore, workspaces: Collection<String>): Boolean =
    workspaces.map { runCatching { store.removeWorkspace(api.session.userId, it, unlockAccount()) }.getOrDefault(false) }.all { it }

/* Where a copy's version verdict can't be told: the text came from a version not read now (a restored draft's). */
fun SaveSource.contentUnknown(): SaveSource = when (this) {
    is SaveSource.OfFile -> copy(version = com.hushos.core.Integrity.UNCHECKED)
    is SaveSource.OfFolder -> this
}
