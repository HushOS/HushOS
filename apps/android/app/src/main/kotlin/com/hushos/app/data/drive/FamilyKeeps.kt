package com.hushos.app.data.drive

import com.hushos.app.data.TransferQueue
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyUploads
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyEpoch
import com.hushos.app.data.vault.familyOf
import com.hushos.app.data.vault.isFamilyWorkspace
import com.hushos.app.data.vault.requireFamilyEpoch

/*
 * Keep on this phone for family folders: how a kept family file or folder is found and kept current, by its family folder's
 * own change feed (AreaIndex, what search and Recent read), never by this drive's catalogue nor a share's listing.
 *
 * One rule decides when anything kept from a family leaves the phone while the family stays, asked in one place
 * (forgetByFeed): the family's latest check ended accepted, this reading of the feed was made under that very check, and it
 * reaches at least as far as the reading the copy was kept by. Then a row in the Trash (its own or a folder's above it), a
 * tombstone, or the server's 404 for a node the whole feed leaves out says it is gone. A row that doesn't open yet, a folder
 * that can't be resolved, and a failed request say nothing. The family itself is the wipe's (KeptRemovals).
 */

/* What a reading of the feed says of one node. */
internal sealed interface FamilyStanding {
    /* It, or a folder above it, doesn't open here yet. */
    data object Unknown : FamilyStanding
    /* Deleted for good, or in the Trash, itself or with a folder above it. */
    data object Gone : FamilyStanding
    /* The feed doesn't name it: created since, or deleted so long ago that its tombstone went (the server is asked). */
    data object Omitted : FamilyStanding
    data class Here(val item: Opened) : FamilyStanding
}

internal fun Vault.familyStanding(index: AreaIndex, id: String): FamilyStanding {
    // What waits for a key is newer than any row held of it: nothing is said by the older one.
    if (index.pending.containsKey(id)) return FamilyStanding.Unknown
    if (id in index.tombstones) return FamilyStanding.Gone
    val row = item(index.ids[id] ?: return FamilyStanding.Omitted, id) ?: return FamilyStanding.Unknown
    var at: Opened = row
    repeat(256) {
        if (at.node.trashedAt != null) return FamilyStanding.Gone
        val above = at.node.parentId ?: return FamilyStanding.Here(row)
        if (index.pending.containsKey(above)) return FamilyStanding.Unknown
        if (above in index.tombstones) return FamilyStanding.Gone
        at = index.ids[above]?.let { item(it, above) } ?: return FamilyStanding.Unknown
    }
    return FamilyStanding.Unknown
}

/* Whether this reading may judge what was kept when the feed had been read to `seq` (the rule above). */
internal fun Vault.mayJudge(index: AreaIndex, seq: Int): Boolean =
    stands(index) && index.check != null && index.check == familyState.acceptedCheck(index.groupId) && index.cursor >= seq

/*
 * What is kept as `key` deleted on this reading's word, the rule asked again with the record as it is now, under the lock a
 * family's removal, its refusal and every record take: a newer keep meanwhile stays. False when it is still kept.
 */
internal fun Vault.forgetByFeed(index: AreaIndex, key: Offline.Key, folder: Boolean): Boolean = synchronized(familyCopiesLock) {
    if (!mayForget(index, key, folder)) return false
    if (seqOf(key, folder) == null) return true
    // Off the list, it is kept no more: bytes that couldn't be deleted yet are Offline.dropLeftovers'.
    (if (folder) Offline.forgetFolder(context, key) else Offline.forget(context, key)) || seqOf(key, folder) == null
}

private fun Vault.seqOf(key: Offline.Key, folder: Boolean): Int? = if (folder) Offline.folder(context, key)?.seq else Offline.entry(context, key)?.seq

/* Whether this reading may say so: never while it can't be told what is kept. */
private fun Vault.mayForget(index: AreaIndex, key: Offline.Key, folder: Boolean): Boolean =
    Offline.isKnown(context) && seqOf(key, folder)?.let { mayJudge(index, it) } != false

/* What left a family is still on this phone: it couldn't be deleted. */
internal class StillKept : Exception("This phone couldn’t delete the file. Try again.")

/*
 * Whether the server says a node its folder's whole feed leaves out is gone: its 404, for that workspace, given again once the
 * family folder itself was served after it (one refused as a whole answers 404 for everything in it). Any other answer is none.
 */
private fun Vault.goneByServer(index: AreaIndex, id: String, folder: Boolean): Boolean =
    notThere(index, id, folder) && served(index) && notThere(index, id, folder)

private fun Vault.served(index: AreaIndex): Boolean = try {
    api.changes(index.workspaceId, index.cursor, 1)
    true
} catch (_: NotFound) {
    false
}

private fun Vault.notThere(index: AreaIndex, id: String, folder: Boolean): Boolean = try {
    if (folder) api.children(id, index.workspaceId, null) else api.versions(id, index.workspaceId)
    false
} catch (gone: NotFound) {
    gone.answered()
}

/* The standing with an omission settled: gone on the server's word, else not said. */
internal fun Vault.settledStanding(index: AreaIndex, id: String, folder: Boolean): FamilyStanding =
    familyStanding(index, id).let { if (it != FamilyStanding.Omitted) it else if (goneByServer(index, id, folder)) FamilyStanding.Gone else FamilyStanding.Unknown }

/* A kept family folder as its feed holds it: its files, at any depth, none in the Trash. */
internal class FamilyReading(val index: AreaIndex, private val folderId: String, private val vault: Vault) {
    /* Each folder seen, to whether it is the kept folder or live under it; null when the feed can't place it yet. */
    private val within = HashMap<String, Boolean?>()

    private fun under(id: String, depth: Int = 0): Boolean? {
        if (id == folderId) return true
        if (within.containsKey(id)) return within[id]
        val row = index.ids[id]?.let { vault.item(it, id) }
        val parent = row?.node?.parentId
        val answer = when {
            index.pending.containsKey(id) -> null
            id in index.tombstones -> false
            row == null || depth >= 256 -> null
            row.node.trashedAt != null || parent == null -> false
            else -> under(parent, depth + 1)
        }
        within[id] = answer
        return answer
    }

    val files: List<Opened> = index.ids.entries.filter { (id, _) -> !index.pending.containsKey(id) }.mapNotNull { (id, ws) -> vault.item(ws, id) }
        .filter { !it.isFolder && it.node.currentVersion != null && it.node.trashedAt == null && it.node.parentId?.let { parent -> under(parent) } == true }
        .sortedBy { it.name.lowercase() }

    /* What its feed brought that doesn't open here (yet), where it is known to be in the folder. */
    val unread: List<NodeView> = index.pending.values.filter { node ->
        node.trashedAt == null && node.id !in index.tombstones && (node.isFolder || node.currentVersion != null) && node.parentId?.let { under(it) } == true
    }

    /* Whether a file kept with the folder is no longer in it: moved out, trashed or deleted. */
    private fun left(entry: Offline.Entry): Boolean = when (val standing = vault.settledStanding(index, entry.id, folder = false)) {
        FamilyStanding.Gone -> true
        is FamilyStanding.Here -> standing.item.node.parentId?.let { under(it) } == false
        else -> false
    }

    /* Off the phone: what came with the folder and left it, by the rule. */
    fun forgetWhatLeft(folder: Offline.Key) {
        val ids = files.map { it.id }.toSet()
        for (entry in Offline.entries(vault.context).filter { folder.brought(it) && it.id !in ids }) if (vault.mayJudge(index, entry.seq) && left(entry)) vault.forgetByFeed(index, entry.key, folder = false)
        val unopened = unread.map { it.id }.toSet()
        val failures = Offline.failures(vault.context).filter { folder.brought(it) && it.fileId !in ids && it.fileId !in unopened }
        for (failure in failures) Offline.clearFailure(vault.context, Offline.Key(failure.fileId, failure.workspaceId, failure.groupId))
    }
}

/* A family folder's files by its feed: the reading made now under the family's accepted check, or one made for it. */
internal fun Vault.familyReading(folder: Opened, groupId: String): FamilyReading =
    FamilyReading(areaIndexes[folder.node.workspaceId.lowercase()]?.takeIf { mayJudge(it, 0) } ?: areaNow(folder.node.workspaceId, groupId), folder.id, this)

/* The reading that may say anything of what was kept as `family`'s at `seq`; none while its family's latest check isn't accepted. */
private fun Vault.readingOf(workspaceId: String?, family: Offline.Family?, seq: Int): AreaIndex? =
    workspaceId?.let { areaIndexes[it.lowercase()] }?.takeIf { it.groupId.equals(family?.groupId, ignoreCase = true) && mayJudge(it, seq) }

/* Whether the copy of `item`'s version is here under the name it has now. */
internal fun Vault.keptAsIs(entry: Offline.Entry, item: Opened): Boolean = entry.name == item.name && Offline.isHere(context, entry.key, item)

/* One kept family file brought up to its current version and name, or off the phone when its folder's feed says it is gone. */
internal fun Vault.refreshFamilyKept(entry: Offline.Entry, progress: (Float) -> Unit) {
    val index = readingOf(entry.workspaceId, entry.family, entry.seq) ?: return
    when (val standing = settledStanding(index, entry.id, folder = false)) {
        FamilyStanding.Gone -> forgetByFeed(index, entry.key, folder = false)
        is FamilyStanding.Here -> if (!keptAsIs(entry, standing.item)) {
            if (standing.item.node.currentVersion?.id != entry.versionId) Offline.markBehind(context, entry.key)
            keepDownloaded(standing.item, epochAt = index.epoch, seq = index.cursor, progress = progress)
        }
        else -> return
    }
}

/* Whether refreshFamilyKept would fetch `entry` now: its file here, another version than the copy, and its family accepted. */
internal fun Vault.familyFileStale(entry: Offline.Entry): Boolean {
    val index = readingOf(entry.workspaceId, entry.family, entry.seq) ?: return false
    return (familyStanding(index, entry.id) as? FamilyStanding.Here)?.let { !Offline.isHere(context, entry.key, it.item) } ?: false
}

/*
 * Whether a kept family folder's job has anything to fetch: a file missing, out of date or renamed. What left the folder, and
 * one gone from its family folder (or in its Trash), leaves the phone here.
 */
internal fun Vault.familyFolderStale(folder: Offline.Folder): Boolean {
    val index = readingOf(folder.workspaceId, folder.family, folder.seq) ?: return false
    return when (settledStanding(index, folder.id, folder = true)) {
        FamilyStanding.Gone -> { forgetByFeed(index, folder.key, folder = true); false }
        is FamilyStanding.Here -> {
            val reading = FamilyReading(index, folder.id, this)
            reading.forgetWhatLeft(folder.key)
            keptDiffers(folder.key, reading.files) || unsaid(folder.key, reading.unread).isNotEmpty()
        }
        else -> false
    }
}

/*
 * Which record a row's kept copy is under: a family's only for a row that family's ledger opened (a share of the same node,
 * before its folder is proven the family's, has its own copy or none).
 */
fun Vault.keepKey(item: Opened): Offline.Key {
    val ws = item.node.workspaceId
    return Offline.Key(item.id, ws.ifEmpty { null }, if (isFamilyWorkspace(ws) && nodes.viaLedger(ws, item.id)) familyOf(ws) else null)
}

/* The copy of `item`'s current version kept on this phone for the row's own place, if any. Never on the main thread (Offline.kept). */
fun Vault.keptCopy(item: Opened): KeptFile? = Offline.kept(context, keepKey(item), item)

/* The same where it is readable, as an earlier HushOS kept it. */
fun Vault.keptReadable(item: Opened): java.io.File? = Offline.copy(context, keepKey(item), item)

/* A queued keep of a family file or folder, as its job runs it (KeepWorker): its own vault holds no family. */
object FamilyKeeps {
    /* How often one run tries to delete what left its family. */
    private const val TRIES = 3

    /* Tests: runs once the family was accepted and its feed read, before anything is kept (a removal another vault finds). */
    @Volatile internal var afterRead: (() -> Unit)? = null

    /*
     * The family accepted in this vault first (FamilyUploads.open: no answer is the network's, a removal says so and has
     * deleted what was kept), then the item found by its folder's feed and kept under the family's keys, every step held to
     * the folder's invalidation count as it was before that check. True when it is kept; false when it was gone and left the
     * phone. A file never kept that is gone is said; one that doesn't open yet, or can't be judged now, waits.
     */
    fun run(vault: Vault, family: TransferQueue.Family, id: String, folder: Boolean, progress: (fraction: Float, done: Int, total: Int) -> Unit): Boolean {
        val epoch = vault.familyEpoch(family.workspaceId)
        FamilyUploads.open(vault, family.groupId, family.workspaceId, null)
        val index = try {
            vault.areaNow(family.workspaceId, family.groupId)
        } catch (_: NotFound) {
            // The folder isn't served: the family's next check says whether it or this account went, never this.
            throw Unreachable()
        }
        afterRead?.invoke()
        vault.requireFamilyEpoch(family.workspaceId, epoch)
        val context = vault.context
        val key = Offline.Key(id, family.workspaceId, family.groupId)
        val kept = if (folder) Offline.folder(context, key) != null else Offline.isKept(context, key)
        when (val standing = vault.settledStanding(index, id, folder)) {
            FamilyStanding.Gone -> {
                // A newer keep, another check meanwhile, or a list that can't be told: judged again by the next run.
                if (!vault.mayForget(index, key, folder)) throw Unreachable()
                if (!folder && !kept) throw NotFound("This item no longer exists.")
                repeat(TRIES) {
                    if (vault.forgetByFeed(index, key, folder)) return false
                    if (!vault.mayForget(index, key, folder)) throw Unreachable()
                    com.hushos.app.data.transfers.Resumable.pause(1_000)
                }
                throw StillKept()
            }
            is FamilyStanding.Here -> if (standing.item.isFolder != folder) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
                else if (folder) vault.keepFolder(standing.item, epochAt = epoch, progress = progress)
                else vault.keepDownloaded(standing.item, epochAt = epoch, seq = index.cursor) { progress(it, 0, 1) }
            else -> throw Unreachable()
        }
        return true
    }
}
