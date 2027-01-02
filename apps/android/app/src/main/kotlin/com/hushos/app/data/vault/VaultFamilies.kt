package com.hushos.app.data.vault

import com.hushos.app.data.drive.whole
import com.hushos.app.data.account.Auth
import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.FamilyCopies
import com.hushos.app.data.drive.KeptRemovals
import com.hushos.app.data.drive.Mirror
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.Offline
import com.hushos.app.data.drive.Refused
import com.hushos.app.data.drive.ShareCopies
import com.hushos.app.data.drive.Unreachable
import com.hushos.app.data.drive.kept
import com.hushos.app.data.drive.olderThan
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyGuardConflict
import com.hushos.app.data.families.FamilyKeyLocks
import com.hushos.app.data.families.FamilyRecords
import com.hushos.app.data.families.FamilyUnavailable
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.families.GuardDebt
import com.hushos.app.data.families.groupPin
import com.hushos.app.data.families.markFamilyChecks
import com.hushos.app.data.families.setGroupPin
import com.hushos.app.data.transfers.ArchiveSessions
import com.hushos.app.data.transfers.OpenArchive
import com.hushos.app.data.transfers.WriteBacks
import com.hushos.app.data.transfers.archiveScope
import com.hushos.app.data.trust.ContactPin
import com.hushos.app.data.trust.GuardLate
import com.hushos.app.data.trust.GuardUnsaved
import com.hushos.app.data.trust.Trust
import com.hushos.app.data.trust.effectivePins
import com.hushos.core.FamilyGuard
import com.hushos.core.FamilyChecked
import com.hushos.core.GroupPin
import com.hushos.core.PinHistory
import com.hushos.core.IdentityEnvelope
import com.hushos.core.IdentityKeys
import com.hushos.core.OwnIdentities
import com.hushos.core.ServedKeys
import com.hushos.core.ServedNodeKey
import com.hushos.core.Integrity
import com.hushos.core.NodeKeyContext
import com.hushos.core.ServedRecord
import com.hushos.core.base64urlDecode
import com.hushos.core.nodeWrap
import com.hushos.core.randomBytes
import kotlinx.coroutines.asContextElement
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ConcurrentHashMap

/*
 * The vault's side of families (docs/groups-mobile-plan.md, Android 1; iOS's Vault+Families.swift): the area ledger
 * opened for this account, the settings handed to it, family folder nodes opened through it, the family guard and the
 * write barrier, and every change refused in a family folder (writes there are Android 2).
 */

/* A node's key envelopes as the area ledger takes them: a root's parent is its workspace; the previous ones while a walk runs. */
internal fun servedKey(served: NodeView): ServedNodeKey {
    // Read back first, or refused: never taken for a row without the keys from before.
    val node = served.whole()
    val raw = runCatching { JSONObject(node.rawJson) }.getOrNull()
    fun long(name: String) = raw?.takeIf { it.has(name) && !it.isNull(name) }?.optLong(name)?.toULong()
    return ServedNodeKey(
        node.id, node.parentId ?: node.workspaceId, node.parentKeyEpoch, node.keyEpoch, base64urlDecode(node.keyEnvelope),
        raw?.takeIf { it.has("prevKeyEnvelope") && !it.isNull("prevKeyEnvelope") }?.optString("prevKeyEnvelope")?.let(::base64urlDecode),
        long("prevKeyEpoch"), long("prevParentKeyEpoch"),
    )
}

/*
 * The ledger opened for this account: its user id and current signing key and the account root, then the account's own
 * workspace, so a family whose member list names it can never lock the drive. Called before every family sync.
 */
/* The account's id as the core's group calls take it: a lowercase UUID (the server's own ids already are). */
internal val Vault.familyUserId: String get() = api.session.userId.lowercase()

internal fun Vault.prepareLedger() {
    val keys = identityKeys()
    areaLedger.openAccount(familyUserId, base64urlDecode(keys.signingPublicKey), unlockAccount())
    val view = loadWorkspace()
    workspaceKeyBytes()?.let { areaLedger.openPersonalWorkspace(view.workspaceId, view.grant?.grant?.workspaceKeyVersion ?: 1uL, it) }
}

/*
 * The settings document handed to the ledger as the server served it: the ledger opens the settings key under the
 * account root and the document under it, and takes the family pins (its marks) from what it opened itself. None
 * stored is "no settings"; a version 1 row (served as none at a later sequence) is legacy, which opens nowhere.
 */
internal fun Vault.useForFamilies(stored: Auth.StoredSettings) {
    val envelope = stored.envelope
    when {
        envelope == null && stored.sequence == 0uL -> areaLedger.useSettingsEnvelope(familyUserId, null, null)
        envelope != null && envelope.version == 2u -> areaLedger.useSettingsEnvelope(familyUserId, stored.key, envelope)
        else -> areaLedger.legacySettings(familyUserId)
    }
}

/*
 * The settings read afresh, handed to the ledger as marks, and this family's pin: null for none, refused when it doesn't
 * read. Every family act reads them so before it sends anything. `look`: a sync's own acceptance and settle, which one
 * read serves (Vault.settingsToLook); a save that lost to another device moves the generation, so the acceptance that
 * follows reads afresh.
 */
internal fun Vault.familyPin(groupId: String, look: Boolean = false): GroupPin? {
    val (settings, stored) = if (look) settingsToLook() else settingsServed()
    useForFamilies(stored)
    return settings.groupPin(groupId)
}

/*
 * Compare and set: `pin` saved as the family's mark only while the stored one is still `expected` (read again on every
 * attempt). False when it changed meanwhile, and nothing was saved. The first-use marker and the `before` records go in
 * the same save, derived from what each attempt read, with a record of what vouched for this acceptance (7.2).
 */
internal fun Vault.saveGroupPin(groupId: String, expected: GroupPin?, pin: GroupPin, checked: FamilyChecked?, now: String): Boolean {
    class Moved : Exception()
    return try {
        updateSettings { settings ->
            if (settings.groupPin(groupId) != expected) throw Moved()
            settings.markFamilyChecks(now, groupId to checked)
            settings.setGroupPin(groupId, pin)
        }
        true
    } catch (_: Moved) {
        false
    }
}

/* This account's identities as acceptance checks its own entries: those with post-quantum keys, the current one first. */
internal fun Vault.ownIdentities(): OwnIdentities = OwnIdentities(familyUserId, identities(strict = true).mapNotNull { keys ->
    val mlDsa = keys.mlDsaPublicKey ?: return@mapNotNull null
    val kem = keys.kemPublicKey ?: return@mapNotNull null
    ServedKeys(keys.keyVersion, keys.encryptionPublicKey, keys.signingPublicKey, mlDsa, kem)
})

/*
 * The keys this account signs with for a family (its id, or one of its folders'): those in use, but for the time between
 * this account's upgrade and the member list that names its new ones, when only the ones it replaced count there (the core
 * says which).
 */
internal fun Vault.listedKeys(family: String): IdentityKeys =
    areaLedger.listedKeyVersion(ownIdentities(), family)?.let { listed -> identities(strict = true).firstOrNull { it.keyVersion == listed } } ?: identityKeys()

/*
 * The same as the server serves them, for the calls the ledger opens them in. This account's identity is asked for first: one
 * another device upgraded since is no answer to which of those held here the list names.
 */
internal fun Vault.listedIdentity(family: String): IdentityEnvelope = servedIdentityKeys().let {
    areaLedger.listedKeyVersion(ownIdentities(), family)?.let { identityEnvelope(it) } ?: Auth.identity(context, api.session)
}

/*
 * This account's identity envelope at `version`, for the ledger to open under the account root (it proves it is this
 * account's own): the one served now, or an earlier one from the history.
 */
internal fun Vault.identityEnvelope(version: ULong): IdentityEnvelope {
    val current = Auth.identity(context, api.session)
    if (current.keyVersion == version) return current
    return Auth.identityHistory(context, api.session).firstOrNull { it.keyVersion == version }
        ?: throw FamilyFailure("This folder was shared with keys you no longer have.")
}

/* The account key's version, as the personal workspace's grant names it: what a self-grant names. */
internal fun Vault.accountKeyVersion(): ULong = loadWorkspace().grant?.grant?.keyVersion ?: throw ApiError(404, "No workspace grant")

/* Route 25 named these as family folders of `groupId`: never opened under a key from the personal path, for the session. */
internal fun Vault.noteFamilyWorkspaces(ids: List<String>, groupId: String) {
    val own = ownWorkspaceId?.lowercase()
    // Under the lock a share mount, an open and a write's answer keep their rows under: proven and emptied at once, so
    // nothing kept by another way lands between the two.
    val gone = HashSet<String>()
    val proven = HashSet<String>()
    val purged = HashSet<String>()
    val closing = synchronized(familyCopiesLock) {
        for (id in ids.map { it.lowercase() }) {
            if (id == own) continue
            // Newly proven a family folder: whatever this phone held of it came some other way (a share mount), never
            // through the family's ledger, and goes.
            if (familyAreas.put(id, groupId.lowercase()) == null) {
                val held = nodes.forgetWorkspace(id)
                gone.addAll(held)
                val ids = purgeShareCopies(id, held, groupId)
                familyPurged.addAll(ids)
                purged.addAll(ids)
                proven.add(id)
            }
        }
        // A zip open from it by a share holds that share's content key: revoked in the same step as the proof (no
        // piece is written after), and closed below, outside the lock, its downloads with it.
        ArchiveSessions.shared.revoke(familyState, proven, nodes = purged)
    }
    ArchiveSessions.shared.finish(closing)
    forgetParents(gone)
    if (proven.isNotEmpty()) familyState.revoked()
}

/*
 * What this phone kept of a folder before it was proven a family's (a share's): its files kept on this phone, its kept
 * folders (never what was kept as this very family's: those go with the family, letGoOfKept), and the plaintext copies opened from it (opened/, the Files app's files/ and edits/, old thumbnails/), none of
 * them under opened/family/<workspace> where a family's clear looks. Under the copies lock, with the proof. The ids.
 */
private fun Vault.purgeShareCopies(workspaceId: String, held: Set<String>, groupId: String): Set<String> {
    val ws = workspaceId.lowercase()
    fun theirs(family: Offline.Family?) = family != null && family.groupId.equals(groupId, ignoreCase = true)
    val folders = Offline.folders(context).filter { it.workspaceId.equals(ws, ignoreCase = true) && !theirs(it.family) }
    for (folder in folders) Offline.forgetFolder(context, folder.key)
    // An entry kept before its workspace was recorded counts when this phone held its row there.
    val kept = Offline.entries(context).filter { !theirs(it.family) && (it.workspaceId?.equals(ws, ignoreCase = true) ?: (it.id in held)) }
    for (entry in kept) Offline.forget(context, entry.key)
    val ids = held + folders.map { it.id } + kept.map { it.id }
    // Every copy opened from it as a share, whichever process or session opened it: its workspace's folder, whole.
    ShareCopies.folder(context.cacheDir, ws)?.deleteRecursively()
    // Node ids name folders here only when they are ids (never "family", "..", or a path).
    for (id in ids.filter { FamilyRecords.valid(it) }) {
        for (place in listOf("opened", "files", "edits", "thumbnails")) File(File(context.cacheDir, place), id.lowercase()).deleteRecursively()
        // The Files app's edits of it, kept under filesDir (WriteBacks.EDITS), go with the rest.
        File(context.filesDir, "${WriteBacks.EDITS}/personal/${id.lowercase()}").deleteRecursively()
        if (id != id.lowercase()) for (place in listOf("opened", "files", "edits", "thumbnails")) File(File(context.cacheDir, place), id).deleteRecursively()
    }
    return ids
}

/* The list of what is kept can be told now, and maybe couldn't when a folder was proven a family's: what was kept of it as a share's goes. */
internal fun Vault.purgeKeptShares() = synchronized(familyCopiesLock) {
    for ((workspaceId, groupId) in familyAreas) familyPurged.addAll(purgeShareCopies(workspaceId, emptySet(), groupId))
}

/* The ids a family's proof purged since the last call: their rows, thumbnails and kept entries leave the screens. */
fun Vault.drainFamilyPurged(): Set<String> {
    val out = familyPurged.toSet()
    familyPurged.removeAll(out)
    return out
}

/*
 * Every write's last word, right before it is sent (DriveApi.beforeWrite), under the lock a family's proof takes (iOS's
 * finalGate): never into a workspace a family whose guard is owed holds, and into a family folder only a write that
 * decided at its entry to write as the family's (familyTarget, under the ledger's keys), still writable now. A write
 * begun on a share's or this account's path (sealed under their keys) into a folder proven a family's since is refused,
 * as is any write that declared nothing.
 */
internal fun Vault.finalWriteGate(workspaceId: String) {
    beforeWriteGate?.invoke(workspaceId)
    awaitingGuards(workspaceId) {
        synchronized(familyCopiesLock) {
            // A session that ended (a sign-out, another sign-in) writes nothing more, from any of its vaults.
            // The app locked is no such end for a file that was being sealed (`SessionCalls.overALock`).
            if (closed && !(locked && api.calls.outlasting)) throw SessionEnded()
            if (heldUnderOwedGuard(workspaceId)) throw GuardUnsaved()
            if (!isFamilyWorkspace(workspaceId)) return@synchronized
            if (WriteIntent.decision(workspaceId) != true) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
            // Never sent once its folder was let go of since the write began (a removal, a fork, a refusal meanwhile, in
            // another of the session's vaults too): the family's words, before anything leaves.
            WriteIntent.epoch(workspaceId)?.let { began -> familyWordsSince(workspaceId, began)?.let { throw FamilyFailure(it) } }
            familyTarget(workspaceId)
        }
    }
}

/*
 * What a write decided at its entry for each workspace it writes into (iOS's WriteIntent): the first decision stands,
 * whatever a check run later finds. Carried to the final gate on the write's thread, and across a suspended write's
 * dispatchers (writingSuspend).
 */
internal class WriteEntry {
    private val decided = ConcurrentHashMap<String, Boolean>()
    private val epochs = ConcurrentHashMap<String, Long>()
    fun record(workspaceId: String, family: Boolean, epoch: Long = 0L) {
        if (decided.putIfAbsent(workspaceId.lowercase(), family) == null && family) epochs[workspaceId.lowercase()] = epoch
    }
    fun decision(workspaceId: String): Boolean? = decided[workspaceId.lowercase()]
    fun epoch(workspaceId: String): Long? = epochs[workspaceId.lowercase()]
}

internal object WriteIntent {
    val current = ThreadLocal<WriteEntry?>()
    fun record(workspaceId: String, family: Boolean, epoch: Long = 0L) { current.get()?.record(workspaceId, family, epoch) }
    fun decision(workspaceId: String): Boolean? = current.get()?.decision(workspaceId)
    /* The family folder's invalidation count when the write decided to write as the family's: an answer kept only while it stands. */
    fun epoch(workspaceId: String): Long? = current.get()?.epoch(workspaceId)
}

/* A write's body with its own record of what it decided at entry; a write inside another (a copy's folder) shares it. */
internal fun <T> writing(body: () -> T): T {
    if (WriteIntent.current.get() != null) return body()
    WriteIntent.current.set(WriteEntry())
    try {
        return body()
    } finally {
        WriteIntent.current.remove()
    }
}

/* What is read for its own sake while a write runs (a family's check): judged as any read, not by what the write began with. */
internal fun <T> outsideWrite(body: () -> T): T {
    val entry = WriteIntent.current.get() ?: return body()
    WriteIntent.current.remove()
    try {
        return body()
    } finally {
        WriteIntent.current.set(entry)
    }
}

/* The same for a write that suspends: its record follows it onto every thread it resumes on. */
internal suspend fun <T> writingSuspend(body: suspend () -> T): T {
    val entry = WriteIntent.current.get() ?: WriteEntry()
    return kotlinx.coroutines.withContext(WriteIntent.current.asContextElement(entry)) { body() }
}

/*
 * Whether a write lands in a family folder, and if so whether it may be written now (iOS's familyTarget): the ledger's
 * `require_writable` (not checked against a committed chain, keys changed, no root seen at the write version: refused
 * in the core's words). A folder proven a family's that the ledger doesn't hold (its family not open in this vault: a
 * job's, the Files app's, or one let go of) takes nothing until the family is opened again; it never falls back to the
 * personal key path. Records the decision for the final gate.
 */
internal fun Vault.familyTarget(workspaceId: String): Boolean {
    heldBarrier(workspaceId)
    if (!isFamilyWorkspace(workspaceId)) {
        WriteIntent.record(workspaceId, false)
        return false
    }
    if (!areaLedger.isArea(workspaceId)) throw FamilyFailure(FamilyWords.OPEN_AGAIN)
    requireGuardKept(workspaceId)
    try {
        areaLedger.requireWritable(workspaceId)
    } catch (refused: com.hushos.core.CoreException) {
        throw FamilyFailure(FamilyWords.keyChangeWords(refused.message.orEmpty()), refused.message)
    }
    // The folder's invalidation count as the write begins: a removal, a fork or a refusal while it is on its way moves it,
    // and its answer is then never kept (Vault.adopt), as an open begun before a forget keeps nothing.
    WriteIntent.record(workspaceId, true, familyEpoch(workspaceId))
    return true
}

/*
 * The key of a family folder node a write puts something under (its metadata, a version), at the epoch it was opened
 * at: the ledger's writable key only, never one reached through a key a key change replaces.
 */
internal fun Vault.writableKey(item: Opened): ByteArray {
    requireGuardKept(item.node.workspaceId)
    val held = try {
        areaLedger.writableNodeKey(item.node.workspaceId, item.id)
    } catch (refused: com.hushos.core.CoreException) {
        throw FamilyFailure(FamilyWords.keyChangeWords(refused.message.orEmpty()))
    } ?: throw ApiError(500, "Open the containing folder first.")
    if (held.epoch != item.node.keyEpoch) throw Refused("Nothing was changed", "This item changed. Refresh and try again.")
    return held.key
}

/*
 * A new node's key and its envelope under `parent`: in a family folder made and wrapped by the ledger (never under a
 * parent key it doesn't hold rooted at the folder's write version); in any other drive under the parent's key as this
 * vault opened it. Not `held`: the ledger keeps nothing of it, for an id another device may have used, whose own key it
 * would replace.
 */
internal fun Vault.newNodeKey(id: String, parent: Opened, keyEpoch: ULong, family: Boolean, held: Boolean = true): Pair<ByteArray, ByteArray> {
    val ws = parent.node.workspaceId
    if (family) {
        // The choke point every new family node passes: never a key made under an acceptance whose guard is owed.
        requireGuardKept(ws)
        val made = try {
            // Never while a walk's batch holds keys pending in this folder: its parent's might be one the server refuses.
            FamilyKeyLocks.hold(ws) {
                if (held) areaLedger.newNodeKey(ws, id, parent.id, parent.node.keyEpoch, keyEpoch)
                else areaLedger.unheldNodeKey(ws, id, parent.id, parent.node.keyEpoch, keyEpoch)
            }
        } catch (refused: com.hushos.core.CoreException) {
            throw FamilyFailure(FamilyWords.keyChangeWords(refused.message.orEmpty()))
        }
        return made.key to made.keyEnvelope
    }
    val parentKey = nodes.key(parent) ?: throw ApiError(500, "Open the containing folder first.")
    val key = randomBytes(32u)
    return key to nodeWrap(NodeKeyContext(ws, id, parent.id, parent.node.keyEpoch, keyEpoch), parentKey, key)
}

/*
 * The form a family folder record is signed again with (a rename's, a replacement's name): as the family's member list
 * judges it (FamilySync.prior, the core's copy_form), never the personal trust set. A refusal is final; no answer is the
 * network's.
 */
internal fun Vault.familyPrior(record: ServedRecord, workspaceId: String): Integrity = try {
    (familyJudge ?: throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)).prior(record, workspaceId)
} catch (error: Exception) {
    if (error is Unreachable || error is NotAuthenticated || error is SessionEnded) throw error
    throw Refused("Nothing was changed", "HushOS couldn’t check who wrote this, so nothing was changed. Try again later.")
}

/*
 * Once per session state: the family folders the device records of this account keep (proven by route 25 in an earlier
 * session), named family folders, so a vault in a process the app hasn't synced in yet never takes them for shares.
 */
internal fun Vault.seedFamilyAreas() {
    if (familyState.seeded) return
    synchronized(familyCopiesLock) {
        if (familyState.seeded) return
        // A removal whose kept copies were still being deleted when the process died: nothing lists what it covers, and it is
        // finished in the background (a sign-in opens the vault on the main thread).
        KeptRemovals.finishAtStart(context, api.session.userId, ledgerGeneration)
        val records = FamilyRecords.of(context)
        val user = api.session.userId.lowercase()
        val own = ownWorkspaceId?.lowercase()
        for (group in runCatching { records.groups(user) }.getOrDefault(emptyList())) {
            val areas = runCatching { records.read(user, group)?.areas }.getOrNull().orEmpty()
            for (id in areas.map { it.lowercase() }) if (id != own) familyAreas.putIfAbsent(id, group.lowercase())
        }
        sweepLegacyOpened()
        familyState.seeded = true
    }
}

/*
 * Copies an earlier release left flat under opened/<node> (a received share's among them, which a proof can't find by
 * workspace): each one this account's own drive doesn't hold (its mirror) goes, being only a copy to download again.
 * Old thumbnails/ copies go whole (nothing writes there now). Under the copies lock, once per session state.
 */
private fun Vault.sweepLegacyOpened() {
    val opened = File(context.cacheDir, "opened")
    val names = opened.list().orEmpty().filter { FamilyRecords.valid(it.lowercase()) }
    if (names.isNotEmpty()) {
        val mirror = runCatching { Mirror.shared(context) }.getOrNull()
        for (name in names) {
            val own = runCatching { mirror?.holds(name) == true }.getOrDefault(false)
            if (!own) File(opened, name).deleteRecursively()
        }
    }
    File(context.cacheDir, "thumbnails").deleteRecursively()
}

/* A share into a family's folder: proven, let go of, or held by a barrier still up. Checked again where it is kept. */
internal fun Vault.shareIntoFamily(workspaceId: String): Boolean {
    val id = workspaceId.lowercase()
    return isFamilyWorkspace(id) || familyEpochs.containsKey(id) || heldUnderOwedGuard(id)
}

/*
 * Held for the write barrier (a roster's word, familyHeld): never a family folder by it, and held for every family that
 * named it. Only route 25 with the id check (noteFamilyWorkspaces) makes a workspace a family folder.
 */
internal fun Vault.holdAsFamilyWorkspaces(ids: Collection<String>, groupId: String) {
    val own = ownWorkspaceId?.lowercase()
    synchronized(familyCopiesLock) {
        for (id in ids.map { it.lowercase() }) if (id != own) familyHeld.computeIfAbsent(id) { ConcurrentHashMap.newKeySet() }.add(groupId.lowercase())
    }
}

/* Held by a family whose guard is still owed: the barrier is up over it. Never past the guard's store, never ownership. */
internal fun Vault.heldUnderOwedGuard(workspaceId: String): Boolean =
    familyHeld[workspaceId.lowercase()]?.any { it in familyGuardOwed } == true

/*
 * Whether a workspace is a family folder, as far as this session knows: proven by route 25 and the id check, once named
 * always. Not by a member list's word (the ledger's own idea of its areas counts every folder a roster names, a share's
 * included), so a hostile roster never turns a share into a family folder here.
 */
fun Vault.isFamilyWorkspace(workspaceId: String): Boolean = familyAreas.containsKey(workspaceId.lowercase())

/* The family a family folder belongs to. */
fun Vault.familyOf(workspaceId: String): String? = familyAreas[workspaceId.lowercase()]

/* A family folder's top folder, listed through the ledger afresh (not from what this process opened before). */
internal fun Vault.openListed(node: NodeView): Opened = synchronized(this) {
    // Through the ledger only: a node of any workspace not named a family folder is refused before any cache is touched.
    if (!isFamilyWorkspace(node.workspaceId)) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
    // A newer row of it already held stays: an older listing never replaces it.
    val item = open(node, afresh = true)
    node.parentId?.let { rememberParent(node.id, it) }
    item
}

/*
 * Everything opened in these family folders, forgotten (the web's deleteMirrors): keys, opened rows and their ids in the
 * node-to-parent index, and the plaintext copies opened from them in any session. Only family folders: a member list
 * naming the personal drive never clears it here (its copies are never under a family folder's). The node ids. `rows`: the
 * sealed rows kept in the mirror go too; false for a family only refused, whose rows wait there for a check to accept it.
 */
internal fun Vault.forgetWorkspaces(ids: Collection<String>, words: String = FamilyWords.OPEN_AGAIN, rows: Boolean = true): Set<String> {
    // Invalidated first, then the copies deleted, under the lock family downloads write under: none writes after this.
    // Rows and keys dropped under it too, so an open that asked the ledger before this either lands first and is dropped
    // here, or finds the count moved and keeps nothing. Never this account's own drive, whatever a member list names.
    val gone = HashSet<String>()
    // Never this account's own drive: its count never moves for a family's forget (an archive of it is held to that count).
    val theirs = ids.filter { !it.equals(ownWorkspaceId, ignoreCase = true) }
    val closing = synchronized(familyCopiesLock) {
        // An ended session's cleanup touches nothing: the copies there now may be the next session's.
        if (closed) return gone
        for (id in theirs) familyEpochs.compute(id.lowercase()) { _, old -> ((old?.first ?: 0L) + 1) to words }
        FamilyCopies.delete(context.cacheDir, theirs)
        // The sealed thumbnails and rows kept of them too: what is still on its way finds the count moved and is not kept
        // (Vault.thumbnail, FamilyMirror.commit).
        val went = letGoKept(theirs, rows)
        val named = theirs.mapTo(HashSet()) { it.lowercase() }
        if (went) familyState.refusalsOwed.removeAll(named)
        when {
            went && rows -> rowsOwed.removeAll(named)
            rows -> rowsOwed.addAll(named)
            !went -> familyState.refusalsOwed.addAll(named)
        }
        for (id in theirs) gone.addAll(nodes.forgetWorkspace(id))
        // Its zips, idle ones included, revoked in the same step as the count (by node too: a kept zip known only by
        // its node), and closed below, outside the lock: their keys don't wait for a next call to find the count moved.
        ArchiveSessions.shared.revoke(familyState, theirs, nodes = gone)
    }
    ArchiveSessions.shared.finish(closing, words)
    forgetParents(gone)
    if (theirs.isNotEmpty()) familyState.revoked()
    return gone
}

/* Whether the sealed rows and the small pictures kept of these folders went: each is tried whatever became of the other. */
private fun Vault.letGoKept(ids: Collection<String>, rows: Boolean): Boolean {
    val pictures = thumbnails.letGo(ids)
    return runCatching { familyMirror.letGo(ids, rows) }.isSuccess && pictures
}

/*
 * Whether no sealed row or small picture of these family folders is left by a let-go that failed, which is tried once
 * more. Asked before the record that names them goes: without it nothing would find those rows again.
 */
internal fun Vault.rowsGone(ids: Collection<String>): Boolean = synchronized(familyCopiesLock) {
    val owed = ids.map { it.lowercase() }.filter { it in rowsOwed }
    // An ended session deletes nothing: what is there now may be the next one's.
    if (owed.isEmpty() || closed) return true
    letGoKept(owed, rows = true).also { went -> if (went) owed.toSet().let { rowsOwed.removeAll(it); familyState.refusalsOwed.removeAll(it) } }
}

/*
 * Whether the mirror knows of every refusal of these family folders (null: of every one), trying again the ones it wouldn't
 * take: until it does, the copy keeps its mark, and what another vault asked for before the refusal may still be kept. No sealed
 * row goes by it.
 */
internal fun Vault.refusalsKept(ids: Collection<String>? = null): Boolean = synchronized(familyCopiesLock) {
    val owed = ids?.map { it.lowercase() }?.filter { it in familyState.refusalsOwed } ?: familyState.refusalsOwed.toList()
    // An ended session's are nobody's: the store is emptied with it, and what is there now may be the next one's.
    if (owed.isEmpty() || closed) return true
    letGoKept(owed, rows = false).also { went -> if (went) familyState.refusalsOwed.removeAll(owed.toSet()) }
}

/*
 * The plaintext copies of these family folders, deleted (a family's clear on screen): under the copies lock, moving
 * their invalidation counts first so no download of them writes after, and never from a vault whose session ended.
 */
fun Vault.forgetFamilyCopies(ids: Collection<String>) {
    synchronized(familyCopiesLock) {
        if (closed) return
        for (id in ids) familyEpochs.compute(id.lowercase()) { _, old -> ((old?.first ?: 0L) + 1) to FamilyWords.OPEN_AGAIN }
        FamilyCopies.delete(context.cacheDir, ids)
    }
    if (ids.isNotEmpty()) familyState.revoked()
}

/*
 * What other apps wrote to the files of a family that ended and that was never sent, deleted: only FamilySync.end asks. First
 * `found` hears every folder it is in: `ids`, and those only an edit's own target still names, which goes with the edit. The
 * folders are let go of in the same hold of the copies lock, so no edit is made in them, or closed, in between.
 * What can't be read goes by its path in a folder of the family's. In any other folder it is left alone when that is somebody
 * else's (another edit in it or `elsewhere` says so); where nothing says whose it is, it is put aside, never deleted: what says
 * nothing at once, what the disk wouldn't give only once the end is noted for long (`old`), as it may give it the next time.
 */
internal fun Vault.endFamilyEdits(groupId: String, ids: Collection<String>, old: Boolean, elsewhere: (String) -> Boolean, found: (folders: List<String>) -> Unit): EndedEdits = synchronized(familyCopiesLock) {
    if (closed) return EndedEdits(gone = false, looked = false)
    val unsent = FamilyCopies.unsent(context.filesDir)
    val (named, others) = unsent.named.partition { it.family.equals(groupId, ignoreCase = true) }
    val folders = (ids + named.map { it.workspaceId }).filter { !it.equals(ownWorkspaceId, ignoreCase = true) }.distinctBy { it.lowercase() }
    found(folders)
    forgetFamilyCopies(folders)
    val whose = (folders + others.map { it.workspaceId } + listOfNotNull(ownWorkspaceId)).map { it.lowercase() }.toSet()
    var looked = unsent.all
    for ((folder, maybeLater) in unsent.unread) {
        if (folder in whose || elsewhere(folder)) continue
        if (maybeLater && !old || !FamilyCopies.setAside(context.filesDir, folder)) looked = false
    }
    // One of the family's own that the disk won't give is put aside then too, or its end would never be over.
    EndedEdits(folders.map { FamilyCopies.deleteEdits(context.filesDir, listOf(it)) || old && FamilyCopies.setAside(context.filesDir, it) }.all { it }, looked)
}

/* Whether all that was found went, and whether all there is could be looked at. False for both once the session is over. */
internal class EndedEdits(val gone: Boolean, val looked: Boolean)

/*
 * The allowlist sweep: every family copy folder (cache/opened/family/<workspace>) whose workspace isn't in `keep`, deleted,
 * its copies' count moved first so no download of it writes after. Under the copies lock, and never from a closed vault.
 * Copies are cleaned whatever any record remembers; an empty `keep` (a cold start) deletes them all, which only costs a
 * download again. A cache clean, never a revocation: the folder's revocation count stays (an edit open in it, and its
 * save, are untouched), and it is only marked a family folder (its count's entry made, at what it was).
 */
internal fun Vault.sweepFamilyCopies(keep: Set<String>) = synchronized(familyCopiesLock) {
    if (closed) return@synchronized
    val kept = keep.map { it.lowercase() }.toSet()
    for (folder in File(context.cacheDir, "opened/family").listFiles().orEmpty()) {
        val workspace = folder.name.lowercase()
        if (workspace in kept) continue
        familyCopyEpochs.compute(workspace) { _, old -> (old ?: 0L) + 1 }
        familyEpochs.putIfAbsent(workspace, 0L to FamilyWords.OPEN_AGAIN)
        folder.deleteRecursively()
    }
}

/*
 * Whether a zip kept on this phone (`workspace`, or only its `node` for a record kept before its workspace was) still
 * stands against every revocation this session holds, not only those since a tap: not while the session ended, nor once
 * its folder was let go of (a forget moved its count, whether or not route 25 had proven it), nor, a folder proven a
 * family's, unless it was kept as that family's (Offline.Family) or opened through its ledger (`viaFamily` and the
 * ledger's own row). By workspace when the
 * record has one; the node-only purge set only for a record without one. This account's own drive always stands. Under
 * the lock forgets and proofs take, so never half-way through one.
 */
private fun Vault.keptStands(workspace: String?, node: String?, viaFamily: Boolean): Boolean = synchronized(familyCopiesLock) {
    if (closed) return false
    val id = node?.lowercase()
    val ws = workspace?.lowercase()
        ?: return id == null || (id !in familyState.archivePurged && familyPurged.none { it.equals(id, ignoreCase = true) })
    if (ws == ownWorkspaceId?.lowercase()) return true
    // Kept as the family's own, under its keys after an accepted check: it opens until a removal deletes it and its record
    // (this lock), whatever the family's check says now.
    if (id != null && Offline.isFamilys(context, ws, id)) return true
    if (isFamilyWorkspace(ws)) return viaFamily && id != null && nodes.viaLedger(ws, id)
    !familyEpochs.containsKey(ws)
}

/* Whether a kept zip may be opened (`Vault.openArchive`'s kept copy, a record's `openKeptArchive`). */
fun Vault.keptAdmits(workspace: String?, node: String?, viaFamily: Boolean = false): Boolean = keptStands(workspace, node, viaFamily)

/* Whether a file kept by its record may be handed on (Send a copy), as iOS's ArchiveSessions.keptMayLeave: a family folder's only when kept as the family's. */
fun Vault.keptMayLeave(workspace: String?, node: String?): Boolean = keptStands(workspace, node, viaFamily = false)

/*
 * A zip kept on this phone by its offline record, opened from that copy: refused first against every revocation the
 * session holds (`keptAdmits`), then held to its scope from here on.
 */
suspend fun Vault.openKeptArchive(file: java.io.File, workspace: String?, node: String?, sessions: ArchiveSessions = ArchiveSessions.shared, tar: Boolean = false): OpenArchive =
    openKeptArchive(workspace, node, sessions, tar) { com.hushos.app.data.drive.KeptFile.Readable(file) }

/* The same of an entry of the list, sealed or readable. */
internal suspend fun Vault.openKeptArchive(entry: Offline.Entry, sessions: ArchiveSessions = ArchiveSessions.shared, tar: Boolean = false): OpenArchive =
    openKeptArchive(entry.workspaceId, entry.id, sessions, tar) {
        kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { Offline.kept(context, entry) } ?: throw FamilyFailure(FamilyWords.OPEN_AGAIN)
    }

private suspend fun Vault.openKeptArchive(workspace: String?, node: String?, sessions: ArchiveSessions, tar: Boolean, find: suspend () -> com.hushos.app.data.drive.KeptFile): OpenArchive {
    val scope = archiveScope(workspace, node)
    if (!keptAdmits(workspace, node)) throw FamilyFailure(FamilyWords.OPEN_AGAIN)
    return sessions.openKept(find(), scope, tar)
}

/*
 * What a page of the in-app viewer was read under (ImageViewer): its workspace (null for a kept copy recorded before its
 * workspace was), its node, that workspace's revocation count, and whether it was a family folder then. Taken before the
 * read, under the lock proofs and forgets take.
 */
data class ViewerMark(val workspace: String?, val node: String, val epoch: Long, val family: Boolean)

fun Vault.viewerMark(workspace: String?, node: String): ViewerMark = synchronized(familyCopiesLock) {
    val ws = workspace?.lowercase()
    ViewerMark(ws, node.lowercase(), ws?.let { familyEpoch(it) } ?: 0L, ws != null && isFamilyWorkspace(ws))
}

/*
 * Whether what the viewer read under `mark` may still be on screen: the session open, the folder's count unmoved (no
 * forget), and a folder read as a share's or this account's not proven a family's since (route 25): content opened under
 * a share's key never outlives the proof. A mark without a workspace stands while its node was not purged.
 */
fun Vault.viewerStands(mark: ViewerMark): Boolean = synchronized(familyCopiesLock) {
    if (closed) return false
    val ws = mark.workspace
        ?: return mark.node !in familyState.archivePurged && familyPurged.none { it.equals(mark.node, ignoreCase = true) }
    if (ws == ownWorkspaceId?.lowercase()) return true
    familyEpoch(ws) == mark.epoch && (mark.family || !isFamilyWorkspace(ws))
}

/* A family folder's invalidation count (0 until a forget): a download or a listing captures it before it begins. */
internal fun Vault.familyEpoch(workspaceId: String): Long = familyEpochs[workspaceId.lowercase()]?.first ?: 0L

/* The family's words when its folder was let go of since `epoch`; null while it stands. */
internal fun Vault.familyWordsSince(workspaceId: String, epoch: Long): String? {
    val now = familyEpochs[workspaceId.lowercase()]
    return if ((now?.first ?: 0L) != epoch) now?.second ?: FamilyWords.OPEN_AGAIN else null
}

/* Throws the family's words when its folder was let go of since `epoch`. */
internal fun Vault.requireFamilyEpoch(workspaceId: String, epoch: Long) {
    familyWordsSince(workspaceId, epoch)?.let { throw FamilyFailure(it) }
}

/*
 * Keeping's own check, of a file or folder in any place: whose the copy is recorded as. A family folder's is the family's,
 * and only under the keys its area ledger opened the row with after an accepted check, as its preview and download ask
 * (never a row a share mount or this account's own keys opened); any other is nobody's family, once the barrier is down.
 */
internal fun Vault.keptFor(item: Opened): Offline.Family? {
    val ws = item.node.workspaceId
    if (!isFamilyWorkspace(ws)) {
        refuseFamilyWrite(ws)
        return null
    }
    val groupId = familyOf(ws)
    if (groupId == null || !areaLedger.isArea(ws) || !nodes.viaLedger(ws, item.id)) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
    return Offline.Family(groupId, familyJudge?.nameOf(groupId))
}

/*
 * Right before something kept is recorded, under the copies lock: still what it was when it began (`family`, the folder's
 * invalidation count `epoch`), the session open. A share's folder proven a family's since, or a family let go of, records nothing.
 */
internal fun Vault.requireKeepStands(item: Opened, family: Offline.Family?, epoch: Long) {
    if (closed) throw SessionEnded()
    if (family != null) {
        requireFamilyEpoch(item.node.workspaceId, epoch)
        // A removal noted and not finished (a process that died in it) takes everything there: nothing new joins it.
        if (KeptRemovals.covers(context, family.groupId, item.node.workspaceId)) throw FamilyFailure(FamilyWords.OPEN_AGAIN)
    }
    if (keptFor(item)?.groupId != family?.groupId) throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
}

/*
 * A write of what is kept (`record`), under the copies lock and then the wipe's, as a download's: only while it stands
 * (requireKeepStands) and the account this vault opened for is still here, so nothing of it is written after a sign-out.
 */
internal fun Vault.recordingKept(item: Opened, family: Offline.Family?, epoch: Long, record: () -> Unit) = synchronized(familyCopiesLock) {
    requireKeepStands(item, family, epoch)
    com.hushos.app.data.transfers.Reservations.whileAccount(ledgerGeneration) { record() } ?: throw SessionEnded()
}

/*
 * What was kept from `groupId` leaves the phone, by the notes made of it (KeptRemovals): the family the server said this
 * account isn't in, or folders the family no longer has. After their invalidation counts moved (forgetWorkspaces), so a keep
 * still coming down records nothing after this. Its queued and running jobs end (`workspaceIds`: only those folders').
 * Never from a closed vault.
 */
internal fun Vault.letGoOfKept(groupId: String, workspaceIds: Collection<String>? = null) {
    if (closed) return
    if (workspaceIds == null) KeptRemovals.release(context, groupId)
    KeptRemovals.finish(context, api.session.userId, ledgerGeneration)
    com.hushos.app.data.TransferQueue.endKeeps(context, groupId, workspaceIds, api.session, ledgerGeneration)
}

/* What family folders don't offer (sharing, links, reports, copies in or out): refused before anything is sent. */
internal fun Vault.refuseFamilyWrite(workspaceId: String) {
    heldBarrier(workspaceId)
    if (!isFamilyWorkspace(workspaceId)) {
        WriteIntent.record(workspaceId, false)
        return
    }
    requireGuardKept(workspaceId)
    throw FamilyUnavailable()
}

/* A folder only held for a family's barrier: refused while that family's guard is owed, and otherwise left alone. */
private fun Vault.heldBarrier(workspaceId: String) {
    if (isFamilyWorkspace(workspaceId)) return
    awaitingGuards(workspaceId) { if (heldUnderOwedGuard(workspaceId)) throw GuardUnsaved() }
}

/*
 * The web worker's requireGuardKept (docs/optional-verification.md 2.8): nothing is written into a family while the
 * guard its last acceptance handed back isn't stored; reading goes on. A family folder whose family isn't known here is
 * refused while any family's guard is owed.
 */
internal fun Vault.requireGuardKept(workspaceId: String) {
    if (familyGuardOwed.isEmpty()) return
    awaitingGuards(workspaceId) {
        val groupId = familyAreas[workspaceId.lowercase()]
        if (if (groupId == null) familyGuardOwed.isNotEmpty() else groupId in familyGuardOwed) throw GuardUnsaved()
    }
}

/*
 * `judge`, asked again while it refuses only because a check of the family (this vault's, or another job's: each checks it
 * for itself) is between its commit and its guard. That passes in a moment and is no full phone: the write waits for it, and
 * is judged afresh by what the check came to. Refused at once when only a guard that couldn't be stored holds it, and as
 * GuardLate when the check is still running past the wait. Never waited for under the copies lock, which the check itself
 * takes: refused there, and waited for by who took it.
 *
 * Refused with nothing owed that would explain it: the debt went as it was judged, so it is asked once more, and that answer
 * stands. With no debt there is no check to wait for.
 */
private fun Vault.awaitingGuards(workspaceId: String, judge: () -> Unit) {
    val until = System.nanoTime() + guardWaitMs * 1_000_000
    var askedAgain = false
    while (true) try {
        return judge()
    } catch (refused: GuardUnsaved) {
        val debts = guardDebtsOver(workspaceId)
        if (debts.none { it.left == null } && (debts.isNotEmpty() || askedAgain)) throw if (refused is GuardLate) GuardUnsaved() else refused
        askedAgain = debts.isEmpty()
        if (askedAgain) continue
        if (Thread.holdsLock(familyCopiesLock) || System.nanoTime() >= until) throw GuardLate()
        Thread.sleep(GUARD_LOOK_MS)
    }
}
private const val GUARD_LOOK_MS = 10L

/*
 * What may hold back a write into `workspaceId`, as the gates judge it: the debts of every family that named it and of the one
 * it is proven to be of, and, proven no family's, every family's (requireGuardKept). `left` ones no check will bring down.
 */
private fun Vault.guardDebtsOver(workspaceId: String): List<GuardDebt> {
    val id = workspaceId.lowercase()
    val groups = familyHeld[id].orEmpty() + (familyAreas[id]?.let { setOf(it) } ?: familyGuardOwed)
    return groups.flatMap { familyGuardDebts[it].orEmpty() }
}

/* Whether a guard that couldn't be stored holds back every write into `workspaceId`, with no check running that may bring it down. */
internal fun Vault.heldByGuardLeft(workspaceId: String): Boolean = guardDebtsOver(workspaceId).let { debts -> debts.isNotEmpty() && debts.none { it.left == null } }

/* Right before a write leaves for the server: a sync may have committed and failed to store its guard meanwhile. */
internal fun Vault.sendingIntoFamily(workspaceId: String) = finalWriteGate(workspaceId)

/* Raised before an acceptance of `groupId` commits: this acceptance's own debt, discharged by it alone (familyGuardKept). */
internal fun Vault.oweFamilyGuard(groupId: String): GuardDebt =
    GuardDebt(groupId.lowercase(), this).also { debt -> familyGuardDebts.computeIfAbsent(debt.groupId) { ConcurrentHashMap.newKeySet() }.add(debt) }

/*
 * This acceptance's guard is stored (or it handed none back, or it never committed): its own debt goes, and so does any
 * left owed (by this vault or another) that the guard now stored covers. Never another acceptance's debt still running.
 */
internal fun Vault.familyGuardKept(debt: GuardDebt) {
    familyGuardDebts[debt.groupId]?.remove(debt)
    dischargeCoveredGuards(debt.groupId)
}

/* The guard `debt`'s core handed back couldn't be stored: it stays owed, the barrier up, until a stored guard covers it. */
internal fun Vault.familyGuardLeft(debt: GuardDebt, pin: GroupPin, history: PinHistory) { debt.left = pin to history }

/* This vault's core let go of the family: what it left owed is owed no more (nothing is written under its chains). */
internal fun Vault.familyGuardsForgotten(groupId: String) {
    familyGuardDebts[groupId.lowercase()]?.removeIf { it.owner === this && it.left != null }
}

/* Debts left owed that the guard stored now covers (behind it, or adding nothing to it): gone. Kept when it can't be read. */
private fun Vault.dischargeCoveredGuards(groupId: String) {
    val debts = familyGuardDebts[groupId] ?: return
    if (debts.none { it.left != null }) return
    val stored = runCatching { familyGuard.family(groupId) }.getOrNull() ?: return
    debts.removeIf { debt -> debt.left?.let { (pin, history) -> guardCovers(groupId, stored, pin, history) } == true }
}

private fun guardCovers(groupId: String, stored: GroupPin, owed: GroupPin, history: PinHistory): Boolean = when (val merge = com.hushos.core.mergePin(groupId, stored, owed, history, emptyList())) {
    is com.hushos.core.PinMerge.Behind -> true
    is com.hushos.core.PinMerge.Merged -> !com.hushos.core.pinAhead(stored, merge.pin)
    is com.hushos.core.PinMerge.Conflict -> false
}

/*
 * The family guard for the core: what this phone holds, or Unreadable when its store could not be read, which the core
 * refuses (never first use). Read afresh for every call.
 */
internal fun Vault.heldFamilyGuard(groupId: String): FamilyGuard = try {
    familyGuard.family(groupId)?.let { FamilyGuard.Held(it) } ?: FamilyGuard.Absent
} catch (_: Exception) {
    FamilyGuard.Unreadable
}

/*
 * A guard an acceptance (or a wipe) handed back, stored (merged, never lower) before anything else of it is. Throws
 * GuardUnsaved when it isn't on disk, FamilyGuardConflict for another history.
 */
internal fun Vault.keepFamilyGuard(groupId: String, pin: GroupPin, history: PinHistory): GroupPin {
    val kept = try {
        familyGuard.keep(groupId, pin, history)
    } catch (error: FamilyGuardConflict) {
        throw error
    } catch (_: Exception) {
        throw GuardUnsaved()
    }
    afterFamilyGuard?.invoke()
    return kept
}

/* The trust set and the pins it was built from, from one guarded read: the writers a family's verdicts judge by. */
internal fun Vault.trustAndPins(): Pair<Trust, List<ContactPin>> {
    val all = identities(strict = true)
    val pins = effectivePins()
    return Trust.of(api.session.userId, base64urlDecode(all[0].signingPublicKey), all.drop(1).map { base64urlDecode(it.signingPublicKey) }, pins) to pins
}

/* Whether two servings of a node carry the same keys and records: anything else is opened again (a rename, a version, a re-key). */
internal fun sameRecords(a: NodeView, b: NodeView): Boolean =
    a.parentId == b.parentId && a.keyEpoch == b.keyEpoch && a.parentKeyEpoch == b.parentKeyEpoch &&
        a.metadataVersion == b.metadataVersion && a.currentVersion == b.currentVersion && a.trashedAt == b.trashedAt && a.sealed == b.sealed
