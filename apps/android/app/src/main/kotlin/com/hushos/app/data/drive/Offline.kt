package com.hushos.app.data.drive

import com.hushos.app.data.vault.sentBy
import android.content.Context
import com.hushos.app.data.families.FamilyRecords
import com.hushos.app.data.vault.Opened
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.time.Instant

/*
 * "Keep downloaded": the app keeps a decrypted copy of a file in its private
 * storage, so it opens without the network, and remembers the names shown in
 * the Offline section on Home without a round trip.
 *
 * A family folder's file or folder is recorded as that family's (`Family`), and its bytes sit under the family's own
 * folder (offline/family/<family>/<workspace>/<node>/<version>), so a removal deletes them whole, whatever the records
 * say. Every change is made under FamilyCopies.LOCK, the lock a family's proof, refusal and removal take.
 */
object Offline {
    /* Whose family folder something was kept from: its family, and the family's name for the notice a removal leaves. */
    data class Family(val groupId: String, val name: String?)

    /* `workspaceId` tells a file of this account's drive from one kept out of a share; entries kept before it was recorded have none. */
    /*
     * What names a kept file or folder: its family (none for this account's own and a share's), its workspace and its node,
     * never the node's id alone, so a share of a family's file and the family's own are two records with two copies.
     */
    data class Key(val id: String, val workspaceId: String?, val groupId: String? = null) {
        /* A record from before its workspace was kept is this account's or a share's of any workspace. */
        fun names(id: String, workspaceId: String?, family: Family?): Boolean = this.id.equals(id, ignoreCase = true) && groupId.equals(family?.groupId, ignoreCase = true) &&
            (this.workspaceId == null || (workspaceId == null && family == null) || this.workspaceId.equals(workspaceId, ignoreCase = true))
        fun names(entry: Entry) = names(entry.id, entry.workspaceId, entry.family)
        fun names(folder: Folder) = names(folder.id, folder.workspaceId, folder.family)
        /* Whether something kept with folder `via` came with the folder this names. */
        fun brought(entry: Entry) = entry.via != null && names(entry.via, entry.workspaceId, entry.family)
        fun brought(failure: KeepFailure) = names(failure.folderId, failure.workspaceId, failure.groupId?.let { Family(it, null) })
        fun failed(failure: KeepFailure) = names(failure.fileId, failure.workspaceId, failure.groupId?.let { Family(it, null) })
        /* One text for it, where a list or a job needs a name of its own. */
        val text: String get() = listOfNotNull(groupId, workspaceId, id).joinToString("|").lowercase()
    }

    data class Entry(
        val id: String, val name: String, val versionId: String, val size: Long?, val mime: String?, val keptAt: String, val workspaceId: String? = null,
        /* The kept folder that brought it here; it comes and goes with that folder, not on its own. */
        val via: String? = null,
        /* Kept from a family folder (`workspaceId`): never this account's own nor a share's. An entry without it reads as before. */
        val family: Family? = null,
        /* How far the family folder's feed had been read when it was kept: an older reading of the feed says nothing about it. */
        val seq: Int = 0,
        /* A newer version than the one kept is known to exist: what another app builds on is never this copy (ProviderFamilies.keptRead). */
        val behind: Boolean = false,
        /* Its file is sealed (KeptStore); without it, readable in `offline/`, where an earlier version put it. */
        val sealed: Boolean = false,
        /* Somebody sent this version through a link (SentBy); null where an earlier version of the app kept it and didn't write that down. */
        val byLink: Boolean? = null,
    ) {
        val key get() = Key(id, workspaceId, family?.groupId)
    }

    /* A folder kept on this phone: every file in it and its subfolders, kept current as it changes. */
    data class Folder(
        val id: String, val name: String, val keptAt: String, val workspaceId: String,
        /* Kept out of a share: the share's root, so it is found through the share and goes when the share stops. */
        val shareRoot: String? = null,
        val family: Family? = null, val seq: Int = 0,
    ) {
        val key get() = Key(id, workspaceId, family?.groupId)
    }

    private const val PREFS = "offline"
    private const val KEY = "entries"
    private const val FAMILY = "family"
    private val LOCK get() = FamilyCopies.LOCK

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    private fun JSONObject.text(name: String): String? = if (!has(name) || isNull(name)) null else getString(name)

    private fun JSONObject.put(family: Family?, seq: Int): JSONObject =
        if (family == null) this else put("group", family.groupId).put("groupName", family.name ?: JSONObject.NULL).put("seq", seq)

    private fun JSONObject.family(): Family? = text("group")?.let { Family(it, text("groupName")) }

    internal fun objects(text: String?): List<JSONObject> {
        val array = text?.let { runCatching { JSONArray(it) }.getOrNull() } ?: return emptyList()
        return (0 until array.length()).map { array.getJSONObject(it) }
    }

    // Each record as JSON and back: in this list, and in the sealed one (KeptStore).

    internal fun entry(json: JSONObject) = Entry(json.getString("id"), json.getString("name"), json.getString("versionId"), if (json.isNull("size")) null else json.getLong("size"),
        json.text("mime"), json.getString("keptAt"), json.text("workspaceId"), json.text("via"), json.family(), json.optInt("seq"), json.optBoolean("behind"), json.optBoolean("sealed"),
        if (json.has("byLink")) json.getBoolean("byLink") else null)

    internal fun json(e: Entry): JSONObject = JSONObject().put("id", e.id).put("name", e.name).put("versionId", e.versionId)
        .put("size", e.size ?: JSONObject.NULL).put("mime", e.mime ?: JSONObject.NULL).put("keptAt", e.keptAt)
        .put("workspaceId", e.workspaceId ?: JSONObject.NULL).put("via", e.via ?: JSONObject.NULL).put(e.family, e.seq).put("behind", e.behind).put("sealed", e.sealed).putOpt("byLink", e.byLink)

    internal fun folder(json: JSONObject) = Folder(json.getString("id"), json.getString("name"), json.getString("keptAt"), json.getString("workspaceId"),
        json.text("shareRoot")?.ifEmpty { null }, json.family(), json.optInt("seq"))

    internal fun json(f: Folder): JSONObject = JSONObject().put("id", f.id).put("name", f.name).put("keptAt", f.keptAt).put("workspaceId", f.workspaceId)
        .put("shareRoot", f.shareRoot ?: JSONObject.NULL).put(f.family, f.seq)

    internal fun failure(json: JSONObject) = KeepFailure(json.getString("fileId"), json.getString("folderId"), json.getString("name"), json.getString("reason"),
        json.getInt("attempts"), json.getLong("nextAt"), json.text("workspaceId"), json.text("group"))

    internal fun json(f: KeepFailure): JSONObject = JSONObject().put("fileId", f.fileId).put("folderId", f.folderId).put("name", f.name).put("reason", f.reason)
        .put("attempts", f.attempts).put("nextAt", f.nextAt).put("workspaceId", f.workspaceId ?: JSONObject.NULL).put("group", f.groupId ?: JSONObject.NULL)

    /* The records as last read, by the text they were read from: asked for once per row of a folder. */
    @Volatile private var read: Pair<String, List<Entry>>? = null

    /* Every kept file, newest first; none a removal under way covers (KeptRemovals). */
    fun entries(context: Context): List<Entry> {
        val removing = KeptRemovals.all(context)
        return recorded(context).let { list -> if (removing.isEmpty()) list else list.filter { e -> e.family == null || !KeptRemovals.covers(context, e.family.groupId, e.workspaceId) } }
    }

    private fun recorded(context: Context): List<Entry> {
        val json = prefs(context).getString(KEY, null) ?: return emptyList()
        read?.let { if (it.first === json) return it.second }
        return objects(json).map(::entry).sortedByDescending { it.keptAt }.also { read = json to it }
    }

    /* Written beside and moved over, so a process dying mid-write never leaves half a record. */
    internal fun save(file: File, array: JSONArray) {
        file.parentFile?.mkdirs()
        val next = File(file.path + ".next")
        next.writeText(array.toString())
        if (!next.renameTo(file)) throw java.io.IOException("not moved")
    }

    internal fun readText(file: File): String? = runCatching { file.readText() }.getOrNull()

    /* The kept folders' record sits beside their files, so it goes wherever they go. */
    private fun foldersFile(context: Context) = File(root(context), "folders.json")

    fun folders(context: Context): List<Folder> {
        val removing = KeptRemovals.all(context)
        return recordedFolders(context).filter { f -> f.family == null || removing.isEmpty() || !KeptRemovals.covers(context, f.family.groupId, f.workspaceId) }
    }

    private fun recordedFolders(context: Context): List<Folder> = objects(readText(foldersFile(context))).map(::folder).sortedByDescending { it.keptAt }

    private fun writeFolders(context: Context, list: List<Folder>) {
        save(foldersFile(context), JSONArray(list.map(::json)))
    }

    fun folder(context: Context, key: Key): Folder? = folders(context).firstOrNull(key::names)

    /* `seq`: how far the family folder's feed had been read when it was found. */
    fun rememberFolder(context: Context, folder: Opened, shareRoot: String? = null, family: Family? = null, seq: Int = 0) = synchronized(LOCK) {
        val list = recordedFolders(context)
        val key = Key(folder.id, folder.node.workspaceId, family?.groupId)
        val earlier = list.firstOrNull(key::names)
        val share = if (family != null) null else shareRoot ?: earlier?.shareRoot
        val now = Folder(folder.id, folder.name, earlier?.keptAt ?: Instant.now().toString(), folder.node.workspaceId, share,
            family?.copy(name = family.name ?: earlier?.family?.name), if (family != null) maxOf(seq, folder.node.changeSeq ?: 0) else 0)
        if (earlier != now) writeFolders(context, list.filterNot(key::names) + now)
    }

    /* A kept folder off the phone: its record, every file that came with it, and their failures. */
    fun forgetFolder(context: Context, key: Key) = synchronized(LOCK) {
        val list = recordedFolders(context)
        if (list.any(key::names)) writeFolders(context, list.filterNot(key::names))
        for (entry in recorded(context).filter(key::brought)) forget(context, entry.key)
        val failures = failures(context)
        if (failures.any(key::brought)) writeFailures(context, failures.filterNot(key::brought))
    }

    /* Files of kept folders that couldn't be kept, beside the folders' record. */
    private fun failuresFile(context: Context) = File(root(context), "failures.json")

    fun failures(context: Context): List<KeepFailure> = objects(readText(failuresFile(context))).map(::failure)

    private fun writeFailures(context: Context, list: List<KeepFailure>) {
        save(failuresFile(context), JSONArray(list.map(::json)))
    }

    fun recordFailure(context: Context, failure: KeepFailure) = synchronized(LOCK) {
        writeFailures(context, failures(context).filterNot(Key(failure.fileId, failure.workspaceId, failure.groupId)::failed) + failure)
    }

    fun clearFailure(context: Context, file: Key) = synchronized(LOCK) {
        val list = failures(context)
        if (list.any(file::failed)) writeFailures(context, list.filterNot(file::failed))
    }

    /* Retry asked for: the folder's failed files are tried in its next run. */
    fun retryFailures(context: Context, folder: Key) = synchronized(LOCK) {
        writeFailures(context, failures(context).map { if (folder.brought(it)) KeepRules.retryNow(it) else it })
    }

    fun entry(context: Context, key: Key): Entry? = entries(context).firstOrNull(key::names)
    fun isKept(context: Context, key: Key) = entry(context, key) != null

    @android.annotation.SuppressLint("ApplySharedPref")
    private fun write(context: Context, list: List<Entry>, atOnce: Boolean = false) {
        val edit = prefs(context).edit().putString(KEY, JSONArray(list.map(::json)).toString())
        if (atOnce) edit.commit() else edit.apply()
    }

    fun root(context: Context) = File(context.filesDir, "offline")

    /* A family's kept bytes, whole (or one family folder's): what a removal deletes. Null for ids that name no folder. */
    fun familyFolder(context: Context, groupId: String, workspaceId: String? = null): File? {
        if (!FamilyRecords.valid(groupId.lowercase()) || workspaceId?.let { !FamilyRecords.valid(it.lowercase()) } == true) return null
        val family = File(File(root(context), FAMILY), groupId.lowercase())
        return if (workspaceId == null) family else File(family, workspaceId.lowercase())
    }

    /*
     * Where a node's versions are kept: a family's under that family's folder, any other's by its id. Every id in the path is
     * an id (a UUID) or there is no path: the server picks them, and one that were a path would reach another copy.
     */
    private fun folderOf(context: Context, key: Key): File? {
        if (!FamilyRecords.valid(key.id.lowercase())) return null
        if (key.groupId == null) return File(root(context), key.id)
        return key.workspaceId?.let { familyFolder(context, key.groupId, it) }?.let { File(it, key.id) }
    }

    /* A version's own folder: one per version, so a replaced file never shows stale bytes. */
    internal fun versionFolder(context: Context, key: Key, versionId: String): File? =
        if (FamilyRecords.valid(versionId.lowercase())) folderOf(context, key)?.let { File(it, versionId) } else null

    /* A file's name as one file in its version's folder: whoever named it, never a path out of it (or past what a removal deletes). */
    internal fun leaf(name: String): String = name.replace('/', '_').let { if (it.isEmpty() || it == "." || it == "..") "_" else it }

    /* A version's plaintext, whole (never a partial), under `name` or under the name it had when it was kept. */
    private fun whole(folder: File?, name: String): File? = folder?.let { dir ->
        File(dir, leaf(name)).takeIf { it.isFile } ?: dir.listFiles()?.firstOrNull { it.isFile && !it.name.endsWith(".part") }
    }

    /* A kept entry's copy; where it would be when it is gone. */
    fun file(context: Context, entry: Entry): File = versionFolder(context, entry.key, entry.versionId).let { whole(it, entry.name) ?: File(it ?: File(root(context), "none"), leaf(entry.name)) }

    /* The copy of exactly this version, under any name: `key` is the row's own (Vault.keepKey), so a share's row never gets a family's. */
    fun copy(context: Context, key: Key, item: Opened): File? = item.node.currentVersion?.let { whole(versionFolder(context, key, it.id), item.name) }

    /*
     * Records a kept file whose version is on disk: `via` is the kept folder it comes with (a folder takes over a file kept on
     * its own). Its copy takes the file's name as it is now and older versions go. `seq`: as rememberFolder.
     * Another keep of the same file may have recorded a newer version while this one came down, and deleted this one's: then
     * that record and its copy stay. Nothing is replaced or deleted for a version that isn't here.
     */
    fun remember(context: Context, item: Opened, via: String? = null, family: Family? = null, seq: Int = 0) = synchronized(LOCK) {
        val key = Key(item.id, item.node.workspaceId, family?.groupId)
        val versionId = item.node.currentVersion?.id ?: ""
        val list = recorded(context)
        val earlier = list.firstOrNull(key::names)
        val reached = if (family != null) maxOf(seq, item.node.changeSeq ?: 0) else 0
        val copy = whole(versionFolder(context, key, versionId), item.name)
        if (copy == null) {
            if (earlier != null && file(context, earlier).isFile) return@synchronized
            throw java.io.IOException("The copy isn't here to be kept.")
        }
        if (earlier != null && reached < earlier.seq && file(context, earlier).isFile) {
            if (earlier.versionId != versionId) copy.parentFile?.deleteRecursively()
            else if (via != null && earlier.via != via) write(context, list.filterNot(key::names) + earlier.copy(via = via))
            return@synchronized
        }
        // Renamed, then recorded: a process dying between leaves a copy its record still finds (`whole`).
        if (copy.name != leaf(item.name)) copy.renameTo(File(copy.parentFile, leaf(item.name)))
        copy.parentFile?.parentFile?.listFiles()?.filter { it.name != versionId }?.forEach { it.deleteRecursively() }
        val now = Entry(item.id, item.name, versionId, item.size, item.metadata.mime, earlier?.keptAt ?: Instant.now().toString(),
            item.node.workspaceId, via ?: earlier?.via, family?.copy(name = family.name ?: earlier?.family?.name), reached, byLink = item.sentBy != null)
        if (earlier != now) write(context, list.filterNot(key::names) + now)
    }

    /* A newer version than the kept one is known to exist, until that one is kept. */
    fun markBehind(context: Context, key: Key) = synchronized(LOCK) {
        val list = recorded(context)
        if (list.any { key.names(it) && !it.behind }) write(context, list.map { if (key.names(it)) it.copy(behind = true) else it })
    }

    /* Fills in the workspace of an entry kept before it was recorded, once the item is open. */
    fun recordWorkspace(context: Context, item: Opened) = synchronized(LOCK) {
        val list = recorded(context)
        if (list.any { it.id == item.id && it.workspaceId == null })
            write(context, list.map { if (it.id == item.id && it.workspaceId == null) it.copy(workspaceId = item.node.workspaceId) else it })
    }

    /* Every kept file and its entry: the account is leaving this phone (AccountStore). Written at once, before the next account signs in. */
    @android.annotation.SuppressLint("ApplySharedPref")
    fun clear(context: Context) = synchronized(LOCK) {
        prefs(context).edit().clear().commit()
        root(context).deleteRecursively()
        KeptRemovals.clear()
    }

    /* A kept file off the phone: its record, and every version of it here, recorded or not. */
    fun forget(context: Context, key: Key) = synchronized(LOCK) {
        val list = recorded(context)
        if (list.any(key::names)) write(context, list.filterNot(key::names))
        folderOf(context, key)?.deleteRecursively()
        Unit
    }

    /* What came down of `key` that nothing records: gone, whole when nothing of it is kept, else only this version. */
    internal fun dropUnrecorded(context: Context, key: Key, versionId: String) = synchronized(LOCK) {
        val entry = recorded(context).firstOrNull(key::names)
        if (entry == null) folderOf(context, key)?.deleteRecursively() else if (entry.versionId != versionId) versionFolder(context, key, versionId)?.deleteRecursively()
        Unit
    }

    // A family's

    /* Moved whenever kept copies left the phone away from the screens (a family's removal, a move across), whoever found out: they read the records again. */
    private val changed = MutableStateFlow(0L)
    val changes: StateFlow<Long> = changed
    internal fun changed() = changed.update { it + 1 }

    /* Whether `id` is kept as a family's, from that family folder: its copy opens whatever the family's check says now. */
    fun isFamilys(context: Context, workspaceId: String, id: String): Boolean =
        entries(context).any { it.family != null && it.id.equals(id, ignoreCase = true) && it.workspaceId.equals(workspaceId, ignoreCase = true) }

    /* Whether anything of the family is kept here (Leave family says so). */
    fun keepsOf(context: Context, groupId: String): Boolean =
        entries(context).any { it.family?.groupId.equals(groupId, ignoreCase = true) } || folders(context).any { it.family?.groupId.equals(groupId, ignoreCase = true) }

    private fun names(folder: File): List<String> = folder.list().orEmpty().filter(FamilyRecords::valid)

    /* Every family something was kept from, by the records and by the bytes (a process that died before it recorded one). */
    fun families(context: Context): Set<String> =
        (recorded(context).mapNotNull { it.family?.groupId } + recordedFolders(context).mapNotNull { it.family?.groupId } + names(File(root(context), FAMILY)))
            .map { it.lowercase() }.toSet()

    /* The family folders of `groupId` something was kept from. */
    fun workspaces(context: Context, groupId: String): Set<String> =
        (recorded(context).filter { it.family?.groupId.equals(groupId, ignoreCase = true) }.mapNotNull { it.workspaceId } +
            recordedFolders(context).filter { it.family?.groupId.equals(groupId, ignoreCase = true) }.map { it.workspaceId } +
            familyFolder(context, groupId)?.let(::names).orEmpty()).map { it.lowercase() }.toSet()

    /*
     * What a removal from a family took off this phone, until its notice is read: the one thing's name, or how many files and
     * folders went (a file that came with a kept folder goes with that folder).
     */
    data class Removed(val id: String, val family: String?, val name: String?, val count: Int) {
        val words: String get() {
            val where = family ?: "the family"
            return if (count == 1 && name != null) "“$name” was removed from this phone: you’re no longer in $where."
                else "$count files and folders were removed from this phone: you’re no longer in $where."
        }
    }

    private fun removedFile(context: Context) = File(root(context), "removed.json")

    fun removed(context: Context): List<Removed> = objects(readText(removedFile(context))).map { Removed(it.getString("id"), it.text("family"), it.text("name"), it.getInt("count")) }

    private fun writeRemoved(context: Context, list: List<Removed>) {
        if (list.isEmpty()) { removedFile(context).delete(); return }
        val array = JSONArray()
        for (r in list) array.put(JSONObject().put("id", r.id).put("family", r.family ?: JSONObject.NULL).put("name", r.name ?: JSONObject.NULL).put("count", r.count))
        save(removedFile(context), array)
    }

    /* Its notice was read. */
    fun dropRemoved(context: Context, id: String) = synchronized(LOCK) {
        val list = removed(context)
        if (list.any { it.id == id }) writeRemoved(context, list.filter { it.id != id })
    }

    /* The family's name as something kept from it recorded it. */
    internal fun nameOf(context: Context, groupId: String): String? = (recorded(context).mapNotNull { it.family } + recordedFolders(context).mapNotNull { it.family })
        .firstOrNull { it.groupId.equals(groupId, ignoreCase = true) && it.name != null }?.name

    /* The notice for what a removal is about to take (KeptRemovals.finish), once, under the removal's own id. */
    internal fun noteRemoved(context: Context, id: String, groupId: String, family: String?) {
        if (removed(context).any { it.id == id }) return
        val loose = recorded(context).filter { it.via == null && it.family?.groupId.equals(groupId, ignoreCase = true) }.map { it.name } +
            recordedFolders(context).filter { it.family?.groupId.equals(groupId, ignoreCase = true) }.map { it.name }
        // A full disk may refuse the notice: what it is about goes all the same.
        if (loose.isNotEmpty()) runCatching { writeRemoved(context, removed(context) + Removed(id, family, loose.singleOrNull(), loose.size)) }
    }

    /* The records of everything kept from a family (or from one of its folders); the bytes are KeptRemovals' to move aside. */
    internal fun dropRecords(context: Context, groupId: String, workspaceId: String?) = synchronized(LOCK) {
        fun theirs(group: String?, ws: String?) = group.equals(groupId, ignoreCase = true) && (workspaceId == null || workspaceId.equals(ws, ignoreCase = true))
        val folders = recordedFolders(context)
        if (folders.any { theirs(it.family?.groupId, it.workspaceId) }) writeFolders(context, folders.filterNot { theirs(it.family?.groupId, it.workspaceId) })
        val failures = failures(context)
        if (failures.any { theirs(it.groupId, it.workspaceId) }) writeFailures(context, failures.filterNot { theirs(it.groupId, it.workspaceId) })
        val entries = recorded(context)
        if (entries.any { theirs(it.family?.groupId, it.workspaceId) }) write(context, entries.filterNot { theirs(it.family?.groupId, it.workspaceId) }, atOnce = true)
    }
}
