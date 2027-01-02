package com.hushos.app.data.drive

import com.hushos.app.data.families.FamilyRecords
import com.hushos.core.LinksRead
import java.io.File

/* A family folder's document with its links for adding files (docs/editable-links-design.md 19). */
internal const val ADD_LINKS_KIND = "add-links"

/*
 * The highest version of each family folder's list of links that this phone has read (the web's links-seen.ts): only ever
 * raised, and only by a list that opened, so the server can't hand out an older one for the present one. Among the family
 * records (`<user>_<workspace>.links-seen`), so every wipe of the account takes it, and nothing is written once the session
 * ended. Raised by what the core read (`linksReadHere`) after every call that may have read a list, one that failed too.
 */
class LinksSeen(private val folder: File, private val generation: Long = FamilyRecords.generation(), private val open: () -> Boolean = { true }) {
    private fun file(userId: String, workspaceId: String): File? {
        val (user, ws) = userId.lowercase() to workspaceId.lowercase()
        return if (FamilyRecords.valid(user) && FamilyRecords.valid(ws)) File(folder, "${user}_$ws.links-seen") else null
    }

    /* 0 before the first, and where it can't be read: the core's own count holds for as long as it is unlocked. */
    fun read(userId: String, workspaceId: String): ULong = synchronized(FamilyCopies.LOCK) {
        file(userId, workspaceId)?.let { runCatching { kept(it) }.getOrNull() } ?: 0uL
    }

    private fun kept(file: File): ULong = if (file.exists()) file.readText().trim().toULongOrNull() ?: 0uL else 0uL

    /* What can't be read or written now stays as it is, for another time: never a reason to stop what read the list. */
    fun raise(userId: String, read: List<LinksRead>) = synchronized(FamilyCopies.LOCK) {
        for ((workspaceId, version) in read) {
            val target = file(userId, workspaceId) ?: continue
            if (!FamilyRecords.sameSince(generation) || !open()) continue
            runCatching {
                if (version <= kept(target)) return@runCatching
                folder.mkdirs()
                val next = File(target.path + ".next")
                next.writeText(version.toString())
                if (!next.renameTo(target)) throw java.io.IOException("not moved")
            }.onFailure { android.util.Log.w("HushOSFamily", "links seen: ${it.javaClass.simpleName}") }
        }
    }

    companion object {
        fun of(context: android.content.Context, open: () -> Boolean = { true }) = LinksSeen(File(context.noBackupFilesDir, FamilyRecords.FOLDER), open = open)
    }
}
