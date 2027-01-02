package com.hushos.app.data.families

import android.content.Context
import com.hushos.app.data.drive.FamilyCopies
import com.hushos.app.data.drive.Refused
import com.hushos.core.KeptArea
import com.hushos.core.StoredFamily
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/*
 * What this phone keeps of each family it checked (iOS's FamilyRecords.swift, the web's `chains` store): the device record
 * the core sealed after an accepted member list (the chain cache and this device's own pin, under a key from the account
 * root, bound to the account and the family), and beside it only hints in the clear: the roster version the next fetch
 * continues from (a wrong one only makes the core fetch from version 1) and the family folders a wipe forgets. The joins
 * record, sealed by the core, sits beside it only between a first-use join's two steps.
 *
 * In `noBackupFilesDir/groups/`, one file per account and family, deleted on every wipe of the account (AccountStore).
 * The app and the DocumentsProvider share the process, so one lock serialises every write: records reach disk in commit
 * order, and a record never replaces one at a later roster version (an acceptance that finished late would otherwise put
 * back a record the next sync accepts a rollback from).
 */
class FamilyRecords(private val folder: File, private val generation: Long = GENERATION, private val open: () -> Boolean = { true }) {
    data class Row(val envelope: String, val rosterVersion: ULong, val areas: List<String>)

    class Unsaved : Refused("Nothing was changed", "This device couldn’t save its check of the family. Try again.")

    private fun file(userId: String, groupId: String, suffix: String): File? {
        if (!valid(userId.lowercase()) || !valid(groupId)) return null
        return File(folder, "${userId.lowercase()}_$groupId.$suffix")
    }

    /* The same store, writing and deleting only while `open` holds (its vault's session lasts), checked under the lock. */
    fun whileOpen(open: () -> Boolean) = FamilyRecords(folder, generation) { this.open() && open() }

    fun read(userId: String, groupId: String): Row? {
        val file = file(userId, groupId, "json") ?: return null
        return runCatching { file.readText() }.getOrNull()?.let(::rowIn)
    }

    private fun rowIn(text: String): Row? = runCatching {
        val json = JSONObject(text)
        val areas = json.getJSONArray("areas")
        Row(json.getString("envelope"), json.getLong("rosterVersion").toULong(), (0 until areas.length()).map { areas.getString(it) })
    }.getOrNull()

    /*
     * Writes `row` unless a record at a later roster version is stored, comparing under the lock. False when it kept the
     * later one; throws when the write failed, since a record that may not be on disk must not be followed by a pin. Never over an
     * end that isn't finished, nor against `standing`: both are asked first, under the lock a wipe's delete takes too, and Ended is thrown.
     * A note that says nothing goes then: the server said they are in the family.
     */
    fun put(userId: String, groupId: String, row: Row, standing: () -> Boolean = { true }): Boolean = synchronized(LOCK) {
        val file = file(userId, groupId, "json") ?: throw Unsaved()
        sameSession()
        if (readEnd(userId, groupId) != null || !standing()) throw Ended()
        read(userId, groupId)?.let { stored -> if (stored.rosterVersion > row.rosterVersion) return false }
        write(file, JSONObject().put("envelope", row.envelope).put("rosterVersion", row.rosterVersion.toLong()).put("areas", JSONArray(row.areas)).toString())
        file(userId, groupId, "end")?.delete()
        true
    }

    fun delete(userId: String, groupId: String) = synchronized(LOCK) {
        // A session that ended (its vault closed, or a wipe since) deletes nothing: the record there may be the next one's.
        if (open() && GENERATION == generation) file(userId, groupId, "json")?.delete()
        Unit
    }

    /* The joins record (docs/optional-verification.md 3.3): kept between a first-use join's acceptance and its commit. */
    fun readJoins(userId: String, groupId: String): String? = file(userId, groupId, "joins")?.let { runCatching { it.readText() }.getOrNull() }?.ifEmpty { null }

    fun putJoins(userId: String, groupId: String, record: String) = synchronized(LOCK) {
        sameSession()
        write(file(userId, groupId, "joins") ?: throw Unsaved(), record)
    }

    /*
     * Under the lock a wipe takes too: a write of a session a sign-out (or any wipe) ended since this store was made writes
     * nothing, so a sync that resumes after the wipe never puts its record back on the signed-out phone.
     */
    private fun sameSession() { if (GENERATION != generation || !open()) throw Unsaved() }

    fun deleteJoins(userId: String, groupId: String) = synchronized(LOCK) {
        if (open() && GENERATION == generation) file(userId, groupId, "joins")?.delete()
        Unit
    }

    /* The family's end was found while a check asked, or isn't finished: an older answer is not kept. */
    class Ended : Exception()

    /*
     * What the phone can read of a file here, in three answers: what it says, null where there is none, and Unsaved thrown where the
     * phone can't say, which is neither. Nothing is deleted on that, and nothing accepted.
     */
    private fun textOf(userId: String, groupId: String, suffix: String): String? {
        val file = file(userId, groupId, suffix) ?: return null
        if (java.nio.file.Files.notExists(file.toPath())) return null
        return runCatching { file.readText() }.getOrElse { throw Unsaved() }
    }

    /* The folders a note names. Null for one that says nothing: it proves no folder, and no end. */
    private fun foldersIn(note: String): List<String>? = note.split(' ').let { words ->
        words.drop(if (words[0] == ENDED) 1 else 0).takeIf { it.all(::valid) }
    }

    /*
     * The family ended, and what is unsaved in these folders isn't deleted yet (FamilySync.end): noted beside the record. Null when
     * none is noted. Throws when the phone can't say.
     */
    fun readEnd(userId: String, groupId: String): List<String>? = synchronized(LOCK) { textOf(userId, groupId, "end")?.let(::foldersIn) }

    /* As far as the disk takes it. Throws once the session ended. */
    fun putEnd(userId: String, groupId: String, workspaces: Collection<String>): Unit = synchronized(LOCK) {
        sameSession()
        val note = file(userId, groupId, "end") ?: throw Unsaved()
        runCatching { write(note, (listOf(ENDED) + workspaces).joinToString(" ")) }
    }

    /*
     * Whether the family may have ended with what is unsaved of it still here: none of it goes anywhere then. Only to hold something
     * back: it is true where the phone can't say, too, and that deletes nothing.
     */
    fun ending(userId: String, groupId: String): Boolean = runCatching { readEnd(userId, groupId) != null }.getOrDefault(true)

    /* The folders the record and the notes of a family name, each put there once it was proven the family's; `all` where every one of them could be read, `end` where the end's note could. */
    class Named(val folders: Set<String>, val all: Boolean, val end: Boolean)

    fun named(userId: String, groupId: String): Named = synchronized(LOCK) {
        val read = listOf(
            runCatching { textOf(userId, groupId, "json")?.let { rowIn(it)?.areas } },
            runCatching { readAreas(userId, groupId) },
            runCatching { readEnd(userId, groupId) },
        )
        Named(read.flatMap { it.getOrNull().orEmpty() }.map { it.lowercase() }.toSet(), read.all { it.isSuccess }, read.last().isSuccess)
    }

    /* The folders any family kept here names. Null where the phone can't say. */
    fun namedByAny(userId: String): Set<String>? = synchronized(LOCK) {
        if (folder.list() == null && !java.nio.file.Files.notExists(folder.toPath())) return null
        known(userId).map { named(userId, it) }.let { all -> if (all.all { it.all }) all.flatMap { it.folders }.toSet() else null }
    }

    /*
     * The folders of a record that goes while the family doesn't (FamilySync.dropRecord), added to those noted before: a draft knows
     * only its folder, so without them the family's end wouldn't find it. They go with the end.
     */
    fun noteAreas(userId: String, groupId: String, areas: Collection<String>) = synchronized(LOCK) {
        sameSession()
        val all = (readAreas(userId, groupId) + areas.map { it.lowercase() }).distinct()
        if (all.isNotEmpty()) write(file(userId, groupId, "areas") ?: throw Unsaved(), all.joinToString(" "))
    }

    /* Throws where the phone can't say. */
    fun readAreas(userId: String, groupId: String): List<String> = synchronized(LOCK) { textOf(userId, groupId, "areas")?.let(::foldersIn).orEmpty() }

    /* `body` under the lock a sign-out takes, unless the account was wiped since this store was made, or `over` says its session ended. */
    internal fun unlessOver(over: () -> Boolean, body: () -> Unit): Unit = synchronized(LOCK) { if (GENERATION == generation && !over()) body() }

    /* The end is finished (only FamilySync.end says so): nothing remembers it any more. False when a note of it is still there, or the phone can't say. */
    fun deleteEnd(userId: String, groupId: String): Boolean = synchronized(LOCK) {
        val note = file(userId, groupId, "end") ?: return true
        if (GENERATION != generation || !open()) return false
        // The end's own note last: it says there is something left to do.
        file(userId, groupId, "areas")?.let { areas -> areas.delete(); if (!java.nio.file.Files.notExists(areas.toPath())) return false }
        note.delete()
        java.nio.file.Files.notExists(note.toPath())
    }

    /*
     * Where this account stands with the family, kept for the next launch (iOS's FamilyStates.swift, the web's `states`;
     * docs/family-fast-open-design.md 3.1). The core makes every row and says what one means (AreaLedger.changeFamily,
     * familyStanding), so nothing here decides whether a family may show. Null when none is kept. Throws when one is there and
     * the disk didn't give it: that is no answer, and a family removed must not be taken for one never heard of. One that is
     * damaged says nothing may show.
     */
    fun state(userId: String, groupId: String): StoredFamily? {
        val file = file(userId, groupId, "state") ?: return null
        if (!file.exists()) return null
        val text = try { file.readText() } catch (_: java.io.IOException) { throw Unsaved() }
        return try {
            val json = JSONObject(text)
            val folders = json.getJSONArray("folders")
            val keys = json.getJSONArray("keys")
            StoredFamily(
                envelope = if (json.isNull("envelope")) null else json.getString("envelope"),
                folders = (0 until folders.length()).map { folders.getString(it) },
                keys = (0 until keys.length()).map { keys.getJSONObject(it) }.map {
                    val version = it.getLong("keyVersion")
                    if (version < 0) throw org.json.JSONException("no version")
                    KeptArea(it.getString("workspaceId"), version.toULong(), it.getString("envelope"))
                },
            )
        } catch (_: org.json.JSONException) {
            StoredFamily(envelope = null, folders = emptyList(), keys = emptyList())
        }
    }

    /*
     * The row `change` makes of the one stored, read and written under one hold of the lock: null leaves it as it is. Throws
     * when the read or the write failed, and what follows from the change must not be done then.
     */
    fun changeState(userId: String, groupId: String, change: (StoredFamily?) -> StoredFamily?): StoredFamily? = synchronized(LOCK) {
        val file = file(userId, groupId, "state") ?: throw Unsaved()
        sameSession()
        val stored = state(userId, groupId)
        val next = change(stored) ?: return stored
        val keys = JSONArray(next.keys.map { JSONObject().put("workspaceId", it.workspaceId).put("keyVersion", it.keyVersion.toLong()).put("envelope", it.envelope) })
        write(file, JSONObject().put("envelope", next.envelope ?: JSONObject.NULL).put("folders", JSONArray(next.folders)).put("keys", keys).toString())
        next
    }

    /* The last of a family's cleanup: throws when the row is still there, and the cleanup is tried again then. */
    fun deleteState(userId: String, groupId: String): Unit = synchronized(LOCK) {
        val file = file(userId, groupId, "state") ?: return
        sameSession()
        if (file.exists() && !file.delete()) throw Unsaved()
    }

    /* The families this account has a row of on this phone: one whose record is gone and whose cleanup isn't done, too. */
    fun stateGroups(userId: String): List<String> = groups(userId, ".state")

    /* The families this account holds a device record of on this phone, by the files' names. */
    fun groups(userId: String): List<String> = groups(userId, ".json")

    /* And those a note is kept of: an end not finished, or a record that went before its family. */
    internal fun known(userId: String): List<String> = listOf(".json", ".end", ".areas").flatMap { groups(userId, it) }.distinct()

    private fun groups(userId: String, suffix: String): List<String> {
        val prefix = "${userId.lowercase()}_"
        return folder.list().orEmpty().mapNotNull { name ->
            if (!name.startsWith(prefix) || !name.endsWith(suffix)) return@mapNotNull null
            name.removePrefix(prefix).removeSuffix(suffix).takeIf(::valid)
        }
    }

    /* Written beside and moved over, so a crash mid-write never leaves half a record. */
    private fun write(file: File, text: String) {
        try {
            folder.mkdirs()
            val next = File(file.path + ".next")
            next.writeText(text)
            if (!next.renameTo(file)) throw java.io.IOException("not moved")
        } catch (_: Exception) {
            throw Unsaved()
        }
    }

    companion object {
        /* Process-wide, and the same lock family copies are cleaned under (FamilyCopies.LOCK): an ended vault's cleanup and the next one's writes are serialised. */
        private val LOCK get() = FamilyCopies.LOCK
        /* Moved by every wipe, under the lock: a store made before it writes nothing. */
        @Volatile private var GENERATION = 0L
        /* The first word of an end's note: one with no folder known yet says that much. Notes of versions before have none. */
        private const val ENDED = "ended"
        const val FOLDER = "groups"
        private val ID = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

        /* The wipes so far, and whether none came since `at`: for the stores kept beside these, asked under the lock. */
        internal fun generation(): Long = GENERATION
        internal fun sameSince(at: Long): Boolean = GENERATION == at

        /* A lowercase UUID: the only thing a server-given id may be before it names a file or a path. */
        fun valid(id: String): Boolean = ID.matches(id)

        fun of(context: Context, open: () -> Boolean = { true }) = FamilyRecords(File(context.noBackupFilesDir, FOLDER), open = open)

        /* Every wipe of the account: under the lock, so a write holding it finishes first and is deleted. */
        fun deleteAll(noBackup: File): Boolean = synchronized(LOCK) {
            GENERATION++
            File(noBackup, FOLDER).deleteRecursively()
        }
    }
}
