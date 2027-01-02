package com.hushos.app.data.drive

import com.hushos.app.data.transfers.MadeAndTrashed
import com.hushos.app.data.transfers.MakingRoom
import com.hushos.app.data.transfers.Reservations
import com.hushos.app.data.transfers.SaveAbortFate
import com.hushos.app.data.trust.OwnedShare
import com.hushos.app.data.trust.ServedIdentity
import com.hushos.app.data.vault.FileVersions
import com.hushos.app.data.vault.HistoryTop
import com.hushos.app.data.vault.KNOWS_PAST_KEYS
import com.hushos.app.data.vault.RotationWork
import com.hushos.app.data.vault.RotationWorkNode
import com.hushos.core.ByteRange
import com.hushos.core.CopySaid
import com.hushos.core.ItemAt
import com.hushos.core.WaitingTold
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/* Whether an answer says that this account has newer keys than those a write was signed by: a refusal, or one of its `results`. */
internal fun newerKeys(answer: JSONObject?): Boolean {
    fun says(body: JSONObject?) = body?.optJSONObject("data")?.opt("identity") == "upgraded"
    val results = answer?.optJSONArray("results")
    return says(answer) || results != null && (0 until results.length()).any { says(results.optJSONObject(it)) }
}

class NotAuthenticated : Exception("Sign in to HushOS to see your files.")
/* `data`: the structured part of the server's refusal (its `data`), e.g. a completion's `conflicted` and `currentVersionId`. */
open class ApiError(val status: Int, message: String, val code: String? = null, val data: JSONObject? = null) : Exception(message) {
    /* No answer, whatever its number: a server that can't for now, or a page of something in between (`noAnswer`). Never one the app made itself. */
    internal var silent = false
    /* This server's own word, with its code, that something isn't this account's, or that it has no such route. The same status from anything in front of it isn't. */
    val notServed: Boolean get() = (status == 403 && code == "forbidden") || (status == 501 && code == "unsupported")

    /*
     * A family manager's pause: 403 `held`, or, from a server before the code, 403 with these words (as the legacy abort
     * answers are read by their words).
     */
    val held: Boolean get() = status == 403 && (code == "held" || message == LEGACY_HELD)

    companion object {
        const val LEGACY_HELD = "A group manager has paused changes to this folder."
    }
}

/*
 * A family upload's completion refused because a key change reached the file or its folder while the parts went up
 * (packages/db/src/drive.ts finishCompleting: the node's or the parent's key epoch moved, answered as 409 `conflict` with
 * `data.conflicted`): the upload is aborted, the family opened again, and the file sealed afresh (iOS's
 * DriveAPIError.conflicted). A newer version someone else made stays an ordinary conflict.
 */
class KeyChangeConflict(conflict: ApiError) : ApiError(conflict.status, conflict.message ?: "", conflict.code, conflict.data)
/*
 * A 404. `said`: this server's own answer, with its `not-found`; any other (a proxy's page, a hotel's sign-in page, a server
 * without the route) says nothing of the item asked for.
 */
open class NotFound(message: String, val said: Boolean = false) : Exception(message) {
    /* A page of something in between, as `ApiError.silent`. */
    internal var silent = false
    /* True as the server's own answer; any other 404 is none, and throws as one that didn't come. What is kept goes only on this. */
    fun answered(): Boolean = said || throw Unreachable()
}
/*
 * The server's own refusal of a drive asked for: this account no longer has it, or it is gone. Its two routes, the workspace
 * and the feed, say so with a 404 `not-found` alone. A 403 there is about the session (a second step that is due), and no
 * answer, a proxy's page, an error of the server's and an app too old for it say nothing of the drive either.
 */
fun refusesDrive(error: Throwable): Boolean = error is NotFound && error.said
/* That refusal, thrown on (Vault.askingWorkspace, askingDrive): said as this account's files that didn't load, never as an item that is gone. */
class DriveRefused : NotFound(SENTENCE, said = true) {
    companion object { const val SENTENCE = "Couldn’t load your files. Try again." }
}
/*
 * What `ask` reads of this account's drive itself (the workspace, its tags, its figures): a not-found there is the drive's,
 * never an item's. Only the workspace and the feed let go of the copy kept here (`Vault.askingDrive`).
 */
internal fun <T> ofDrive(ask: () -> T): T = try {
    ask()
} catch (error: NotFound) {
    throw if (refusesDrive(error)) DriveRefused() else error
}
/* A share or link this person may end that is ended already (404 `ended`): an earlier end landed and its answer was lost. */
class AlreadyEnded(message: String) : NotFound(message)
/* An old share whose person has a newer one for the same item (409 `conflict`): nothing ended, said in the server's words. */
class SharedAgain(message: String) : Refused("Still shared", message)
/* A delete held to a version (`DELETE /nodes/:id/history/beneath/:currentId`, `/nodes/:id/while-only/:versionId`) that the server has no route for: nothing deleted. */
class HeldDeleteUnsupported : Exception("This server needs updating before it can delete earlier versions safely.")
/* `page`: something came, but not HushOS's answer (`isJson`): a page of something in between. */
class Unreachable(val page: Boolean = false) : Exception("Couldn’t reach HushOS. Check your connection and try again.")

/*
 * The requests of a session under way. At its end (`end`) each is cut off, so none holds what the next session waits for,
 * and no other begins. A write that was sent may have landed: its caller hears what it hears when the network drops, no answer.
 */
class SessionCalls {
    /* Asked between two reads of an answer that comes in pieces: a store that trickles its own holds the connection's lock (RangeCall). */
    val over: Boolean get() = ended || locked && !outlasting
    /* Whether what this thread asks goes on over a lock (`overALock`). */
    val outlasting: Boolean get() = outlasts.get() == true
    @Volatile private var ended = false
    @Volatile private var locked = false
    /* What the server says of single items and of the session, kept for a file that opens without it: every answer is heard there first. */
    @Volatile internal var ear: ItemsSaid? = null
    /* Each to whether a lock leaves it be. */
    private val open = java.util.WeakHashMap<HttpURLConnection, Boolean>()
    private val outlasts = ThreadLocal<Boolean>()

    /*
     * What this thread asks in `body` goes on over a lock of the app: a file being sealed then is sent to its end, which needs
     * nothing the lock took.
     */
    fun <T> overALock(body: () -> T): T {
        val before = outlasts.get()
        outlasts.set(true)
        try { return body() } finally { if (before == null) outlasts.remove() else outlasts.set(before) }
    }

    fun <T : HttpURLConnection> begun(connection: T): T {
        synchronized(open) { if (!over) open[connection] = outlasting }
        if (over) throw com.hushos.app.data.vault.SessionEnded()
        return connection
    }

    /* What a request that got no answer ends with: the network's doing, or the session's end, which cut it off. */
    fun noAnswer(): Exception = if (over) com.hushos.app.data.vault.SessionEnded() else Unreachable()

    /*
     * A request as it is sent and read (`body`). Cut off from another thread (`end`, or `call` by itself), a connection may answer
     * with a RuntimeException where it would otherwise have an IOException: it is the request cut off all the same, and said as one.
     * With nothing cut off it is a fault, and stays one.
     */
    internal inline fun <T> sent(call: RangeCall? = null, body: () -> T): T = try {
        body()
    } catch (error: RuntimeException) {
        throw if (over || call?.isCut == true) java.io.IOException("Cut off.", error) else error
    }

    fun end(locked: Boolean = false) {
        if (locked) this.locked = true else ended = true
        val cut = synchronized(open) { open.entries.mapNotNull { (call, outlasts) -> call.takeUnless { locked && outlasts } }.also { open.keys.removeAll(it.toSet()) } }
        for (connection in cut) RangeCall(connection).cut()
    }
}

/*
 * A range request in flight, which another thread may cut off without waiting on it. The JDK's
 * disconnect() takes the lock a read in progress holds (and a reader looping on a trickling body
 * takes it straight back), so it can block for as long as the body lasts: the read loop stops at
 * its next read instead, and the connection is closed on a thread of its own. A body that stalls
 * outright still ends only at the read timeout.
 */
class RangeCall internal constructor(private val connection: HttpURLConnection) {
    @Volatile var isCut = false
        private set

    fun cut() {
        if (isCut) return
        isCut = true
        closers.execute { runCatching { connection.disconnect() } }
    }

    private companion object {
        val closers: java.util.concurrent.ExecutorService = java.util.concurrent.Executors.newCachedThreadPool { task ->
            Thread(task, "range-cut").apply { isDaemon = true }
        }
    }
}

/*
 * What every request says this client is: its HushOS version (versionName, set by the release pull request),
 * which the server compares with its minimum for `android` (packages/drive's checkClient). Builds before 1.0.0
 * sent the Drive protocol number here ("android/3").
 */
const val CLIENT_HEADER = "android/${com.hushos.app.BuildConfig.VERSION_NAME}"

/*
 * Who the server says wrote a record: an account id alone (round 3). The signature is what this device checks, and a
 * name comes only from this device's own pins (Trust.writer), never from the server.
 */
data class Signer(val id: String) {
    companion object {
        fun from(json: JSONObject?): Signer? = json?.optString("id")?.ifEmpty { null }?.let { Signer(it) }
    }
}

internal fun JSONObject.nullableString(key: String): String? = if (isNull(key)) null else optString(key).ifEmpty { null }

private val ROW_ID = Regex("[A-Za-z0-9_-]{1,64}")

/*
 * An id of a row the server sent. The app names folders on disk by these (kept files, opened copies, the Files app's
 * reads), the version's before its envelope was opened: one that could be a path is refused here, where every row comes in.
 */
internal fun JSONObject.rowId(key: String): String = getString(key).also { if (!ROW_ID.matches(it)) throw ApiError(502, "HushOS sent an answer this app couldn’t read.") }

/* The Drive API's views, as the server returns them (packages/drive/src/api.ts). */
data class VersionView(
    val id: String, val objectId: String, val status: String,
    val contentSuite: UInt, val chunkCount: Int, val plaintextSize: String?,
    /* The account that sealed the content-key envelope; null before signatures, and on link routes. */
    val signer: Signer?,
    /* Whether the store holds the version's bytes: `missing` when the server found them gone. */
    val objectStatus: String?,
    /* When it was begun, and when it was whole; absent from an older server. */
    val createdMillis: Long?, val readyMillis: Long?,
    /* What it holds came through a link that lets people add files, and is still that. */
    val byLink: Boolean,
    /* Its envelope, nonce and signature (null before signatures): its row's, when it came with one. */
    val sealed: Sealed,
) {
    constructor(
        id: String, objectId: String, contentKeyEnvelope: String, status: String, contentSuite: UInt, chunkCount: Int, contentNonce: String, plaintextSize: String?,
        signer: Signer? = null, signature: String? = null, objectStatus: String? = null, createdAt: String? = null, readyAt: String? = null, byLink: Boolean = false,
    ) : this(id, objectId, status, contentSuite, chunkCount, plaintextSize, signer, objectStatus, createdAt?.let(::millisOf), readyAt?.let(::millisOf), byLink,
        Sealed(SealedParts(contentKeyEnvelope = contentKeyEnvelope, contentNonce = contentNonce, contentSignature = signature)))

    /* Each throws RowUnread where the row is only kept and can't be read back. */
    val contentKeyEnvelope: String get() = sealed.parts.contentKeyEnvelope
    val contentNonce: String get() = sealed.parts.contentNonce
    val signature: String? get() = sealed.parts.contentSignature

    companion object {
        fun from(json: JSONObject) = VersionView(
            json.rowId("id"), json.getString("objectId"), json.getString("contentKeyEnvelope"), json.getString("status"),
            json.getInt("contentSuite").toUInt(), json.getInt("chunkCount"), json.getString("contentNonce"),
            json.optString("plaintextSize").takeIf { !json.isNull("plaintextSize") },
            Signer.from(json.optJSONObject("signer")), json.nullableString("signature"), json.nullableString("objectStatus"),
            json.nullableString("createdAt"), json.nullableString("readyAt"), json.optBoolean("byLink"),
        )
    }
}

/*
 * Whether `this` is an older version of the same node than `held`: the server's change order first, then key epoch, then
 * metadata version. Caches and verdicts of family rows keep the newer one when answers arrive out of order.
 */
fun NodeView.olderThan(held: NodeView): Boolean {
    val (a, b) = changeSeq to held.changeSeq
    if (a != null && b != null && a != b) return a < b
    if (keyEpoch != held.keyEpoch) return keyEpoch < held.keyEpoch
    return metadataVersion < held.metadataVersion
}

/*
 * A node's key from before the key change that reached it, while that change runs: its envelope under its parent's key at
 * `parentEpoch`. What the change hasn't reached below it is still wrapped under it.
 */
data class PreviousKey(val envelope: String, val epoch: ULong, val parentEpoch: ULong) {
    companion object {
        /* All three or none, as the server keeps them. */
        fun from(json: JSONObject): PreviousKey? {
            val envelope = json.nullableString("prevKeyEnvelope")?.ifEmpty { null } ?: return null
            val epoch = json.optLong("prevKeyEpoch", 0L).takeIf { it > 0 } ?: return null
            val parentEpoch = json.optLong("prevParentKeyEpoch", 0L).takeIf { it > 0 } ?: return null
            return PreviousKey(envelope, epoch.toULong(), parentEpoch.toULong())
        }
    }
}
data class NodeView(
    val id: String, val workspaceId: String, val parentId: String?, val kind: String,
    val keyEpoch: ULong, val parentKeyEpoch: ULong, val metadataVersion: ULong, val currentVersion: VersionView?,
    val trashedAt: String?, val createdMillis: Long?, val updatedMillis: Long?, val changeSeq: Int?,
    /* How its key and metadata are sealed; rows from before servers said so are suite 1. */
    val envelopeSuite: Int,
    /* Who wrote the metadata envelope; null before signatures, and on link routes. */
    val metadataSigner: Signer?,
    /*
     * A key change took the name along as it was, since nothing opened it; and one went by the item, since nothing opened its
     * key (docs/drive-design.md, "Items that don't open in a key change").
     */
    val metadataUnopened: Boolean, val frozen: Boolean,
    /* Its JSON, envelopes and signatures, its version's too: here, or read back from the mirror when they are asked for. */
    val sealed: Sealed,
) {
    constructor(
        id: String, workspaceId: String, parentId: String?, kind: String, keyEpoch: ULong, parentKeyEpoch: ULong, keyEnvelope: String,
        metadataVersion: ULong, metadataEnvelope: String, currentVersion: VersionView?, trashedAt: String?, createdAt: String?, updatedAt: String?, changeSeq: Int? = null,
        rawJson: String = "", envelopeSuite: Int = ENVELOPE_SUITE, metadataSigner: Signer? = null, metadataSignature: String? = null, previousKey: PreviousKey? = null,
        metadataUnopened: Boolean = false, frozen: Boolean = false,
    ) : this(id, workspaceId, parentId, kind, keyEpoch, parentKeyEpoch, metadataVersion, currentVersion, trashedAt, createdAt?.let(::millisOf), updatedAt?.let(::millisOf), changeSeq, envelopeSuite, metadataSigner,
        metadataUnopened, frozen,
        Sealed(SealedParts(rawJson, keyEnvelope, metadataEnvelope, metadataSignature, previousKey, currentVersion?.contentKeyEnvelope.orEmpty(), currentVersion?.contentNonce.orEmpty(), currentVersion?.signature)))

    val isFolder get() = kind == "folder"
    /* Each throws RowUnread where the row is only kept and can't be read back. What asks for several rows' reads them first (`whole`). */
    val rawJson: String get() = sealed.parts.json
    val keyEnvelope: String get() = sealed.parts.keyEnvelope
    val metadataEnvelope: String get() = sealed.parts.metadataEnvelope
    val metadataSignature: String? get() = sealed.parts.metadataSignature
    /* Its key from before a key change that reached it, while that change runs. */
    val previousKey: PreviousKey? get() = sealed.parts.previousKey

    companion object {
        fun from(json: JSONObject) = NodeView(
            json.rowId("id"), json.rowId("workspaceId"),
            if (json.isNull("parentId")) null else json.getString("parentId"), json.getString("kind"),
            json.getLong("keyEpoch").toULong(), json.getLong("parentKeyEpoch").toULong(), json.getString("keyEnvelope"),
            json.getLong("metadataVersion").toULong(), json.getString("metadataEnvelope"),
            json.optJSONObject("currentVersion")?.let { VersionView.from(it) },
            if (json.isNull("trashedAt")) null else json.getString("trashedAt"),
            json.optString("createdAt").takeIf { it.isNotEmpty() }, json.optString("updatedAt").takeIf { it.isNotEmpty() },
            if (json.isNull("changeSeq")) null else json.optInt("changeSeq"),
            json.toString(),
            if (json.isNull("envelopeSuite")) ENVELOPE_SUITE else json.getInt("envelopeSuite"),
            Signer.from(json.optJSONObject("metadataSigner")), json.nullableString("metadataSignature"), PreviousKey.from(json),
            json.optBoolean("metadataUnopened"), json.optBoolean("frozen"),
        ).let { row -> row.copy(currentVersion = row.currentVersion?.copy(sealed = row.sealed)) }
    }
}

data class GrantView(val json: JSONObject) {
    val grant get() = com.hushos.core.WorkspaceGrant(
        json.getInt("version").toUInt(), json.getString("workspaceId"), json.getLong("keyVersion").toULong(),
        json.getLong("workspaceKeyVersion").toULong(), json.getString("wrappingSalt"), json.getString("wrappingNonce"),
        json.getString("encryptedKey"),
    )
}

data class WorkspaceView(val workspaceId: String, val changeSeq: Int, val grant: GrantView?, val root: NodeView?)
data class Listing(val folder: NodeView, val ancestors: List<NodeView>, val children: List<NodeView>, val nextCursor: String?)
/* `mayDelete`: whether this person may delete it for good, all in it included; true from a server that lets every member. */
data class TrashEntry(val node: NodeView, val ancestors: List<NodeView>, val parentTrashed: Boolean, val mayDelete: Boolean = true)
data class EmptyTrashResult(
    val purged: Int, val remaining: Int,
    /* Earlier versions only: those of files in the Trash counted too; null from a server that doesn't say. */
    val removable: Int? = null,
)
data class TrashListing(val items: List<TrashEntry>, val nextCursor: String?)
data class NodeChange(val kind: String, val changeSeq: Int, val node: NodeView?, val nodeId: String?) {
    /* Whether it says what changed: a kind from after this app says nothing to it. */
    val told: Boolean get() = when (kind) {
        "node" -> node != null
        "tombstone", "entered", "left" -> nodeId != null
        else -> false
    }
}
/*
 * `kept`: something a move or a rename replaced waits for this account's device (vault/Kept.kt); from a server that keeps it, to a
 * drive's owner or a family's manager. `replaced`: something a member's batch of a key change replaced waits to be compared
 * (vault/Replaced.kt); to a family's manager alone. `head`: the drive's change number now.
 */
data class ChangeFeed(
    val changes: List<NodeChange>, val resync: Boolean, val nextCursor: Int, val hasMore: Boolean, val kept: Boolean? = null, val head: Int? = null,
    val replaced: Boolean? = null,
) {
    companion object {
        fun from(page: JSONObject) = ChangeFeed(page.getJSONArray("changes").objects().map { c ->
            NodeChange(c.getString("kind"), c.getInt("changeSeq"), c.optJSONObject("node")?.let(NodeView::from), c.optString("nodeId").takeIf { s -> s.isNotEmpty() })
        }, page.optBoolean("resync"), page.getInt("nextCursor"), page.getBoolean("hasMore"),
            if (page.isNull("kept")) null else page.getBoolean("kept"), if (page.isNull("head")) null else page.getInt("head"),
            if (page.isNull("replaced")) null else page.getBoolean("replaced"))
    }
}
data class PartUrl(val partNumber: Int, val url: String)
/* `expiresAt`: when the server lets the reservation go (epoch ms), as begin's answer says, if it does. */
data class UploadBegun(val uploadId: String, val parts: List<PartUrl>, val expiresAt: Long? = null) {
    companion object {
        fun from(json: JSONObject): UploadBegun = json.getJSONObject("upload").let { upload ->
            UploadBegun(upload.getString("id"), json.getJSONArray("parts").objects().map { PartUrl(it.getInt("partNumber"), it.getString("url")) },
                upload.optString("expiresAt").takeIf { it.isNotEmpty() }?.let { runCatching { java.time.Instant.parse(it).toEpochMilli() }.getOrNull() })
        }
    }
}
data class VersionListView(
    val id: String, val objectId: String, val contentKeyEnvelope: String, val status: String, val contentSuite: UInt,
    val contentNonce: String, val plaintextSize: String?, val current: Boolean, val createdAt: String,
    /* When a newer version replaced it; the server deletes it 30 days later. */
    val supersededAt: String? = null,
    /* A key change went by it: nothing opened it then. */
    val unopened: Boolean = false,
    /* Whether this person may delete it (the current one: once it is replaced); true from a server that lets every member. */
    val mayDelete: Boolean = true,
    val signerId: String? = null,
    /* The row and the past key it is under, as the server sent them: the core takes both (vault/Versions.kt). */
    val served: String = "{}", val pastKey: String? = null,
    /* The current version of the list this row came in: what the person saw one made of it take the place of. */
    val shownOver: String? = null,
    /* Under a past key: who ends the keys of its drive, as the versions list was told (`shownVersions`); null while that isn't known. */
    val closer: String? = null,
    /* The file's key as it is now wasn't known when this was read: what opened it says nothing, and it couldn't be checked. */
    val unsure: Boolean = false,
) {
    /* The epoch of the key its record is under, or of the present one its past key is under, whichever is later; 0 where the server says neither. */
    val seenEpoch: Long by lazy { maxOf(JSONObject(served).optLong("keyEpoch"), pastKey?.let { JSONObject(it).optLong("keyEpoch") } ?: 0) }
    /* The folder its readable copy is in: this record's own, so what is said of one is never shown over a copy made from another. */
    val copyName: String get() = "$id-${contentKeyEnvelope.takeLast(22)}"
    /* The record itself and who signed it. */
    val record: List<String?> by lazy { listOf(id, objectId, contentKeyEnvelope, "$contentSuite") + said("signer", "signature") }
    /* All that a judgement of it rests on: also what its file's keys and their lists say of it. */
    val judgedOn: List<String?> by lazy { record + said("rekey", "keyId", "keyEpoch") + pastKey + closer + "$unsure" }

    private fun said(vararg names: String) = JSONObject(served).let { row -> names.map { row.opt(it)?.toString() } }

    companion object {
        fun from(row: JSONObject, pastKey: String? = null) =
            VersionListView(row.rowId("id"), row.getString("objectId"), row.getString("contentKeyEnvelope"), row.getString("status"),
                row.getInt("contentSuite").toUInt(), row.getString("contentNonce"),
                row.optString("plaintextSize").takeIf { !row.isNull("plaintextSize") }, row.getBoolean("current"), row.getString("createdAt"),
                if (row.isNull("supersededAt")) null else row.optString("supersededAt").takeIf { it.isNotEmpty() }, row.optBoolean("unopened"), row.optBoolean("mayDelete", true),
                row.optJSONObject("signer")?.optString("id")?.ifEmpty { null }, row.toString(), pastKey)
    }
}
data class StorageBreakdown(
    val trashBytes: Long, val trashItems: Int, val supersededBytes: Long, val supersededVersions: Int,
    /* Every version Remove deletes, those of files in the Trash too; null from a server from before it (`removable`). */
    val removableBytes: Long? = null,
    /* When the last of those was replaced, as these figures count them. */
    val removableUpTo: UpTo = UpTo.Unsaid,
    /* What the Trash was counted at, of the same reading: the server's text, which says nothing here and is only sent back. */
    val trashUpTo: UpTo = UpTo.Unsaid,
) {
    sealed interface UpTo {
        /* A server from before it. */
        data object Unsaid : UpTo
        /* There are none. */
        data object None : UpTo
        data class Said(val text: String) : UpTo
    }

    companion object {
        fun from(json: JSONObject) = StorageBreakdown(json.getString("trashBytes").toLong(), json.getInt("trashItems"), json.getString("supersededBytes").toLong(), json.getInt("supersededVersions"),
            json.nullableString("removableBytes")?.toLong(),
            json.upTo("removableUpTo"), json.upTo("trashUpTo"))

        private fun JSONObject.upTo(name: String): UpTo = if (!has(name)) UpTo.Unsaid else nullableString(name)?.let { UpTo.Said(it) } ?: UpTo.None
    }
}
data class GrantedTo(val nodeId: String, val granteeId: String, val name: String)
/* GET /workspaces/:id/grants: a family folder's shares, and its links as item and end date. */
data class WorkspaceGrants(val shares: List<GrantedTo>, val links: List<Pair<String, String?>>)
data class ShareView(
    val id: String, val workspaceId: String, val role: String, val createdAt: String, val keyEpoch: ULong, val shareEnvelope: String,
    val granterId: String, val granterName: String, val granterEmail: String, val node: NodeView,
    /* The granter's identity as served now: the Ed25519 and ML-DSA keys a share is checked against (by the pin), and where a succession chain starts. */
    val granter: ServedIdentity,
    /* A share made from a family folder (docs/family-sharing-design.md 5): the family, who made it, and their record. */
    val family: ShareFamily? = null,
    /* While a key change runs in the shared folder: its key from before, sealed by the same granter, and that key's epoch. */
    val prevShareEnvelope: String? = null, val prevKeyEpoch: ULong? = null,
) {
    val isFolder get() = node.isFolder
}

/*
 * A received share's family, as the server names it: the family's name, who in it made the share (their served identity,
 * which the phone trusts as it trusts a granter), and the record they signed. Null `sharerId`: the server named nobody.
 */
data class ShareFamily(
    val name: String, val sharerId: String?, val sharerName: String, val sharerEmail: String, val sharer: ServedIdentity?,
    val record: com.hushos.core.SignedShareRecord?,
) {
    companion object {
        fun from(json: JSONObject?): ShareFamily? {
            json ?: return null
            val by = json.optJSONObject("sharedBy")
            val record = json.optJSONObject("record")?.let { r ->
                val statement = r.optString("statement").ifEmpty { null }
                val signature = r.optString("signature").ifEmpty { null }
                val mlDsa = r.optString("granterMlDsaPublicKey").ifEmpty { null }
                if (statement != null && signature != null && mlDsa != null) com.hushos.core.SignedShareRecord(statement, signature, mlDsa) else null
            }
            return ShareFamily(json.optString("name"), by?.optString("id")?.ifEmpty { null }, by?.optString("name").orEmpty(), by?.optString("email").orEmpty(),
                by?.let { runCatching { ServedIdentity.from(it) }.getOrNull() }, record)
        }
    }
}

internal fun JSONArray.objects(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }

/* An answer's body, up to `most` bytes; `stopped`, asked at each piece, is what ends it early. */
internal fun java.io.InputStream.text(status: Int, most: Int?, stopped: () -> Exception?): String {
    val out = java.io.ByteArrayOutputStream()
    val buffer = ByteArray(8 * 1024)
    while (true) {
        val read = read(buffer)
        stopped()?.let { throw it }
        if (read < 0) return out.toString(Charsets.UTF_8.name())
        if (most != null && out.size() + read > most) throw ApiError(status, "The answer was too long.")
        out.write(buffer, 0, read)
    }
}

/* The Drive API over HttpURLConnection with the stored session cookie; every method is one route. */
class DriveApi(val session: Shared.Session) : RootApi {
    companion object {
        /* The server's 409 for an abort of an upload that completed (packages/drive/src/server.ts abortUpload). */
        const val ALREADY_FINISHED = "This upload already finished."
        /* The most a cut-off-able JSON answer (an object's address) may be: a few hundred bytes in practice. */
        const val CUT_BODY_MAX = 64 * 1024
        /* An older server's refusal of an abort while it completes the upload (packages/drive/src/server.ts abortUpload). */
        const val STILL_FINISHING = "This upload is finishing and cannot be cancelled."
    }

    private val origin = session.origin
    val calls = SessionCalls()
    /*
     * Called when the server could not verify a write's signature against this account's current keys, or says that the
     * account has newer ones (`newerKeys`): the identity this device holds is stale (replaced, or moved to version 3, on
     * another device), so it is opened afresh before the next try.
     */
    @Volatile var onBadSignature: () -> Unit = {}
    /*
     * The last word on every write into a workspace, right before it is sent (Vault.finalWriteGate): a family folder
     * proven since the write began, or one whose family's guard is still owed, is refused here and nothing goes out.
     */
    @Volatile var beforeWrite: (workspaceId: String) -> Unit = {}
    private val cookie = (if (origin.startsWith("https:")) "__Host-hushos-session" else "hushos-session") + "=" + session.token

    /* A request as it goes out, with what it is about. */
    private class Sent(val connection: HttpURLConnection, val asked: Asked)

    private fun open(path: String, method: String, body: JSONObject? = null): Sent {
        val asked = Asked(path, method, body)
        val connection = URL("$origin/api/drive$path").openConnection() as HttpURLConnection
        connection.requestMethod = method
        connection.setRequestProperty("Cookie", cookie)
        connection.setRequestProperty("HushOS-Client", CLIENT_HEADER)
        connection.setRequestProperty("Origin", origin)
        connection.connectTimeout = 30_000
        connection.readTimeout = 60_000
        return Sent(calls.begun(connection), asked)
    }

    /*
     * The body is read in pieces, stopping at the first read after a cut or the session's end, and with a `call` past
     * `CUT_BODY_MAX` bytes, so a server that trickles its answer can't hold the caller.
     */
    private fun finish(sent: Sent, call: RangeCall? = null): JSONObject =
        // Every route answers with JSON. A page in its place, or nothing, is no answer.
        answer(sent, call).let { text -> try { JSONObject(text) } catch (error: JSONException) { throw if (isJson(text)) UnreadAnswer(error) else Unreachable(page = true) } }.also { heard(sent.asked, it) }

    private val standing get() = StandingNoes.of(session)

    private fun heard(asked: Asked, said: JSONObject) {
        Silence.over()
        calls.ear?.heard(asked, said)
    }

    /* The server refused `asked`: in its own words, or with a status that needs none and was heard before them. */
    private fun refused(asked: Asked, status: Int, said: JSONObject?) {
        Silence.over()
        Asking.refused()
        calls.ear?.refused(asked, status, said)
    }

    /* Its 426: whether the server serves this version at all (AppUpdate). Until it says so, the no is one to everything. */
    private fun lookedInto(code: String?, guard: com.hushos.app.data.platform.Guard = { _, request -> request() }) {
        val since = ItemsSaid.now()
        if (com.hushos.app.data.platform.AppUpdate.heard(origin, code, calls, guard) == true) standing.served(since)
    }

    /* The server doesn't take this session. Nothing more is read of it, and nobody else's end is said for it: a call cut off by then ends as that. */
    private fun signedOut(connection: HttpURLConnection, call: RangeCall? = null): Nothing {
        connection.disconnect()
        throw if (call?.isCut == true || calls.over) calls.noAnswer() else NotAuthenticated()
    }

    /* The body as it came, once the status said it is an answer. A refusal is heard here, whoever reads the answers. */
    private fun answer(sent: Sent, call: RangeCall? = null): String {
        val connection = sent.connection
        val status: Int
        val text: String
        try {
            if (call?.isCut == true || calls.over) throw calls.noAnswer()
            status = calls.sent(call) { connection.responseCode }
            text = standing.answer(status, sent.asked) { if (status == 401) "" else calls.sent(call) {
                val stream = if (status in 200..299) connection.inputStream else connection.errorStream
                stream?.use { it.text(status, if (call == null) null else CUT_BODY_MAX) { if (call?.isCut == true || calls.over) calls.noAnswer() else null } } ?: ""
            } }
        } catch (error: java.io.IOException) {
            throw calls.noAnswer()
        }
        if (status == 401) signedOut(connection, call)
        if (status !in 200..299) {
            val body = runCatching { JSONObject(text) }.getOrNull()
            // A 501 is an answer, whoever words it: this server doesn't do what was asked.
            val silent = busy(status) || (status != 501 && !ownRefusal(body))
            if (!silent) refused(sent.asked, status, body)
            val message = body?.optString("message")
            val code = (body?.opt("code") as? String)?.ifEmpty { null }
            // A delete held to a version that the server has no route for, which deleted nothing: its 501 `unsupported` for a
            // Drive route it doesn't define, or an older one's 404 that isn't the route's own "no such version".
            if ((connection.url.path.contains("/beneath/") || connection.url.path.contains("/while-only/")) && (status == 501 || (status == 404 && code != "not-found"))) throw HeldDeleteUnsupported()
            if (status == 404 && code == "ended") throw AlreadyEnded(message.orEmpty())
            if (status == 404) throw NotFound(if (message.isNullOrEmpty()) "This item no longer exists." else message, said = code == "not-found" && body?.opt("message") is String).also { it.silent = silent }
            if (code == "bad-signature" || newerKeys(body)) onBadSignature()
            // A guarded request's is asked about after it, under a guard of its own (versionUrl).
            if (status == 426 && call == null) lookedInto(code)
            throw ApiError(status, if (message.isNullOrEmpty()) "Request failed" else message, code, body?.optJSONObject("data")).also { it.silent = silent }
        }
        return text
    }

    internal fun get(path: String): JSONObject = finish(open(path, "GET"))

    private fun send(path: String, body: JSONObject, method: String = "POST"): JSONObject {
        val sent = open(path, method, body)
        val connection = sent.connection
        val bytes = body.toString().toByteArray()
        sentOnce(connection, bytes.size)
        // Writing the body is the first thing to touch the network: no network there is Unreachable too, not
        // a raw "unable to resolve host" for the error dialog.
        try { calls.sent { connection.outputStream.use { it.write(bytes) } } } catch (error: java.io.IOException) { throw calls.noAnswer() }
        // One of several items may have been refused for it, in an answer that is a yes.
        return finish(sent).also { if (newerKeys(it)) onBadSignature() }
    }

    /*
     * A write goes out once. Left to buffer its body, HttpURLConnection sends it again by itself when the connection
     * drops after it went (the JDK's retryPost; Android's OkHttp retryOnConnectionFailure): a folder creation or a begin
     * the server already took then comes back a 409 for its own id, and a lost answer reads as a refusal. Streamed
     * at a fixed length the body can't be replayed, so a drop is Unreachable and the caller's own rules decide.
     */
    private fun sentOnce(connection: HttpURLConnection, length: Int) {
        connection.doOutput = true
        connection.setRequestProperty("Content-Type", "application/json")
        connection.setFixedLengthStreamingMode(length)
    }

    /* A write into `workspaceId`: the final gate, then the request. */
    internal fun write(workspaceId: String, path: String, body: JSONObject, method: String = "POST", onSend: () -> Unit = {}): JSONObject {
        beforeWrite(workspaceId)
        onSend()
        return send(path, body, method)
    }

    /* A write whose body names its workspace (links, shares): refused when it names none, as nothing could gate it. */
    private fun write(path: String, body: JSONObject, method: String = "POST", onSend: () -> Unit = {}): JSONObject =
        write(body.optString("workspaceId").ifEmpty { throw ApiError(400, "This change names no drive.") }, path, body, method, onSend)

    internal fun q(vararg pairs: Pair<String, String?>) =
        pairs.filter { it.second != null }.joinToString("&", prefix = "?") { "${it.first}=${URLEncoder.encode(it.second, "UTF-8")}" }

    // Reads

    /* The workspace as the server serves it, so the caller can keep the bytes for a start without network. */
    fun workspaceJson(): JSONObject {
        val sent = open("/workspace", "GET")
        // One without a key for this account isn't this account's (Vault.askingWorkspace).
        return finish(sent).also { if (runCatching { workspace(it).grant?.grant }.getOrNull() != null) standing.took(sent.asked) }
    }

    /*
     * The key change running in this account's own drive: the node it is of, and its target epoch. Null only when the server
     * says none runs. An answer about another drive, or one that doesn't say (empty, or not as it should be), is no answer
     * and is thrown: taken for none, it would cross off a key change that still runs.
     */
    fun runningRotation(workspaceId: String): Pair<String, ULong>? {
        val drive = workspaceJson()
        val unsaid = ApiError(502, "HushOS didn’t say whether a key change is running.")
        if (!drive.optString("workspaceId").equals(workspaceId, ignoreCase = true) || !drive.has("rotation")) throw unsaid
        if (drive.isNull("rotation")) return null
        val running = drive.optJSONObject("rotation") ?: throw unsaid
        val nodeId = (running.opt("nodeId") as? String)?.ifEmpty { null } ?: throw unsaid
        val target = running.optLong("targetEpoch", 0L).takeIf { it > 0L } ?: throw unsaid
        return nodeId to target.toULong()
    }

    fun workspace(json: JSONObject = workspaceJson()): WorkspaceView =
        WorkspaceView(json.getString("workspaceId"), json.optInt("changeSeq"), json.optJSONObject("grant")?.let { g -> GrantView(g) },
            json.optJSONObject("root")?.let { r -> NodeView.from(r) })

    fun children(nodeId: String, workspaceId: String, after: String?): Listing =
        get("/nodes/$nodeId/children" + q("workspaceId" to workspaceId, "after" to after)).let { reading {
            Listing(NodeView.from(it.getJSONObject("folder")), it.getJSONArray("ancestors").objects().map(NodeView::from),
                it.getJSONArray("children").objects().map(NodeView::from), if (it.isNull("nextCursor")) null else it.getString("nextCursor"))
        } }

    /*
     * A version's presigned address. `guard` gets the request as a `RangeCall`, as `range`'s does, so
     * a tool run, the drain deadline or a sign-out can cut off an answer that never finishes.
     */
    fun versionUrl(versionId: String, workspaceId: String, guard: com.hushos.app.data.platform.Guard = { _, request -> request() }): String =
        address(versionId, workspaceId, guard).getString("url")

    /*
     * The same with the file the version is of, as it is now: an address is given of an earlier version too, and of a file in the
     * Trash. One that doesn't say it is an answer nobody can read.
     */
    fun versionServed(versionId: String, workspaceId: String): ServedVersion =
        address(versionId, workspaceId) { _, request -> request() }.let { said -> ServedVersion(reading { NodeView.from(said.getJSONObject("node")) }, said) }
    /* What the file is counts whether or not an address came with it. */
    class ServedVersion(val node: NodeView, private val said: JSONObject) { val url: String get() = reading { said.getString("url") } }

    private fun address(versionId: String, workspaceId: String, guard: com.hushos.app.data.platform.Guard): JSONObject {
        val sent = open("/versions/$versionId/url" + q("workspaceId" to workspaceId), "GET")
        val call = RangeCall(sent.connection)
        return try {
            guard(call) { finish(sent, call) }
        } catch (error: ApiError) {
            if (error.status == 426) lookedInto(error.code, guard)
            throw error
        }
    }

    fun versions(nodeId: String, workspaceId: String): List<VersionListView> =
        get("/nodes/$nodeId/versions" + q("workspaceId" to workspaceId)).getJSONArray("versions").objects().map { VersionListView.from(it) }

    /* Every version of a file this account is told of, each with the past key it is under, page after page. */
    fun history(nodeId: String, workspaceId: String): FileVersions {
        // None of them where a save came between the server's two looks: nothing is restored over what no row here is.
        fun shown(all: List<VersionListView>) = (all.firstOrNull { it.current }?.id ?: "").let { current -> all.map { it.copy(shownOver = current) } }
        val listed = ArrayList<VersionListView>()
        var whole = true
        var after: String? = null
        val asked = HashSet<String>()
        // Each past key's list is served once, on the first page that needs it. By its signature, which says if it is that one.
        val lists = HashMap<String, String>()
        fun at(key: JSONObject) = key.getString("keyId") + "." + key.getString("signature")
        // A past key's record as text, the same one for each version under it, over every page: its list names them all.
        val texts = HashMap<String, String>()
        fun page(once: String?) = historyPage(nodeId, workspaceId, after, once)
        var changes: Int? = null
        while (true) {
            val page = try {
                // `changes` by the first answer alone: what is asked for again is later, and may count a version more.
                val first = page("once").also { if (after == null) changes = it.versionChanges() }
                // Signed again since the page that had it: this one whole, then.
                first.takeUnless { it.getJSONArray("pastKeys").objects().any { key -> key.isNull("listed") && at(key) !in lists } } ?: page(null)
            } catch (refused: ApiError) {
                // A server from before it, which tells everybody who may see the file of every version.
                if (after == null && refused.status == 501) return FileVersions(shown(versions(nodeId, workspaceId)), whole = true)
                throw refused
            }
            val versions = page.getJSONArray("versions").objects()
            val pastKeys = page.getJSONArray("pastKeys").objects().associateBy { it.getString("keyId") }
            for (key in pastKeys.values) if (key.isNull("listed")) lists[at(key)]?.let { key.put("listed", it) } else lists[at(key)] = key.getString("listed")
            val records = pastKeys.mapValues { (_, key) -> key.toString().let { texts.getOrPut(it) { it } } }
            for (version in versions) listed.add(VersionListView.from(version, if (version.isNull("keyId")) null else records[version.getString("keyId")]))
            whole = whole && page.getBoolean("whole")
            val next = if (page.isNull("nextCursor")) return FileVersions(shown(listed), whole, changes) else page.getString("nextCursor")
            // It gets no further, or goes round: never taken for the end of the list.
            if (!asked.add(next) || versions.isEmpty()) throw Unreachable()
            after = next
        }
    }

    private fun historyPage(nodeId: String, workspaceId: String, after: String?, once: String?): JSONObject {
        val body = certain { answer(open("/nodes/$nodeId/history" + q("workspaceId" to workspaceId, "after" to after, "lists" to once), "GET")) }
        // Every route answers with JSON: a page in its place (a Wi-Fi sign-in) is no answer.
        return try { JSONObject(body) } catch (_: JSONException) { throw Unreachable() }
    }

    private fun JSONObject.versionChanges(): Int? = if (isNull("versionChanges")) null else getInt("versionChanges")

    /* What stands at the top of a file's history, by its first page alone. Null where this account isn't told of every version. */
    fun historyTop(nodeId: String, workspaceId: String): HistoryTop? {
        val page = try { historyPage(nodeId, workspaceId, null, "once") } catch (refused: ApiError) {
            // From before a file's history was asked for so: it has no delete of all of it either.
            throw if (refused.status == 501) HeldDeleteUnsupported() else refused
        }
        return reading {
            if (!page.getBoolean("whole")) return@reading null
            // Tells of every version, and doesn't count their changes: it is from before that delete.
            val changes = page.versionChanges() ?: throw HeldDeleteUnsupported()
            val listed = page.getJSONArray("versions").objects()
            val earlier = page.optJSONObject("earlier")
            HistoryTop(earlier?.nullableString("currentVersionId") ?: listed.firstOrNull { it.getBoolean("current") }?.getString("id"), changes,
                alone = listed.size == 1 && page.isNull("nextCursor"), earlier = earlier?.getInt("versions"))
        }
    }

    fun trashListing(workspaceId: String, after: String?): TrashListing =
        get("/workspaces/$workspaceId/trash" + q("after" to after)).let {
            TrashListing(it.getJSONArray("items").objects().map { e ->
                TrashEntry(NodeView.from(e.getJSONObject("node")), e.getJSONArray("ancestors").objects().map(NodeView::from), e.getBoolean("parentTrashed"), e.optBoolean("mayDelete", true))
            }, if (it.isNull("nextCursor")) null else it.getString("nextCursor"))
        }

    fun storage(workspaceId: String): StorageBreakdown = StorageBreakdown.from(get("/workspaces/$workspaceId/storage"))

    /* Whether the server has Photos switched on. */
    internal fun photosOn(): Boolean = get("/capabilities").optBoolean("photos")

    /* `mirrored`: the page goes into the mirror, which says all that is in it. */
    fun changes(workspaceId: String, since: Int, limit: Int = 500, mirrored: Boolean = false): ChangeFeed {
        val sent = page(workspaceId, since.toLong(), limit)
        val body = changesBody(sent)
        return reading { JSONObject(body).let { page ->
            ChangeFeed.from(page).also { read ->
                // Not by a page with a change in it that nothing can be made of.
                if (read.changes.all { it.told }) standing.took(sent.asked)
            }
        } }.also { if (!mirrored) calls.ear?.heardPage(sent.asked, it) }
    }

    /* A page of the change feed as the server sent it: what the shared crate reads and the mirror keeps. `took`: called once the crate went on from it. */
    class FeedPage(val body: String, val took: () -> Unit)
    fun changesBody(workspaceId: String, since: Long, limit: Int): FeedPage {
        val sent = page(workspaceId, since, limit)
        return FeedPage(changesBody(sent)) { standing.took(sent.asked) }
    }

    private fun page(workspaceId: String, since: Long, limit: Int) =
        open("/workspaces/$workspaceId/changes" + q("since" to since.toString(), "limit" to limit.toString()), "GET")

    // A page in its place (a Wi-Fi sign-in) is no answer.
    private fun changesBody(sent: Sent): String = answer(sent).also { if (!it.trimStart().startsWith("{")) throw Unreachable(); Silence.over() }

    /*
     * A page whose refusal ends what it was asked for (`notServed`): only the server's own is one, with its code, and any other
     * (a proxy's page, a hotel's sign-in page) is no answer.
     */
    private fun certain(ask: () -> String): String = try { ask() } catch (refused: NotFound) {
        refused.answered()
        throw refused
    } catch (refused: ApiError) {
        if (refused.status in listOf(403, 501) && !refused.notServed) throw Unreachable()
        throw refused
    }

    /* A page of what moves and renames replaced, or with `item` that one alone, as the server sent it: the core reads it whole. */
    fun kept(workspaceId: String, after: String? = null, item: String? = null): String =
        certain { answer(open("/workspaces/$workspaceId/kept" + q("after" to after, "item" to item), "GET")) }

    /* The device says so in as many words: every kept key that opens is the present one. Each item with why it was refused, or null. */
    fun confirmKept(workspaceId: String, items: List<Pair<String, ULong>>): List<Pair<String, String?>> {
        val sent = JSONArray()
        for ((id, changeSeq) in items) sent.put(JSONObject().put("id", id).put("changeSeq", changeSeq.toLong()).put("everyKeptKeyIsThePresentOne", true))
        return write(workspaceId, "/workspaces/$workspaceId/kept/confirm", JSONObject().put("items", sent)).getJSONArray("results").objects()
            .map { it.getString("id") to if (it.getString("status") == "confirmed") null else it.optString("reason") }
    }

    /* A page of what members' batches of key changes replaced in a family folder, as the server sent it. */
    fun replaced(workspaceId: String, after: String?): String =
        certain { answer(open("/workspaces/$workspaceId/replaced" + q("after" to after), "GET")) }

    /* The same of these items alone, at most two hundred; a key change that runs asks so too. It changes nothing, so no write's gate is in its way. */
    fun replaced(workspaceId: String, items: List<String>): String =
        certain { send("/workspaces/$workspaceId/replaced/look", JSONObject().put("items", JSONArray(items))).toString() }

    /* Compared at these change numbers, and nothing of the items is lost: the server drops what it kept. Each with why it was refused, or null. */
    fun confirmReplaced(workspaceId: String, items: List<com.hushos.core.ItemAt>): List<Pair<String, String?>> {
        val sent = JSONArray(items.map { JSONObject().put("id", it.id).put("changeSeq", it.changeSeq.toLong()) })
        // With their files' past keys: the server drops what it kept of those only then.
        return write(workspaceId, "/workspaces/$workspaceId/replaced/confirm", JSONObject().put("items", sent).put("pastKeys", true)).getJSONArray("results").objects()
            .map { it.getString("id") to if (it.getString("status") == "confirmed") null else it.optString("reason") }
    }

    /*
     * A workspace document: its envelope and version, or null when the server says none was written yet; a later suite is
     * refused. An answer without the field says nothing and is no answer (every release has always sent it): read as "none",
     * a folder's shares would end as listed nowhere.
     */
    fun document(workspaceId: String, kind: String): Pair<String, Int>? {
        val answer = get("/workspaces/$workspaceId/documents/$kind")
        if (!answer.has("document")) throw org.json.JSONException("no document")
        if (answer.isNull("document")) return null
        return answer.getJSONObject("document").let {
            checkSuite(if (it.isNull("envelopeSuite")) ENVELOPE_SUITE else it.getInt("envelopeSuite"))
            it.getString("envelope") to it.getInt("version")
        }
    }

    /* `keyVersion`: a family folder's area key version the envelope is sealed under, which the server holds to its current one. */
    fun putDocument(workspaceId: String, kind: String, version: Int, envelope: String, keyVersion: Long? = null) {
        val body = JSONObject().put("version", version).put("envelope", envelope)
        keyVersion?.let { body.put("keyVersion", it) }
        write(workspaceId, "/workspaces/$workspaceId/documents/$kind", body, "PUT")
    }

    /*
     * Whether these files are still here at the versions named (photo backup): in `within`, or, without it, where nobody but
     * the drive's owner can open them. At most 200 at once. Changes nothing, so no write's gate is asked.
     */
    fun checkCopies(workspaceId: String, within: String?, copies: List<Pair<String, String>>): List<CopySaid> {
        val items = JSONArray(copies.map { (id, version) -> JSONObject().put("id", id).put("versionId", version) })
        val path = "/workspaces/$workspaceId/copies/check"
        val body = JSONObject().put("items", items).also { if (within != null) it.put("within", within) }
        val asked = Asked(path, "POST")
        val answers = send(path, body).getJSONArray("results").objects()
        // Each in its place, or one file's answer would be taken for another's.
        if (answers.map { it.getString("id").lowercase() } != copies.map { it.first.lowercase() }) throw JSONException("answers for other files")
        return answers.map { CopySaid(it.getString("state"), it.getBoolean("placed")) }.also { said ->
            // One that was replaced is there, and not as the version asked about.
            calls.ear?.heard(asked, gone = copies.zip(said).mapNotNull { (copy, now) -> when (now.state) { "gone", "trashed" -> copy.first; "replaced" -> copy.second; else -> null } })
        }
    }

    /* Who a workspace's items are open to beyond its members: each live share (item, person) and each link's item and end. */
    fun workspaceGrants(workspaceId: String): WorkspaceGrants = get("/workspaces/$workspaceId/grants").let { json ->
        WorkspaceGrants(
            json.getJSONArray("shares").objects().map { row -> row.getJSONObject("grantee").let { GrantedTo(row.getString("nodeId"), it.getString("id"), it.optString("name")) } },
            json.getJSONArray("links").objects().map { row -> row.getString("nodeId") to (if (row.isNull("expiresAt")) null else row.getString("expiresAt")) },
        )
    }

    /*
     * What is shared, received or given: everybody a list names once beside its rows, with their keys and the link of their
     * own upgrade, and an id in each row. Here every row gets its people back. A list that names somebody it doesn't have is
     * no list: nobody's share is left out unsaid. A server from before these lists, where nobody has upgraded their keys, says
     * 501 `unsupported` for them, and is asked for the ones it has; any other failure is one.
     */
    private fun shareList(path: String, before: String, fill: (row: JSONObject, person: (String) -> JSONObject) -> Unit): JSONObject {
        val json = try { get(path) } catch (refused: ApiError) {
            if (refused.status != 501 || refused.code != "unsupported") throw refused
            return get(before)
        }
        val people = json.getJSONArray("people").objects().associateBy { it.getString("id") }
        val person = { id: String -> people[id] ?: throw ApiError(502, "What’s shared couldn’t be read. Try again.") }
        json.getJSONArray("shares").objects().forEach { fill(it, person) }
        return json
    }

    fun sharedWithMe(): List<ShareView> = shareList("/shares/received", "/shares") { row, person ->
        row.put("granter", person(row.getString("granterId")))
        row.optJSONObject("family")?.let { family -> family.nullableString("sharedById")?.let { family.put("sharedBy", person(it)) } }
    }.getJSONArray("shares").objects().map {
        val granter = it.getJSONObject("granter")
        ShareView(it.getString("id"), it.getString("workspaceId"), it.getString("role"), it.getString("createdAt"), it.getLong("keyEpoch").toULong(),
            it.getString("shareEnvelope"), granter.getString("id"), granter.optString("name"), granter.optString("email"),
            NodeView.from(it.getJSONObject("node")), ServedIdentity.from(granter), ShareFamily.from(it.optJSONObject("family")),
            it.nullableString("prevShareEnvelope")?.ifEmpty { null }, it.optLong("prevKeyEpoch", 0L).takeIf { epoch -> epoch > 0 }?.toULong())
    }

    fun links(nodeId: String, workspaceId: String): List<LinkView> =
        get("/nodes/$nodeId/links" + q("workspaceId" to workspaceId)).getJSONArray("links").objects().map(LinkView::from)

    /*
     * With `versionId` (a cleaned photo's), for that version alone on a route of its own: refused unless it is the file's
     * current and only readable version, and answered 404 by a server from before, which grants nothing. Never sent on the
     * plain route, whose body that server would take without the version. `onSend` runs last, past every gate, right before
     * the request goes out: a throw there sends nothing, and after it only the answer says what was made.
     */
    fun createLink(nodeId: String, body: JSONObject, versionId: String? = null, onSend: () -> Unit = {}): Granted<LinkView> =
        write(if (versionId != null) "/nodes/$nodeId/versions/$versionId/links" else "/nodes/$nodeId/links", body, onSend = onSend)
            .let { Granted(LinkView.from(it.getJSONObject("link")), it.changeSeq()) }

    /* A share or link made, and the item's change number since: the grant moved it (OwnGrants). A server from before says none. */
    class Granted<T>(val made: T, val changeSeq: Int?)
    private fun JSONObject.changeSeq(): Int? = if (isNull("changeSeq")) null else getInt("changeSeq")

    /* A new password (sealed again on this device) and or end date for a link; its address stays the same. */
    fun updateLink(linkId: String, body: JSONObject): LinkView = LinkView.from(write("/links/$linkId", body, "PATCH").getJSONObject("link"))

    /* Deletes an earlier version for good; the current one cannot be. `onSend` as `purge`'s `before`. */
    fun discardVersion(versionId: String, workspaceId: String, onSend: () -> Unit) {
        write(workspaceId, "/versions/$versionId", JSONObject().put("workspaceId", workspaceId), "DELETE", onSend = onSend)
    }

    /*
     * Every earlier version of a file deleted for good, or none: only while `currentId` is the file's version and its changes are
     * as they were shown (`changes`), asked in the delete's own transaction (409 `stale` otherwise). `versions`: how many somebody
     * was asked about, held to as well. On a route of its own: a server from before has none, and deletes nothing (HeldDeleteUnsupported).
     */
    fun discardHistory(nodeId: String, workspaceId: String, currentId: String, changes: com.hushos.app.data.vault.ChangesShown, versions: Int?, onSend: () -> Unit) {
        val body = JSONObject().put("workspaceId", workspaceId).put("versionChanges", changes.number)
        if (versions != null) body.put("versions", versions)
        write(workspaceId, "/nodes/$nodeId/history/beneath/$currentId", body, "DELETE", onSend = onSend)
    }

    fun revokeLink(linkId: String, workspaceId: String, onSend: () -> Unit = {}) {
        write(workspaceId, "/links/$linkId", JSONObject().put("workspaceId", workspaceId), "DELETE", onSend)
    }

    fun fileReport(body: JSONObject): Boolean = send("/reports", body).optBoolean("duplicate")

    /* Everything this account shared out, with the nodes still sealed. */
    fun sharedByMe(): Pair<List<Pair<OwnedShare, NodeView>>, List<Pair<LinkView, NodeView>>> = shareList("/shares/given", "/shares/mine") { row, person ->
        row.put("grantee", person(row.getString("granteeId")))
    }.let { json ->
        val shares = json.getJSONArray("shares").objects().map { OwnedShare.from(it) to NodeView.from(it.getJSONObject("node")) }
        val links = json.getJSONArray("links").objects().map { LinkView.from(it) to NodeView.from(it.getJSONObject("node")) }
        shares to links
    }

    /*
     * A rotation of `nodeId` started (or the one running resumed): the node it runs from, when the server says, and its target.
     * `repair`: to put back what a key change replaced (vault/Replaced.kt), a family manager's alone.
     */
    fun startRotationRun(workspaceId: String, nodeId: String, frozen: Boolean = false, repair: Boolean = false): Pair<String?, ULong> =
        write(workspaceId, "/nodes/$nodeId/rotation", JSONObject().put("workspaceId", workspaceId).apply {
            if (frozen) put("frozen", true)
            if (repair) put("repair", true)
        }).getJSONObject("rotation").let {
            it.optString("nodeId").ifEmpty { null } to it.getLong("targetEpoch").toULong()
        }

    /* A family folder's items whose share or link ended and that still need new keys. */
    fun rekeysDue(workspaceId: String): List<String> =
        get("/workspaces/$workspaceId/rekeys").optJSONArray("nodes")?.objects()?.mapNotNull { it.optString("nodeId").ifEmpty { null } }.orEmpty()

    /*
     * `frozen`: for an item set aside, which opens after all. Without it the server ends the change at once, with nothing done, and
     * that would be taken for new keys.
     */
    fun startRotation(workspaceId: String, nodeId: String, frozen: Boolean = false): ULong =
        write(workspaceId, "/nodes/$nodeId/rotation", JSONObject().put("workspaceId", workspaceId).apply { if (frozen) put("frozen", true) })
            .getJSONObject("rotation").getLong("targetEpoch").toULong()

    fun rotationWork(workspaceId: String, nodeId: String, after: String?): RotationWork =
        get("/nodes/$nodeId/rotation/work" + q("workspaceId" to workspaceId, "after" to after) + "&$KNOWS_PAST_KEYS").let { json -> reading {
            RotationWork(
                json.getJSONObject("rotation").getLong("targetEpoch").toULong(),
                json.getJSONArray("nodes").objects().map(::workNode),
                if (json.isNull("nextCursor")) null else json.getString("nextCursor"),
                json.optBoolean("done"),
            )
        } }

    private fun workNode(n: JSONObject): RotationWorkNode {
        val past = n.optJSONObject("history")
        val leftAsTheyAre = past?.optJSONArray("unnamed")?.let { ids -> (0 until ids.length()).map { ids.getString(it) } }.orEmpty().toSet()
        val (unnamed, versions) = n.optJSONArray("versions")?.objects().orEmpty().partition { it.getString("id") in leftAsTheyAre }
        return RotationWorkNode(NodeView.from(n), versions, n.optJSONArray("shares")?.objects().orEmpty(), n.optJSONArray("links")?.objects().orEmpty(),
            n.optJSONObject("nameBefore"), past, unnamed)
    }

    /* Items of the running change as its work has them, whether or not they are work: two hundred to a request. */
    fun rotationItems(workspaceId: String, nodeId: String, items: List<String>): List<RotationWorkNode> = items.chunked(200).flatMap { some ->
        reading { write(workspaceId, "/nodes/$nodeId/rotation/items?$KNOWS_PAST_KEYS", JSONObject().put("workspaceId", workspaceId).put("items", JSONArray(some))).getJSONArray("nodes").objects().map(::workNode) }
    }

    /* Sets items of the running change aside, each as it was at the change number given. */
    fun freezeNodes(workspaceId: String, nodeId: String, items: List<Pair<String, ULong>>): List<com.hushos.app.data.vault.FreezeOutcome> {
        val nodes = JSONArray(items.map { (id, changeSeq) -> JSONObject().put("id", id).put("changeSeq", changeSeq.toLong()) })
        return write(workspaceId, "/nodes/$nodeId/rotation/freeze", JSONObject().put("workspaceId", workspaceId).put("nodes", nodes)).getJSONArray("results").objects()
            .map { com.hushos.app.data.vault.FreezeOutcome(it.getString("id"), it.getString("status"), if (it.isNull("changeSeq")) null else it.getLong("changeSeq").toULong()) }
    }

    /* Named items with all that is kept for them and the folders above, as the server sent it. */
    fun lookAt(workspaceId: String, ask: com.hushos.core.LookAsk): String {
        val had = JSONArray(ask.had.map { JSONObject().put("nodeId", it.nodeId).put("keyEpoch", it.keyEpoch.toLong()).put("changeSeq", it.changeSeq.toLong()) })
        // It asks and changes nothing, so no write's gate is in its way.
        return certain { send("/workspaces/$workspaceId/kept/look", JSONObject().put("items", JSONArray(ask.items)).put("had", had)).toString() }
    }

    /* Each node's outcome, by id. */
    fun rotateNodes(workspaceId: String, nodeId: String, nodes: JSONArray): List<Pair<String, String>> =
        write(workspaceId, "/nodes/$nodeId/rotation/nodes?$KNOWS_PAST_KEYS", JSONObject().put("workspaceId", workspaceId).put("nodes", nodes)).getJSONArray("results").objects().map { it.optString("id") to it.getString("status") }

    /* An item's `shares` or `links` as served, for what goes by the answer whole or not at all. */
    fun grantRows(nodeId: String, workspaceId: String, list: String): org.json.JSONArray =
        get("/nodes/$nodeId/$list" + q("workspaceId" to workspaceId)).getJSONArray(list)

    fun shares(nodeId: String, workspaceId: String): List<OwnedShare> =
        get("/nodes/$nodeId/shares" + q("workspaceId" to workspaceId)).getJSONArray("shares").objects().map(OwnedShare::from)

    /* With `versionId`, for that version alone on its own route, as createLink. */
    fun createShare(nodeId: String, body: JSONObject, versionId: String? = null, onSend: () -> Unit = {}): Granted<OwnedShare> =
        write(if (versionId != null) "/nodes/$nodeId/versions/$versionId/shares" else "/nodes/$nodeId/shares", body, onSend = onSend)
            .let { Granted(OwnedShare.from(it.getJSONObject("share")), it.changeSeq()) }

    /*
     * Removes a file only while it is as it was made (a cleaned copy nobody was given): `versionId` its one version, current,
     * nobody with a share or link on it, still in the folder it was saved into (`parentId`) and under the name it was made with
     * (`metadataVersion`). 409 `stale` and NotFound (already gone) as they are, and HeldDeleteUnsupported from a server without
     * the route, which removed nothing. Never the plain trash or delete, which take whatever is there.
     */
    fun removeWhileOnly(nodeId: String, versionId: String, workspaceId: String, parentId: String, metadataVersion: Long) {
        write(workspaceId, "/nodes/$nodeId/while-only/$versionId",
            JSONObject().put("workspaceId", workspaceId).put("parentId", parentId).put("metadataVersion", metadataVersion), "DELETE")
    }

    /* Replaces a live share's envelope at the node's current epoch with a new one (after this account's keys were replaced). */
    fun resealShare(shareId: String, workspaceId: String, keyEpoch: ULong, envelope: String) {
        write(workspaceId, "/shares/$shareId/envelope", JSONObject().put("workspaceId", workspaceId).put("keyEpoch", keyEpoch.toLong()).put("shareEnvelope", envelope), "PUT")
    }

    fun revokeShare(shareId: String, workspaceId: String, onSend: () -> Unit = {}) {
        try {
            write(workspaceId, "/shares/$shareId", JSONObject().put("workspaceId", workspaceId), "DELETE", onSend)
        } catch (refused: ApiError) {
            if (refused.status == 409 && refused.code == "conflict") throw SharedAgain(refused.message.orEmpty())
            throw refused
        }
    }

    /* By version, for at most a hundred (ThumbnailAddresses). */
    fun thumbnailUrls(workspaceId: String, versionIds: List<String>): Map<String, String> {
        val urls = get("/thumbnails" + q("workspaceId" to workspaceId, "versions" to versionIds.joinToString(","))).getJSONArray("urls")
        return (0 until urls.length()).map { urls.getJSONObject(it) }.associate { it.getString("versionId") to it.getString("url") }
    }

    /*
     * One byte range of a stored object, from its presigned URL. `guard` runs the request with the
     * connection in hand, so a file tool's run can cut it off when it ends (toolReaderOf).
     */
    fun range(
        url: String,
        range: ByteRange,
        guard: (RangeCall, () -> ByteArray) -> ByteArray = { _, request -> request() },
    ): ByteArray {
        val connection = calls.begun(URL(url).openConnection() as HttpURLConnection)
        connection.setRequestProperty("Range", "bytes=${range.start}-${range.end}")
        connection.connectTimeout = 30_000
        connection.readTimeout = 120_000
        val wanted = (range.end - range.start + 1uL).toLong()
        val call = RangeCall(connection)
        return guard(call) {
            if (call.isCut || calls.over) throw calls.noAnswer()
            val status = try { calls.sent(call) { connection.responseCode } } catch (error: java.io.IOException) { throw calls.noAnswer() }
            if (status != 206 && status != 200) throw ApiError(status, "Range request failed")
            // Streamed and counted: a store that ignores the Range and sends the whole object is cut off as soon
            // as it says so or passes the length asked for, never read whole.
            if (connection.contentLengthLong > wanted) {
                connection.disconnect()
                throw ApiError(status, "The store sent more than was asked for")
            }
            try {
                calls.sent(call) {
                    connection.inputStream.use { input ->
                        val out = java.io.ByteArrayOutputStream(minOf(wanted, 16L shl 20).toInt())
                        val buffer = ByteArray(64 * 1024)
                        var total = 0L
                        while (true) {
                            val read = input.read(buffer)
                            if (call.isCut || calls.over) throw calls.noAnswer()
                            if (read < 0) break
                            total += read
                            if (total > wanted) {
                                connection.disconnect()
                                throw ApiError(status, "The store sent more than was asked for")
                            }
                            out.write(buffer, 0, read)
                        }
                        out.toByteArray()
                    }
                }
            } catch (error: java.io.IOException) {
                throw calls.noAnswer()
            }
        }
    }

    fun putPart(url: String, data: ByteArray): String {
        val connection = calls.begun(URL(url).openConnection() as HttpURLConnection)
        connection.requestMethod = "PUT"
        connection.doOutput = true
        connection.setFixedLengthStreamingMode(data.size)
        connection.connectTimeout = 30_000
        connection.readTimeout = 300_000
        // A connection that drops mid-part is the network's doing: say so, so the part is sent again.
        val status = try { calls.sent { connection.outputStream.use { it.write(data) }; connection.responseCode } } catch (error: java.io.IOException) { throw calls.noAnswer() }
        if (status !in 200..299) throw ApiError(status, "Part upload failed")
        return connection.getHeaderField("ETag") ?: throw ApiError(500, "The store returned no ETag")
    }

    // Writes

    override fun allocateEpoch(workspaceId: String): ULong = allocateEpochs(workspaceId, 1)

    /* The first of `count` fresh epochs in a row. */
    fun allocateEpochs(workspaceId: String, count: Int): ULong =
        write(workspaceId, "/workspaces/$workspaceId/epochs", JSONObject().put("count", count)).getLong("from").toULong()

    override fun createRoot(workspaceId: String, root: RootInput): NodeView =
        NodeView.from(write(workspaceId, "/workspaces/$workspaceId/root", root.body()).getJSONObject("root"))

    /*
     * Sent once more on a fresh connection when the first got no answer. A 409 `conflict` for its own id (minted here) then
     * means the first send made it: the folder as the server lists it now.
     */
    fun createFolder(workspaceId: String, folder: JSONObject): NodeView {
        val body = JSONObject().put("workspaceId", workspaceId).put("folders", JSONArray().put(folder))
        fun made() = NodeView.from(write(workspaceId, "/folders", body).getJSONArray("nodes").getJSONObject(0))
        return try {
            made()
        } catch (_: Unreachable) {
            // The first send may still be made: only the second's answer naming this very folder settles it. Anything else
            // (its own id taken but not listed, a 429, a key change starting, a 5xx, a sign-out, this app's own write gate, a
            // listing that failed) says nothing of the first send: unanswered, as it was. An interrupt is thrown on.
            try {
                made()
            } catch (interrupted: InterruptedException) {
                throw interrupted
            } catch (taken: ApiError) {
                if (taken.status != 409 || taken.code != "conflict") throw Unreachable()
                val found = try {
                    listed(folder.getString("parentId"), workspaceId, folder.getString("id"))
                } catch (interrupted: InterruptedException) {
                    throw interrupted
                } catch (_: Exception) {
                    null
                }
                found ?: throw Unreachable()
            } catch (_: Exception) {
                throw Unreachable()
            }
        }
    }

    /* `id` as the server lists it in `folderId` now, or null. */
    private fun listed(folderId: String, workspaceId: String, id: String): NodeView? {
        var after: String? = null
        do {
            val page = children(folderId, workspaceId, after)
            page.children.firstOrNull { it.id == id }?.let { return it }
            after = page.nextCursor
        } while (after != null)
        return null
    }

    /*
     * A write that is safe to repeat (an abort, a trash batch), sent once more on a fresh connection when the first got
     * no answer: what OkHttp's own retry did for a dead pooled connection before writes were streamed (sentOnce). A second
     * Unreachable is the caller's to judge.
     */
    private fun <T> againOnce(write: () -> T): T = try { write() } catch (_: Unreachable) { write() }

    /* `metadataSignature` is over `metadataVersion + 1`, the version the server stores. */
    /* `changeSeq`: as a move's (`Rewrapped`). */
    fun rename(nodeId: String, workspaceId: String, metadataVersion: ULong, keyEpoch: ULong, metadataEnvelope: String, metadataSignature: String, changeSeq: Int? = null): NodeView =
        NodeView.from(write(workspaceId, "/nodes/$nodeId/metadata", JSONObject().put("workspaceId", workspaceId).put("metadataVersion", metadataVersion.toLong())
            .put("keyEpoch", keyEpoch.toLong()).put("metadataEnvelope", metadataEnvelope).put("metadataSignature", metadataSignature)
            .apply { if (changeSeq != null) put("changeSeq", changeSeq) }).getJSONObject("node"))

    /*
     * A node's key wrapped under a new parent's, and the epochs of both keys: the server refuses either that isn't current
     * (409 `stale`). `keyEpoch` is the one of the key in `keyEnvelope`: without it the server can't tell an envelope of a key
     * from before a key change.
     *
     * `changeSeq`: the change number of the very row whose envelope opened to that key (`Vault.seen`), or, putting a kept key
     * back, of the row the present one was found wrong in. It tells the server this device knows what it replaces, which it then
     * doesn't keep: a number read beside a key opened earlier could throw away the only copy of the right one. Null from a device
     * that isn't sure, and what it replaces is kept (SeenChange, packages/drive/src/api.ts). `sameKey`: the key is the item's
     * present one, as in any move; never said of a kept key put back, since the item then needs new keys.
     */
    class Rewrapped(val parentKeyEpoch: ULong, val keyEnvelope: String, val keyEpoch: ULong, val changeSeq: Int? = null, val sameKey: Boolean = false) {
        fun into(body: JSONObject): JSONObject {
            body.put("parentKeyEpoch", parentKeyEpoch.toLong()).put("keyEnvelope", keyEnvelope).put("keyEpoch", keyEpoch.toLong())
            if (changeSeq != null) body.put("changeSeq", changeSeq)
            if (sameKey) body.put("sameKey", true)
            return body
        }
    }

    fun move(nodeId: String, workspaceId: String, parentId: String, wrapped: Rewrapped): NodeView =
        NodeView.from(write(workspaceId, "/nodes/$nodeId/parent", wrapped.into(JSONObject().put("workspaceId", workspaceId).put("parentId", parentId)))
            .getJSONObject("node"))

    fun copy(sourceNodeId: String, workspaceId: String, body: JSONObject): NodeView =
        NodeView.from(MakingRoom.asked { write(workspaceId, "/nodes/$sourceNodeId/copy", body.put("workspaceId", workspaceId)) }.getJSONObject("node"))

    /* One request of a selection to the trash, or back in place (Undo): up to MAX_TRASH_BATCH ids of one workspace. */
    /* `before` runs before each send, the one more after a lost answer too (the save path's session check: a throw sends nothing). */
    fun trashBatch(workspaceId: String, ids: List<String>, before: () -> Unit = {}): List<BatchAnswer> =
        againOnce { before(); batch(workspaceId, "/workspaces/$workspaceId/trash-batch", ids) }
    fun restoreBatch(workspaceId: String, ids: List<String>): List<BatchAnswer> = batch(workspaceId, "/workspaces/$workspaceId/restore-batch", ids)

    /*
     * Deletes forever what a clean-up made, each item only while it is still that (packages/drive/src/api.ts, purge-batch).
     * `before` as `purge`'s.
     * Sent without `nodeIds`, so a server from before it refuses the body (422; 413 where it is past that server's smaller
     * cap) and deletes nothing: BatchUnsupported.
     */
    fun purgeMade(workspaceId: String, made: Map<String, MadeAndTrashed>, before: () -> Unit): List<BatchAnswer> =
        purgeBatch(workspaceId, "made", made.map { (id, what) ->
            JSONObject().put("id", id).put("trashedAt", what.trashedAt).put("key", what.made.key).put("count", what.made.count.toInt())
                .put("digest", what.made.digest)
        }, before)

    /*
     * Deletes forever one item set aside and in the trash, only while the server still has it so, at the change number given.
     * Like `purgeMade`, refused by a server from before it. `waiting` as `purge`'s.
     */
    fun purgeFrozen(workspaceId: String, frozen: ItemAt, waiting: List<WaitingTold>, before: () -> Unit): BatchAnswer? =
        purgeBatch(workspaceId, "frozen", listOf(JSONObject().put("id", frozen.id).put("changeSeq", frozen.changeSeq.toLong())), before, waiting).firstOrNull()

    private fun purgeBatch(workspaceId: String, kind: String, items: List<JSONObject>, before: () -> Unit, waiting: List<WaitingTold>? = null): List<BatchAnswer> {
        val body = JSONObject().put(kind, org.json.JSONArray(items)).apply { if (waiting != null) put("waiting", waiting.asJson()) }
        return try {
            againOnce { batch(workspaceId, "/workspaces/$workspaceId/purge-batch", body, before) }
        } catch (error: ApiError) {
            throw if (error.status == 422) BatchUnsupported() else error
        } catch (error: BatchRefused) {
            throw if (error.kind == BatchRefused.Kind.TOO_LARGE) BatchUnsupported() else error
        }
    }

    private fun batch(workspaceId: String, path: String, ids: List<String>): List<BatchAnswer> =
        batch(workspaceId, path, JSONObject().put("nodeIds", org.json.JSONArray(ids)))

    private fun batch(workspaceId: String, path: String, sent: JSONObject, onSend: () -> Unit = {}): List<BatchAnswer> {
        beforeWrite(workspaceId)
        onSend()
        val opened = open(path, "POST", sent)
        val connection = opened.connection
        val body = sent.toString().toByteArray()
        sentOnce(connection, body.size)
        try { calls.sent { connection.outputStream.use { it.write(body) } } } catch (error: java.io.IOException) { throw calls.noAnswer() }
        val status: Int
        val text: String
        try {
            status = calls.sent { connection.responseCode }
            text = standing.answer(status, opened.asked) { if (status == 401) "" else calls.sent { (if (status in 200..299) connection.inputStream else connection.errorStream)?.bufferedReader()?.use { it.readText() } ?: "" } }
        } catch (error: java.io.IOException) {
            // Sent and no answer: what moved isn't known, as for any lost response.
            throw calls.noAnswer()
        }
        if (status == 401) signedOut(connection)
        if (status !in 200..299 && !busy(status)) runCatching { JSONObject(text) }.getOrNull().let { said -> if (status == 501 || ownRefusal(said)) refused(opened.asked, status, said) }
        return batchAnswers(status, text).also { answers ->
            Silence.over()
            calls.ear?.heard(opened.asked, gone = answers.filter { it is Trashed || it is Covered || it is Purged || (it is BatchRefusal && it.reason in listOf("not-found", "trashed")) }.map { it.id })
        }
    }

    /* The item as the server has it now, once it is there. */
    fun trash(nodeId: String, workspaceId: String): NodeView? =
        write(workspaceId, "/nodes/$nodeId/trash", JSONObject().put("workspaceId", workspaceId)).optJSONObject("node")?.let(NodeView::from)

    fun restore(nodeId: String, workspaceId: String, toRoot: Rewrapped?, onSend: () -> Unit = {}): NodeView {
        val body = JSONObject().put("workspaceId", workspaceId)
        if (toRoot != null) body.put("toRoot", toRoot.into(JSONObject()))
        return NodeView.from(write(workspaceId, "/nodes/$nodeId/restore", body, onSend = onSend).getJSONObject("node"))
    }

    /*
     * Sent once more when the first got no answer; that one's 404 means the first deleted it. `before`: asked before each
     * send, past the final gate, which can wait for a family check under way: nothing it then finds is sent through.
     * `waiting`: what whoever deletes it was told waits in it, sent through links; null where nobody was asked (a clean-up of
     * the app's own). With more there by now the server refuses it (`FilesWaiting`).
     */
    fun purge(nodeId: String, workspaceId: String, waiting: List<WaitingTold>?, before: () -> Unit) {
        fun delete() {
            write(workspaceId, "/nodes/$nodeId", JSONObject().put("workspaceId", workspaceId).apply { if (waiting != null) put("waiting", waiting.asJson()) }, "DELETE", onSend = before)
        }
        try {
            delete()
        } catch (_: Unreachable) {
            try { delete() } catch (_: NotFound) { /* Gone with the first send. */ }
        }
    }

    /* One batch of the trash, as the server takes it, of what was `shown`, with what that said waits; `remaining` says whether to ask again. */
    fun emptyTrash(workspaceId: String, shown: TrashShown, onSend: () -> Unit): EmptyTrashResult =
        write(workspaceId, "/workspaces/$workspaceId/trash/empty", JSONObject().put("waiting", shown.waiting.asJson()).apply { if (shown.upTo != null) put("upTo", shown.upTo) }, onSend = onSend).let { EmptyTrashResult(it.getInt("purged"), it.getInt("remaining")) }

    /* Every file's earlier versions deleted now, a batch at a time, as the trash is emptied: only those that were `shown`. */
    fun discardSuperseded(workspaceId: String, shown: RemovalShown, onSend: () -> Unit): EmptyTrashResult =
        write(workspaceId, "/workspaces/$workspaceId/versions/discard-superseded", JSONObject().apply { if (shown.upTo != null) put("upTo", shown.upTo) }, onSend = onSend)
            .let { reading { EmptyTrashResult(it.getInt("purged"), it.getInt("remaining"), if (it.isNull("removable")) null else it.getInt("removable")) } }

    fun restoreVersion(versionId: String, workspaceId: String): NodeView =
        NodeView.from(write(workspaceId, "/versions/$versionId/restore", JSONObject().put("workspaceId", workspaceId)).getJSONObject("node"))

    /* An earlier version as a new one on top, sealed here under the file's present key. */
    fun restoreVersion(file: JSONObject, workspaceId: String): NodeView {
        val answer = write(workspaceId, "/workspaces/$workspaceId/versions/restore", JSONObject().put("files", JSONArray().put(file)))
        val result = answer.getJSONArray("results").objects().firstOrNull() ?: throw ApiError(409, "This file changed. Try again.", "stale")
        result.optJSONObject("node")?.let { return NodeView.from(it) }
        val words = result.optString("message").ifEmpty { "Request failed" }
        if (result.optString("code") == "bad-signature") onBadSignature()
        throw when (val reason = result.optString("reason")) {
            "not-found", "gone" -> NotFound(words, said = true)
            "forbidden", "held" -> ApiError(403, words, reason)
            "stale", "rotating", "trashed" -> ApiError(409, words, reason)
            else -> ApiError(409, words, result.optString("code").ifEmpty { null })
        }
    }

    fun beginUpload(workspaceId: String, body: JSONObject): UploadBegun =
        UploadBegun.from(MakingRoom.asked { write(workspaceId, "/uploads", body.put("workspaceId", workspaceId)) })

    fun partUrls(uploadId: String, workspaceId: String, from: Int): List<PartUrl> =
        get("/uploads/$uploadId/parts" + q("workspaceId" to workspaceId, "from" to from.toString(), "count" to "64"))
            .getJSONArray("parts").objects().map { PartUrl(it.getInt("partNumber"), it.getString("url")) }

    /* `name`: the file's record, put in with its version in one step (docs/drive-design.md, "Complete"). */
    fun completeUpload(uploadId: String, workspaceId: String, parts: JSONArray, name: CompletedName? = null): NodeView? =
        write(workspaceId, "/uploads/$uploadId/complete", JSONObject().put("workspaceId", workspaceId).put("parts", parts)
            .apply { if (name != null) put("name", name.wire()) }).optJSONObject("node")?.let(NodeView::from)

    /* A file's name record as it is put in with a new version: as a rename's (`rename`), over the one it was read at. */
    data class CompletedName(val metadataVersion: ULong, val keyEpoch: ULong, val metadataEnvelope: String, val metadataSignature: String, val changeSeq: Int?) {
        fun wire(): JSONObject = JSONObject().put("metadataVersion", metadataVersion.toLong()).put("keyEpoch", keyEpoch.toLong())
            .put("metadataEnvelope", metadataEnvelope).put("metadataSignature", metadataSignature)
            .apply { if (changeSeq != null) put("changeSeq", changeSeq) }
    }

    /*
     * Releases an upload's reservation, saying exactly what the server's answer means (packages/drive/src/server.ts
     * abortUpload over packages/db/src/drive.ts): 200 aborted (now or before) is RELEASED; 409 "already finished" is
     * COMPLETED; its own 404 "no longer exists" and 403 are GONE, since requireUploadAccess answers them before the upload is
     * looked at when this account can't reach the workspace any more (the upload may still be reserved until it expires);
     * 409 "finishing" (completing: its bytes stay reserved until it completes or the expiry sweep settles it), any other
     * answer, no answer and an ended session are PENDING, asked again later.
     */
    /* The uploads the server said it let go of: a clean-up that comes after doesn't ask again, and takes no worse answer for it. */
    private val letGo: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()

    /*
     * The save path's reading of an abort's answer (SaveRuns.kt): `FINISHING` while the server is still completing it
     * (`data.upload` "completing"), to be asked about again.
     */
    fun abortUploadFate(uploadId: String, workspaceId: String, before: () -> Unit = {}): SaveAbortFate = if (uploadId in letGo) SaveAbortFate.ABORTED else try {
        val answer = againOnce { before(); send("/uploads/$uploadId/abort", JSONObject().put("workspaceId", workspaceId)) }
        // Here and below only in the server's own words: something in front of it answers with the same statuses.
        if (answer.opt("aborted") == true) SaveAbortFate.ABORTED.also { letGo += uploadId } else SaveAbortFate.UNKNOWN
    } catch (gone: NotFound) {
        if (gone.said) SaveAbortFate.GONE else SaveAbortFate.UNKNOWN
    } catch (error: ApiError) {
        when {
            error.status == 409 && error.data?.optString("upload") == "completed" -> SaveAbortFate.FINISHED
            error.status == 409 && error.data?.optString("upload") == "completing" -> SaveAbortFate.FINISHING
            // A self-hosted server from before `data.upload` says which only in words.
            error.status == 409 && error.data?.has("upload") != true && error.message == ALREADY_FINISHED -> SaveAbortFate.FINISHED
            error.status == 409 && error.data?.has("upload") != true && error.message == STILL_FINISHING -> SaveAbortFate.FINISHING
            // A family manager paused changes: nothing ended, the abort is asked again after the hold.
            error.held -> SaveAbortFate.HELD
            // A 401 (thrown as NotAuthenticated, UNKNOWN below) says nothing of the upload: asked again.
            error.status == 403 && error.notServed -> SaveAbortFate.DENIED
            else -> SaveAbortFate.UNKNOWN
        }
    } catch (_: Exception) {
        SaveAbortFate.UNKNOWN
    }

    /*
     * `afterTheEnd`: an upload's own reservation, given up as it stops. On calls of its own, which the session's end doesn't cut:
     * a sign-out stops an upload, and nobody comes back for what it reserved. Where the server ended the session it answers 401,
     * and the next run of the same person's asks again. A sweep over what others left ends with the session.
     */
    fun abortUpload(uploadId: String, workspaceId: String, afterTheEnd: Boolean = false): Reservations.Abort = try {
        val from = if (afterTheEnd) DriveApi(session) else this
        val answer = againOnce { from.send("/uploads/$uploadId/abort", JSONObject().put("workspaceId", workspaceId)) }
        if (answer.opt("aborted") == true) Reservations.Abort.RELEASED.also { letGo += uploadId } else Reservations.Abort.PENDING
    } catch (gone: NotFound) {
        if (gone.said) Reservations.Abort.GONE else Reservations.Abort.PENDING
    } catch (error: ApiError) {
        when {
            // By the server's `data.upload` (packages/drive/src/server.ts abortUpload), as the web and iOS read it.
            error.status == 409 && error.data?.optString("upload") == "completed" -> Reservations.Abort.COMPLETED
            // A server from before `data.upload` says so only in words.
            error.status == 409 && error.data?.has("upload") != true && error.message == ALREADY_FINISHED -> Reservations.Abort.COMPLETED
            // A family manager's pause refused it: nothing ended, and the reservation stays (asked again later).
            error.held -> Reservations.Abort.PENDING
            error.status == 403 && error.notServed -> Reservations.Abort.GONE
            else -> Reservations.Abort.PENDING
        }
    } catch (_: Exception) {
        Reservations.Abort.PENDING
    }
}
