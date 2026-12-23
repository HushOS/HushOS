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

    /* Every kept file, newest first; none a removal under way covers (KeptRemovals). */
    fun entries(context: Context): List<Entry> {
        val removing = KeptRemovals.all(context)
        return recorded(context).let { list -> if (removing.isEmpty()) list else list.filter { e -> e.family == null || !KeptRemovals.covers(context, e.family.groupId, e.workspaceId) } }
    }

    /* As it is written down, in the sealed list or in clear (KeptLists). What can't be told is said by nobody to be kept; no change is made of it either. */
    private fun recorded(context: Context): List<Entry> = KeptLists.listed(context)?.entries.orEmpty()

    /* What is kept read from the disk ahead of the screens that show it, off the main thread. */
    fun load(context: Context) { KeptLists.of(context) }

    fun isRead(context: Context): Boolean = KeptLists.isRead(context)

    /* Whether anything can be said of what is kept (KeptLists.State.Unsure). */
    fun isKnown(context: Context): Boolean = KeptLists.of(context) !is KeptLists.State.Unsure

    /* Written beside and moved over, so a process dying mid-write never leaves half a record. */
    internal fun save(file: File, array: JSONArray, flushed: Boolean = false) {
        file.parentFile?.mkdirs()
        val next = File(file.path + ".next")
        java.io.FileOutputStream(next).use { out ->
            out.write(array.toString().toByteArray())
            if (flushed) out.fd.sync()
        }
        if (!next.renameTo(file)) throw java.io.IOException("not moved")
    }

    internal fun readText(file: File): String? = runCatching { file.readText() }.getOrNull()

    /* The kept folders' record sits beside their files, so it goes wherever they go. */
    private fun foldersFile(context: Context) = File(root(context), "folders.json")

    fun folders(context: Context): List<Folder> {
        val removing = KeptRemovals.all(context)
        return recordedFolders(context).filter { f -> f.family == null || removing.isEmpty() || !KeptRemovals.covers(context, f.family.groupId, f.workspaceId) }
    }

    private fun recordedFolders(context: Context): List<Folder> = KeptLists.known(context)?.folders.orEmpty()

    private fun writeFolders(context: Context, list: List<Folder>) = KeptLists.change(context) { it.copy(folders = list) }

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

    /* A kept folder off the phone: every file that came with it, then its record and their failures. False when anything of it is still here. */
    fun forgetFolder(context: Context, key: Key): Boolean = removing {
        val brought = recorded(context).filter(key::brought)
        // All at once: the list is written once for them, not once for each.
        val gone = forget(context, brought)
        // One that couldn't go is still kept with it, and is asked for with it again.
        if (!isKnown(context) || recorded(context).any(key::brought)) return@removing false
        val list = recordedFolders(context)
        if (list.any(key::names)) writeFolders(context, list.filterNot(key::names))
        val failures = failures(context)
        if (failures.any(key::brought)) writeFailures(context, failures.filterNot(key::brought))
        gone
    }

    /* Files of kept folders that couldn't be kept, beside the folders' record. */
    private fun failuresFile(context: Context) = File(root(context), "failures.json")

    fun failures(context: Context): List<KeepFailure> = KeptLists.known(context)?.list?.failures.orEmpty()

    private fun writeFailures(context: Context, list: List<KeepFailure>) = KeptLists.change(context) { it.copy(failures = list) }

    /*
     * The lists in clear, as an earlier HushOS left them; null where there are none. Throws where one is there and can't be read:
     * that is no missing one, and nothing is begun without it. One that is read and is no list is lost: what it named isn't kept any more.
     */
    internal fun clearLists(context: Context): KeptList? {
        fun text(file: File): String? = try { String(java.nio.file.Files.readAllBytes(file.toPath())) } catch (_: java.nio.file.NoSuchFileException) { null }
        val entries = prefs(context).getString(KEY, null)
        val folders = text(foldersFile(context))
        val failures = text(failuresFile(context))
        // Preferences that couldn't be read look empty to this process, and those of a phone that never kept anything do too.
        if (entries == null) for (file in listOf(File(context.dataDir, "shared_prefs/$PREFS.xml.bak"), File(context.dataDir, "shared_prefs/$PREFS.xml")))
            text(file)?.let { if ("name=\"$KEY\"" in it && it.trimEnd().endsWith("</map>")) throw KeptUnsure(KeptDoubt.UNREADABLE) }
        if (entries == null && folders == null && failures == null) return null
        return KeptList(KeptReadable.apart(context, whole(entries, ::entry).orEmpty()), whole(folders, ::folder).orEmpty(), whole(failures, ::failure).orEmpty())
    }

    /* A change of what is kept while the lists in clear still count: each of them that is another now. */
    @android.annotation.SuppressLint("ApplySharedPref")
    internal fun writeClear(context: Context, before: KeptList, now: KeptList) {
        if (now.folders != before.folders) save(foldersFile(context), JSONArray(now.folders.map(::json)))
        if (now.failures != before.failures) save(failuresFile(context), JSONArray(now.failures.map(::json)))
        if (now.entries != before.entries && !prefs(context).edit().putString(KEY, JSONArray(now.entries.map(::json)).toString()).commit()) throw java.io.IOException("not written")
    }

    // What is still to go

    /* Whether something of the last account's is still here (KeptOwed): asked before anything kept is looked for or put here. */
    internal fun isOwed(context: Context): Boolean = KeptOwed.stands(context.filesDir)

    @android.annotation.SuppressLint("ApplySharedPref")
    private fun owed(context: Context) = KeptOwed(context.filesDir) { prefs(context).edit().clear().commit() }

    /* The last account's, tried again. */
    fun dropOwed(context: Context) { if (isOwed(context)) synchronized(LOCK) { owed(context).clear() } }

    /* Null for a list that isn't read whole: part of a list is not the list. */
    private fun <T> whole(text: String?, one: (JSONObject) -> T): List<T>? =
        text?.let { runCatching { JSONArray(it).let { all -> (0 until all.length()).map { at -> one(all.getJSONObject(at)) } } }.getOrNull() }

    /* They are all in the sealed list, or have no say in it any more: whatever is in them, and whether or not it can be read. */
    @android.annotation.SuppressLint("ApplySharedPref")
    internal fun dropClearLists(context: Context) {
        prefs(context).edit().remove(KEY).commit()
        foldersFile(context).delete()
        failuresFile(context).delete()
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

    fun entry(context: Context, key: Key): Entry? = KeptLists.listed(context)?.of(key.id)?.firstOrNull { e ->
        key.names(e) && (e.family == null || !KeptRemovals.covers(context, e.family.groupId, e.workspaceId))
    }
    fun isKept(context: Context, key: Key) = entry(context, key) != null

    private fun write(context: Context, list: List<Entry>) = KeptLists.change(context) { it.copy(entries = list) }

    fun root(context: Context) = File(context.filesDir, "offline")

    /* A family's kept bytes, whole (or one family folder's): what a removal deletes. Null for ids that name no folder. */
    fun familyFolder(context: Context, groupId: String, workspaceId: String? = null): File? {
        if (!FamilyRecords.valid(groupId.lowercase()) || workspaceId?.let { !FamilyRecords.valid(it.lowercase()) } == true) return null
        val family = File(File(root(context), FAMILY), groupId.lowercase())
        return if (workspaceId == null) family else File(family, workspaceId.lowercase())
    }

    /* The same of both kinds, sealed and readable. Neither needs a key or a list that opens: what a family left goes whatever becomes of those. */
    internal fun familyFolders(context: Context, groupId: String, workspaceId: String? = null): List<File> {
        val readable = familyFolder(context, groupId, workspaceId) ?: return emptyList()
        val sealed = File(File(KeptLists.root(context), KeptStore.FAMILY), groupId.lowercase())
        return listOf(if (workspaceId == null) sealed else File(sealed, workspaceId.lowercase()), readable)
    }

    /* A file's name as one file in its version's folder: whoever named it, never a path out of it (or past what a removal deletes). */
    internal fun leaf(name: String): String = name.replace('/', '_').let { if (it.isEmpty() || it == "." || it == "..") "_" else it }

    /*
     * Records a kept file whose version is on disk: `via` is the kept folder it comes with (a folder takes over a file kept on
     * its own). It has the name the file has now, and an older version goes. `seq`: as rememberFolder.
     * Another keep of the same file may have recorded a newer version while this one came down, and deleted this one's: then
     * that record and its copy stay. Nothing is replaced or deleted for a version that isn't here.
     */
    fun remember(context: Context, item: Opened, via: String? = null, family: Family? = null, seq: Int = 0): Unit = synchronized(LOCK) {
        val key = Key(item.id, item.node.workspaceId, family?.groupId)
        val versionId = item.node.currentVersion?.id ?: ""
        val list = recorded(context)
        val earlier = list.firstOrNull(key::names)
        val reached = if (family != null) maxOf(seq, item.node.changeSeq ?: 0) else 0
        val there = earlier != null && isHere(context, earlier)
        // A pair beside a file that is still readable is no copy yet: KeptReadable.seal compares the two first.
        val readable = there && !earlier.sealed && earlier.versionId.equals(versionId, ignoreCase = true)
        val place = KeptPlace.of(item.node.workspaceId, item.id, versionId, family?.groupId)?.takeIf { !readable && hasSealed(context, it) }
        if (place == null && !(there && earlier.versionId.equals(versionId, ignoreCase = true))) {
            if (there) return@synchronized
            throw java.io.IOException("The copy isn't here to be kept.")
        }
        if (there && reached < earlier.seq) {
            if (!earlier.versionId.equals(versionId, ignoreCase = true)) KeptLists.with(context) { store.drop(place!!, this.key) { isHere(context, it) } }
            else if (via != null && earlier.via != via) write(context, list.filterNot(key::names) + earlier.copy(via = via))
            return@synchronized
        }
        val now = Entry(item.id, item.name, versionId, item.size, item.metadata.mime, earlier?.keptAt ?: Instant.now().toString(),
            item.node.workspaceId, via ?: earlier?.via, family?.copy(name = family.name ?: earlier?.family?.name), reached, sealed = place != null, byLink = item.sentBy != null)
        // A new name alone is the list's: the card, or the file still readable, keeps the one it had.
        if (earlier == now) return@synchronized
        if (place == null) { write(context, list.filterNot(key::names) + now); return@synchronized }
        KeptLists.with(context) { store.record(now, this.key) }
        // One an earlier HushOS kept: what won't go now does with its folder (KeptReadable.dropFolder).
        earlier?.let { KeptReadable.drop(context, it) }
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

    /*
     * Every kept file and its entry: the account is leaving this phone (AccountStore). Written at once, before the next account
     * signs in. Whether nothing of it can show any more (KeptOwed.leave).
     */
    fun clear(context: Context): Boolean = synchronized(LOCK) {
        owed(context).leave().also {
            KeptLists.clear()
            KeptRemovals.clear()
        }
    }

    /* A kept file off the phone: its record, and every sealed version of it here, recorded or not. False when what the record named is still here. */
    fun forget(context: Context, key: Key): Boolean = removing { forget(context, recorded(context).filter(key::names)) }

    /*
     * Kept files that can't be opened here (`KeptLists.unopened`): they stay until the person removes them, and one a later
     * HushOS sealed (`newer`) opens once this one is updated.
     */
    data class Unopened(private val named: Map<Key, Boolean> = emptyMap(), val unnamed: List<Unnamed> = emptyList()) {
        /* Those no entry names: no name of theirs can be told either. `count`: the files, whichever versions of them. */
        data class Unnamed(val places: Set<KeptPlace>, val newer: Boolean) { val count = places.distinctBy { it.item }.size }

        val unnamedCount get() = unnamed.sumOf { it.count }
        /* Null for one that opens, as far as is known. */
        fun isNewer(entry: Entry): Boolean? = named[entry.key]

        companion object {
            internal fun of(found: Map<KeptPlace, KeptDoubt>, entries: List<Entry>): Unopened {
                val rest = found.toMutableMap()
                val named = entries.filter { it.sealed }.mapNotNull { entry -> KeptPlace.of(entry)?.let(rest::remove)?.let { entry.key to (it == KeptDoubt.NEWER) } }.toMap()
                return Unopened(named, listOf(false, true).mapNotNull { newer -> rest.filterValues { (it == KeptDoubt.NEWER) == newer }.keys.toSet().ifEmpty { null }?.let { Unnamed(it, newer) } })
            }
        }
    }

    /* Read from the disk: not on the main thread. */
    fun unopened(context: Context): Unopened = Unopened.of(KeptLists.unopened(context), recorded(context))

    /* False when anything of them is still here. */
    fun forget(context: Context, unopened: Unopened.Unnamed): Boolean = removing { KeptLists.removeUnopened(context, unopened.places); true }

    /*
     * Exactly these entries. A sealed one is written down as meant to go before the list changes (`KeptStore.send`). A readable one
     * is off the list first: nothing opens it then, and what the disk keeps of it goes with its folder (KeptReadable.dropFolder).
     */
    private fun forget(context: Context, entries: List<Entry>): Boolean {
        // An entry that can't go with its file would bring it back.
        if (!isKnown(context)) return false
        removeSealed(context, entries)
        val gone = entries.toSet()
        val list = recorded(context)
        val left = list.filterNot(gone::contains)
        if (left.size < list.size) write(context, left)
        return entries.filter { !KeptReadable.drop(context, it) }.isEmpty()
    }

    /* A disk that didn't answer, or an account that left meanwhile, is no more than a removal that didn't happen: whoever asked may ask again. */
    private fun removing(work: () -> Boolean): Boolean = synchronized(LOCK) { try { work() } catch (_: java.io.IOException) { false } }

    /*
     * What was kept out of shares that ended: `folders` and `files` as they were before the shares were asked for, so what was
     * kept since, or kept anew, stays. Answers what went.
     */
    fun forgetUnshared(context: Context, folders: List<Folder>, files: List<Entry>): Unshared = synchronized(LOCK) {
        val foldersNow = folders(context).toSet()
        val now = entries(context).toSet()
        Unshared(folders.filter { it in foldersNow && forgetFolder(context, it.key) }, files.filter { it in now && forget(context, it.key) })
    }
    class Unshared(val folders: List<Folder>, val files: List<Entry>)

    /*
     * Whatever is sealed of `entries` off the phone, in every version that is here: also of one that is still readable, since the
     * next start would take a version that a stop left unnamed for the kept one, and the file would be back. Throws while
     * one is still here.
     */
    private fun removeSealed(context: Context, entries: List<Entry>) {
        val kept = KeptLists.sealed(context)?.store
        val places = entries.flatMap { if (it.sealed) listOfNotNull(KeptPlace.of(it)) else kept?.pairs(it.key).orEmpty() }
        if (places.isNotEmpty()) KeptLists.with(context) { store.remove(places, key) }
    }

    /* A keep of `file` was given up: what had come down of it goes. */
    internal fun dropUnfinished(context: Context, file: KeptPlace.Item) = dropUnfinished(context) { it.item == file }

    /* A folder's was, and which file it was at isn't known: whatever is unfinished in its drive goes, but for `waiting` (items), which go on from theirs. */
    internal fun dropUnfinished(context: Context, groupId: String?, workspaceId: String, waiting: Set<String>) =
        dropUnfinished(context) { it.groupId == groupId && it.workspaceId == workspaceId && it.nodeId !in waiting }

    private fun dropUnfinished(context: Context, mine: (KeptPlace) -> Boolean) { KeptLists.sealed(context)?.store?.dropUnfinished(mine, KeptLists::isComing) }

    private fun hasSealed(context: Context, place: KeptPlace): Boolean = KeptLists.sealed(context)?.store?.has(place) == true

    /* Whether an entry's file is on this phone, sealed or readable: what the list says of it now. */
    fun isHere(context: Context, entry: Entry): Boolean =
        KeptReadable.current(context, entry)?.let { now -> if (now.sealed) KeptPlace.of(now)?.let { hasSealed(context, it) } == true else KeptReadable.isHere(context, now) } == true

    /* The same of exactly this version of `item`, under any name: `key` is the row's own (Vault.keepKey), so a share's row never gets a family's. */
    fun isHere(context: Context, key: Key, item: Opened): Boolean = item.node.currentVersion?.let { version ->
        KeptPlace.of(item.node.workspaceId, item.id, version.id, key.groupId)?.let { hasSealed(context, it) } == true ||
            entry(context, key)?.takeIf { it.versionId.equals(version.id, ignoreCase = true) }?.let { isHere(context, it) } == true
    } == true

    /* Whether the list has exactly this version of `item`, and it is here. A newer one that a stop left unnamed is still to be recorded. */
    fun isUpToDate(context: Context, entry: Entry, item: Opened): Boolean = entry.versionId.equals(item.node.currentVersion?.id, ignoreCase = true) && isHere(context, entry)

    /*
     * What came down of `key` that nothing records, put in its place sealed and never on the list: a newer version of one that is
     * kept, or all there is of one that isn't. It stays while the kept one can't be had any more (KeptStore.drop).
     */
    internal fun dropUnrecorded(context: Context, key: Key, versionId: String) = synchronized(LOCK) {
        if (!isKnown(context)) return@synchronized
        val entry = recorded(context).firstOrNull(key::names)
        key.workspaceId?.let { KeptPlace.of(it, key.id, versionId, key.groupId) }?.takeIf { it.versionId != entry?.versionId?.lowercase() && hasSealed(context, it) }
            ?.let { place -> KeptLists.with(context) { store.drop(place, this.key) { isHere(context, it) } } }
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
    fun families(context: Context): Set<String> = if (isOwed(context)) emptySet() else
        (recorded(context).mapNotNull { it.family?.groupId } + recordedFolders(context).mapNotNull { it.family?.groupId } + names(File(root(context), FAMILY)) +
            names(File(KeptLists.root(context), KeptStore.FAMILY)))
            .map { it.lowercase() }.toSet()

    /* The family folders of `groupId` something was kept from. */
    fun workspaces(context: Context, groupId: String): Set<String> = if (isOwed(context)) emptySet() else
        (recorded(context).filter { it.family?.groupId.equals(groupId, ignoreCase = true) }.mapNotNull { it.workspaceId } +
            recordedFolders(context).filter { it.family?.groupId.equals(groupId, ignoreCase = true) }.map { it.workspaceId } +
            familyFolders(context, groupId).flatMap(::names)).map { it.lowercase() }.toSet()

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

    fun removed(context: Context): List<Removed> = if (isOwed(context)) emptyList() else objects(readText(removedFile(context))).map { Removed(it.getString("id"), it.text("family"), it.text("name"), it.getInt("count")) }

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
        // A list that can't be told may name them still: the removal stays noted until it is put right.
        if (!isKnown(context)) throw KeptUnsure(KeptDoubt.UNREADABLE)
        fun theirs(group: String?, ws: String?) = group.equals(groupId, ignoreCase = true) && (workspaceId == null || workspaceId.equals(ws, ignoreCase = true))
        val folders = recordedFolders(context)
        if (folders.any { theirs(it.family?.groupId, it.workspaceId) }) writeFolders(context, folders.filterNot { theirs(it.family?.groupId, it.workspaceId) })
        val failures = failures(context)
        if (failures.any { theirs(it.groupId, it.workspaceId) }) writeFailures(context, failures.filterNot { theirs(it.groupId, it.workspaceId) })
        val entries = recorded(context)
        if (entries.any { theirs(it.family?.groupId, it.workspaceId) }) write(context, entries.filterNot { theirs(it.family?.groupId, it.workspaceId) })
    }
}
