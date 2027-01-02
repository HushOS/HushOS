package com.hushos.app.data.transfers

import com.hushos.app.data.account.StorageAllowance
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.BatchRefusal
import com.hushos.app.data.drive.BatchUnsupported
import com.hushos.app.data.drive.Covered
import com.hushos.app.data.drive.FilesWaiting
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Purged
import com.hushos.app.data.drive.Trashed
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.editor.TextEditing
import com.hushos.app.data.editor.contentUnknown
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyEnds
import com.hushos.app.data.families.FamilyUploads
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.trust.Prior
import com.hushos.app.data.vault.AmendRefused
import com.hushos.app.data.vault.EditSessionSave
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.ResultLanded
import com.hushos.app.data.vault.SaveRekeyed
import com.hushos.app.data.vault.SaveStale
import com.hushos.app.data.vault.SentBy
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyOf
import com.hushos.app.data.vault.familyTarget
import com.hushos.app.data.vault.isFamilyWorkspace
import com.hushos.app.data.vault.openListed
import com.hushos.app.data.vault.writing
import com.hushos.core.CoreException
import com.hushos.core.FreeNames
import com.hushos.core.Integrity
import com.hushos.core.Made
import com.hushos.core.MadeItem
import com.hushos.core.PlannedResult
import com.hushos.core.madeWith
import com.hushos.core.nothingMade
import com.hushos.core.runEstimate
import com.hushos.core.weakestCopyPrior
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.atomic.AtomicInteger

/*
 * The save path on the phone (docs/file-tools-design.md section 2, the web's packages/drive/src/save-runs.ts, iOS's
 * SaveRuns.swift): how File tools and editing write what they produce. Two modes: a new version of the same file, which a
 * version race ends `stale` (never a conflict copy), and a new file under the next free name in its folder, which never
 * replaces anything.
 *
 * A run asks its destination once whether it may be written and whether its results fit (padded ciphertext, by the core's
 * estimate, against the free space where that is the person's to know). Results upload from memory, never a temporary
 * plaintext file, and never resume. One row of ids per run (SaveRunRow) lets a cancel, a refusal, a 402, a failure or a
 * killed app leave no new file behind: open uploads aborted, what was published deleted forever, or moved to the Trash
 * where the person may not delete forever (an editor in someone else's share) or where the server finds it isn't, or not only,
 * what the run made any more (SaveRunRow.made). A new version that already landed is kept,
 * never rolled back, and the run says so.
 *
 * Each result is signed by its own sources (the weakest of them, the core's weakestCopyPrior), or as the person's own
 * writing (SaveSources.OwnWriting), into family folders too, as on the web and iOS.
 */

/*
 * A run's row: ids only, never a name or a byte. `launch` is the process that ran it. `done`: the run finished (or its
 * results were kept, or cleaned up) but its row couldn't be removed: never offered, dropped next. `uncertain`: folders
 * whose creation was sent (written with the id, before it went) and not known answered, with when (epoch millis): one a
 * clean-up doesn't find may still be made, so the row stays until a later look finds it or CREATION_SETTLE_MS has passed.
 * `kept`: the person kept what was made (with `done`): a Delete chosen from an older read finds it kept and removes nothing.
 */
data class SaveRunRow(val id: String, val workspaceId: String, val nodeIds: List<String>, val uploadIds: List<String>, val at: Long, val launch: String,
                      val done: Boolean = false, val uncertain: Map<String, Long> = emptyMap(), val chosenDelete: Boolean = false,
                      val kept: Boolean = false,
                      /*
                       * The account that made it (its user id). Another account's row, or one naming none, is never offered,
                       * settled or deleted: left alone, never written, and gone with the account files at sign-out.
                       */
                      val account: String? = null,
                      /*
                       * The folders the run saves into (its targets), where every one of its nodes is made: someone who isn't a
                       * member of the space hears "not found" for an item out of reach as for one not there, and only while each
                       * of these is still found is such an answer taken for gone.
                       */
                      val destinations: List<String> = emptyList(),
                      /*
                       * What each of its nodes is, by id: itself and all the run put below it, as made (the core's madeWith), for a
                       * clean-up to delete forever that and nothing more. One with none is only ever put in the Trash.
                       */
                      val made: Map<String, Made> = emptyMap(),
                      /*
                       * The nodes a clean-up has put in the Trash, by id, with the time the server answered. One of them found
                       * out of it since was put back by someone: it is never trashed again. One trashed at another time was too,
                       * and then trashed by them: never deleted forever here.
                       */
                      val trashed: Map<String, String> = emptyMap()) {
    fun json(): JSONObject = JSONObject().put("id", id).put("workspaceId", workspaceId).put("nodeIds", JSONArray(nodeIds))
        .put("uploadIds", JSONArray(uploadIds)).put("at", at).put("launch", launch).also { if (done) it.put("done", true) }
        .also { if (uncertain.isNotEmpty()) it.put("uncertain", JSONObject(uncertain)) }
        .also { if (chosenDelete) it.put("chosen", "delete") else if (kept) it.put("chosen", "keep") }
        .also { account?.let { owner -> it.put("account", owner) } }
        .also { if (destinations.isNotEmpty()) it.put("destinations", JSONArray(destinations)) }
        .also { json ->
            if (made.isNotEmpty()) json.put("made", JSONObject(made.mapValues { (_, what) -> JSONObject().put("key", what.key).put("count", what.count.toInt()).put("digest", what.digest) }))
        }
        .also { if (trashed.isNotEmpty()) it.put("trashed", JSONObject(trashed)) }

    companion object {
        fun from(json: JSONObject): SaveRunRow {
            fun list(name: String) = json.getJSONArray(name).let { array -> (0 until array.length()).map(array::getString) }
            val uncertain = json.optJSONObject("uncertain")?.let { held -> held.keys().asSequence().associateWith { held.getLong(it) } }.orEmpty()
            val made = json.optJSONObject("made")?.let { held ->
                held.keys().asSequence().associateWith { id -> held.getJSONObject(id).let { Made(it.getString("key"), it.getInt("count").toUInt(), it.getString("digest")) } }
            }.orEmpty()
            val trashed = json.optJSONObject("trashed")?.let { held -> held.keys().asSequence().associateWith(held::getString) }.orEmpty()
            return SaveRunRow(json.getString("id"), json.getString("workspaceId"), list("nodeIds"), list("uploadIds"), json.getLong("at"), json.getString("launch"),
                json.optBoolean("done", false), uncertain, json.optString("chosen") == "delete",
                json.optString("chosen") == "keep",
                if (json.has("account")) json.getString("account") else null,
                if (json.has("destinations")) list("destinations") else emptyList(), made, trashed)
        }
    }
}

/* What a clean-up says of an item: what the run made of it, and when its own trash moved it there. */
data class MadeAndTrashed(val made: Made, val trashedAt: String)

/*
 * The rows, under filesDir: deleted with the account's files at sign-out (AccountStore.ACCOUNT_FILES), and a journal
 * opened before that writes nothing more (endAccount).
 */
class SaveRunJournal(val file: File, internal val epoch: Epoch = account) {
    /* Which account session journals belong to: moved on by every sign-out. */
    class Epoch {
        private val value = AtomicInteger()
        val current: Int get() = value.get()
        fun end() { value.incrementAndGet() }
    }

    private val born = epoch.current
    /* One lock per file, shared by every journal on it: two runs starting at once never lose each other's row. */
    private val lock: Any = locks.computeIfAbsent(file.absoluteFile.normalize().path) { Any() }
    /*
     * Where a write stages its rows before renaming them over the journal; one a failed write or a dead process left goes
     * at open, under the lock, so a journal opened while another writes never deletes that write's staging file.
     */
    private val staging = File(file.absoluteFile.parentFile, file.name + STAGING_SUFFIX).also { synchronized(lock) { it.delete() } }

    /* Whether this journal still belongs to the session it was opened in. */
    val live: Boolean get() = born == epoch.current

    /* Tests only: runs before each write with the rows it would write, and a throw refuses it as a full disk would. */
    @Volatile internal var fault: ((List<SaveRunRow>) -> Unit)? = null
    /* Renames the staging file over the journal in one atomic step (tests replace it to make it fail). */
    @Volatile internal var replace: (File, File) -> Unit = { from, to ->
        java.nio.file.Files.move(from.toPath(), to.toPath(), java.nio.file.StandardCopyOption.ATOMIC_MOVE, java.nio.file.StandardCopyOption.REPLACE_EXISTING)
    }

    /* Tests only: runs once a write's staging file is on disk, before it is renamed over the journal. */
    @Volatile internal var staged: (() -> Unit)? = null

    /* Tests only: runs (outside the lock) after each list's read, and before each swap takes the lock. */
    @Volatile internal var between: (() -> Unit)? = null

    /*
     * One interrupted run's Keep, Delete and quiet look, one at a time in this process (two screens, the quiet thread): the
     * row read again and the decision made under the run's own lock, never the file's, which no network wait may hold.
     */
    fun <T> recovering(runId: String, work: () -> T): T =
        synchronized(runLocks.computeIfAbsent(file.absoluteFile.normalize().path + "\n" + runId) { Any() }) { work() }

    /* Every row, those of finished runs (`done`) included. Throws SaveJournalUnreadable for a file it can't read. */
    fun list(): List<SaveRunRow> = synchronized(lock) { read() }.also { between?.invoke() }

    /*
     * Writes the row, once more if the first write is refused (rows are whole), and throws SaveUnrecorded when that one is
     * too: the run then stops, publishing nothing it doesn't name. After a sign-out it writes nothing and throws nothing.
     */
    fun put(row: SaveRunRow): Unit = synchronized(lock) {
        if (!live) return
        // A journal it can't read is never written over (another run's rows are in it): refused, as a full disk is.
        val rows = try { read() } catch (unreadable: SaveJournalUnreadable) { throw SaveUnrecorded(unreadable) }.filter { it.id != row.id } + row
        try {
            write(rows)
        } catch (_: Exception) {
            try { write(rows) } catch (error: Exception) { throw SaveUnrecorded(error) }
        }
        // A sign-out ends the session under this same lock (endAccount): it can't come between the check and the write.
    }

    /*
     * A run's row goes: removed, asked again once; if the disk still refuses, marked `done` so no open offers what a
     * finished run made for deletion (and the next open drops it). False when neither was written: the row stays as it
     * was, and the caller says so rather than call it retired.
     */
    fun retire(row: SaveRunRow): Boolean = synchronized(lock) {
        if (!live) return true
        // Unreadable: the row stays as it was, and the file with it.
        val others = (readOrNull() ?: return false).filter { it.id != row.id }
        if (runCatching { write(others) }.isSuccess || runCatching { write(others) }.isSuccess) return true
        val done = others + row.copy(done = true)
        runCatching { write(done) }.isSuccess || runCatching { write(done) }.isSuccess
    }

    /*
     * The row as `expected` replaced by `next` (null removes it), only if it is still exactly that row: the compare and the
     * write under one hold of the file's lock, so no other write of this process lands in between (a Keep, another look).
     * False when it had changed, or the session ended.
     */
    fun swap(expected: SaveRunRow, next: SaveRunRow?): Boolean {
        between?.invoke()
        return swapLocked(expected, next)
    }

    private fun swapLocked(expected: SaveRunRow, next: SaveRunRow?): Boolean = synchronized(lock) {
        if (!live) return false
        val rows = readOrNull() ?: return false
        if (rows.firstOrNull { it.id == expected.id } != expected) return false
        val others = rows.filter { it.id != expected.id }
        runCatching { write(if (next == null) others else others + next) }.isSuccess
    }

    /* Rows of finished runs that couldn't be removed then, removed now: `account`'s only. */
    fun dropDone(account: String): Unit = synchronized(lock) {
        if (!live) return
        val rows = readOrNull() ?: return
        fun drops(row: SaveRunRow) = row.done && row.account == account
        if (rows.any(::drops)) runCatching { write(rows.filterNot(::drops)) }
    }

    /*
     * Only a journal that isn't there is empty. One that can't be read or made sense of (an I/O error, a file cut short) is
     * SaveJournalUnreadable: nothing is written over it, since the rows of other runs may be in it.
     */
    private fun read(): List<SaveRunRow> {
        if (!file.exists()) return emptyList()
        return try {
            val array = JSONArray(file.readText())
            (0 until array.length()).map { SaveRunRow.from(array.getJSONObject(it)) }
        } catch (error: Exception) {
            throw SaveJournalUnreadable(error)
        }
    }

    private fun readOrNull(): List<SaveRunRow>? = try { read() } catch (_: SaveJournalUnreadable) { null }

    /*
     * On disk before it returns, through a power loss too: the rows go to a file beside the journal, flushed (fsync),
     * renamed over it, and the folder flushed so the rename holds (the web's strict durability).
     */
    private fun write(rows: List<SaveRunRow>) {
        fault?.invoke(rows)
        val folder = file.absoluteFile.parentFile
        if (rows.isEmpty()) {
            if (file.exists() && !file.delete()) throw java.io.IOException("The save record couldn’t be removed.")
            flush(folder)
            return
        }
        folder?.mkdirs()
        try {
            java.io.FileOutputStream(staging).use { out ->
                out.write(JSONArray(rows.map { it.json() }).toString().toByteArray())
                out.fd.sync()
            }
            staged?.invoke()
            // One atomic replace: the journal is the old rows or the new ones, never neither. A replace that fails leaves the
            // old journal as it was.
            replace(staging, file)
        } catch (error: Exception) {
            // A write that failed leaves no staging file behind.
            staging.delete()
            throw error
        }
        flush(folder)
    }

    /*
     * The folder's entry for the file on disk (a rename holds through a power loss). A folder this platform won't open as a
     * file at all (EISDIR) is as it is; any other failure to open or sync it throws, so the write is refused or asked again.
     */
    private fun flush(folder: File?) {
        folder ?: return
        val channel = try {
            java.nio.channels.FileChannel.open(folder.toPath(), java.nio.file.StandardOpenOption.READ)
        } catch (error: java.io.IOException) {
            if (error.message.orEmpty().contains("EISDIR") || error.message.orEmpty().contains("Is a directory")) return
            throw error
        }
        channel.use { it.force(true) }
    }

    companion object {
        const val FILE = "save-runs.json"
        private const val STAGING_SUFFIX = ".tmp"
        /* The staging file beside FILE: it goes with the account's files too (AccountStore.ACCOUNT_FILES). */
        const val STAGING = FILE + STAGING_SUFFIX
        val account = Epoch()
        private val locks = java.util.concurrent.ConcurrentHashMap<String, Any>()
        private val runLocks = java.util.concurrent.ConcurrentHashMap<String, Any>()
        fun of(context: android.content.Context) = SaveRunJournal(File(context.filesDir, FILE))

        /*
         * Sign-out, deletion, removal: the session ends and the journal in `files` goes, both under the file's lock, so a
         * write already under way finishes before the delete, and one after it sees the session ended and writes nothing.
         */
        fun endAccount(files: File) = end(File(files, FILE), account)

        /* A session's end and its journal's removal under the file's lock (endAccount; the tests' own sessions too). */
        internal fun end(file: File, epoch: Epoch) {
            synchronized(locks.computeIfAbsent(file.absoluteFile.normalize().path) { Any() }) {
                epoch.end()
                file.delete()
                File(file.absoluteFile.parentFile, file.name + STAGING_SUFFIX).delete()
            }
        }
    }
}

/* A finished run (or kept results) whose record this device would not update: not retired, and asking again may. */
/* The journal is there but can't be read or made sense of: nothing is written over it. */
class SaveJournalUnreadable(cause: Throwable) : java.io.IOException("This device’s record of saves couldn’t be read.", cause)

class SaveRecordNotUpdated : Exception("Saved, but this device’s record didn’t update. Try again.")

/* finish() refused while a folder, file or version is still on its way (waiting()): ask again once it is in. The web's RunBusy. */
class RunBusy : Exception("Some results are still being saved.")

/* Work a run can't take (it finished, or a result it wasn't planned for): nothing was sent and nothing cleaned up. */
class SaveRunRefusal(message: String) : Exception(message)

/* This device would not keep a run's record (its storage full): the run stops rather than publish what no row names. */
class SaveUnrecorded(cause: Throwable) : Exception(SaveRuns.UNRECORDED, cause)

/*
 * What a result was made from. A folder counts with what was read from inside it (`within`), since a result made from a
 * folder carries its contents' marks as well as the folder's name record. `fromLink`: saved from a link, signed as saved.
 * `sent`: what a file's record says of the link somebody sent it through (SentBy.carried).
 */
sealed class SaveSource {
    data class OfFile(val metadata: Integrity, val version: Integrity, val fromLink: Boolean,
                      val sent: Map<String, String>) : SaveSource()
    data class OfFolder(val metadata: Integrity, val within: List<SaveSource>, val fromLink: Boolean = false) : SaveSource()

    companion object {
        /* A file's verdicts as Prior holds them (a save from a link as saved). */
        fun of(prior: Prior, attributes: Map<String, String>) =
            OfFile(prior.metadata, prior.version, prior.fromLink, SentBy.carried(attributes))
    }
}

/* A result's sources, or the person's own writing (ordinary statements). */
sealed class SaveSources {
    object OwnWriting : SaveSources()
    data class From(val sources: List<SaveSource>) : SaveSources()
}

/*
 * Whose space a destination is: the person's own Drive or their family's, with its free bytes as the server checks them
 * (null when not known), or someone else's share, whose owner's free space is never revealed.
 */
sealed class SaveRoom {
    data class Own(val free: Long?) : SaveRoom()
    data class Family(val free: Long?) : SaveRoom()
    object Shared : SaveRoom()
}

/* The server's answer for one item: in the Trash or deleted, not found, refused, or the space no longer this person's. */
/* HELD: a family manager paused this person's changes (403 `held`): refused until the hold lifts, nothing ended. */
/*
 * CHANGED: not what the run made any more, so the server deleted nothing of it; UNCHECKED: a server from before it could
 * tell, which deleted nothing either. Both are left in the Trash. PUT_BACK: no longer in it, so someone took it out.
 */
enum class SaveItemFate { DONE, GONE, REFUSED, DENIED, HELD, CHANGED, UNCHECKED, PUT_BACK }

/*
 * The server's answer to an abort (`data.upload` naming a finishing and a finished upload, packages/drive/src/server.ts):
 * FINISHING is asked about again; UNKNOWN is no answer.
 */
enum class SaveAbortFate { ABORTED, GONE, FINISHED, FINISHING, DENIED, HELD, UNKNOWN }

/* What a run asks of the drive. The vault is one (VaultSaveWriter); tests stand one in. */
interface SaveRunWriter {
    /* Who waits with the run where the drive has no room yet (MakingRoom). Null: that is refused like anything else. */
    val waits: RoomWait? get() = null
    /* The signed-in account's user id, or null when none is: written into every row, and only its rows recovered. */
    val account: String?
    /* Why `target` may not be written now, or null; a key change still walking it is no refusal (uploads wait it out). */
    fun refusal(target: Opened): String?
    fun room(workspaceId: String): SaveRoom
    fun names(folder: Opened): List<String>
    /* `minted` hears the folder's id before its creation is sent (the run records it first); a throw sends nothing. */
    fun makeFolder(folder: Opened, name: String, copy: Prior?, minted: (String) -> Unit): Opened
    fun uploadResult(bytes: ByteArray, name: String, mime: String?, folder: Opened, replacing: Opened?, startedFrom: String?, copy: Prior?,
                     attributes: Map<String, String>, thumbnail: ByteArray?, onBegun: (Vault.BegunIds) -> Unit, onCompleting: (String) -> Unit,
                     editSession: EditSessionSave? = null): Opened
    /* A new file streamed as it is made (Vault.uploadStreamed): read once, in order, never held whole. Only the vault streams. */
    fun uploadStreamed(stream: EntryStream, name: String, mime: String?, folder: Opened, copy: Prior?, attributes: Map<String, String>,
                       onBegun: (Vault.BegunIds) -> Unit, onCompleting: (String) -> Unit): Opened = throw UnsupportedOperationException("This writer doesn’t stream.")
    /* `file` as the server lists its folder now (its keys after a key change), or null when it is no longer there. */
    fun fresh(file: Opened, folder: Opened): Opened?
    /*
     * Whether the folder `id` is there now, in the Trash included; throws when there was no answer, or the session ended.
     * Only looks: an answered "delete" waiting for a folder never deletes one found.
     */
    fun isThere(id: String, workspaceId: String): Boolean
    /* `folder` and the chain above it as the server holds them now (a family's synced again first), to seal afresh under. */
    fun refreshFolder(folder: Opened): Opened
    /* Never FINISHING: an upload still completing is asked about again, then UNKNOWN (it may land yet). */
    fun abortUpload(uploadId: String, workspaceId: String): SaveAbortFate
    /* Each item's fate; throws only when the request as a whole got no answer. */
    /* `told`: each item this very request moved, and when. */
    fun trash(ids: List<String>, workspaceId: String, told: (String, String) -> Unit): Map<String, SaveItemFate>
    /* `made`: what the run made of each and when it trashed it, deleted only while both are still so. */
    fun purge(ids: List<String>, made: Map<String, MadeAndTrashed>, workspaceId: String): Map<String, SaveItemFate>
    /* Whether the server lets this person delete forever there: a member (their own Drive, a family's folder). */
    /* Null when that isn't known (no answer, or a family folder whose family hasn't synced yet): the row is kept, asked again. */
    fun mayPurge(workspaceId: String): Boolean?
}

/*
 * What a clean-up did; LEFT when it couldn't finish (the row stays), NO_ACCESS when the space is no longer the person's (the
 * row goes). KEPT_IN_TRASH: something the run made isn't, or may not be, only what it made any more, so it is left in the
 * Trash, to be put back from there, and never deleted forever (the row goes; the web's `kept-in-trash`). UNCHECKED_IN_TRASH:
 * left there the same, since the server is from before it could tell. PUT_BACK: someone took some of it out of the Trash
 * again, so that is left where they put it (the row goes).
 */
enum class SaveCleanup {
    DELETED, TRASHED, NOTHING, LEFT, NO_ACCESS, KEPT, KEPT_IN_TRASH, UNCHECKED_IN_TRASH, PUT_BACK;

    /* Something of it is still somewhere: said beside a failure's own words. */
    val leavesSome get() = this == LEFT || keeps
    /* Settled, with something of it kept where the person can find it. */
    val keeps get() = this == KEPT_IN_TRASH || this == UNCHECKED_IN_TRASH || this == PUT_BACK
}

/* What Keep did: KEPT (now, or already, perhaps from another screen), GONE (deleted meanwhile), SIGNED_OUT. */
enum class SaveKeep { KEPT, GONE, SIGNED_OUT }

/* Why a run did not start: nothing was made. `needed` and `free` only in the person's own space, never a share. */
class SaveRefused(val reason: Reason, message: String, val needed: ULong? = null, val free: Long? = null) : Exception(message) {
    enum class Reason { READ_ONLY, NO_ROOM }
}

/*
 * A new version that takes something out of the file's record (a photo's place), while whom to trust with that record can't be
 * asked. Refused before anything is sent: the record would go on saying it.
 */
class SaveUnchecked : com.hushos.app.data.drive.Refused("Nothing was saved", SaveRuns.UNCHECKED)

/*
 * Why a run stopped after it started, what its clean-up did, how many new versions had landed and were kept, and how many
 * may have (no answer to their abort, or still finishing: they may land yet).
 */
/* `sessionRefused`: stopped by a 401 (the session it ran under is over), for the app's session check rather than a line. */
class SaveRunStopped(val reason: Reason, message: String, val cleanup: SaveCleanup, val keptVersions: Int = 0, val uncertainVersions: Int = 0,
                     val sessionRefused: Boolean = false) :
    Exception(message) {
    enum class Reason { CANCELLED, NO_ROOM, FAILED, SIGNED_OUT }
}

sealed class VersionSaved {
    /*
     * `versionId`: the version this save published, as minted at begin; null when that isn't known. Never the reply row's
     * current version, which a completion answered from a listing may show newer.
     */
    data class Saved(val item: Opened, val versionId: String? = null) : VersionSaved()
    data class Stale(val currentVersionId: String?) : VersionSaved()
}

object SaveRuns {
    const val NO_ROOM = "There isn’t enough room for this. Nothing was saved."
    const val SHARED_FULL = "There isn’t enough room in this shared folder."
    const val NO_ROOM_SHARED = "$SHARED_FULL Nothing was saved."
    const val CANCELLED = "Cancelled. Nothing was saved."
    const val FAILED = "This couldn’t be saved, so nothing was kept."
    const val UNCHECKED = "Nothing was saved. Check your connection and try again."
    const val UNRECORDED = "This device couldn’t keep a record of this save."
    /*
     * A failure's reason as the person reads it: the app's or the server's own sentence (written for people), never an
     * exception's raw text (a path, a parser's words), which is null here and said as the run's own words. A family folder's
     * key change this device hasn't followed yet is said as the wait it is.
     */
    fun reason(error: Throwable): String? = when (error) {
        is CoreException -> if (FamilyUploads.keyChange(error.message)) FamilyWords.KEY_CHANGE_WAIT else null
        is ApiError, is NotFound, is Unreachable, is NotAuthenticated, is FamilyFailure, is SaveRefused, is SaveRunRefusal, is SaveRunStopped, is SaveStale,
        is SaveRecordNotUpdated, is RunBusy, is SaveUnchecked -> error.message
        else -> null
    }

    /* A re-look (after a key change) or a begin that named another folder or workspace than the run's (the web's DESTINATION_CHANGED). */
    const val DESTINATION_CHANGED = "This was going to a different folder than HushOS answered with, so nothing was uploaded."

    /* A result asked into a folder of another workspace than the run's: refused, nothing made (the web's OUTSIDE_RUN). */
    const val OUTSIDE_RUN = "Save this one on its own."

    /* This process: a row another launch left is interrupted, one of this launch's is a live run's. */
    val launch: String = UUID.randomUUID().toString()

    /* Runs live in this process, held weakly: a sign-out abandons them. */
    private val live = java.util.Collections.newSetFromMap(java.util.WeakHashMap<SaveRun, Boolean>())
    internal fun register(run: SaveRun) = synchronized(live) { live.add(run) }

    /*
     * A sign-out (AccountStore.wipe, beside SaveRunJournal.endAccount): every run stops at once, writing nothing more and
     * deleting nothing afterwards (the session that could is ending).
     */
    fun abandonAll(epoch: SaveRunJournal.Epoch = SaveRunJournal.account) {
        // The runs of one account session (their journals' epoch): a test's own session is never another's sign-out.
        val runs = synchronized(live) { live.filter { it.journalEpoch === epoch } }
        for (run in runs) run.abandon()
    }

    /* What a stopped run says of what it left. The fault tests read these to tell whether a leftover was admitted to the person. */
    const val HELD_REMAINS = "Changes are paused in this family, so what was made is still there."
    const val MAY_BE_LEFT = "Some of it may be left, here or in the Trash. Delete it if you don’t need it."
    const val OUT_OF_REACH = "Some of it may still be there, and you can’t change that folder any more."
    const val MAY_REMAIN = "Some of what was made may still be there."
    const val CHANGED_IN_TRASH = "It may have changed, so it’s in the Trash, not deleted."
    const val UNCHECKED_IN_TRASH = "HushOS couldn’t check it, so it’s in the Trash, not deleted."

    /* What a stopped run says: never "nothing was saved" once a new version landed, or while one may (the web's stoppedWords). */
    fun words(reason: SaveRunStopped.Reason, shared: Boolean, failure: String?, kept: Int, uncertain: Int = 0, remains: SaveCleanup? = null,
              held: Boolean = false): String {
        // New files or folders that may still be there (LEFT), or out of reach. The row is kept, but no screen of the app asks
        // about it yet (interrupted): what was made stays until the person deletes it, and that is what is said. A family
        // manager's pause kept the clean-up from them: said as such.
        val left = if (held && remains == SaveCleanup.LEFT) " $HELD_REMAINS"
        else when (remains) {
            SaveCleanup.LEFT -> " $MAY_BE_LEFT"
            SaveCleanup.NO_ACCESS -> " $OUT_OF_REACH"
            // After a sign-out: what may stay with nothing more to ask.
            SaveCleanup.NOTHING -> " $MAY_REMAIN"
            SaveCleanup.KEPT_IN_TRASH -> " $CHANGED_IN_TRASH"
            SaveCleanup.UNCHECKED_IN_TRASH -> " $UNCHECKED_IN_TRASH"
            SaveCleanup.PUT_BACK -> " Some of it was put back from the Trash."
            else -> ""
        }
        val nothing = kept == 0 && uncertain == 0 && left.isEmpty()
        if (failure == UNCHECKED) return if (nothing) UNCHECKED else words(reason, shared, "This couldn’t be saved. Check your connection and try again.", kept, uncertain, remains, held)
        val opening = when (reason) {
            SaveRunStopped.Reason.CANCELLED -> "Cancelled."
            SaveRunStopped.Reason.NO_ROOM -> if (shared) SHARED_FULL else "There isn’t enough room for this."
            SaveRunStopped.Reason.SIGNED_OUT -> "You signed out before this was saved."
            SaveRunStopped.Reason.FAILED -> sentence(failure ?: "This couldn’t be saved.")
        }
        if (nothing) return if (reason == SaveRunStopped.Reason.FAILED && failure == null) FAILED else "$opening Nothing was saved."
        val versions = when (kept) {
            0 -> ""
            1 -> " The new version saved before that was kept."
            else -> " The $kept new versions saved before that were kept."
        }
        val maybe = when (uncertain) {
            0 -> ""
            1 -> " ${if (kept == 0) "A" else "Another"} new version may have been saved."
            else -> " $uncertain ${if (kept == 0) "" else "other "}new versions may have been saved."
        }
        return "$opening$versions$maybe${left.ifEmpty { " Nothing else was saved." }}"
    }

    /* A reason as a sentence: trimmed, and ended with a full stop when it has none. */
    internal fun sentence(text: String): String {
        val trimmed = text.trim()
        return if (trimmed.isEmpty() || trimmed.last() in ".!?…") trimmed else "$trimmed."
    }

    const val ALREADY_SAVED = "This was already saved, so it was kept."

    internal fun signedOut() = SaveRunStopped(SaveRunStopped.Reason.SIGNED_OUT, words(SaveRunStopped.Reason.SIGNED_OUT, false, null, 0), SaveCleanup.NOTHING)

    /*
     * What a result is signed as a copy of: record by record, the weakest of its sources' verdicts (the core's
     * weakestCopyPrior), a folder with everything read from inside it, a source saved from a link as saved; null (the
     * ordinary statements) for the person's own writing. A source nobody could check is re-sealed, never vouched for and never
     * a refusal, as on the web (copyMetadataSignature's refusal stays for plain copies, which try again once trust loads).
     */
    fun signing(sources: SaveSources): Prior? {
        if (sources !is SaveSources.From) return null
        fun checked(verdict: Integrity) = if (verdict == Integrity.UNCHECKED) Integrity.RESEALED else verdict
        val metadata = ArrayList<Integrity>()
        val version = ArrayList<Integrity>()
        fun visit(each: List<SaveSource>) {
            for (source in each) when (source) {
                is SaveSource.OfFile -> {
                    metadata += if (source.fromLink) Integrity.SAVED_FROM_LINK else checked(source.metadata)
                    version += if (source.fromLink) Integrity.SAVED_FROM_LINK else checked(source.version)
                }
                is SaveSource.OfFolder -> {
                    val verdict = if (source.fromLink) Integrity.SAVED_FROM_LINK else checked(source.metadata)
                    metadata += verdict
                    version += verdict
                    visit(source.within)
                }
            }
        }
        visit(sources.sources)
        return Prior(weakestCopyPrior(metadata), weakestCopyPrior(version))
    }

    /*
     * What a new file made from these carries of a link its sources came through (docs/editable-links-design.md 4): the link
     * where every file it was made from came through that one, with the sender's name where that is the same too, and that it
     * was made, not sent. A zip can hold a program, so one file that came through any link is enough.
     */
    internal fun sentThrough(sources: SaveSources, mime: String?): Map<String, String> {
        if (sources !is SaveSources.From) return emptyMap()
        fun files(each: List<SaveSource>): List<Map<String, String>> = each.flatMap {
            when (it) {
                is SaveSource.OfFile -> listOf(it.sent)
                is SaveSource.OfFolder -> files(it.within)
            }
        }
        val files = files(sources.sources)
        val first = files.firstOrNull { it.isNotEmpty() } ?: return emptyMap()
        if (mime != "application/zip" && files.any { it[SentBy.LINK] != first[SentBy.LINK] }) return emptyMap()
        return (if (files.all { it == first }) first else first - SentBy.NAME) + (SentBy.MADE to "1")
    }

    /*
     * Runs another launch left behind, for the next open to offer to delete or keep what they made. Never offered: a row with
     * nothing made (it goes; its uploads are the reservations ledger's, which lets them go: Reservations), and one the person
     * already answered "delete" for that waits for a folder that may still land (only looked for, on a quiet thread of its
     * own: lookAgain). Nothing in the app calls this, cleanUp or keep yet (only the web asks): until a screen does, what an
     * interrupted run made stays where it is, and no run promises a question (words). Call it off the main thread: it reads and writes the journal on disk. It never waits on the network.
     */
    fun interrupted(journal: SaveRunJournal, writer: SaveRunWriter, now: Long = System.currentTimeMillis()): List<SaveRunRow> {
        // Only the signed-in account's rows: another's are never touched at all.
        val account = writer.account ?: return emptyList()
        // A finished run whose row couldn't be removed is never offered, and goes now.
        journal.dropDone(account)
        val offered = ArrayList<SaveRunRow>()
        val answered = ArrayList<SaveRunRow>()
        for (row in journal.list().filter { it.launch != launch && !it.done && it.account == account }) {
            when {
                row.nodeIds.isEmpty() -> journal.retire(row)
                row.chosenDelete -> answered += row
                else -> offered += row
            }
        }
        // Signed out (or another account in) while the rows were read: none is offered, or looked for, for whoever is now.
        if (!journal.live || writer.account != account) return emptyList()
        // On the quiet thread: the rows to offer come back now, never after the network.
        if (answered.isNotEmpty()) synchronized(quietLock) {
            quietWork = quiet.submit {
                for (row in answered) {
                    try {
                        journal.recovering(row.id) { lookAgain(row, writer, journal, now) }
                    } catch (interrupted: InterruptedException) {
                        // Interrupted: the interrupt kept, the rest looked for at the next launch.
                        Thread.currentThread().interrupt()
                        break
                    } catch (_: Exception) {
                        // No answer: looked for again at the next launch.
                    }
                }
            }
        }
        return offered
    }

    /* Where interrupted's quiet looks run, one after another; never the caller's thread. */
    private val quiet = java.util.concurrent.Executors.newSingleThreadExecutor { work -> Thread(work, "save-runs-quiet").apply { isDaemon = true } }
    private val quietLock = Any()
    private var quietWork: java.util.concurrent.Future<*>? = null

    /* Tests only: waits for the quiet looks asked for so far. */
    internal fun quietlySettled() { synchronized(quietLock) { quietWork }?.get() }

    /*
     * An answered "delete" waiting for folders that may still land: only looked for. One found is never deleted unasked, days
     * later and perhaps filled since: the answer goes and the row is offered again. None found once CREATION_SETTLE_MS
     * has passed: never made, and the row goes. No answer: looked for again next launch.
     */
    private fun lookAgain(row: SaveRunRow, writer: SaveRunWriter, journal: SaveRunJournal, now: Long) {
        // Read again first, and again before writing: another launch's look, or a clean-up, may have changed the row.
        fun stillSo() = journal.live && journal.list().firstOrNull { it.id == row.id } == row
        if (!stillSo()) return
        for (id in row.nodeIds) {
            val there = writer.isThere(id, row.workspaceId)
            if (!journal.live) return
            if (!there) continue
            // Compared and written in one hold of the journal's lock (swap): a Keep in between is never undone.
            // It is there, so no longer uncertain: an answer given to an older read of the row isn't one to this.
            journal.swap(row, row.copy(chosenDelete = false, uncertain = row.uncertain - id))
            return
        }
        if (row.uncertain.values.all { now - it >= CREATION_SETTLE_MS }) journal.swap(row, null)
    }

    /*
     * How long a folder creation that got no answer may still be made: an hour. Its request is given up on long before (the
     * client's timeout), and the network's retransmissions of it end well within the hour, so the server can no longer
     * receive it after. Within it, a clean-up that doesn't find the folder keeps the row; past it, one still not there was
     * never made. The web's and iOS's CREATION_SETTLE_MS.
     */
    const val CREATION_SETTLE_MS = 60 * 60 * 1000L

    /*
     * No caller in the app yet (interrupted). Removes what an interrupted run made, as a cancel would have, then its row. A folder the row still holds uncertain,
     * not found, may still be made: the row stays until a later launch finds it or CREATION_SETTLE_MS has passed.
     */
    fun cleanUp(row: SaveRunRow, writer: SaveRunWriter, journal: SaveRunJournal, now: Long = System.currentTimeMillis()): SaveCleanup =
        journal.recovering(row.id) {
            // Under the run's lock, from the row as the journal holds it now: kept from another screen (KEPT), deleted
            // already (NOTHING), or changed since this read (LEFT: offered again as it is now).
            // Another account's is not this person's to delete: as if it weren't there.
            val held = if (journal.live) journal.list().firstOrNull { it.id == row.id }?.takeIf { it.account != null && it.account == writer.account } else null
            when {
                !journal.live -> SaveCleanup.LEFT
                held == null -> SaveCleanup.NOTHING
                held.kept -> SaveCleanup.KEPT
                held != row -> SaveCleanup.LEFT
                else -> cleanUpNow(row, writer, journal, now)
            }
        }

    private fun cleanUpNow(row: SaveRunRow, writer: SaveRunWriter, journal: SaveRunJournal, now: Long): SaveCleanup {
        // Nothing asked of the server once the session ended (a sign-out), checked before every request.
        if (!journal.live) return SaveCleanup.LEFT
        val cleaned = clean(row, writer, journal, emptySet(), null, null, mayExist = row.uncertain.filterValues { now - it < CREATION_SETTLE_MS }.keys,
            stillOn = { journal.live },
            onTrashed = { times -> journal.swap(row, row.copy(trashed = times)) })
        if (!journal.live) return SaveCleanup.LEFT
        // Kept only to wait for folders that may still land, all else done: the row names just those, with the person's answer,
        // and later launches only look for them (interrupted).
        val waitingOn = cleaned.onlyWaitingOn
        // As its trash left it on disk (onTrashed).
        val left = if (waitingOn == null) row else journal.list().firstOrNull { it.id == row.id } ?: row
        if (cleaned.cleanup == SaveCleanup.LEFT && waitingOn != null)
            journal.swap(left, left.copy(nodeIds = waitingOn, uploadIds = emptyList(), uncertain = left.uncertain.filterKeys { it in waitingOn },
                chosenDelete = true))
        return cleaned.cleanup
    }

    /*
     * Keeps what an interrupted run made: its row is marked kept (`kept`, `done`: never offered, dropped at the next launch's
     * look), so a Delete chosen from an older read finds it kept and removes nothing. Its open uploads are still asked to
     * abort; one with no answer (offline, an older server) is left to the server, which lets an open upload go once it
     * expires, and one still finishing lands and is kept, as asked. Under the run's lock, from the row as it is now.
     */
    fun keep(row: SaveRunRow, writer: SaveRunWriter, journal: SaveRunJournal): SaveKeep = journal.recovering(row.id) keep@{
        if (!journal.live) return@keep SaveKeep.SIGNED_OUT
        val held = journal.list().firstOrNull { it.id == row.id }?.takeIf { it.account != null && it.account == writer.account }
            ?: return@keep SaveKeep.GONE
        if (held.kept) return@keep SaveKeep.KEPT
        for (uploadId in held.uploadIds) {
            if (!journal.live) return@keep SaveKeep.SIGNED_OUT
            abort(writer, uploadId, held.workspaceId)
        }
        val mark = held.copy(kept = true, done = true, chosenDelete = false)
        if (journal.swap(held, mark) || journal.swap(held, mark)) return@keep SaveKeep.KEPT
        // The disk refusing the mark: still offered, and Keep may be asked again.
        if (!journal.live) SaveKeep.SIGNED_OUT else throw SaveRecordNotUpdated()
    }

    /* An abort's answer; a failure is UNKNOWN, but an interrupt (its pause cut short) is thrown, never swallowed. */
    internal fun abort(writer: SaveRunWriter, uploadId: String, workspaceId: String): SaveAbortFate =
        orUnknown { writer.abortUpload(uploadId, workspaceId) } ?: SaveAbortFate.UNKNOWN

    /*
     * `work`'s result, or null for any failure but an interrupt: an InterruptedException (a sleep, a wait, a latch cut short)
     * is thrown on, so the thread's owner hears it (apps/android/AGENTS.md, threads).
     */
    internal inline fun <T> orUnknown(work: () -> T): T? = try {
        work()
    } catch (interrupted: InterruptedException) {
        throw interrupted
    } catch (_: Exception) {
        null
    }

    /*
     * What a clean-up did, how many new versions it found landed, how many may have, and whether new files or folders may
     * still be there (`remains`: LEFT with the row kept, NO_ACCESS out of reach, or left in the Trash).
     */
    internal data class Cleaned(val cleanup: SaveCleanup, val kept: Int, val uncertain: Int, val remains: SaveCleanup? = null, val waiting: Boolean = false,
                                val onlyWaitingOn: List<String>? = null, val held: Boolean = false)

    /*
     * Aborts every upload the row names, removes its nodes; the row goes unless something is left. `completing`: the uploads
     * whose completion was sent (null for an interrupted run: any may have been); only those can land after an abort that
     * got no answer.
     */
    internal fun clean(row: SaveRunRow, writer: SaveRunWriter, journal: SaveRunJournal, versions: Set<String>, completing: Set<String>?,
                       published: Set<String>?, asked: Map<String, SaveAbortFate> = emptyMap(), mayExist: Set<String> = emptySet(),
                       stillOn: () -> Boolean, onTrashed: (Map<String, String>) -> Unit = {}): Cleaned {
        var unsettled = false
        var denied = false
        var kept = 0
        var uncertain = 0
        var othersMayLand = false
        var held = false
        // An upload the stop already aborted with an answer isn't asked again; one that got none is.
        fun fateOf(uploadId: String) = asked[uploadId]?.takeIf { it != SaveAbortFate.UNKNOWN && it != SaveAbortFate.FINISHING }
            ?: abort(writer, uploadId, row.workspaceId)
        // Stopped by a sign-out (a live run's stop as an interrupted run's clean-up): nothing more asked of the server,
        // nothing written, and what wasn't settled is said to stay (remains NOTHING: the journal went with the account): an
        // upload not settled whose completion was sent (a version counted as maybe saved), and every node not removed that
        // may have been published.
        var reached = 0
        var removed = false
        fun signedOutNow(): Cleaned {
            var maybe = uncertain
            var keptNow = kept
            var others = othersMayLand
            for (uploadId in row.uploadIds.drop(reached)) {
                if (completing?.contains(uploadId) == false) continue
                when (asked[uploadId]) {
                    SaveAbortFate.ABORTED -> {}
                    // A version whose completion was sent, its upload not found: it may have landed (the share's end answers
                    // 404 too), as the clean-up's own loop counts it.
                    SaveAbortFate.GONE -> if (uploadId in versions && completing != null) maybe++
                    SaveAbortFate.FINISHED -> if (uploadId in versions) keptNow++
                    else -> if (uploadId in versions) maybe++ else others = true
                }
            }
            val nodes = !removed && row.nodeIds.any { published?.contains(it) != false }
            return Cleaned(SaveCleanup.LEFT, keptNow, maybe, if (others || nodes) SaveCleanup.NOTHING else null)
        }
        for (uploadId in row.uploadIds) when (if (stillOn()) fateOf(uploadId).also { reached++ } else return signedOutNow()) {
            SaveAbortFate.UNKNOWN, SaveAbortFate.FINISHING -> {
                // No answer: once its completion was sent it may land yet, and a new version is never said not to have.
                unsettled = true
                if (completing?.contains(uploadId) != false) { if (uploadId in versions) uncertain++ else othersMayLand = true }
            }
            SaveAbortFate.HELD -> {
                // A family manager paused changes: nothing ended. The row stays, asked again after the hold.
                unsettled = true
                held = true
                if (completing?.contains(uploadId) != false) { if (uploadId in versions) uncertain++ else othersMayLand = true }
            }
            SaveAbortFate.DENIED -> {
                // No longer this person's to ask: once its completion was sent it may have landed.
                denied = true
                if (completing?.contains(uploadId) != false) { if (uploadId in versions) uncertain++ else othersMayLand = true }
            }
            SaveAbortFate.FINISHED -> if (uploadId in versions) kept++
            // A version whose completion was sent, and the upload not found: the share may have ended (a 404 for lost access),
            // not the upload gone. It may have landed.
            SaveAbortFate.GONE -> if (uploadId in versions && completing?.contains(uploadId) == true) { unsettled = true; uncertain++ }
            else -> {}
        }
        val notFound = HashSet<String>()
        if (!stillOn()) return signedOutNow()
        val discarded = discard(row.nodeIds, row.workspaceId, writer, notFound, stillOn, { held = true }, published, row.destinations,
            row.made, row.trashed, onTrashed)
        removed = discarded == SaveCleanup.DELETED || discarded == SaveCleanup.NOTHING || discarded.keeps
        if (!stillOn()) return signedOutNow()
        // A folder whose creation got no answer, not found now: the server may still be making it. The row stays.
        val waitingOn = mayExist.filter { it in notFound }
        val waiting = waitingOn.isNotEmpty()
        // Those folders, when they are all that keeps the row: everything else was settled.
        val onlyWaitingOn = if (waiting && !unsettled && discarded != SaveCleanup.LEFT && discarded != SaveCleanup.NO_ACCESS) waitingOn else null
        if (waiting) { unsettled = true; othersMayLand = true }
        var cleanup = discarded
        if (unsettled) cleanup = SaveCleanup.LEFT
        else if (denied && (cleanup == SaveCleanup.NOTHING || cleanup == SaveCleanup.NO_ACCESS)) cleanup = SaveCleanup.NO_ACCESS
        // Not removed: only what was sent to be published may still be there.
        val unremoved = (discarded == SaveCleanup.LEFT || discarded == SaveCleanup.NO_ACCESS) && row.nodeIds.any { published?.contains(it) != false }
        val someRemain = othersMayLand || unremoved
        // A row the disk won't retire stays as it was: the clean-up is left for the next open.
        if (cleanup != SaveCleanup.LEFT && !journal.retire(row)) cleanup = SaveCleanup.LEFT
        // Said by whether anything may remain: a pause that kept only a reservation (a version never published) keeps the
        // row for later but says nothing remains.
        val pausedHere = held && cleanup == SaveCleanup.LEFT && someRemain
        val remains = if (pausedHere) SaveCleanup.LEFT
        else if (!someRemain) discarded.takeIf { it.keeps } else if (cleanup == SaveCleanup.LEFT) SaveCleanup.LEFT else SaveCleanup.NO_ACCESS
        return Cleaned(cleanup, kept, uncertain, remains, waiting, onlyWaitingOn, pausedHere)
    }

    /* `made`: what each of `ids` is deleted as (SaveRunRow.made); one it doesn't name stays in the Trash. */
    internal fun discard(ids: List<String>, workspaceId: String, writer: SaveRunWriter, notFound: MutableSet<String>? = null,
                         stillOn: () -> Boolean, onHeld: () -> Unit = {}, published: Set<String>? = null,
                         destinations: List<String> = emptyList(), made: Map<String, Made>, before: Map<String, String> = emptyMap(),
                         onTrashed: (Map<String, String>) -> Unit = {}): SaveCleanup {
        if (ids.isEmpty()) return SaveCleanup.NOTHING
        return try {
            if (!stillOn()) return SaveCleanup.LEFT
            // One it put there before isn't trashed again: out of the Trash now, someone took it out.
            val times = HashMap(before)
            val asked = ids.filter { it !in before }
            val trashed = HashMap<String, SaveItemFate>()
            try {
                if (asked.isNotEmpty()) trashed += writer.trash(asked, workspaceId) { id, at -> times[id] = at }
            } finally {
                // On disk before anything else, one batch's when the next got no answer too: a clean-up cut short here is taken
                // up from it by the next launch.
                if (times.size > before.size && stillOn()) onTrashed(times)
            }
            for (id in ids) if (id in before) trashed[id] = SaveItemFate.DONE
            // A family manager's pause: nothing ended, the rest is left for after the hold.
            if (ids.any { trashed[it] == SaveItemFate.HELD }) { onHeld(); return SaveCleanup.LEFT }
            // "Not found" is the server's answer for an item this person can no longer reach as well as for one that isn't
            // there: an editor of two of one owner's folders who lost only the result's hears it for a file that still
            // exists. Only a member of the space hears it as gone, or someone who still finds every folder the run saved
            // into, or anyone for a node never sent to be published. Otherwise it is no answer: the row stays, nothing settled.
            val ambiguous = ids.filter { trashed[it] == SaveItemFate.GONE && published?.contains(it) != false }
            if (ambiguous.isNotEmpty() && stillOn() && !reaches(writer, workspaceId, destinations, stillOn))
                for (id in ambiguous) trashed[id] = SaveItemFate.REFUSED
            if (!stillOn()) return SaveCleanup.LEFT
            notFound?.addAll(ids.filter { trashed[it] == SaveItemFate.GONE })
            val fates = ids.map { trashed[it] ?: SaveItemFate.REFUSED }
            if (fates.all { it == SaveItemFate.DENIED }) return SaveCleanup.NO_ACCESS
            if (fates.any { it == SaveItemFate.REFUSED || it == SaveItemFate.DENIED }) return SaveCleanup.LEFT
            val inTrash = ids.filter { trashed[it] == SaveItemFate.DONE }
            if (inTrash.isEmpty()) return SaveCleanup.NOTHING
            if (!stillOn()) return SaveCleanup.LEFT
            // Not known yet whether it may be deleted forever: in the Trash for now, and the row kept.
            val mayPurge = writer.mayPurge(workspaceId) ?: return SaveCleanup.LEFT
            if (!mayPurge) return SaveCleanup.TRASHED
            if (!stillOn()) return SaveCleanup.LEFT
            // Deleted forever only while it is still what the run made, which the server decides as it deletes it: anyone may
            // have added to it, saved over it or renamed it meanwhile, or put it back and trashed it again. What this run has no
            // record of making or trashing is never asked for.
            val said = inTrash.mapNotNull { id -> made[id]?.let { what -> times[id]?.let { at -> id to MadeAndTrashed(what, at) } } }.toMap()
            val going = inTrash.filter { it in said }
            if (going.isEmpty()) return SaveCleanup.KEPT_IN_TRASH
            val purged = writer.purge(going, said, workspaceId)
            if (going.any { purged[it] == SaveItemFate.HELD }) { onHeld(); return SaveCleanup.LEFT }
            val answers = going.map { purged[it] ?: SaveItemFate.REFUSED }
            if (answers.any { it == SaveItemFate.REFUSED || it == SaveItemFate.DENIED }) return SaveCleanup.LEFT
            if (SaveItemFate.PUT_BACK in answers) SaveCleanup.PUT_BACK
            else if (SaveItemFate.UNCHECKED in answers) SaveCleanup.UNCHECKED_IN_TRASH
            else if (going.size < inTrash.size || SaveItemFate.CHANGED in answers) SaveCleanup.KEPT_IN_TRASH else SaveCleanup.DELETED
        } catch (interrupted: InterruptedException) {
            throw interrupted
        } catch (error: Exception) {
            SaveCleanup.LEFT
        }
    }

    /*
     * Whether this person still reaches what a run made: a member of the space, or someone who finds every folder it saved
     * into now. No answer, or a sign-out meanwhile, is not reaching it; an interrupt is thrown on.
     */
    private fun reaches(writer: SaveRunWriter, workspaceId: String, destinations: List<String>, stillOn: () -> Boolean): Boolean {
        if (orUnknown { writer.mayPurge(workspaceId) } == true) return true
        if (destinations.isEmpty()) return false
        for (id in destinations) {
            if (!stillOn()) return false
            if (orUnknown { writer.isThere(id, workspaceId) } != true) return false
        }
        return stillOn()
    }

    internal fun isNoRoom(error: Throwable) = error is ApiError && error.status == 402

    /*
     * A creation that may have been made: no answer (no network, a timeout, a 5xx), or a 409 `conflict` for its own id
     * (minted here, so only an earlier send of the same request made it). Any other refusal the server explained (a 4xx),
     * or a failure before it was sent, settles that it wasn't.
     */
    internal fun noAnswer(error: Throwable) = error is Unreachable || error is java.io.IOException ||
        (error is ApiError && (error.status == 0 || error.status >= 500 || (error.status == 409 && error.code == "conflict")))
}

/*
 * One run. Blocking, as the data layer is; each result's upload runs on its caller's thread. The run's own state is under
 * its lock, held only for moments: a stop's network calls run outside it, so waiting() on the main thread never waits on
 * the network, and a second stop waits for the first's outcome rather than answering a placeholder.
 */
class SaveRun private constructor(
    private val writer: SaveRunWriter,
    private val journal: SaveRunJournal,
    private var row: SaveRunRow,
    private val first: Opened,
    private val shared: Boolean,
    private var thumbnails: Int,
    private val pause: ((Int) -> Unit)?,
    private val now: () -> Long,
) {
    val id: String get() = row.id
    internal val journalEpoch: SaveRunJournal.Epoch get() = journal.epoch
    private val lock = Any()
    private val madeFolders = HashSet<String>()
    private val claimed = HashMap<String, FreeNames>()
    private val settledUploads = HashSet<String>()
    private val versionUploads = HashSet<String>()
    /* Uploads whose completion was sent: only these can land after a stop that got no answer. */
    private val completing = HashSet<String>()
    /*
     * Folder creations sent and not yet answered: a stop's clean-up waits for them. Counted in the same locked turn that
     * checks `sealed` and records the id, so a stop either refuses the creation or sees it counted.
     */
    private val creating = AtomicInteger()
    /* Folders whose creation got no answer: one the clean-up doesn't find may still be made, so its row stays. */
    private val mayExist = HashSet<String>()
    /* Tests only: runs once a folder's creation is counted, before it is sent. */
    @Volatile internal var registered: (() -> Unit)? = null
    /* Nodes whose publication was sent (a folder's creation, a file's completion) or that landed. */
    private val published = HashSet<String>()
    /*
     * What the run made, kept in the row under the row's node it goes with (SaveRunRow.made): from the ids minted here, never
     * from a reply or a listing, which may already show someone's change. One of the row's own nodes as it is sent, what is
     * inside it only once the server said it is there. Whatever is missed leaves the folder in the Trash, not deleted.
     * `topOf`: the folders the run made, each with the row's node it is in (or is). `landing`: files on their way into one, by
     * their upload. All under the lock.
     */
    private val topOf = HashMap<String, String>()
    private val landing = HashMap<String, MadeItem>()
    private fun note(item: MadeItem) {
        val top = topOf[item.parentId] ?: item.id
        row = row.copy(made = row.made + (top to madeWith(row.made[top].takeIf { top != item.id } ?: nothingMade(), item)))
    }
    private fun land(uploadId: String) { landing.remove(uploadId)?.let(::note) }
    private fun folderItem(id: String, parent: String) = MadeItem(id, parent, 1u, null)

    /* What a clean-up put in the Trash, kept in the row it may leave: the one write after the seal. */
    private fun trashed(times: Map<String, String>) = synchronized(lock) {
        row = row.copy(trashed = times)
        runCatching { journal.put(row) }
        Unit
    }

    /* A folder's creation answered: it is there. */
    private fun folderMade(id: String, parent: String) = synchronized(lock) {
        topOf[id] = topOf[parent] ?: id
        if (parent !in topOf) return@synchronized
        note(folderItem(id, parent))
        if (!sealed) runCatching { journal.put(row) }
    }
    /* New files' nodes, by their upload: what a completion publishes. */
    private val nodeOfUpload = HashMap<String, String>()
    private var stopping: CompletableFuture<SaveRunStopped>? = null
    private var sealed = false
    /* A sign-out: nothing is written, cleaned up or deleted for this run again. */
    private var abandoned = false
    private var finished = false
    private var inFlight = 0
    private var keptVersions = 0
    /* After a stop: what landed or was made too late to go with it and then couldn't be removed. */
    private var lateRow: SaveRunRow? = null

    companion object {
        /*
         * Starts a run writing into `targets` (folders for new files, files for new versions; one workspace). Each result names
         * its own sources. Throws SaveRefused before anything is made.
         */
        fun start(writer: SaveRunWriter, targets: List<Opened>, results: List<PlannedResult>, journal: SaveRunJournal,
                  pause: ((Int) -> Unit)? = null, now: () -> Long = System::currentTimeMillis): SaveRun {
            val first = targets.firstOrNull() ?: throw SaveRefused(SaveRefused.Reason.READ_ONLY, "There’s nowhere to save this.")
            val ws = first.node.workspaceId
            if (targets.any { !it.node.workspaceId.equals(ws, ignoreCase = true) }) throw SaveRefused(SaveRefused.Reason.READ_ONLY, "Save into one place at a time.")
            // Once for the run, not per result.
            for (target in targets) writer.refusal(target)?.let { throw SaveRefused(SaveRefused.Reason.READ_ONLY, it) }
            // A sign-out while it starts (abandonAll can't reach a run not yet live): it never starts.
            if (!journal.live) throw SaveRuns.signedOut()
            val needed = runEstimate(results)
            val room = writer.room(ws)
            if (!journal.live) throw SaveRuns.signedOut()
            val free = when (room) {
                is SaveRoom.Own -> room.free
                is SaveRoom.Family -> room.free
                SaveRoom.Shared -> null
            }
            if (free != null && needed > free.coerceAtLeast(0L).toULong()) throw SaveRefused(SaveRefused.Reason.NO_ROOM, SaveRuns.NO_ROOM, needed, free.coerceAtLeast(0L))
            // The account that makes it, written into its row: only that account's later launches recover it.
            val account = writer.account ?: throw SaveRuns.signedOut()
            val row = SaveRunRow(UUID.randomUUID().toString(), ws, emptyList(), emptyList(), now(), SaveRuns.launch, account = account,
                destinations = targets.map { it.id })
            try {
                journal.put(row)
            } catch (_: SaveUnrecorded) {
                throw SaveRunStopped(SaveRunStopped.Reason.FAILED, SaveRuns.UNRECORDED, SaveCleanup.NOTHING)
            }
            val thumbnails = results.count {
                when (it) {
                    is PlannedResult.Known -> it.thumbnail
                    is PlannedResult.FromSources -> it.thumbnail
                }
            }
            val run = SaveRun(writer, journal, row, first, room == SaveRoom.Shared, thumbnails, pause, now).also { SaveRuns.register(it) }
            // Signed out as it was registered: abandoned, its row gone with the account's files (or never written).
            if (!journal.live) {
                run.abandon()
                throw SaveRuns.signedOut()
            }
            return run
        }
    }

    /*
     * New work only while the run is open: one handed in during a stop is refused with it, and one handed in after its
     * account's session ended abandons it (a sign-out that didn't reach it).
     */
    private fun open() {
        if (!journal.live) abandon()
        val waiting = synchronized(lock) {
            if (finished && stopping == null) throw SaveRunRefusal("This save has finished.")
            stopping
        }
        if (waiting != null) throw waiting.get()
    }

    /*
     * After the stop, a new file or folder that landed too late to go with the rest and then couldn't be removed: a row names
     * it for the next open, the one the stop kept (its clean-up left things too) or, when that one went, a row of its own.
     * Every late one joins the same row.
     */
    private fun keepLate(nodeId: String, stopKeptRow: Boolean) = synchronized(lock) {
        if (abandoned) return@synchronized
        val late = lateRow ?: if (stopKeptRow) row else row.copy(nodeIds = emptyList(), uploadIds = emptyList())
        val next = if (nodeId in late.nodeIds) late else late.copy(nodeIds = late.nodeIds + nodeId)
        lateRow = next
        runCatching { journal.put(next) }
    }

    private fun noteBegun(ids: Vault.BegunIds, folder: String, tracked: Boolean, version: Boolean) = synchronized(lock) {
        if (ids.uploadId in settledUploads) return@synchronized
        // Begun after the run stopped (or its account signed out): nothing is sent, the vault aborts it.
        if (sealed) throw IllegalStateException("This save run is stopping.")
        // Begun in another workspace than the run's: never recorded or sent (the vault aborts it), and the run stops.
        if (!ids.workspaceId.equals(row.workspaceId, ignoreCase = true)) throw SaveRunRefusal(SaveRuns.DESTINATION_CHANGED)
        nodeOfUpload[ids.uploadId] = ids.nodeId
        if (version) versionUploads += ids.uploadId
        row = row.copy(uploadIds = if (ids.uploadId in row.uploadIds) row.uploadIds else row.uploadIds + ids.uploadId,
            nodeIds = if (tracked && ids.nodeId !in row.nodeIds) row.nodeIds + ids.nodeId else row.nodeIds)
        if (!version) MadeItem(ids.nodeId, folder, 1u, ids.versionId).let { if (tracked) note(it) else landing[ids.uploadId] = it }
        journal.put(row)
        // Stopped or signed out while it was written: nothing is sent, the vault aborts it.
        if (sealed) throw IllegalStateException("This save run is stopping.")
    }

    /* An upload is over: its id leaves the row; a new file that landed under another node is kept by that one. */
    /*
     * `kept`: a new version that landed, counted in the same turn its id leaves the row, so a stop never misses it: before
     * the stop it is counted here, after it the row still names it and the clean-up counts it (its abort: finished).
     */
    private fun settled(ids: Vault.BegunIds?, landed: String?, tracked: Boolean, kept: Boolean = false) {
        ids ?: return
        synchronized(lock) {
            settledUploads += ids.uploadId
            landed?.let { published += it; land(ids.uploadId) }
            if (sealed) return
            if (kept) keptVersions++
            // The row keeps the id minted here: a reply's id is never adopted as something to delete (the vault checks the
            // reply names it: checkWritten, ResultLanded).
            row = row.copy(uploadIds = row.uploadIds - ids.uploadId)
            journal.put(row)
        }
    }

    private fun takeThumbnail(thumbnail: ByteArray?): ByteArray? = synchronized(lock) {
        if (thumbnail == null || thumbnail.isEmpty()) return null
        if (thumbnails <= 0) throw SaveRunRefusal("This result was planned without a thumbnail.")
        thumbnails--
        thumbnail
    }

    private fun claim(name: String, folder: Opened): String {
        val listed = synchronized(lock) { claimed[folder.id] == null && folder.id !in madeFolders }
        val names = if (listed) writer.names(folder) else emptyList()
        return synchronized(lock) {
            val taken = claimed.getOrPut(folder.id) { FreeNames(emptyList()) }
            if (names.isNotEmpty()) taken.hold(names)
            taken.next(name)
        }
    }

    /* A new folder for results under the next free name in `parent` (the run's first target by default). */
    fun folder(name: String, sources: SaveSources, parent: Opened? = null): Opened = onItsWay {
        val into = parent ?: first
        inRun(into)
        open()
        val copy = SaveRuns.signing(sources)
        try {
            makeFolder(name, into, copy)
        } catch (error: Exception) {
            throw failed(error)
        }
    }

    /*
     * One of the run's own operations (folder, file, version), on its way from its first line: finish refuses while one is,
     * so a result still being prepared (its folder being listed) never meets a finished run, and no later failure of it
     * removes what finish said was saved. One begun after finish is refused.
     */
    private inline fun <T> onItsWay(work: () -> T): T {
        synchronized(lock) {
            if (finished && stopping == null) throw SaveRunRefusal("This save has finished.")
            inFlight++
        }
        try {
            return work()
        } finally {
            synchronized(lock) { inFlight-- }
        }
    }

    /*
     * A destination outside the run's workspace is refused before anything is listed, minted or sent: the row, and every
     * clean-up, names only that workspace's nodes.
     */
    private fun inRun(vararg nodes: Opened) {
        val ws = synchronized(lock) { row.workspaceId }
        if (nodes.any { !it.node.workspaceId.equals(ws, ignoreCase = true) }) throw SaveRunRefusal(SaveRuns.OUTSIDE_RUN)
    }

    /*
     * A failure on the run's own way to a result (a folder's listing, a folder's creation): the run stops and cleans up as an
     * upload's failure does, all or nothing. A stale version stays what it is.
     */
    private fun failed(error: Exception): Exception {
        if (error is SaveRunStopped || error is SaveStale) return error
        synchronized(lock) { stopping }?.let { return it.get().also { keepInterrupt(error) } }
        // Interrupted on its way (a pause, a wait cut short): it stops and cleans up as any failure does, then the interrupt
        // is kept for the thread's owner.
        return stop(SaveRunStopped.Reason.FAILED, if (error is SaveUnrecorded) SaveRuns.UNRECORDED else SaveRuns.reason(error),
            refused = error is NotAuthenticated).also { keepInterrupt(error) }
    }

    /* A new folder's id, minted and on disk before its creation is sent; a run stopping, or a refused write, throws. */
    private fun recordFolder(id: String, parent: String) = synchronized(lock) {
        if (sealed) throw IllegalStateException("This save run is stopping.")
        // Uncertain until answered: a launch after a crash finds it so.
        row = row.copy(nodeIds = row.nodeIds + id, uncertain = row.uncertain + (id to now()))
        note(folderItem(id, parent))
        journal.put(row)
        // Stopped or signed out while it was written: the creation is not sent.
        if (sealed) throw IllegalStateException("This save run is stopping.")
        published += id
        creating.incrementAndGet()
    }

    /* A folder inside one the run made: no row of its own, but its creation is about to be sent. */
    private fun sending(id: String) = synchronized(lock) {
        if (sealed) throw IllegalStateException("This save run is stopping.")
        published += id
        creating.incrementAndGet()
    }

    /* A completion is about to be sent; once the run stopped it is not sent (the vault aborts the upload). */
    /*
     * Whether whoever started the run is still there to take its results (the text editor's session), and may still save
     * them: asked right before each upload begins, once its room is reserved and before its completion is sent, so no byte goes
     * and nothing lands once it says no. A coroutine's cancel can't stop a blocking upload; this does, and the run's stop aborts it.
     */
    @Volatile private var holds: () -> Boolean = { true }

    fun holdTo(stillOn: () -> Boolean) {
        holds = stillOn
    }

    /* And not given up while it waited for room, however far the looks and the begin after that had got. */
    private fun goes() = holds() && writer.waits?.ended != true

    /* How many families had ended as it began: one of its folder's since ends it, whatever holds now (FamilyEnds). */
    private val ends = FamilyEnds.count.value
    private fun familyEnded(folder: Opened) = writer.account?.let { FamilyEnds.ended(it, folder.node.workspaceId, ends) } == true

    /* Whether a pause is cut short, and then the stop that says why. */
    private fun over(folder: Opened) = !goes() || !journal.live || synchronized(lock) { stopping != null } || familyEnded(folder)
    private fun goesOn(folder: Opened) {
        if (!journal.live) abandon()
        synchronized(lock) { stopping }?.let { throw it.get() }
        if (!goes()) throw stop(SaveRunStopped.Reason.CANCELLED)
        if (familyEnded(folder)) throw stop(SaveRunStopped.Reason.FAILED, FamilyWords.NOT_IN_FAMILY)
    }

    private fun completingNow(uploadId: String) = synchronized(lock) {
        if (!goes()) throw IllegalStateException("This was closed before the save finished.")
        if (sealed) throw IllegalStateException("This save run is stopping.")
        completing += uploadId
        nodeOfUpload[uploadId]?.let { published += it }
    }

    private fun makeFolder(name: String, into: Opened, copy: Prior?): Opened {
        val given = claim(name, into)
        open()
        // A folder inside one the run made goes with it and needs no row of its own.
        val recordIt = synchronized(lock) { into.id !in madeFolders }
        // A destination a key change is still walking takes the run: its folders wait it out as its uploads do, the folder
        // looked up again before each try.
        var parentNow = into
        var since: Long? = null
        var attempt = 0
        var madeHere: Opened? = null
        while (madeHere == null) {
            try {
                // Its id on disk before its creation is sent, or the creation is not sent.
                var sent: String? = null
                try {
                    madeHere = writer.makeFolder(parentNow, given, copy) { id ->
                        if (recordIt) recordFolder(id, into.id) else if (!journal.live) throw IllegalStateException("Signed out.") else sending(id)
                        sent = id
                        registered?.invoke()
                    }
                    sent?.let { folderMade(it, into.id); answered(it) }
                } catch (error: Exception) {
                    // No answer: the server may still be making it (before the count drops, so a waiting stop sees it).
                    val id = sent
                    if (id != null && recordIt && SaveRuns.noAnswer(error)) synchronized(lock) { mayExist += id } else id?.let(::answered)
                    throw error
                } finally {
                    if (sent != null) creating.decrementAndGet()
                }
            } catch (error: Exception) {
                if (!FamilyUploads.waits(error, since != null)) throw error
                synchronized(lock) { stopping }?.let { throw it.get() }
                val start = since ?: now()
                since = start
                if (now() - start >= FamilyUploads.GIVE_UP_MS) throw stop(SaveRunStopped.Reason.FAILED, FamilyUploads.GAVE_UP)
                waitOut(++attempt, parentNow)
                val wait = Wait(since, attempt)
                parentNow = refreshed(parentNow, null, wait).first
                since = wait.since
                attempt = wait.attempt
            }
        }
        val made: Opened = madeHere
        if (!journal.live) abandon()
        val waiting = synchronized(lock) { stopping }
        if (waiting != null) {
            // Made while the run stopped: it goes the way the rest went, and if it cannot, a row names it (keepLate). After a
            // sign-out nothing is asked of the server or written for that account.
            val done = waiting.get()
            if (!synchronized(lock) { abandoned } && SaveRuns.discard(listOf(made.id), row.workspaceId, writer, stillOn = { journal.live },
                destinations = row.destinations, made = row.made, before = row.trashed, onTrashed = ::trashed) == SaveCleanup.LEFT)
                keepLate(made.id, done.cleanup == SaveCleanup.LEFT)
            throw done
        }
        synchronized(lock) {
            madeFolders.add(made.id)
            claimed[made.id] = FreeNames(emptyList())
        }
        return made
    }

    /*
     * A creation answered (made, or refused with a reason): no longer uncertain in the row, written while the run may still
     * write (after a stop sealed it the mark stays, which only keeps a row a little longer than it needs).
     */
    private fun answered(id: String) = synchronized(lock) {
        if (id !in row.uncertain) return@synchronized
        row = row.copy(uncertain = row.uncertain - id)
        if (!sealed) runCatching { journal.put(row) }
    }

    /* A key change's pause; one cut short (the thread interrupted) stops the run as any other failure does. */
    private fun waitOut(attempt: Int, folder: Opened) {
        try {
            if (pause != null) pause.invoke(attempt) else {
                var left = FamilyUploads.PAUSE_MS
                while (left > 0 && !over(folder)) { Thread.sleep(minOf(left, 1_000L)); left -= 1_000L }
            }
        } catch (error: Exception) {
            // An interrupt is kept on the thread once the stop is done (failed).
            throw failed(error)
        }
    }

    /* How many of its uploads wait for room: whoever watches hears of the first and the last. */
    private var making = 0
    private fun making(room: RoomWait, one: Int) = synchronized(lock) {
        val before = making
        making += one
        if ((before == 0) != (making == 0)) room.making(making > 0)
    }

    /*
     * The drive has no room yet (MakingRoom): as long as the server said, or until whoever started the run is gone, the run stops, the
     * folder's family ends or they give it up (RoomWait.end), which stops the run as Cancel does.
     */
    private fun waitForRoom(room: RoomWait, ms: Long, folder: Opened) {
        try {
            room.pause(ms) { over(folder) }
        } catch (_: RoomWaitEnded) {
            throw stop(SaveRunStopped.Reason.CANCELLED)
        } catch (error: Exception) {
            throw failed(error)
        }
        goesOn(folder)
    }

    /* A key change's wait: when it began and how many pauses so far. */
    private class Wait(var since: Long?, var attempt: Int)

    /*
     * After a pause for a key change: the folder and the chain above it as the server holds them now, and the file replaced.
     * A refresh the key change still holds up (a ledger that hasn't learned the new keys yet) pauses again, until
     * GIVE_UP_MS; a file gone is `stale`; anything else stops the run. `silent`: after a wait for room, which may have taken hours,
     * nothing answering isn't the end either; it waits once more and looks again.
     */
    private fun refreshed(folder: Opened, replacing: Opened?, wait: Wait, silent: (() -> Unit)? = null): Pair<Opened, Opened?> {
        while (true) {
            goesOn(folder)
            try {
                val folderNow = writer.refreshFolder(folder)
                // Only this folder (and file), in the run's workspace: a re-listing naming another is no answer, and nothing
                // is sealed for its members.
                if (!sameNode(folderNow, folder)) throw stop(SaveRunStopped.Reason.FAILED, SaveRuns.DESTINATION_CHANGED)
                val file = replacing ?: return folderNow to null
                val fresh = writer.fresh(file, folderNow) ?: throw SaveStale(null)
                if (!sameNode(fresh, file)) throw stop(SaveRunStopped.Reason.FAILED, SaveRuns.DESTINATION_CHANGED)
                return folderNow to fresh
            } catch (stale: SaveStale) {
                throw stale
            } catch (done: SaveRunStopped) {
                throw done
            } catch (error: Exception) {
                if (error is InterruptedException) throw failed(error)
                synchronized(lock) { stopping }?.let { throw it.get() }
                if (silent != null && com.hushos.app.data.drive.noAnswer(error)) { silent(); continue }
                // A session refused by then is said as one.
                if (!FamilyUploads.waits(error, true)) throw failed(error)
                val start = wait.since ?: now()
                wait.since = start
                if (now() - start >= FamilyUploads.GIVE_UP_MS) throw stop(SaveRunStopped.Reason.FAILED, FamilyUploads.GAVE_UP)
                waitOut(++wait.attempt, folder)
            }
        }
    }

    /* A new file under the next free name in its folder; never replaces anything. */
    fun file(bytes: ByteArray, name: String, mime: String?, sources: SaveSources, thumbnail: ByteArray? = null, folder: Opened? = null,
             minted: java.util.concurrent.atomic.AtomicReference<String?>? = null): Opened = onItsWay {
        val into = folder ?: first
        inRun(into)
        open()
        val copy = SaveRuns.signing(sources)
        val thumb = takeThumbnail(thumbnail)
        val given = try { claim(name, into) } catch (error: Exception) { throw failed(error) }
        open()
        val tracked = synchronized(lock) { into.id !in madeFolders }
        upload(Body.Bytes(bytes), given, mime, into, null, null, copy, thumb, tracked, minted, attributes = SaveRuns.sentThrough(sources, mime))
    }

    /*
     * A new file streamed into its upload as it is made (an extracted file too large to hold), under the next free name in its
     * folder. Read once: a key change that would have it sealed afresh after its first bytes went stops the run.
     */
    fun file(stream: EntryStream, name: String, mime: String?, sources: SaveSources, folder: Opened? = null): Opened = onItsWay {
        val into = folder ?: first
        inRun(into)
        open()
        val copy = SaveRuns.signing(sources)
        val given = try { claim(name, into) } catch (error: Exception) { throw failed(error) }
        open()
        val tracked = synchronized(lock) { into.id !in madeFolders }
        upload(Body.Stream(stream), given, mime, into, null, null, copy, null, tracked, attributes = SaveRuns.sentThrough(sources, mime))
    }

    /*
     * A new version of `file` (in `folder`), unless someone else saved since the work started from `startedFrom`; an editor's
     * save names its session (`editSession`), and a later save in it amends the session's version.
     */
    fun version(bytes: ByteArray, file: Opened, folder: Opened, startedFrom: String?, sources: SaveSources, mime: String? = null,
                thumbnail: ByteArray? = null, editSession: EditSessionSave? = null): VersionSaved = onItsWay {
        inRun(folder, file)
        open()
        val copy = SaveRuns.signing(sources)
        val thumb = takeThumbnail(thumbnail)
        try {
            val minted = java.util.concurrent.atomic.AtomicReference<String?>(null)
            val landed = upload(Body.Bytes(bytes), file.name, mime ?: file.metadata.mime, folder, file, startedFrom, copy, thumb, tracked = false, minted = minted,
                // Its file's stay.
                editSession = editSession, attributes = emptyMap())
            VersionSaved.Saved(landed, minted.get())
        } catch (stale: SaveStale) {
            // Nothing was published: its thumbnail's room is the next try's (Save on top, Save as a copy).
            if (thumb != null) synchronized(lock) { thumbnails++ }
            VersionSaved.Stale(stale.currentVersionId)
        }
    }

    /* What an upload sends: bytes held whole, or a stream read once as it comes. */
    private sealed interface Body {
        class Bytes(val bytes: ByteArray) : Body
        class Stream(val stream: EntryStream) : Body
    }

    private fun upload(body: Body, name: String, mime: String?, folder: Opened, given: Opened?, startedFrom: String?, copy: Prior?,
                       thumbnail: ByteArray?, tracked: Boolean, minted: java.util.concurrent.atomic.AtomicReference<String?>? = null,
                       editSession: EditSessionSave? = null, attributes: Map<String, String>): Opened {
        // On its way as its file() or version() call (onItsWay).
        var replacing = given
        var session = editSession
        var folderNow = folder
        var since: Long? = null
        var attempt = 0
        var rekeys = 0
        // Who it waits with for room, from the first refusal until it is let in.
        var waiting: RoomWait? = null
        try { while (true) {
            var started: Vault.BegunIds? = null
            val version = replacing != null
            try {
                // The begin's ids are on disk before a part is sent (a refused write aborts the upload there).
                val onBegun: (Vault.BegunIds) -> Unit = { ids ->
                    started = ids
                    waiting?.let { waiting = null; making(it, -1) }
                    noteBegun(ids, folder.id, tracked, version)
                    // And whether they may still go, once more: the write's turn and the reservation may have taken a while.
                    if (!goes()) throw IllegalStateException("This was closed before the save finished.")
                }
                val onCompleting: (String) -> Unit = { uploadId -> completingNow(uploadId) }
                // Before any byte goes, each time: a key change waited out since may have taken a while.
                if (!goes()) throw IllegalStateException("This was closed before the save finished.")
                val landed = when (body) {
                    is Body.Bytes -> writer.uploadResult(body.bytes, name, mime, folderNow, replacing, startedFrom, copy, attributes, thumbnail,
                        onBegun = onBegun, onCompleting = onCompleting, editSession = session)
                    is Body.Stream -> {
                        // Read once: sealed afresh after its first bytes went (a key change), it can't be sent again.
                        if (body.stream.started) throw stop(SaveRunStopped.Reason.FAILED, EntryStreamFailure.Again().message)
                        writer.uploadStreamed(body.stream, name, mime, folderNow, copy, attributes, onBegun = onBegun, onCompleting = onCompleting)
                    }
                }
                val recorded = runCatching { settled(started, landed.id, tracked, kept = version) }.isSuccess
                val waiting = synchronized(lock) { stopping }
                if (waiting != null) {
                    // Landed while the run stopped or after: a new file goes the way the rest went, and if it can't, a row
                    // names it for the next open (keepLate). Never after a sign-out.
                    val done = waiting.get()
                    if (tracked && !synchronized(lock) { abandoned } &&
                        SaveRuns.discard(listOf(landed.id), row.workspaceId, writer, stillOn = { journal.live },
                            destinations = row.destinations, made = row.made, before = row.trashed, onTrashed = ::trashed) == SaveCleanup.LEFT)
                        keepLate(landed.id, done.cleanup == SaveCleanup.LEFT)
                    throw done
                }
                // Landed, but the row naming it wasn't written: the run stops and removes it with the rest.
                if (!recorded) throw stop(SaveRunStopped.Reason.FAILED, SaveRuns.UNRECORDED)
                minted?.set(started?.versionId)
                return landed
            } catch (refused: AmendRefused) {
                // The session's version no longer takes an amend (the server said so at begin, nothing begun): saved as a
                // new version after it, in the same session (the web's transfers.ts). A key that moved keeps the amend.
                val asked = session ?: throw refused
                if (asked.amends == null) throw refused
                runCatching { settled(started, null, false) }
                session = asked.copy(amends = null)
                continue
            } catch (stale: SaveStale) {
                runCatching { settled(started, null, false) }
                throw stale
            } catch (landed: ResultLanded) {
                // Completed, but the server named another item than the one written: nothing to file. The run stops; its
                // row names the begun node, so a new file goes with the rest and a new version is kept (its abort: finished).
                throw stop(SaveRunStopped.Reason.FAILED)
            } catch (done: SaveRunStopped) {
                throw done
            } catch (error: Exception) {
                if (error is InterruptedException) throw failed(error)
                synchronized(lock) { stopping }?.let { throw it.get() }
                val room = writer.waits
                if (error is MakingRoom && room != null) {
                    // Nothing was begun. However long it takes: then the folder, the keys and the file replaced are looked up again, and
                    // all of it is sealed afresh. A key change met after that has its own half hour.
                    if (waiting == null) { waiting = room; making(room, 1) }
                    waitForRoom(room, error.waitMs, folderNow)
                    val wait = Wait(null, 0)
                    val (folderFresh, replacingFresh) = refreshed(folderNow, replacing, wait) { waitForRoom(room, error.waitMs, folderNow) }
                    folderNow = folderFresh
                    replacing = replacingFresh
                    since = wait.since
                    attempt = wait.attempt
                    continue
                }
                val rekeyed = error is SaveRekeyed
                if (rekeyed || FamilyUploads.waits(error, since != null)) {
                    // A key change reached the file or its folder: what this upload began is over, the file is looked up
                    // again (its keys as the server holds them now; startedFrom kept for the version check), and it is
                    // sealed afresh, after a pause while the change is still walking (apps/android/docs/families.md, Family uploads).
                    runCatching { settled(started, null, false) }
                    if (rekeyed) {
                        if (++rekeys > 3) throw stop(SaveRunStopped.Reason.FAILED, SaveRuns.reason(error))
                    } else {
                        val start = since ?: now()
                        since = start
                        if (now() - start >= FamilyUploads.GIVE_UP_MS) throw stop(SaveRunStopped.Reason.FAILED, FamilyUploads.GAVE_UP)
                        waitOut(++attempt, folderNow)
                    }
                    // The destination and the chain above it as the server holds them now (a family's synced again first),
                    // and the file replaced, so nothing is sealed again under keys the change replaced.
                    val wait = Wait(since, attempt)
                    val (folderFresh, replacingFresh) = refreshed(folderNow, replacing, wait)
                    folderNow = folderFresh
                    replacing = replacingFresh
                    since = wait.since
                    attempt = wait.attempt
                    continue
                }
                // Kept in the row: the stop aborts its upload and removes its node, whatever got that far.
                started?.let { runCatching { noteBegun(it, folder.id, tracked, version) } }
                if (error is SaveUnrecorded) throw stop(SaveRunStopped.Reason.FAILED, SaveRuns.UNRECORDED)
                val noRoom = SaveRuns.isNoRoom(error)
                throw stop(if (noRoom) SaveRunStopped.Reason.NO_ROOM else SaveRunStopped.Reason.FAILED, if (noRoom) null else SaveRuns.reason(error),
                    refused = error is NotAuthenticated)
            }
        } } finally { waiting?.let { making(it, -1) } }
    }

    /* Stops the run once: the first caller cleans up (outside the lock), every other one waits for its outcome. */
    private fun stop(reason: SaveRunStopped.Reason, failure: String? = null, refused: Boolean = false): SaveRunStopped {
        val (future, owner) = synchronized(lock) {
            stopping?.let { return@synchronized it to false }
            // Finished in the meantime (a cancel that checked just before finish took the lock): it was saved, and stays.
            if (finished) return SaveRunStopped(reason,
                if (keptVersions > 0 || row.nodeIds.isNotEmpty()) SaveRuns.ALREADY_SAVED else SaveRuns.CANCELLED, SaveCleanup.NOTHING, keptVersions,
                sessionRefused = refused)
            val made = CompletableFuture<SaveRunStopped>()
            stopping = made
            sealed = true
            made to true
        }
        if (!owner) return future.get()
        // The outcome is always settled, whatever cuts the stop short, so a later cancel or finish never waits forever.
        var done: SaveRunStopped? = null
        try {
            // The run's uploads are aborted first, so none keeps sending parts while the stop waits (a second abort in the
            // clean-up is harmless, and one answered here isn't asked again).
            val ws = synchronized(lock) { row.workspaceId }
            // The run's session: a sign-out while the stop waits (an abort, a folder creation settling) stops it there.
            val stillOn = { journal.live }
            val asked = synchronized(lock) { row.uploadIds.toList() }.associateWith {
                // An abort's pause cut short throws here too (SaveRuns.abort never swallows an interrupt).
                if (stillOn()) SaveRuns.abort(writer, it, ws) else SaveAbortFate.UNKNOWN
            }
            // Folder creations already sent settle next (a lost answer included): one the server creates after the clean-up
            // looked would otherwise be left with its row gone.
            while (creating.get() > 0) Thread.sleep(5)
            // An upload whose abort says it had finished is there after all, and was made here.
            synchronized(lock) { for ((uploadId, fate) in asked) if (fate == SaveAbortFate.FINISHED) land(uploadId) }
            val (held, versions, keptBefore) = synchronized(lock) { Triple(row, versionUploads.toSet(), keptVersions) }
            val (sent, out) = synchronized(lock) { completing.toSet() to published.toSet() }
            val maybe = synchronized(lock) { mayExist.toSet() }
            val cleaned = SaveRuns.clean(held, writer, journal, versions, sent, out, asked, maybe, stillOn = stillOn, onTrashed = ::trashed)
            val total = keptBefore + cleaned.kept
            done = SaveRunStopped(reason, SaveRuns.words(reason, shared, failure, total, cleaned.uncertain, cleaned.remains, cleaned.held),
                cleaned.cleanup, total, cleaned.uncertain, sessionRefused = refused)
            return done
        } catch (interrupted: InterruptedException) {
            // Interrupted while it waited (apps/android/AGENTS.md, threads): the interrupt is kept for the caller, and the
            // clean-up is left for later (below).
            Thread.currentThread().interrupt()
            return leftForLater(reason, failure).also { done = it }
        } finally {
            // Cut short (an interrupt, any other throw): what is known is said, the row stays sealed as it is, and the next
            // launch offers what was made.
            future.complete(done ?: leftForLater(reason, failure))
        }
    }

    private fun sameNode(a: Opened, b: Opened) =
        a.id.equals(b.id, ignoreCase = true) && a.node.workspaceId.equals(b.node.workspaceId, ignoreCase = true)

    /* An interrupt caught as a failure is kept on the thread once the stop it led to is done. */
    private fun keepInterrupt(error: Exception) {
        if (error is InterruptedException) Thread.currentThread().interrupt()
    }

    /* A stop that couldn't finish its clean-up: the row is kept for the next launch, and what may remain is said so. */
    /*
     * Said from what the run sent: versions whose completion went out may have been saved; "may still be there" only
     * when a new file or folder may be there (an upload-only row leaves nothing to delete).
     */
    private fun leftForLater(reason: SaveRunStopped.Reason, failure: String?): SaveRunStopped = synchronized(lock) {
        val uncertain = row.uploadIds.count { it in completing && it in versionUploads }
        val remains = if (row.nodeIds.any { it in published || it in mayExist }) SaveCleanup.LEFT else null
        SaveRunStopped(reason, SaveRuns.words(reason, shared, failure, keptVersions, uncertain, remains), SaveCleanup.LEFT, keptVersions, uncertain)
    }

    /* Every result is in: the row goes. Refused while one is still on its way, or once stopped. */
    fun finish() {
        val waiting = synchronized(lock) {
            stopping ?: run {
                if (inFlight > 0) throw RunBusy()
                finished = true
                sealed = true
                // Not retired: nothing more is taken in (`finished`), and finish may be asked again.
                if (!journal.retire(row)) throw SaveRecordNotUpdated()
                null
            }
        }
        if (waiting != null) throw waiting.get()
    }

    /*
     * Stops the run and removes the new files and folders it made (the caller cancels the work saving a result; one that lands
     * afterwards goes as it lands). A new version that landed is kept.
     */
    fun cancel(): SaveRunStopped {
        synchronized(lock) {
            // What it made was saved and stays: said so when there was any.
            if (finished && stopping == null)
                return SaveRunStopped(SaveRunStopped.Reason.CANCELLED, if (keptVersions > 0 || row.nodeIds.isNotEmpty()) SaveRuns.ALREADY_SAVED else SaveRuns.CANCELLED,
                    SaveCleanup.NOTHING, keptVersions)
        }
        return stop(SaveRunStopped.Reason.CANCELLED)
    }

    /* A sign-out: the run stops writing at once, asking nothing of the server (the session is ending). */
    fun abandon() = synchronized(lock) {
        if (stopping != null) return@synchronized
        sealed = true
        abandoned = true
        // Nothing is removed after a sign-out: what was sent to be published may stay.
        val uncertain = completing.count { it in versionUploads && it in row.uploadIds }
        val stays = row.nodeIds.any { it in published }
        stopping = CompletableFuture.completedFuture(
            SaveRunStopped(SaveRunStopped.Reason.SIGNED_OUT,
                SaveRuns.words(SaveRunStopped.Reason.SIGNED_OUT, shared, null, keptVersions, uncertain, if (stays) SaveCleanup.NOTHING else null),
                SaveCleanup.LEFT, keptVersions, uncertain))
    }

    /* Results on their way: the app asks before it lets a run's screen go. */
    fun waiting(): Int = synchronized(lock) { inFlight }
}

/* The vault as a run's drive. */
class VaultSaveWriter(private val vault: Vault, private val epoch: SaveRunJournal.Epoch = SaveRunJournal.account,
                      override val waits: RoomWait? = null, private val storage: () -> StorageAllowance) : SaveRunWriter {
    override val account: String? get() = vault.api.session.userId
    /*
     * The session this writer was made in (the journal's, and the vault's): checked before every clean-up request, each batch,
     * each purge and each try of an abort, its one more after a lost answer included. A sign-out between two sends nothing more.
     */
    private val born = epoch.current
    private fun stillOn() = epoch.current == born && !vault.closed
    private val sessionCheck: () -> Unit = { if (!stillOn()) throw SessionEnded() }

    override fun refusal(target: Opened): String? = try {
        vault.familyTarget(target.node.workspaceId)
        null
    } catch (error: Exception) {
        if (FamilyUploads.waits(error, false)) null else SaveRuns.reason(error) ?: FamilyWords.UNAVAILABLE
    }

    /*
     * The account's own Drive, a family folder, or a share. Free bytes as the server checks a begin (packages/db/src/pool.ts):
     * on an own allowance `availableBytes`; in a family's pool the server's own figure for the person's files
     * (`own.freeBytes`, the web's roomOf; an older server without it leaves the shown one, never more than there is); a
     * family folder is whole GiB on both sides.
     */
    override fun room(workspaceId: String): SaveRoom {
        val own = workspaceId.equals(vault.workspaceId, ignoreCase = true)
        val family = vault.familyOf(workspaceId)
        if (!own && family == null) return SaveRoom.Shared
        // No answer is "space unknown"; an interrupt is thrown on (SaveRuns.orUnknown).
        val figures = SaveRuns.orUnknown(storage) ?: return if (own) SaveRoom.Own(null) else SaveRoom.Family(null)
        if (own) {
            val free = figures.ownFreeBytes
            if (figures.pool == null || free == null) return SaveRoom.Own(figures.free)
            return SaveRoom.Own(free.coerceAtLeast(0L))
        }
        return SaveRoom.Family(if (figures.pool?.groupId.equals(family, ignoreCase = true)) figures.free else null)
    }

    override fun names(folder: Opened): List<String> = buildList {
        var after: String? = null
        do {
            val page = vault.api.children(folder.id, folder.node.workspaceId, after)
            // Each row as served now, never a copy this process opened before (another device may have renamed it).
            for (child in page.children) runCatching { openServed(child) }.getOrNull()?.let { add(it.name) }
            after = page.nextCursor
        } while (after != null)
    }

    /*
     * The vault writes into a folder named by id, and an id alone answers with the account's own row first: a destination (or
     * a file replaced) that id would answer with another workspace's row, or not at all, is refused before anything is minted
     * or sent, so a result never lands in another Drive than the run's.
     */
    private fun heldExactly(vararg items: Opened) {
        for (item in items) {
            val ws = item.node.workspaceId
            if (vault.nodes.row(ws, item.id) == null || vault.nodes.find(item.id)?.node?.workspaceId?.equals(ws, ignoreCase = true) != true)
                throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
        }
    }

    override fun makeFolder(folder: Opened, name: String, copy: Prior?, minted: (String) -> Unit): Opened {
        heldExactly(folder)
        // The row checked, passed through to the key wrap and the creation: never resolved again by its id.
        return vault.createFolder(folder, name, copy, minted)
    }

    override fun uploadResult(bytes: ByteArray, name: String, mime: String?, folder: Opened, replacing: Opened?, startedFrom: String?, copy: Prior?,
                              attributes: Map<String, String>, thumbnail: ByteArray?, onBegun: (Vault.BegunIds) -> Unit, onCompleting: (String) -> Unit,
                              editSession: EditSessionSave?): Opened {
        heldExactly(folder)
        replacing?.let { heldExactly(it) }
        // The folder checked, passed through to the key wrap and the begin: never resolved again by its id.
        return vault.uploadResult(bytes, name, mime, folder.id, replacing, startedFrom, copy, attributes, thumbnail = thumbnail, onBegun = onBegun,
            onCompleting = onCompleting, held = folder, editSession = editSession)
    }

    override fun uploadStreamed(stream: EntryStream, name: String, mime: String?, folder: Opened, copy: Prior?, attributes: Map<String, String>,
                                onBegun: (Vault.BegunIds) -> Unit, onCompleting: (String) -> Unit): Opened {
        heldExactly(folder)
        // The folder checked, passed through to the key wrap and the begin: never resolved again by its id.
        return vault.uploadStreamed(stream, name, mime, folder.id, copy, attributes, onBegun = onBegun, onCompleting = onCompleting, held = folder)
    }

    /* A row as the server serves it now, opened afresh (through the family's ledger in a family folder). */
    private fun openServed(node: NodeView): Opened =
        if (vault.isFamilyWorkspace(node.workspaceId)) vault.openListed(node) else vault.open(node, replace = true)

    override fun isThere(id: String, workspaceId: String): Boolean {
        // Only while this session lasts: a sign-out stops the look, unsettled.
        sessionCheck()
        return try {
            vault.api.children(id, workspaceId, null)
            true
        } catch (_: NotFound) {
            false
        } catch (error: ApiError) {
            // In the Trash: there.
            if (error.status == 409 && error.code == "trashed") true else throw error
        }
    }

    override fun fresh(file: Opened, folder: Opened): Opened? {
        var after: String? = null
        do {
            val page = vault.api.children(folder.id, folder.node.workspaceId, after)
            page.children.firstOrNull { it.id == file.id }?.let { return openServed(it) }
            after = page.nextCursor
        } while (after != null)
        return null
    }

    /*
     * The text editor's target (TextEditing.kt): the file's folder and the file as the server lists them now, in the file's
     * own workspace (never the own drive's row of the same id); the file null when it is no longer in its folder.
     */
    /* `file` (by id) as listed in `destination` (its own folder when none is given) and that folder, both as opened. */
    fun editTarget(file: Opened, destination: TextEditing.Destination? = TextEditing.Destination.of(file)): Pair<Opened, Opened?> {
        val at = destination ?: throw NotFound("This file isn’t in a folder.")
        var after: String? = null
        var folder: Opened? = null
        var found: Opened? = null
        do {
            val page = vault.api.children(at.parentId, at.workspaceId, after)
            // Held to the editor's folder and workspace (TextEditing.target): a listing answering for another is refused.
            val (folderRow, row) = TextEditing.target(page.folder, page.children, file, at)
            if (folder == null) {
                // The chain above first, so the folder opens under its parent's key as served now.
                for (above in page.ancestors) runCatching { openServed(above) }
                folder = TextEditing.held(openServed(folderRow), null, file, at).first
            }
            // Checked again as opened: opening may hand back a newer row this process holds (moved since), never the listing's.
            // In full, for the session it begins: a copy is signed as this row even once the file is at another version.
            row?.let { found = TextEditing.held(folder!!, openServed(it), file, at).second?.let { item -> vault.inFull(item) } }
            after = if (found == null) page.nextCursor else null
        } while (after != null)
        return folder!! to found
    }

    /*
     * The same for a save, null when the server itself says that folder isn't there for this person: their share ended, or it is
     * gone or in the Trash. A failure that isn't its own answer throws. A family's folder that isn't there never answers null, as
     * the family may have let them go, and what was written there isn't carried out of it; one in the Trash still knows them.
     */
    fun editTargetIfThere(file: Opened, destination: TextEditing.Destination?): Pair<Opened, Opened?>? = try {
        editTarget(file, destination)
    } catch (gone: NotFound) {
        if (!gone.said || vault.isFamilyWorkspace(file.node.workspaceId)) throw gone
        null
    } catch (trashed: ApiError) {
        if (trashed.status != 409 || trashed.code != "trashed") throw trashed
        null
    }

    /* The top of the person's own files, as the server lists it now: where an edited file goes once its share ended. */
    fun myFiles(): Opened {
        val own = vault.ownWorkspaceId ?: throw Unreachable()
        val root = vault.rootId
        val folder = vault.api.children(root, own, null).folder
        if (folder.id != root || !folder.workspaceId.equals(own, ignoreCase = true)) throw TextEditing.WrongFolder()
        return openServed(folder)
    }

    /* What a copy of `file` is signed with: its records' verdicts as a copy takes them, so an Unverified file's copy stays so. */
    /*
     * What a copy of `file` (the row the text was read from) is signed with, its records checked now against the trust and
     * members as they are at the copy; with `named`'s records too when the copy takes its name and type from that row (a
     * save adopted since, perhaps renamed): the copy is signed as the weakest of them (signing).
     */
    /*
     * `contentKnown` false: the text came from a version other than `file`'s (a draft restored from an earlier one), which
     * can't be checked now: the copy's content is re-sealed, never vouched for.
     */
    fun copySources(file: Opened, named: Opened? = null, contentKnown: Boolean = true): SaveSources =
        SaveSources.From(listOfNotNull(file, named?.takeIf { it.node != file.node }).mapIndexed { at, row ->
            SaveSource.of(vault.copyPrior(row), row.metadata.attributes).let { if (at == 0 && !contentKnown) it.contentUnknown() else it }
        })

    override fun refreshFolder(folder: Opened): Opened {
        resync(folder.node.workspaceId)
        val listing = vault.api.children(folder.id, folder.node.workspaceId, null)
        // The chain above first, so the folder opens under its parent's key as served now.
        for (above in listing.ancestors) runCatching { openServed(above) }
        return openServed(listing.folder)
    }

    /*
     * A family folder's family synced again, as iOS's recheck does before a retry: its member list and keys as the server
     * holds them now, so a key change another member made reaches this phone's ledger before the folder is opened through
     * it. Best effort: a sync that gets no answer leaves the ledger as it was, and the open then says whether to wait more.
     * Through the family sync that syncs through this vault (familyJudge): a vault that syncs no family writes into none.
     */
    private fun resync(workspaceId: String) {
        if (!vault.isFamilyWorkspace(workspaceId)) return
        val groupId = vault.familyOf(workspaceId) ?: return
        val sync = vault.familyJudge ?: return
        SaveRuns.orUnknown {
            sync.list().firstOrNull { it.id.equals(groupId, ignoreCase = true) }?.let { sync.sync(it) }
        }
    }

    /*
     * An upload still finishing is asked about again for about ten seconds, then UNKNOWN, never finished: the server publishes
     * its node only once the store has completed it, so it may land yet, and the row naming it stays for the next open.
     */
    override fun abortUpload(uploadId: String, workspaceId: String): SaveAbortFate = abortUpload(uploadId, workspaceId, 2_000L)

    internal fun abortUpload(uploadId: String, workspaceId: String, pauseMs: Long): SaveAbortFate {
        repeat(5) { asked ->
            if (!stillOn()) return SaveAbortFate.UNKNOWN
            val fate = vault.api.abortUploadFate(uploadId, workspaceId, sessionCheck)
            if (fate != SaveAbortFate.FINISHING) return fate.also { vault.owedPhotos.aborted(uploadId, it) }
            if (asked < 4) Thread.sleep(pauseMs)
        }
        return SaveAbortFate.UNKNOWN
    }

    /*
     * A write like any other (apps/android/docs/families.md, Writes in family folders): in its own `writing` scope, deciding at its entry
     * whether it writes as a family's (familyTarget), so the final gate lets a family folder's clean-up through, and refuses
     * it (the clean-up left for later) while the folder may not be written.
     */
    override fun trash(ids: List<String>, workspaceId: String, told: (String, String) -> Unit): Map<String, SaveItemFate> = writing {
        vault.familyTarget(workspaceId)
        trashNow(ids, workspaceId, told)
    }

    private fun trashNow(ids: List<String>, workspaceId: String, told: (String, String) -> Unit): Map<String, SaveItemFate> {
        val fates = HashMap<String, SaveItemFate>()
        for (batch in ids.chunked(MAX_TRASH_BATCH)) {
            // Signed out since: the rest unsent, left for a later clean-up.
            if (!stillOn()) { batch.forEach { fates[it] = SaveItemFate.REFUSED }; continue }
            val answers = try {
                vault.api.trashBatch(workspaceId, batch, sessionCheck)
            } catch (unsupported: BatchUnsupported) {
                // A server without the batch route: one request an item, the session asked before each (as the Trash
                // screen falls back), still inside this write's family gate.
                for (id in batch) fates[id] = trashOne(id, workspaceId)
                // Every item not found (404s, one by one): a folder whose creation got no answer and isn't made yet, or the
                // space out of reach, and nothing here tells which. Neither lost access nor gone: refused, so the row and every
                // id in it stay for another try (a stale row offered again is better than losing the only record).
                if (batch.all { fates[it] == SaveItemFate.GONE }) batch.forEach { fates[it] = SaveItemFate.REFUSED }
                continue
            } catch (error: Exception) {
                // A family manager's pause is not lost access: kept for after the hold.
                if (error is ApiError && error.held) { batch.forEach { fates[it] = SaveItemFate.HELD }; continue }
                if (error is NotFound || (error is ApiError && error.status == 403)) { batch.forEach { fates[it] = SaveItemFate.DENIED }; continue }
                throw error
            }
            for (answer in answers) fates[answer.id] = when (answer) {
                is Trashed -> SaveItemFate.DONE.also { if (answer.trashedAt.isNotEmpty()) told(answer.id, answer.trashedAt) }
                is Covered -> SaveItemFate.DONE
                is BatchRefusal -> when (answer.reason) {
                    "trashed" -> SaveItemFate.DONE
                    "not-found" -> SaveItemFate.GONE
                    else -> SaveItemFate.REFUSED
                }
                else -> SaveItemFate.REFUSED
            }
        }
        return fates
    }

    /* One item to the Trash on a server without the batch route; no answer throws, as a batch's does. */
    private fun trashOne(id: String, workspaceId: String): SaveItemFate {
        if (!stillOn()) return SaveItemFate.REFUSED
        return try {
            sessionCheck()
            vault.api.trash(id, workspaceId)
            SaveItemFate.DONE
        } catch (gone: NotFound) {
            SaveItemFate.GONE
        } catch (error: ApiError) {
            when {
                error.status == 409 && error.code == "trashed" -> SaveItemFate.DONE
                error.held -> SaveItemFate.HELD
                error.status == 403 -> SaveItemFate.DENIED
                error.status == 0 || error.status >= 500 -> throw error
                else -> SaveItemFate.REFUSED
            }
        }
    }

    /* As trash: a write in its own scope, through the family's gate. */
    override fun purge(ids: List<String>, made: Map<String, MadeAndTrashed>, workspaceId: String): Map<String, SaveItemFate> = writing {
        vault.familyTarget(workspaceId)
        purgeMade(ids, made, workspaceId)
    }

    /*
     * Each only while it is still what was made of it, decided by the server as it deletes it (packages/drive/src/api.ts,
     * purge-batch). What a request had no time for (`busy`) is sent again while that gets further. A server from before this
     * refuses the request rather than delete without looking, so all of it is UNCHECKED and stays in the Trash.
     */
    private fun purgeMade(ids: List<String>, made: Map<String, MadeAndTrashed>, workspaceId: String): Map<String, SaveItemFate> {
        val fates = HashMap<String, SaveItemFate>()
        for (batch in ids.chunked(MAX_TRASH_BATCH)) {
            var waiting = batch
            while (waiting.isNotEmpty()) {
                waiting.forEach { fates[it] = SaveItemFate.REFUSED }
                if (!stillOn()) break
                val answers = try {
                    vault.api.purgeMade(workspaceId, made.filterKeys { it in waiting }, sessionCheck)
                } catch (error: Exception) {
                    val fate = when {
                        error is BatchUnsupported -> SaveItemFate.UNCHECKED
                        error is ApiError && error.held -> SaveItemFate.HELD
                        error is NotFound || (error is ApiError && error.status == 403) -> SaveItemFate.DENIED
                        // Files sent through a link wait in it, more than this run made: in the Trash for good too.
                        error is ApiError && error.code == FilesWaiting.CODE -> SaveItemFate.CHANGED
                        else -> throw error
                    }
                    waiting.forEach { fates[it] = fate }
                    break
                }
                for (answer in answers) fates[answer.id] = when {
                    answer is Purged -> SaveItemFate.DONE
                    // Not theirs alone to delete either (`forbidden`): in the Trash for good, and asking again wouldn't change it.
                    answer is BatchRefusal && (answer.reason == "changed" || answer.reason == "forbidden") -> SaveItemFate.CHANGED
                    answer is BatchRefusal && answer.reason == "not-trashed" -> SaveItemFate.PUT_BACK
                    answer is BatchRefusal && answer.reason == "not-found" -> SaveItemFate.GONE
                    else -> SaveItemFate.REFUSED
                }
                val busy = answers.filter { it is BatchRefusal && it.reason == "busy" }.map { it.id }
                waiting = if (busy.size < waiting.size) busy else emptyList()
            }
        }
        return fates
    }

    /*
     * True for a member (the own Drive, a family folder); false only for one confirmed not to be (a share this account
     * edits, as the server lists it); null when it isn't known (no answer, or a family folder whose family this device hasn't
     * synced yet), so a clean-up keeps its row rather than retire it after only a trash.
     */
    override fun mayPurge(workspaceId: String): Boolean? {
        if (vault.isFamilyWorkspace(workspaceId)) return true
        val own = SaveRuns.orUnknown { vault.workspaceId } ?: return null
        if (workspaceId.equals(own, ignoreCase = true)) return true
        val shares = SaveRuns.orUnknown { vault.api.sharedWithMe() } ?: return null
        return if (shares.any { it.workspaceId.equals(workspaceId, ignoreCase = true) }) false else null
    }

    companion object {
        const val MAX_TRASH_BATCH = 200
    }
}
