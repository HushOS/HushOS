package com.hushos.app.data.transfers

import com.hushos.app.data.TransferQueue
import java.io.File
import java.io.InputStream
import java.util.concurrent.ConcurrentHashMap
import org.json.JSONObject

/*
 * A queued upload's own folder in the queue (queue/<id>): the copy, and beside it a note of where it goes. The note is
 * written first and the copy moved in last, so a copy found there without a job (the phone died before WorkManager had it)
 * can be given one, and is never dropped without a word (TransferQueue.sweep). A picked file's is written before any of the
 * pick is copied (TransferQueue.expect): one found without its copy never came in. The folder's name is the key its
 * reservations are kept under (Reservations), whichever job sends it. A file's slot of saves is WriteBacks' instead.
 */
object WaitingCopies {
    const val COPY = "content"
    const val NOTE = "upload.json"
    /* A note's size before its file is copied: no copy is ever that long. */
    const val UNCOPIED = -1L
    /* A folder that is done with, by its name: whatever is left of it is deleted, and never sent. */
    private const val DONE = "done-"

    /* `account`: the queueing account's tag (TransferQueue.accountTag). `size`: the copy's, so one cut short is known. */
    data class Note(
        val account: String?, val name: String, val size: Long, val mime: String?, val folder: String, val replacing: String?, val family: TransferQueue.Family?,
    )

    /* The folders this process has a job for, or is making one for: a look at WorkManager's list from before doesn't show it. */
    private val claimed: MutableSet<String> = ConcurrentHashMap.newKeySet()

    /* True for the first to ask: the folder is theirs to queue. */
    fun claim(dir: File): Boolean = claimed.add(dir.path)

    fun release(dir: File) { claimed.remove(dir.path) }

    /* Tests: another process finds the same disk. */
    internal fun forgetClaims() = claimed.clear()

    /* Whole or not at all, and synced. */
    fun write(dir: File, note: Note) {
        val next = File(dir, "$NOTE.next")
        java.io.FileOutputStream(next).use { out ->
            out.write(JSONObject().put("account", note.account).put("name", note.name).put("size", note.size).put("mime", note.mime).put("folder", note.folder)
                .put("replacing", note.replacing).put("family", note.family?.groupId).put("familyWorkspace", note.family?.workspaceId).toString().toByteArray())
            out.fd.sync()
        }
        if (!next.renameTo(File(dir, NOTE))) throw java.io.IOException("The upload’s note couldn’t be kept.")
    }

    /* Null where there is none (queued by a version before this one), or it can't be read. */
    fun note(dir: File): Note? = runCatching {
        val said = JSONObject(File(dir, NOTE).readText())
        val text = { key: String -> if (said.isNull(key)) null else said.getString(key) }
        val group = text("family")
        Note(text("account"), said.getString("name"), said.getLong("size"), text("mime"), said.getString("folder"), text("replacing"),
            if (group == null) null else TransferQueue.Family(group, said.getString("familyWorkspace")))
    }.getOrNull()

    /* Moves `staged` in, whole or not at all. */
    fun moveIn(staged: File, dir: File): File {
        val copy = File(dir, COPY)
        if (staged.renameTo(copy)) return copy
        val next = File(dir, "$COPY.next")
        staged.inputStream().use { copyOut(it, next) }
        if (!next.renameTo(copy)) throw java.io.IOException("The upload’s copy couldn’t be kept.")
        staged.delete()
        return copy
    }

    /* Written and on the disk when it returns, so a phone that loses power later has the bytes the note counts. */
    fun copyOut(input: InputStream, target: File) = java.io.FileOutputStream(target).use { out ->
        input.copyTo(out, 1 shl 16)
        out.fd.sync()
    }

    /*
     * Its upload landed, was cancelled or dismissed: the folder goes. Named so first, in one step, so a phone that dies
     * before it is empty never sends it.
     */
    fun drop(dir: File) { retire(dir).deleteRecursively() }

    /* The step alone: where the folder is from now on. */
    fun retire(dir: File): File {
        val done = File(dir.parentFile, DONE + dir.name)
        return if (dir.renameTo(done)) done else dir
    }

    fun isDone(dir: File) = dir.name.startsWith(DONE)
}
