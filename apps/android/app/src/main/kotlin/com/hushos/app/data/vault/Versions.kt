package com.hushos.app.data.vault

import com.hushos.app.data.drive.ApiError
import com.hushos.app.data.drive.IdField
import com.hushos.app.data.drive.NodeView
import com.hushos.app.data.drive.NotAuthenticated
import com.hushos.app.data.drive.NotFound
import com.hushos.app.data.drive.ScopedId
import com.hushos.app.data.drive.VersionListView
import com.hushos.app.data.drive.olderThan
import com.hushos.app.data.drive.putId
import com.hushos.app.data.families.FamilyFailure
import com.hushos.app.data.families.FamilyWords
import com.hushos.app.data.trust.TrustUnavailable
import com.hushos.core.ContentKey
import com.hushos.core.CoreException
import com.hushos.core.DriveOwner
import com.hushos.core.PastKey
import com.hushos.core.VersionRead
import com.hushos.core.VersionToRead
import com.hushos.core.base64urlDecode
import com.hushos.core.base64urlEncode
import com.hushos.core.versionRead
import com.hushos.core.versionRestore
import org.json.JSONObject

/*
 * A file's versions and the past keys some of them are under (docs/version-history-design.md 4 and 5): listed, opened, checked,
 * and one of them made a new version again. What a version is under and what counts of it is the core's (`versionRead`).
 */

/* A file's versions as the server lists them now, newest first, none opened. */
data class FileVersions(
    val versions: List<VersionListView>,
    /* False where this account isn't told of every version: that one isn't listed says nothing then. */
    val whole: Boolean,
    /* As the list was read (`HistoryTop.versionChanges`); null from a server that doesn't say. */
    val changes: Int? = null,
)

/*
 * A file's changes as somebody was shown them: a delete of its earlier versions is held to this number, and takes no other. Made of
 * the list a question was asked by, once; null from a server that doesn't say, and then nothing can be deleted by it.
 */
class ChangesShown private constructor(val number: Int) {
    /* With the save the same answer asked for, which is one change more. */
    fun andSaved() = ChangesShown(number + 1)

    companion object {
        fun of(versions: FileVersions?): ChangesShown? = versions?.changes?.let(::ChangesShown)
    }
}

/* What the web says of a restore that can't be (packages/drive). */
internal object VersionWords {
    const val CHANGED = "This file changed. Try again."
    const val GONE = "This version no longer exists."
    const val NOT_YOURS = "You do not have permission to do that here."
}

/* The past key an earlier version is under, of its own epoch `ofEpoch`. What doesn't decode is what no honest server sends: such a key opens nothing, and such a list is signed by nobody. */
private fun pastKey(served: JSONObject, ofEpoch: ULong?): PastKey {
    fun bytesOrNull(name: String) = runCatching { base64urlDecode(served.getString(name)) }.getOrNull()
    fun bytes(name: String) = bytesOrNull(name) ?: ByteArray(0)
    val listed = bytesOrNull("listed")
    val signer = served.optJSONObject("signer")
    return PastKey(bytes("keyId"), if (served.isNull("keyEnvelope")) null else bytes("keyEnvelope"), served.optLong("keyEpoch").toULong(), ofEpoch,
        listed ?: ByteArray(0), signer?.optString("id").orEmpty().lowercase(), (signer?.optLong("keyVersion") ?: 0).toULong(), if (listed == null) ByteArray(0) else bytes("signature"))
}

internal fun VersionListView.toRead(node: NodeView): VersionToRead {
    val row = JSONObject(served)
    val epoch = if (row.isNull("keyEpoch")) null else row.getLong("keyEpoch").toULong()
    return VersionToRead(node.workspaceId, node.id, rotatingVersion(row), plaintextSize?.toULongOrNull(), pastKey?.let { pastKey(JSONObject(it), epoch) })
}

/* What opens its stored file, with the file's present key or the past one that key opens; null where neither does. Who wrote it isn't judged. */
internal fun VersionListView.content(node: NodeView, key: ByteArray): ContentKey? =
    versionRead(toRead(node), key, null, DriveOwner("", null, false)).content

/*
 * Every version a file has now; null where the server doesn't tell this account of all of them. What is decided by a version
 * not being there any more is decided from this alone, never from `versions`.
 */
fun Vault.versionsNow(item: Opened): FileVersions? = api.history(item.id, item.node.workspaceId).takeIf { it.whole }

/*
 * Versions of a file opened and checked, each on its own, in the order given: with the keys its past ones are under, and whether
 * they were there when those ended. A version whose check `confirmed` nothing "couldn't be checked".
 */
fun Vault.read(versions: List<VersionListView>, item: Opened): List<VersionRead> {
    val ws = item.node.workspaceId
    if (isFamilyWorkspace(ws)) {
        val ground = familyJudge?.replacedGround(ws) ?: throw FamilyFailure(FamilyWords.COULDNT_CHECK_KEYS)
        return versions.map { areaLedger.versionRead(ground.groupId, ground.reader, ground.writers, it.toRead(item.node), item.node.keyEpoch, null, null) }
    }
    val key = nodes.key(item) ?: throw ApiError(500, "Node not opened")
    val closed = versions.any { it.pastKey != null }
    // Of somebody else's drive, its owner's earlier keys may not all be known here.
    val own = ws.equals(workspaceId, ignoreCase = true)
    val owner = if (closed) closer(ws) else ""
    // Asked last: somebody removed while the rest was waited for vouches for nothing.
    val trust = trustForWrite()
    val closer = DriveOwner(owner, if (closed) trust.keysFor(owner) else null, own)
    return versions.map { versionRead(it.toRead(item.node), key, trust.keysFor(it.signerId), closer) }
}

/*
 * A file's versions as the versions list shows them, each opened for its size: `item` is the row they opened under, and one that
 * doesn't open has no size. Whether what the signature of one says counts is `confirms`' to say, or its family's. Not `whole`: this
 * account isn't told of all of them.
 */
class ShownVersions(val item: Opened, val versions: List<VersionListView>, val sizes: Map<String, Long>, val whole: Boolean = true) {
    /* Whether the server speaks of a later key than the row they opened under has. */
    internal val behind: Boolean get() = versions.any { it.seenEpoch > item.node.keyEpoch.toLong() }
    /* That one of them isn't there any more, in words. */
    val missing: String get() = if (whole) VersionWords.GONE else VersionWords.NOT_YOURS
}

/*
 * A file's versions while a list or a viewer shows them: what was read last, and whether an answer is still out. What one may show
 * is decided here alone, by the row they were read under and the file's row as this phone has it now, each whole: a move can give a
 * file another key with no new epoch, and a rename another name record. Where those two aren't the same row, or the server speaks of a
 * later key, nothing read before counts. The newest row seen is the one that is meant: one that is let go of is still known of, and
 * one that lags behind what was read says nothing. `ask` counts what was asked for
 * (each number once): an older answer never takes a newer one's place.
 */
data class VersionsOnScreen(val workspaceId: String, val id: String, val shown: ShownVersions? = null, val seen: Opened? = null, private val given: Int = 0, private val out: Set<Int> = emptySet()) {
    enum class Standing { COUNTS, CHECKING, UNCHECKED }

    val waiting: Boolean get() = out.isNotEmpty()

    fun of(item: Opened): Boolean = item.id == id && item.node.workspaceId == workspaceId

    fun asked(ask: Int): VersionsOnScreen = copy(out = out + ask)

    /* Null: there was no answer, or nothing new in it. */
    fun answered(ask: Int, now: ShownVersions?): VersionsOnScreen = when {
        ask !in out -> this
        now == null || ask < given -> copy(out = out - ask)
        else -> copy(shown = now, seen = seen?.takeUnless { it.node.olderThan(now.item.node) } ?: now.item, given = ask, out = out - ask)
    }

    /* `live`: the file's row as this phone has it now; null where it holds none. */
    fun saw(live: Opened?): VersionsOnScreen = if (live == null || seen != null && live.node.olderThan(seen.node)) this else copy(seen = live)

    /* What `version` is as it was read last; null where another record goes by its id by now, or none. */
    fun listed(version: VersionListView): VersionListView? = shown?.versions?.firstOrNull { it.id == version.id && it.record == version.record }

    fun standing(version: VersionListView): Standing {
        val known = shown?.takeUnless { read -> read.behind || read.versions.any { it.unsure } || seen?.node != read.item.node }
        return if (known != null && listed(version) != null) Standing.COUNTS else if (waiting) Standing.CHECKING else Standing.UNCHECKED
    }
}

/* The row as this phone holds it now: its key is the one that opens what is read of it. */
fun Vault.latest(item: Opened): Opened = nodes.row(item.node.workspaceId, item.id) ?: item

fun Vault.shownVersions(item: Opened): ShownVersions {
    val shown = opened(item, api.history(item.id, item.node.workspaceId))
    val shut = shown.versions.any { it.status == "ready" && !it.unopened && it.id !in shown.sizes }
    if (!shut && !shown.behind) return toCheck(shown)
    // Without an answer the key held here may be one that ended, and what it opens would pass for being under the present one.
    return orNull { lookedAgain(item) }?.let { (row, listed) -> toCheck(opened(row, listed)) } ?: unsure(shown)
}

private fun unsure(shown: ShownVersions) = ShownVersions(shown.item, shown.versions.map { it.copy(unsure = true) }, shown.sizes, shown.whole)

/*
 * An earlier version about to be read, asked for as a list on screen had it: null where it opens so. Where nothing here opens it,
 * the file's key or that list may be from before a key change: both are read again, once, and the versions as they are now are
 * returned, to be checked anew, with it among them. What is said of it is then said of what is read.
 */
fun Vault.renewed(item: Opened, version: VersionListView): ShownVersions? {
    // A key change here lets go of the row. Where the file can't be found, reading it says so.
    val held = nodes.row(item.node.workspaceId, item.id) ?: orNull { resolve(item.id); nodes.row(item.node.workspaceId, item.id) } ?: return null
    val shut = try { openVersion(held, version); return null } catch (error: CoreException) { error }
    val (row, listed) = lookedAgain(held) ?: throw shut
    if (listed.versions.none { it.id == version.id }) throw missing(listed)
    return toCheck(opened(row, listed))
}

private fun Vault.opened(item: Opened, listed: FileVersions) = ShownVersions(item, listed.versions, listed.versions.mapNotNull { version ->
    runCatching { version.id to openVersion(item, version).content.plaintextSize.toLong() }.getOrNull()
}.toMap(), listed.whole)

private fun Vault.toCheck(shown: ShownVersions): ShownVersions {
    if (shown.behind) return unsure(shown)
    val ws = shown.item.node.workspaceId
    if (isFamilyWorkspace(ws) || shown.versions.none { it.pastKey != null }) return shown
    val closer = orNull { closer(ws) }
    return ShownVersions(shown.item, shown.versions.map { it.copy(closer = closer) }, shown.sizes, shown.whole)
}

/*
 * Whether what the signature of a version in no family's drive says counts, by whom this person trusts now: under a key that ended,
 * only one the list of that key names, closed by who ends that drive's keys. Asks nobody.
 */
fun Vault.confirms(version: VersionListView, item: Opened, trust: com.hushos.app.data.trust.Trust): Boolean {
    if (version.unsure) return false
    val key = nodes.key(item) ?: return false
    val closer = version.closer ?: if (version.pastKey == null) "" else return false
    val own = item.node.workspaceId.equals(workspaceId, ignoreCase = true)
    return versionRead(version.toRead(item.node), key, trust.keysFor(version.signerId), DriveOwner(closer, trust.keysFor(closer), own))
        // One that nothing opens says nothing of the key it is under, so no list was asked for either.
        .let { it.confirmed && it.content != null }
}

/* Who ends the keys of a drive that is no family's: its owner; "" where nobody is known to share it. */
private fun Vault.closer(ws: String): String =
    if (ws.equals(workspaceId, ignoreCase = true)) api.session.userId else api.sharedWithMe().firstOrNull { it.workspaceId.equals(ws, ignoreCase = true) }?.granterId.orEmpty()

/* The file and its versions as the server has them now; null where the file isn't there. */
private fun Vault.lookedAgain(item: Opened): Pair<Opened, FileVersions>? = writing { readAgain(item) }?.let { it to api.history(it.id, it.node.workspaceId) }

/* Null for whatever stopped it, but the end of the session, which is the app's to say. */
private fun <T> orNull(read: () -> T): T? = try { read() } catch (error: Exception) {
    if (error is NotAuthenticated || error is SessionEnded) throw error
    null
}

/* Somebody who may only read by now isn't told of it, which doesn't mean that it is gone. */
private fun missing(listed: FileVersions) = if (listed.whole) NotFound(VersionWords.GONE) else ApiError(403, VersionWords.NOT_YOURS, "forbidden")

/*
 * An earlier version as a new one on top: the same stored bytes, its record sealed again under the file's present key and signed
 * as what the version's own check allows. After a key change that came between, the file is read again and it goes once more, by
 * the same id. The version it takes the place of is the one the person saw it listed under, or nothing is done.
 */
internal fun Vault.restored(version: VersionListView, item: Opened): Opened {
    val made = IdField.VERSION.mint(item.node.workspaceId)
    val seen = version.shownOver ?: item.node.currentVersion?.id
    fun again() = readAgain(item)?.takeIf { it.node.currentVersion?.id == seen } ?: throw changed()
    val row = if (item.node.currentVersion?.id == seen) item else again()
    return try { restoreOnce(version.id, row, made) } catch (refused: Exception) {
        // One that can't be told of may be under a key this device hasn't heard of yet: the server serves it as the file is now.
        if (refused !is TrustUnavailable && (refused !is ApiError || refused.status != 409 || refused.code !in setOf("stale", "rotating"))) throw refused
        restoreOnce(version.id, again(), made)
    }
}

private fun changed() = ApiError(409, VersionWords.CHANGED, "stale")

private fun Vault.restoreOnce(versionId: String, held: Opened, made: ScopedId): Opened {
    val item = inFull(held)
    val ws = item.node.workspaceId
    val family = familyTarget(ws)
    val present = item.node.currentVersion?.id ?: throw changed()
    val key = if (family) writableKey(item) else nodes.key(item) ?: throw ApiError(500, "Node not opened")
    // The key this very row's envelope holds, never one of the same epoch it was swapped for. An item shared by itself has no
    // folder's key here to open that with, or an old one: there its name opens under it. Any other whose folder is here opens with
    // that, or isn't written.
    val alone = !family && !ws.equals(workspaceId, ignoreCase = true) &&
        (sharedItself(ws, item.id) || item.node.parentId?.let { nodes.row(ws, it) } == null)
    if (!(rowKey(item.node)?.contentEquals(key) ?: (alone && opens(item.node, key)))) throw changed()
    val listed = api.history(item.id, ws)
    val from = listed.versions.firstOrNull { it.id == versionId }
        ?: throw missing(listed)
    // A server that keeps no past keys goes by no version it is sent to replace: a newer one on its list is told here.
    if (from.shownOver != null && from.shownOver != present) throw changed()
    // Before it is judged: keys replaced on another device since are the ones that no longer sign for this account.
    val seed = identityKeys().signingSeed
    val read = read(listOf(from), item).single()
    // Who wrote it, or who ended its key, can't be told now: signed so, it would keep the mark for good. Or no key here opens it.
    val restoreAs = read.restoreAs?.takeIf { read.content != null } ?: throw TrustUnavailable()
    val sealed = versionRestore(from.toRead(item.node), key, made.id, restoreAs, seed)
    val file = JSONObject().put("nodeId", item.id).put("keyEnvelope", item.node.keyEnvelope).put("fromVersionId", versionId).put("expectedVersionId", present)
        .putId(made).put("contentKeyEnvelope", base64urlEncode(sealed.envelope)).put("keyId", base64urlEncode(sealed.keyId))
        .put("versionSignature", base64urlEncode(sealed.signature))
    val node = try { api.restoreVersion(file, ws) } catch (refused: ApiError) {
        // A server that keeps no past keys hasn't got it: there the version itself takes the present one's place.
        if (refused.status != 501 || refused.code != "unsupported") throw refused
        api.restoreVersion(versionId, ws)
    }
    // Its size and date change in its folder's listing.
    return adoptWritten(node, key, item.metadata, ws, item.id).also { foldersChanged(listOf(it.node.parentId)) }
}
