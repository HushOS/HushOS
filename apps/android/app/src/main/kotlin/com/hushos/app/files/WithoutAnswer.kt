package com.hushos.app.files

import android.content.Context
import com.hushos.app.data.account.AppLock
import com.hushos.app.data.drive.CopiesHere
import com.hushos.app.data.drive.FamilyCopies
import com.hushos.app.data.drive.KeptRemovals
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.Shared
import com.hushos.app.data.drive.StandingNoes
import com.hushos.app.data.drive.copyKept
import com.hushos.app.data.drive.inPlace
import com.hushos.app.data.drive.kept
import com.hushos.app.data.families.FamilyRecords
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.WriteBacks
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.SessionEnded
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyEpoch
import org.json.JSONObject
import java.io.File
import java.util.UUID

/*
 * What another app may be handed of the copies on this phone while the server doesn't answer (`noAnswer`): a file kept here, or one
 * read by an app before and still in the cache, by one rule. It goes by what the server said last. All but the refusals of the second
 * rule is on the disk, so a start without a network judges the same (apps/android/docs/families.md, "Families in the Files app"):
 *
 * - App lock is off, and the session is the one signed in, which the server hasn't ended;
 * - no refusal of this version of the app, of the drive or of the family stands, as far as this process heard (`StandingNoes`);
 * - the feed was read to its end, and of a family folder by a check that accepted the family; nothing the server said since
 *   (`ItemsSaid`) puts the file, or a folder above it, in the Trash, elsewhere unknown, gone or out of this person's reach;
 * - the family still has the folder by this phone's record of it, with no end, removal or refusal of it left to finish;
 * - the copy is the very version the server said is the current one, and no save of the file waits here.
 *
 * It lists nothing, asks nothing, and hands over nothing by itself: whoever opens a file has asked the server first.
 */
internal object WithoutAnswer {
    /* One file, and the copy of it that may open. */
    class Copy(val workspaceId: String, val id: String, val groupId: String?, val version: String, val epoch: Long, val cached: File?, val entry: Offline.Entry?)

    /* This account's own drive, as this phone knows it; null where there is none, or one the server refused is still to be taken off the disk. */
    fun drive(vault: Vault): String? = if (vault.mirror.refusedHere) null else
        vault.mirror.document("workspace:${vault.api.session.userId}")?.let { runCatching { JSONObject(it).getString("workspaceId") }.getOrNull() }?.ifEmpty { null }

    /* Where a version's copy for other apps lies. */
    fun place(context: Context, workspaceId: String, id: String, groupId: String?, version: String): File? =
        if (groupId == null) File(context.cacheDir, "files/$id/$version") else FamilyCopies.folder(context.cacheDir, workspaceId)?.let { File(it, "files/${id.lowercase()}/$version") }

    /* `vault`: any of the session's, for what only it knows (a family's let-go it couldn't write down yet). Never on a call from the main thread. */
    fun copy(vault: Vault, workspaceId: String, id: String, groupId: String?): Copy? = try {
        val context = vault.context
        if (vault.closed || AppLock.isOn(context) || Shared.session(context) != vault.api.session) null else synchronized(FamilyCopies.LOCK) {
            val epoch = vault.familyEpoch(workspaceId)
            if (groupId != null && !stands(vault, groupId, workspaceId)) return@synchronized null
            val at = vault.said.standing(workspaceId, id) ?: return@synchronized null
            val slot = WriteBacks.slotOf(workspaceId, id)
            if (WriteBacks.pendingMeta(context, slot) != null) return@synchronized null
            // A save of the file landed: the version it made is the current one, which what was heard says too.
            if (WriteBacks.landing(context, slot)?.let { it.version != at.version } == true) return@synchronized null
            val entry = Offline.entry(context, Offline.Key(id, workspaceId, groupId))?.takeIf { it.versionId == at.version && !it.behind }
            val cached = place(context, workspaceId, id, groupId, at.version)?.takeIf { it.isFile }
            if (entry == null && cached == null) null else Copy(workspaceId, id, groupId, at.version, epoch, cached, entry)
        }
    } catch (error: Exception) {
        // What this phone knows can't be told now: nothing opens by it.
        if (error !is NotAuthenticated && error !is SessionEnded) android.util.Log.w("HushOSFiles", "a copy here couldn't be judged: ${error.javaClass.name}")
        null
    }

    /* Whether the family still has the folder, by all this phone has written down or still has to. */
    private fun stands(vault: Vault, groupId: String, workspaceId: String): Boolean {
        val user = vault.api.session.userId
        val workspace = workspaceId.lowercase()
        val records = FamilyRecords.of(vault.context)
        return records.read(user, groupId)?.areas?.any { it.equals(workspace, ignoreCase = true) } == true && records.readEnd(user, groupId) == null &&
            workspace !in vault.familyState.refusalsOwed && workspace !in vault.rowsOwed && !KeptRemovals.covers(vault.context, groupId, workspaceId)
    }

    /*
     * `copy` as a file another app can read, judged once more when that is there: making one takes a while. Null where the rule
     * no longer holds, or for another version by now. Last, right before it is handed over: a no to all files of the drive or
     * family that HushOS hasn't taken back (`StandingNoes`).
     */
    fun file(vault: Vault, copy: Copy): File? {
        val kept = if (copy.cached != null) null else copy.entry?.let { Offline.kept(vault.context, it) } ?: return null
        val file = copy.cached ?: vault.inPlace(kept) ?: (place(vault.context, copy.workspaceId, copy.id, copy.groupId, copy.version) ?: return null).also { file ->
            // Made for this read alone, so two reads never write one file; the first to be whole stays.
            val incoming = if (copy.groupId == null) File(vault.context.cacheDir, "${HushOSDocumentsProvider.INCOMING}/${UUID.randomUUID()}") else File(file.parentFile, "incoming-${UUID.randomUUID()}")
            try {
                if (!vault.copyKept(kept, incoming, copy.workspaceId, copy.epoch)) return null
                synchronized(FamilyCopies.LOCK) {
                    if (vault.familyEpoch(copy.workspaceId) != copy.epoch) return null
                    Reservations.whileAccount(vault.ledgerGeneration) { file.parentFile?.mkdirs(); file.isFile || incoming.renameTo(file) } ?: throw SessionEnded()
                }
            } finally { incoming.delete() }
        }
        val now = copy(vault, copy.workspaceId, copy.id, copy.groupId) ?: return null
        val whose = setOf(copy.workspaceId.lowercase()) + if (copy.groupId == null) setOf(StandingNoes.OWN) else setOf(StandingNoes.FAMILIES, copy.groupId.lowercase())
        return file.takeIf { now.version == copy.version && now.epoch == copy.epoch && it.isFile && !StandingNoes.of(vault.api.session).stands(whose) }
    }

    /* Whether any copy of the file is here, whatever its version: where one is, the server is asked first. */
    fun isHere(vault: Vault, workspaceId: String, id: String, groupId: String?): Boolean =
        CopiesHere.read(vault.context, workspaceId, id, drive = groupId == null) || Offline.entry(vault.context, Offline.Key(id, workspaceId, groupId)) != null
}

/*
 * What the server says of `item`'s file as it gives the address of the version that is here: whether the file still is that version,
 * in that folder. False where it is another by now, which is looked at anew; thrown where it is in the Trash.
 */
internal fun Vault.asServed(item: Opened): Boolean {
    val version = item.node.currentVersion?.id ?: return true
    val now = api.fileOfVersion(version, item.node.workspaceId)
    if (now.trashedAt != null) throw java.io.FileNotFoundException("This item no longer exists.")
    return now.id.equals(item.id, ignoreCase = true) && now.currentVersion?.id.equals(version, ignoreCase = true) && now.parentId.equals(item.node.parentId, ignoreCase = true)
}
