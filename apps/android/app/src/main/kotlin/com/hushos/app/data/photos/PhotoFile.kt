package com.hushos.app.data.photos

import java.io.File
import java.io.FileNotFoundException

/*
 * The index as this phone keeps it between two starts, one file for each space in `noBackupFilesDir`, sealed by the core under
 * the account key, and deleted on every wipe of the account (AccountStore). Whether it is there is one answer, and that it
 * couldn't be read just now another: the first begins an empty index, the second is tried again.
 */
internal class PhotoFile(private val folder: File, space: String) {
    private val file = File(folder, space.lowercase())
    /* As it was when this was made: letting go of the folder moves it, and nothing is written behind that. */
    private val stands = lives(folder)

    fun read(): ByteArray? = synchronized(LOCK) {
        try {
            file.readBytes()
        } catch (error: FileNotFoundException) {
            // Also what a file that may not be read says.
            if (file.exists()) throw error else null
        }
    }

    /*
     * Beside the old one and then in its place: a stopped app leaves a whole one. False where the disk refused, or where the
     * folder was let go of since this was made.
     */
    fun keep(sealed: ByteArray): Boolean = synchronized(LOCK) {
        if (stands != lives(folder)) return false
        val beside = File(folder, "${file.name}.partial")
        try {
            folder.mkdirs()
            beside.writeBytes(sealed)
            beside.renameTo(file)
        } catch (_: java.io.IOException) {
            false
        } finally {
            beside.delete()
        }
    }

    companion object {
        const val DIR = "photo-index"
        private val LOCK = Any()
        private val LIVES = HashMap<String, Int>()

        /* How often this process let go of the folder. */
        fun lives(folder: File): Int = synchronized(LOCK) { LIVES[folder.absolutePath] ?: 0 }

        /* The account leaves the phone (AccountStore), its drive is refused, or Photos is switched off. Whether it is gone. */
        fun letGo(folder: File): Boolean = synchronized(LOCK) {
            LIVES[folder.absolutePath] = lives(folder) + 1
            folder.deleteRecursively()
        }
    }
}
