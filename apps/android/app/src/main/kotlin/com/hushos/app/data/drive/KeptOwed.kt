package com.hushos.app.data.drive

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.Files
import java.nio.file.LinkOption

/*
 * What an account that left had kept here, until all of it is known to be gone (the iPhone's KeptOwed, the same rule). The mark is
 * on the disk before the first of it is deleted and goes after the last, so a disk that won't let some of it go holds up nobody's
 * sign-in and shows nobody any of it: while the mark stands nothing kept is listed, found, opened or begun, whoever is signed in.
 * All that is there under it is therefore the last account's, and may be deleted whenever it is tried again (Offline.dropOwed).
 * Whatever puts something there looks at the mark under the lock it is deleted under (FamilyCopies.LOCK).
 *
 * `files`: filesDir. `dropLists`: the lists in clear that preferences hold, and whether they are gone from the disk.
 */
internal class KeptOwed(private val files: File, private val dropLists: () -> Boolean = { true }) {
    companion object {
        /* Not among the account's files (AccountStore.ACCOUNT_FILES): it outlives the wipe it is for. */
        const val NAME = "kept-owed"

        /* One that can't be told stands. */
        fun stands(files: File): Boolean = !isGone(File(files, NAME))

        /* Not there. A disk that doesn't answer hasn't said so. */
        fun isGone(file: File): Boolean = Files.notExists(file.toPath(), LinkOption.NOFOLLOW_LINKS)

        /* A file or a folder with all that is in it, whatever of it won't go. Whether it is known to be gone. */
        fun delete(file: File): Boolean { file.deleteRecursively(); return isGone(file) }

        /* Tests: called when it is known that something is owed, before the first of it goes. */
        @Volatile internal var looked: (() -> Unit)? = null
    }

    private val mark = File(files, NAME)

    /*
     * The account leaves. Whether nothing of what it kept can show any more: it is gone, or the mark stands for what isn't.
     * False, and nothing deleted, on a disk that won't take the mark.
     */
    fun leave(): Boolean {
        try {
            files.mkdirs()
            FileOutputStream(mark).use { it.fd.sync() }
        } catch (_: IOException) { return false }
        clear()
        return true
    }

    /*
     * Whatever of it can go does, and the mark once nothing is left. Only where the mark is seen: one that can't be told keeps
     * everything closed (`stands`), and says nothing of whose it is.
     */
    fun clear() {
        if (!Files.exists(mark.toPath(), LinkOption.NOFOLLOW_LINKS)) return
        looked?.invoke()
        val gone = listOf("offline", KeptStore.DIR).map { delete(File(files, it)) } + dropLists()
        if (gone.all { it }) mark.delete()
    }
}
