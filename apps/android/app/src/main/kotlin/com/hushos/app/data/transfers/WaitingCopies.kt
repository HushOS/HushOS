package com.hushos.app.data.transfers

import com.hushos.app.data.TransferQueue
import java.io.File
import java.io.InputStream
import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.util.concurrent.ConcurrentHashMap
import org.json.JSONObject

/*
 * A queued upload's own folder in the queue (queue/<id>): the copy, and beside it a note of where it goes. The note is
 * written first and the copy moved in last, so a copy found there without a job (the phone died before WorkManager had it)
 * can be given one, and is never dropped without a word (TransferQueue.sweep). A picked file's is written before any of the
 * pick is copied (TransferQueue.expect): one found without its copy never came in. The folder's name is the key its
 * reservations are kept under (Reservations), whichever job sends it. A file's slot of saves is WriteBacks' instead.
 *
 * Nothing goes before what stands for it is on the disk, and whatever the disk refused is said to whoever asked: `write` and
 * `moveIn` throw and leave the caller its file, `note` throws for one it can't read, and `drop` answers whether the copy is
 * really done with, so its row or its landing goes only then.
 */
object WaitingCopies {
    const val COPY = "content"
    const val NOTE = "upload.json"
    /* A note's size before its file is copied: no copy is ever that long. */
    const val UNCOPIED = -1L
    /* A folder that is done with, by its name: whatever is left of it is deleted, and never sent. */
    private const val DONE = "done-"

    /*
     * `account`: the queueing account's tag (TransferQueue.accountTag). `size`: the copy's, so one cut short is known. `folder`:
     * null where nobody knows it. `instead`: the jobs of the failed upload this one was made from (TransferQueue.ofItsOwn).
     * `share`: the drive `folder` is in where that is somebody else's: only the open app sends it (TransferQueue.hold).
     */
    data class Note(
        val account: String?, val name: String, val size: Long, val mime: String?, val folder: String?, val replacing: String?, val family: TransferQueue.Family?,
        val instead: Set<String> = emptySet(), val share: String? = null,
    )

    /*
     * The folders this process has a job for, or is making one for: a look at WorkManager's list from before doesn't show it.
     * And the photos and scans it still holds (TransferQueue.taken).
     */
    private val claimed: MutableSet<String> = ConcurrentHashMap.newKeySet()

    /* True for the first to ask: the folder is theirs to queue. */
    fun claim(dir: File): Boolean = claimed.add(dir.path)

    fun release(dir: File) { claimed.remove(dir.path) }

    /* Tests: another process finds the same disk. */
    internal fun forgetClaims() = claimed.clear()

    /* Whole or not at all, and synced; or not yet (`synced`), for `sync` to do after many. */
    fun write(dir: File, note: Note, synced: Boolean = true) {
        val next = File(dir, "$NOTE.next")
        java.io.FileOutputStream(next).use { out ->
            out.write(JSONObject().put("account", note.account).put("name", note.name).put("size", note.size).put("mime", note.mime).put("folder", note.folder)
                .put("replacing", note.replacing).put("family", note.family?.groupId).put("familyWorkspace", note.family?.workspaceId)
                .put("instead", org.json.JSONArray(note.instead)).put("share", note.share).toString().toByteArray())
            if (synced) out.fd.sync()
        }
        if (!next.renameTo(File(dir, NOTE))) throw java.io.IOException("The upload’s note couldn’t be kept.")
    }

    /* What `write` left for later. One the disk won't sync is on its way there all the same. */
    fun sync(dir: File) { runCatching { java.io.FileInputStream(File(dir, NOTE)).use { it.fd.sync() } } }

    /* Null where there is none (queued by a version before this one), or it says nothing. Throws while it can't be read. */
    fun note(dir: File): Note? = try {
        val said = JSONObject(String(Files.readAllBytes(File(dir, NOTE).toPath())))
        val text = { key: String -> if (said.isNull(key)) null else said.getString(key) }
        val group = text("family")
        Note(text("account"), said.getString("name"), said.getLong("size"), text("mime"), text("folder"), text("replacing"),
            if (group == null) null else TransferQueue.Family(group, said.getString("familyWorkspace")),
            said.optJSONArray("instead")?.let { ids -> (0 until ids.length()).mapTo(HashSet()) { ids.getString(it) } }.orEmpty(), text("share"))
    } catch (_: NoSuchFileException) {
        null
    } catch (_: org.json.JSONException) {
        null
    }

    /* The copy's length, null where there is none. Throws while the disk doesn't say. */
    fun copied(dir: File): Long? = try { Files.size(File(dir, COPY).toPath()) } catch (_: NoSuchFileException) { null }

    /* Moves `staged` in, whole or not at all: refused, it is where it was. */
    fun moveIn(staged: File, dir: File): File {
        val copy = File(dir, COPY)
        if (staged.renameTo(copy)) return copy
        val next = File(dir, "$COPY.next")
        try {
            staged.inputStream().use { copyOut(it, next) }
            if (!next.renameTo(copy)) throw java.io.IOException("The upload’s copy couldn’t be kept.")
        } catch (error: Exception) {
            next.delete()
            throw error
        }
        letGo(staged)
        return copy
    }

    /* A file that is in the queue now, gone from where it was: emptied at least, so nothing takes it for one that isn't. */
    fun letGo(file: File) {
        if (!file.delete()) runCatching { java.io.FileOutputStream(file).close() }
    }

    /* Written and on the disk when it returns, so a phone that loses power later has the bytes the note counts. */
    fun copyOut(input: InputStream, target: File) = java.io.FileOutputStream(target).use { out ->
        input.copyTo(out, 1 shl 16)
        out.fd.sync()
    }

    /*
     * Its upload landed, was cancelled or dismissed: the folder goes. Named so first, in one step, so a phone that dies
     * before it is empty never sends it. False while the disk lets go of neither the name nor the copy: it would be sent
     * again, so what says it is over (its row, its landing) stays, and the next look tries again.
     */
    fun drop(dir: File): Boolean {
        val done = retire(dir)
        (done ?: dir).deleteRecursively()
        release(dir)
        return done != null || (Files.notExists(File(dir, COPY).toPath()) && Files.notExists(File(dir, NOTE).toPath()))
    }

    /* The step alone: where the folder is from now on, null when it couldn't be named so. */
    fun retire(dir: File): File? = File(dir.parentFile, DONE + dir.name).takeIf(dir::renameTo)

    fun isDone(dir: File) = dir.name.startsWith(DONE)
}
