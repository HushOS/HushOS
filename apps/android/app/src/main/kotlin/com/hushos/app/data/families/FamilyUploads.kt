package com.hushos.app.data.families

import com.hushos.app.data.TransferQueue
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.ItemUnreadable
import com.hushos.app.data.drive.KeyChangeConflict
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.Refused
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.olderThan
import com.hushos.app.data.drive.pullForWrite
import com.hushos.app.data.vault.Opened
import com.hushos.app.data.vault.Vault
import com.hushos.app.data.vault.familyOf
import com.hushos.app.data.vault.isFamilyWorkspace
import java.io.File

/*
 * A queued upload into a family folder, as its transfer job runs it (iOS's FamilyUploads): the job's own vault holds no
 * family, so it accepts the family itself first (Vault.jobFamilies: the same acceptance as the app's, never its sweep of
 * family copies), lists the folder through the ledger in its own workspace, then uploads through the vault's family
 * write path (`writing`, familyTarget, the final gate and the reply gate). Done again on every run: a run after the app or
 * the job was stopped (a WorkManager stop, the process killed) accepts the family again before anything is sealed.
 */
object FamilyUploads {
    /* What a waiting upload's row says (the web's FINISHING_KEY_CHANGE, iOS's KeyChangeWait.finishing). */
    const val FINISHING = "Finishing a key change…"
    /* What one that waited half an hour says (iOS's KeyChangeWait.gaveUp); and one into this person's own drive. */
    const val GAVE_UP = "This folder is being updated, so this wasn’t uploaded. Retry later."
    const val GAVE_UP_OWN = "The folder’s key change hasn’t finished, so this file wasn’t uploaded. Retry later."
    const val GIVE_UP_MS = 30 * 60 * 1000L
    /* A replacement whose file someone gave a newer version meanwhile (the web's VERSION_MOVED, iOS's KeyChangeWait.versionMoved). */
    const val VERSION_MOVED = "This file changed before it was uploaded. Upload it again to replace the newer version."

    private const val KEY_CHANGE_PENDING = "This folder’s keys changed: the key change has not reached it yet."
    private const val OLDER_WORKSPACE_KEY = "This folder was wrapped under an older workspace key."
    private const val OLDER_FOLDER_KEY = "This item was wrapped under an older folder key."

    /* Whether `message` is one of the ledger's own sentences for a key change this device hasn't followed yet. */
    fun keyChange(message: String?): Boolean = message == KEY_CHANGE_PENDING || message == OLDER_WORKSPACE_KEY || message == OLDER_FOLDER_KEY

    /*
     * Whether `error` is a key change not finished yet rather than a failure (iOS's KeyChangeWait.meets): the ledger's
     * key-change refusals (said or raw), the server's 409 `rotating`, a completion refused because a key change reached the
     * file while it went up (KeyChangeConflict), and once the upload has waited, its 409 `stale` or a file that doesn't open
     * yet. Never a landed upload.
     */
    fun waits(error: Throwable, waited: Boolean): Boolean {
        val message = error.message.orEmpty()
        if (error is FamilyFailure || error is com.hushos.core.CoreException) {
            return message == FamilyWords.keyChangeWords(KEY_CHANGE_PENDING) || keyChange(message)
        }
        if (error is KeyChangeConflict) return true
        // Its row doesn't open as the server lists it while a key change is on its way through.
        if (error is ItemUnreadable) return waited
        if (error is ApiError && error.status == 409) return error.code == "rotating" || (error.code == "stale" && waited)
        return false
    }

    /* A removal the family's own words say (route 3's not-member, or a folder let go of as one): its uploads end. */
    fun removed(error: Throwable): Boolean = error is FamilyFailure && error.message == FamilyWords.NOT_IN_FAMILY

    /*
     * The family opened in the job's vault: route 2 lists it and its sync accepts it (a not-member answer wipes it, as
     * the app's sync does, and says so; no answer is the network's, retried), then the folder (when one is given) is listed
     * in the family's workspace so its row opens through the ledger.
     */
    fun open(vault: Vault, groupId: String, workspaceId: String, folderId: String?) {
        openFamily(vault, groupId, workspaceId)
        folderId?.let { vault.listChildren(it, workspaceId) }
    }

    /* The id of that workspace's top folder, as the check found it. */
    private fun openFamily(vault: Vault, groupId: String, workspaceId: String): String? {
        val sync = vault.jobFamilies
        val summary = ofTheList { sync.list() }.firstOrNull { it.id.equals(groupId, ignoreCase = true) } ?: run {
            // Not listed: asked about as the app asks (route 5); only not-member is a removal. A family route 2 skipped
            // without a not-member answer is no answer yet: the job runs again later.
            val (_, gone) = ofTheList { sync.listReconciling() }
            if (gone.any { it.groupId.equals(groupId, ignoreCase = true) && it.state == FamilyState.Wiped }) throw FamilyFailure.notInFamily
            // The queued family itself, record or not: a process that died between the family's wipe and the end of its
            // uploads left no record for listReconciling to ask about, and the job would wait for ever.
            if (transient { sync.notMember(groupId) }) throw FamilyFailure.notInFamily
            throw Unreachable()
        }
        val areas = when (val state = sync.sync(summary)) {
            is FamilyState.Accepted -> state.view.areas
            FamilyState.Wiped -> throw FamilyFailure.notInFamily
            // No answer, a timeout, throttling or a server error anywhere in the sync (route 2, 5, 6, 25): the network's.
            is FamilyState.Failed -> throw when {
                state.again -> Unreachable()
                // This version is no longer served: the drive's refusal, so the upload waits for the update as any other does.
                state.outdated -> com.hushos.app.data.drive.ApiError(426, state.words, "unsupported")
                else -> FamilyFailure(state.words)
            }
            else -> throw FamilyFailure(FamilySync.checkWordsOf(state))
        }
        if (!vault.isFamilyWorkspace(workspaceId) || vault.familyOf(workspaceId)?.equals(groupId, ignoreCase = true) != true) {
            throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
        }
        return areas.firstOrNull { it.workspaceId.equals(workspaceId, ignoreCase = true) }?.root?.id
    }

    /*
     * The upload itself, after `open`: a replaced file found again in the family's workspace by its node, never by id alone,
     * and listed afresh on every look (a key change finishing between looks re-keys it; a row held from an earlier look
     * would be refused for good): where this vault last saw it, else the folder it was queued from, else where the feed
     * puts it (another member moved it, and those folders may be gone or in the trash). A new file goes into its folder.
     * `chosen` hears the file found before anything is sent (`notMoved`).
     */
    fun upload(vault: Vault, groupId: String, workspaceId: String, file: File, name: String, mime: String?, folderId: String, replacingId: String?,
               job: String, chosen: (Opened) -> Unit = {}, onBegun: (String) -> Unit = {}, thumbnail: ByteArray? = null, progress: (Float) -> Unit): Opened {
        val root = openFamily(vault, groupId, workspaceId)
        if (replacingId == null) return try {
            vault.listChildren(folderId, workspaceId)
            vault.upload(file, name, mime, folderId, null, thumbnail, job = job, progress = progress, onBegun = onBegun)
        } catch (error: Exception) {
            // Not asked without its top folder, or of it: nothing served would tell one folder gone from the whole drive refused.
            throw if (root == null || root.equals(folderId, ignoreCase = true)) error else vault.intoFolder(error, workspaceId, folderId, root)
        }
        val replacing = replacingId.let { id ->
            val last = vault.item(workspaceId, id)?.node?.parentId
            listedIn(vault, workspaceId, last, id) ?: listedIn(vault, workspaceId, folderId.takeIf { it != last }, id)
                ?: relocated(vault, workspaceId, id) ?: throw NotFound("This item no longer exists.")
        }.also(chosen)
        return vault.upload(file, name, mime, folderId, replacing, thumbnail, job = job, progress = progress, onBegun = onBegun)
    }

    /*
     * `nodeId`, a file of this account's own (or a share's), as the server serves it now, never the row held here: in `folderId`,
     * where it was last, or in `chosenIn`, else where the change feed has it since (another device moved it), at the version the
     * feed says. A key change between two looks re-keys it, and the row held would be refused for good.
     */
    fun served(vault: Vault, workspaceId: String, nodeId: String, folderId: String?, chosenIn: String? = null): Opened {
        val gone = { NotFound("This item no longer exists.") }
        listedIn(vault, workspaceId, folderId, nodeId)?.let { return it }
        if (chosenIn != folderId) listedIn(vault, workspaceId, chosenIn, nodeId)?.let { return it }
        if (!workspaceId.equals(vault.ownWorkspaceId, ignoreCase = true)) throw gone()
        // In the app's vault too: what it files is owed to the screens.
        vault.pullForWrite()
        val moved = vault.item(workspaceId, nodeId)?.node?.takeIf { it.parentId != folderId } ?: throw gone()
        return listedIn(vault, workspaceId, moved.parentId, nodeId)?.also { found -> moved.currentVersion?.id?.let { notMoved(found, it) } } ?: throw gone()
    }

    /*
     * Refuses a replacement of any version but the one the person chose to replace: someone's newer one is never written over
     * unseen. Its own words, never the server's `stale`, which a waiting upload takes for a key change (`waits`).
     */
    fun notMoved(found: Opened, chosen: String) {
        if (found.node.currentVersion?.id != chosen) throw Refused("Something changed", VERSION_MOVED)
    }

    /* A folder the server says is gone or in the trash: it holds nothing to look for (never the network's failure). */
    fun folderGone(error: Throwable): Boolean = error is NotFound || (error is ApiError && (error.status == 404 || error.code == "trashed"))

    /* `nodeId` as `folderId`, listed by the server now, holds it; null when it doesn't, or the folder is gone or in the trash. */
    private fun listedIn(vault: Vault, workspaceId: String, folderId: String?, nodeId: String): Opened? {
        folderId ?: return null
        val listed = try {
            // The row just served, never an older one this phone holds in its place: its version is what an upload goes over.
            vault.list(folderId, workspaceId, fresh = true, served = true)
        } catch (error: Exception) {
            if (folderGone(error)) return null
            throw error
        }
        // There, and not opening here: never said as gone. Unless this phone already holds a newer row of it than the one listed.
        listed.unread.firstOrNull { it.id.equals(nodeId, ignoreCase = true) }?.let { row ->
            return vault.item(workspaceId, nodeId)?.takeIf { row.olderThan(it.node) } ?: throw ItemUnreadable()
        }
        return listed.rows.firstOrNull { it.id.equals(nodeId, ignoreCase = true) && it.node.workspaceId.equals(workspaceId, ignoreCase = true) }
    }

    /*
     * A file the folders above no longer list (another member moved it): found by its workspace and node, in the folder
     * the workspace's change feed puts it in now, listed through the ledger. Null when the feed has it nowhere.
     */
    private fun relocated(vault: Vault, workspaceId: String, nodeId: String): Opened? {
        var cursor = 0
        var parent: String? = null
        var version: String? = null
        while (true) {
            val page = vault.api.changes(workspaceId, cursor)
            for (change in page.changes) {
                val node = change.node ?: continue
                if (node.id.equals(nodeId, ignoreCase = true) && node.workspaceId.equals(workspaceId, ignoreCase = true)) {
                    parent = node.parentId.takeIf { node.trashedAt == null }
                    version = node.currentVersion?.id
                }
            }
            if (!page.hasMore || page.nextCursor <= cursor) break
            cursor = page.nextCursor
        }
        return listedIn(vault, workspaceId, parent, nodeId)?.also { found -> version?.let { notMoved(found, it) } }
    }

    /* How long a waiting upload pauses between looks (iOS's and the web's cadence, never growing with the tries). */
    const val PAUSE_MS = 30_000L

    /*
     * `attempt` (the family opened and the file uploaded) until it lands, waiting out a key change in the job itself: a
     * look every PAUSE_MS, the family opened again each time, for GIVE_UP_MS from when the wait began (`since`, kept
     * across runs and process deaths by the caller, `mark` to keep it), then `gaveUp`. Anything else is thrown as it is.
     */
    fun <T> waitingOutKeyChanges(since: () -> Long?, mark: (Long) -> Unit, now: () -> Long, pause: (Long) -> Unit, waiting: () -> Unit,
                                 gaveUp: () -> Exception = { Refused(TransferQueue.KEY_CHANGE_TITLE, GAVE_UP) }, attempt: () -> T): T {
        while (true) {
            try {
                return attempt()
            } catch (error: Exception) {
                val began = since()
                if (!waits(error, waited = began != null)) throw error
                val start = began ?: now().also(mark)
                if (now() - start >= GIVE_UP_MS) throw gaveUp()
                waiting()
                pause(PAUSE_MS)
            }
        }
    }

    /* A group route without an answer: the network's, so the job runs again later. */
    /* A refused list says nothing of this family: the upload waits for one that comes. A server without families has none. */
    private fun <T> ofTheList(body: () -> T): T = try { transient(body) } catch (refused: Exception) {
        throw if (refused is com.hushos.app.data.drive.UnreadAnswer || (refused as? GroupsApiError)?.status == 403) Unreachable() else refused
    }

    private fun <T> transient(body: () -> T): T = try {
        body()
    } catch (error: GroupsApiError) {
        throw if (FamilySync.transient(error)) Unreachable() else error
    }
}
