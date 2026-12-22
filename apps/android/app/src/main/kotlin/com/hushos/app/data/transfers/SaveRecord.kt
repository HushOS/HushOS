package com.hushos.app.data.transfers

import org.json.JSONObject
import java.io.File
import java.io.IOException

/*
 * What one upload has settled about itself, kept on disk beside its contents: the version of the file it goes over
 * (`replaces`), and since when it has waited out a key change (`keyChangeSince`: what its row says, and when it gives up).
 *
 * The version is the one the person chose, else the one the upload's first look found, written before anything is sent and
 * never changed after: a failure, a Retry, a new process or a lost answer all go over that one and no newer. Beside the
 * contents, it lives exactly as long as they do, and goes with them once the upload lands or is dropped, and at sign-out.
 * The wait ends with a failure (`waitEnded`): a Retry has its half hour afresh.
 *
 * One run at a time writes it (JobLocks); the transfers panel only reads.
 */
class SaveRecord(private val file: File, replaces: String? = null) {
    var replaces: String? = null
        private set
    var keyChangeSince: Long? = null
        private set

    init {
        // One that is there and can't be read fails the upload: never taken for one that has no version yet.
        if (file.isFile) JSONObject(file.readText()).let {
            this.replaces = it.opt("replaces") as? String
            keyChangeSince = (it.opt("keyChangeSince") as? Number)?.toLong()
        }
        this.replaces = this.replaces ?: replaces
    }

    fun goesOver(version: String) {
        check(replaces == null || replaces == version) { "This save goes over another version." }
        write(version, keyChangeSince)
    }

    fun waitsSince(at: Long) = write(replaces, at)

    fun waitEnded() { if (keyChangeSince != null) write(replaces, null) }

    /* Whole or not at all, and synced. Never makes the folder: once that is gone, so is the upload. */
    private fun write(version: String?, since: Long?) {
        val incoming = File(file.parentFile, "${file.name}.next")
        java.io.FileOutputStream(incoming).use { out ->
            out.write(JSONObject().put("replaces", version ?: JSONObject.NULL).put("keyChangeSince", since ?: JSONObject.NULL).toString().toByteArray())
            out.fd.sync()
        }
        if (!incoming.renameTo(file)) throw IOException("The upload’s record couldn’t be kept.")
        replaces = version
        keyChangeSince = since
    }

    companion object {
        const val NAME = "save.json"

        /* An upload's from the app: in its folder of the queue, beside `contents`. */
        fun beside(contents: File, replaces: String? = null) = SaveRecord(File(contents.parentFile, NAME), replaces)

        /* The record of the upload whose contents a job names (`contents`), its own folder's or a file's slot's (WriteBacks). */
        fun of(contents: File): SaveRecord =
            if (WriteBacks.isSlot(contents.parentFile?.name.orEmpty())) WriteBacks.recordOf(contents) else beside(contents)
    }
}
