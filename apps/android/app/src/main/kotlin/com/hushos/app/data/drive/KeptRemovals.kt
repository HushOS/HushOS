package com.hushos.app.data.drive

import android.content.Context
import com.hushos.app.data.families.FamilyRecords
import com.hushos.app.data.transfers.Reservations
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.Future

/*
 * What has to leave this phone of a family's kept copies, on disk until it has (offline/removals.json): a family this account
 * is no longer in, or one family folder the family no longer has. Noted before the core forgets the family and before
 * anything is deleted, so a process dying anywhere after that leaves a note the next start finishes, with no network.
 *
 * Each note is the account's (`userId`, beside its other files, which a sign-out deletes whole). While one stands, what it
 * covers is listed nowhere (Offline.entries, Offline.folders) and nothing new of it is recorded (Vault.recordingKept). Its
 * bytes are moved aside (offline/gone/<note>) and its records dropped in one step under FamilyCopies.LOCK, then the bytes
 * deleted outside it; the note goes last, once neither is there.
 *
 * A person leaving a family from this phone notes that too, before the request (`leaving`): whichever vault then hears the
 * server's not-member takes the copies without a notice. Nothing is deleted by that note alone.
 */
internal object KeptRemovals {
    data class Removal(
        val id: String, val userId: String, val groupId: String, val workspaceId: String?, val family: String?,
        /* Whether the person hears of it (Offline.Removed): a removal by someone else, never a folder the family deleted. */
        val tell: Boolean, val leaving: Boolean = false,
        /* Its records are gone and its bytes moved aside: what is kept from the family after this (a rejoin) is none of it. */
        val moved: Boolean = false,
    ) {
        fun covers(groupId: String, workspaceId: String?) = !leaving && !moved && this.groupId.equals(groupId, ignoreCase = true) &&
            (this.workspaceId == null || this.workspaceId.equals(workspaceId, ignoreCase = true))
    }

    private val LOCK get() = FamilyCopies.LOCK
    private fun file(context: Context) = File(Offline.root(context), "removals.json")
    private fun gone(context: Context, id: String) = File(File(Offline.root(context), "gone"), id)

    /* The notes by the file they are kept in: this process is the only one that writes them, so they are read from disk once. */
    @Volatile private var held: Pair<String, List<Removal>>? = null

    fun all(context: Context): List<Removal> {
        val file = file(context)
        held?.let { if (it.first == file.path) return it.second }
        return synchronized(LOCK) {
            held?.let { if (it.first == file.path) return it.second }
            // The last account's (KeptOwed): none of them says anything of this one's.
            if (Offline.isOwed(context)) return@synchronized emptyList<Removal>().also { held = file.path to it }
            Offline.objects(Offline.readText(file)).map { json ->
                fun text(name: String) = if (json.isNull(name)) null else json.optString(name).ifEmpty { null }
                Removal(json.getString("id"), json.getString("user"), json.getString("group"), text("workspace"), text("family"),
                    json.getBoolean("tell"), json.optBoolean("leaving"), json.optBoolean("moved"))
            }.also { held = file.path to it }
        }
    }

    /* Whether it is on disk; a disk that refuses it (a full one) leaves it to this process alone (`note`). */
    private fun write(context: Context, list: List<Removal>): Boolean {
        held = file(context).path to list
        // Nothing of this account's is kept beside what the last one left, so there is nothing yet for a note to outlive the process for.
        if (Offline.isOwed(context)) return true
        return runCatching {
            beforeWrite?.invoke()
            if (list.isEmpty()) { file(context).delete(); return true }
            val array = JSONArray()
            for (r in list) array.put(JSONObject().put("id", r.id).put("user", r.userId).put("group", r.groupId).put("workspace", r.workspaceId ?: JSONObject.NULL)
                .put("family", r.family ?: JSONObject.NULL).put("tell", r.tell).put("leaving", r.leaving).put("moved", r.moved))
            Offline.save(file(context), array)
        }.onFailure { android.util.Log.w("HushOSOffline", "a removal couldn't be noted: ${it.javaClass.name}") }.isSuccess
    }

    /* Tests: runs as the notes are written (a full disk refusing them), and once a cleanup took its list of them. */
    @Volatile internal var beforeWrite: (() -> Unit)? = null
    @Volatile internal var afterListed: (() -> Unit)? = null

    /*
     * Notes a wipe made and hasn't come to letting the copies go of (letGoOfKept): what they name stays covered, and no other
     * cleanup finishes them, until the folders' invalidation counts moved, so a keep on its way records nothing in between.
     */
    private val holding: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()
    fun release(context: Context, groupId: String) = all(context).filter { it.groupId.equals(groupId, ignoreCase = true) }.forEach { holding.remove(it.id) }
    fun release(id: String) { holding.remove(id) }

    /* The account left the phone, its files with it (Offline.clear). */
    fun clear() { held = null; holding.clear() }

    fun covers(context: Context, groupId: String, workspaceId: String?): Boolean = all(context).any { it.covers(groupId, workspaceId) || (it.id in holding && it.copy(moved = false).covers(groupId, workspaceId)) }

    /*
     * A family (or one folder of it, `workspaceId`) to be let go of, noted whether or not anything of it is kept yet: a first
     * keep may be on its way. `hold`: a wipe's, which the core may refuse to go on with (`drop`). On a disk that won't take the
     * note, what is kept is moved aside or deleted at once instead; when that fails too it throws, and the core keeps the
     * family until the next check. The note made now; null when one stands already, or the account left.
     */
    fun note(context: Context, userId: String, generation: Long, groupId: String, workspaceId: String?, family: String?, tell: Boolean, hold: Boolean = false): String? = synchronized(LOCK) {
        if (covers(context, groupId, workspaceId)) return null
        Reservations.whileAccount(generation) {
            val before = all(context)
            val removal = Removal(UUID.randomUUID().toString(), userId.lowercase(), groupId.lowercase(), workspaceId?.lowercase(), family ?: Offline.nameOf(context, groupId), tell)
            if (hold) holding.add(removal.id)
            if (!write(context, before + removal) && !takeAway(context, removal)) {
                holding.remove(removal.id)
                write(context, before)
                throw FamilyRecords.Unsaved()
            }
            removal.id
        }
    }

    /* A wipe the core didn't go on with: its note taken back, with whatever a full disk had it move aside. */
    fun drop(context: Context, id: String) = synchronized(LOCK) {
        holding.remove(id)
        gone(context, id).deleteRecursively()
        write(context, all(context).filter { it.id != id })
        Offline.changed()
    }

    /* Leave family is about to be asked of the server: noted until it refuses, or a later check finds the account still in it. */
    fun noteLeaving(context: Context, userId: String, generation: Long, groupId: String) = synchronized(LOCK) {
        Reservations.whileAccount(generation) {
            clearLeaving(context, userId, groupId)
            write(context, all(context) + Removal(UUID.randomUUID().toString(), userId.lowercase(), groupId.lowercase(), null, null, tell = false, leaving = true))
        }
        Unit
    }

    private fun Removal.leaves(userId: String, groupId: String) = leaving && this.userId.equals(userId, ignoreCase = true) && this.groupId.equals(groupId, ignoreCase = true)

    fun clearLeaving(context: Context, userId: String, groupId: String) = synchronized(LOCK) {
        val list = all(context)
        if (list.any { it.leaves(userId, groupId) }) write(context, list.filterNot { it.leaves(userId, groupId) })
    }

    /*
     * Under the lock: the notice (unless the person left from this phone, or nothing went), the bytes moved aside or deleted,
     * then the records. Whether the bytes are away; the note says `moved` once the records are too (a full disk may keep them,
     * naming nothing that opens).
     */
    private fun takeAway(context: Context, removal: Removal): Boolean {
        if (removal.tell && all(context).none { it.leaves(removal.userId, removal.groupId) }) Offline.noteRemoved(context, removal.id, removal.groupId, removal.family)
        val places = Offline.familyFolders(context, removal.groupId, removal.workspaceId)
        for (bytes in places) if (bytes.exists()) {
            val aside = gone(context, removal.id).apply { mkdirs() }
            if (!bytes.renameTo(File(aside, UUID.randomUUID().toString()))) bytes.deleteRecursively()
        }
        if (places.any(File::exists)) return false
        if (runCatching { Offline.dropRecords(context, removal.groupId, removal.workspaceId) }.isSuccess)
            write(context, all(context).map { if (it.id == removal.id) it.copy(moved = true) else it })
        Offline.changed()
        return true
    }

    /*
     * Every note of `userId` finished as far as it can be, each step only while the account is still here (`generation`, the
     * lock its wipe takes): what it covers taken away in one step, the bytes deleted outside the lock, and the note once they
     * and the records are gone. Each is read again under the lock first: another cleanup may have finished it since, and what is kept from the
     * family now (a rejoin) is none of it. Bytes that stay (a disk error) keep it for the next start.
     */
    fun finish(context: Context, userId: String, generation: Long) {
        fun step(body: () -> Unit): Boolean = synchronized(LOCK) { Reservations.whileAccount(generation) { body(); true } == true }
        val listed = all(context).filter { !it.leaving && it.userId.equals(userId, ignoreCase = true) }.map { it.id }
        afterListed?.invoke()
        for (id in listed) {
            var away = false
            if (!step {
                    val removal = all(context).firstOrNull { it.id == id && id !in holding } ?: return@step
                    away = removal.moved || takeAway(context, removal)
                }) return
            if (!away) continue
            gone(context, id).deleteRecursively()
            step { if (!gone(context, id).exists() && all(context).any { it.id == id && it.moved }) write(context, all(context).filter { it.id != id }) }
        }
    }

    /* Starts' cleanups, one at a time, off the thread that opened the vault (the main one, at sign-in); tests wait for `last`. */
    private val starts = Executors.newSingleThreadExecutor { work -> Thread(work, "kept-removals").apply { isDaemon = true } }
    @Volatile internal var last: Future<*>? = null

    /* A process that died before a removal was finished: finished now, in the background. What it covers is listed by nothing meanwhile. */
    fun finishAtStart(context: Context, userId: String, generation: Long) {
        val aside = File(Offline.root(context), "gone").list().orEmpty()
        if (aside.isEmpty() && all(context).none { !it.leaving && it.userId.equals(userId, ignoreCase = true) }) return
        last = starts.submit {
            // Bytes moved aside under a note a full disk never took.
            for (id in aside) if (all(context).none { it.id == id }) gone(context, id).deleteRecursively()
            runCatching { finish(context, userId, generation) }
        }
    }
}
